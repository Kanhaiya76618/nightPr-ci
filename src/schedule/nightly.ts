import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { Paths } from "../paths.js";
import type { WorkspaceConfig } from "../schemas/config.js";

/**
 * The nightly schedule (SPEC §4): each workspace's `schedule.at` in its own time zone, due once per night.
 * The night that ran is remembered on disk, so a restart or a second tick never starts the same night twice.
 */
type Schedule = NonNullable<WorkspaceConfig["schedule"]>;

const DAY_MS = 24 * 60 * 60_000;

function formatter(timeZone: string): Intl.DateTimeFormat {
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
    });
  } catch {
    throw new Error(`unknown time zone ${timeZone} in the workspace schedule`);
  }
}

/** The wall-clock parts of an instant in a time zone. */
function localParts(fmt: Intl.DateTimeFormat, instant: number): { y: number; mo: number; d: number; h: number; mi: number; s: number } {
  const parts = Object.fromEntries(fmt.formatToParts(new Date(instant)).map((p) => [p.type, Number(p.value)]));
  return { y: parts["year"] ?? 0, mo: parts["month"] ?? 1, d: parts["day"] ?? 1, h: parts["hour"] ?? 0, mi: parts["minute"] ?? 0, s: parts["second"] ?? 0 };
}

/** Milliseconds the zone is ahead of UTC at this instant. */
function offsetAt(fmt: Intl.DateTimeFormat, instant: number): number {
  const p = localParts(fmt, instant);
  return Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s) - Math.floor(instant / 1_000) * 1_000;
}

/** The UTC instant of a local date and time in a zone (DST-aware: the offset is taken at the result). */
function zonedInstant(fmt: Intl.DateTimeFormat, y: number, mo: number, d: number, h: number, mi: number): number {
  const asUtc = Date.UTC(y, mo - 1, d, h, mi);
  const first = asUtc - offsetAt(fmt, asUtc);
  return asUtc - offsetAt(fmt, first);
}

/** The most recent time at or before `now` when the clock in `timeZone` showed `at` (HH:MM). */
export function lastDueAt(at: string, timeZone: string, now: Date): Date {
  const fmt = formatter(timeZone);
  const [h = 0, mi = 0] = at.split(":").map(Number);
  const today = localParts(fmt, now.getTime());
  const todayDue = zonedInstant(fmt, today.y, today.mo, today.d, h, mi);
  if (todayDue <= now.getTime()) {
    return new Date(todayDue);
  }
  const y = localParts(fmt, todayDue - DAY_MS);
  return new Date(zonedInstant(fmt, y.y, y.mo, y.d, h, mi));
}

export interface NightDue {
  readonly due: boolean;
  readonly dueAt?: string;
}

/** Is a night due? `lastRun` is the due time of the last night started (ISO), if any. */
export function nightDue(schedule: Schedule, now: Date, lastRun: string | undefined): NightDue {
  if (schedule.cadence !== "daily") {
    return { due: false };
  }
  const dueAt = lastDueAt(schedule.at, schedule.tz, now).toISOString();
  const ran = lastRun !== undefined && Date.parse(lastRun) >= Date.parse(dueAt);
  return { due: !ran, dueAt };
}

const NightRunSchema = z.strictObject({ workspaceId: z.string(), dueAt: z.string() });

export function lastNightRun(paths: Paths, workspaceId: string): string | undefined {
  const file = paths.nightRun(workspaceId);
  if (!existsSync(file)) {
    return undefined;
  }
  const parsed = NightRunSchema.safeParse(JSON.parse(readFileSync(file, "utf8")));
  return parsed.success ? parsed.data.dueAt : undefined;
}

/** Remember that this night started (written atomically: temp file, then rename). */
export function markNightRun(paths: Paths, workspaceId: string, dueAt: string): void {
  const file = paths.nightRun(workspaceId);
  mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify({ workspaceId, dueAt })}\n`, "utf8");
  renameSync(temp, file);
}

/** Workspaces whose night is due now, in config order. */
export function dueWorkspaces(paths: Paths, workspaces: readonly WorkspaceConfig[], now: Date): { workspaceId: string; dueAt: string }[] {
  return workspaces.flatMap((ws) => {
    if (ws.schedule === undefined) {
      return [];
    }
    const due = nightDue(ws.schedule, now, lastNightRun(paths, ws.id));
    return due.due && due.dueAt !== undefined ? [{ workspaceId: ws.id, dueAt: due.dueAt }] : [];
  });
}

/**
 * Fairness across workspaces due at the same time: take one item from each group in turn, starting with a
 * different workspace each night (`rotation`), so no workspace's long list goes first every night.
 */
export function interleave<T>(groups: readonly { workspaceId: string; items: readonly T[] }[], rotation: number): T[] {
  if (groups.length === 0) {
    return [];
  }
  const start = ((rotation % groups.length) + groups.length) % groups.length;
  const order = [...groups.slice(start), ...groups.slice(0, start)];
  const longest = Math.max(...order.map((g) => g.items.length));
  const out: T[] = [];
  for (let i = 0; i < longest; i++) {
    for (const g of order) {
      const item = g.items[i];
      if (item !== undefined) {
        out.push(item);
      }
    }
  }
  return out;
}
