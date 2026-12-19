import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { GithubPort } from "./github-port.js";

/** One side effect the replay GitHub accepted. */
export interface ReplayEffect {
  readonly ts: string;
  readonly ws: string;
  readonly kind: "pr" | "push" | "comment" | "label";
  /** What makes the effect unique: head branch, branch@sha, issue#marker, issue#label. */
  readonly key: string;
  readonly number?: number;
}

export interface ReplayGithubOptions {
  readonly file: string;
  readonly workspaceId: string;
  /**
   * Delay after the effect is recorded and before the call returns: the network round trip of a real
   * response. A kill inside it leaves "GitHub said yes, the journal still says started".
   */
  readonly latencyMs?: number;
  /** Called right after an effect is recorded (the night log line plug-test waits for). */
  readonly onEffect?: (effect: ReplayEffect) => void;
  /** How the latency is waited out (tests swap in a wait that never ends, to stand in for a kill). */
  readonly delay?: (ms: number) => Promise<void>;
}

/**
 * A stand-in for GitHub for keyless replay runs (`plug-test --replay`). It keeps every accepted side effect
 * in an append-only JSONL file per workspace, so duplicates can be counted after a real `kill -9`.
 */
export class ReplayGithub implements GithubPort {
  constructor(private readonly options: ReplayGithubOptions) {}

  async findOpenPrByHead(head: string): Promise<number | undefined> {
    return this.effects().find((e) => e.kind === "pr" && e.key === head)?.number;
  }

  async openDraftPR(input: { head: string; base: string; title: string; body: string }): Promise<number> {
    const number = this.effects().filter((e) => e.kind === "pr").length + 1;
    await this.record({ kind: "pr", key: input.head, number });
    return number;
  }

  async remoteBranchSha(branch: string): Promise<string | undefined> {
    const pushes = this.effects().filter((e) => e.kind === "push" && e.key.startsWith(`${branch}@`));
    return pushes.at(-1)?.key.slice(branch.length + 1);
  }

  async push(branch: string, sha: string): Promise<void> {
    await this.record({ kind: "push", key: `${branch}@${sha}` });
  }

  async hasComment(issueNumber: number, marker: string): Promise<boolean> {
    return this.effects().some((e) => e.kind === "comment" && e.key === `${issueNumber}#${marker}`);
  }

  async comment(issueNumber: number, body: string): Promise<void> {
    const found = /<!-- nightcrawler:[^>]+ -->/.exec(body);
    await this.record({ kind: "comment", key: `${issueNumber}#${found?.[0] ?? body}` });
  }

  async hasLabel(issueNumber: number, label: string): Promise<boolean> {
    return this.effects().some((e) => e.kind === "label" && e.key === `${issueNumber}#${label}`);
  }

  async addLabel(issueNumber: number, label: string): Promise<void> {
    await this.record({ kind: "label", key: `${issueNumber}#${label}` });
  }

  effects(): ReplayEffect[] {
    return readEffects(this.options.file);
  }

  private async record(effect: Omit<ReplayEffect, "ts" | "ws">): Promise<void> {
    const full: ReplayEffect = { ts: new Date().toISOString(), ws: this.options.workspaceId, ...effect };
    mkdirSync(path.dirname(this.options.file), { recursive: true });
    appendFileSync(this.options.file, `${JSON.stringify(full)}\n`, "utf8");
    this.options.onEffect?.(full);
    const latency = this.options.latencyMs ?? 0;
    if (latency > 0) {
      await (this.options.delay ?? wait)(latency);
    }
  }
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function readEffects(file: string): ReplayEffect[] {
  if (!existsSync(file)) {
    return [];
  }
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as ReplayEffect);
}

/** Effects whose (kind, key) appears more than once. Must be empty after a pull-the-plug run. */
export function duplicateEffects(effects: readonly ReplayEffect[]): { kind: string; key: string; count: number }[] {
  const counts = new Map<string, { kind: string; key: string; count: number }>();
  for (const e of effects) {
    const id = `${e.kind}\u0000${e.key}`;
    const prev = counts.get(id);
    counts.set(id, { kind: e.kind, key: e.key, count: (prev?.count ?? 0) + 1 });
  }
  return [...counts.values()].filter((c) => c.count > 1);
}
