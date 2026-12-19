import { isLookAlike } from "./identity.js";
import type { Coordinate, ScreenInput, SentinelContext, SentinelFinding, SentinelPorts } from "./types.js";

const HOUR_MS = 3_600_000;

export function coordKey(c: Coordinate): string {
  return `${c.ecosystem}:${c.name}@${c.version}`;
}

/** Added or changed coordinates: those with no identical one before. */
export function changedCoordinates(input: ScreenInput): Coordinate[] {
  const before = new Set(input.dependencies.before.map(coordKey));
  return input.dependencies.after.filter((c) => !before.has(coordKey(c)));
}

/**
 * Dependencies: OSV `MAL-` ids quarantine, other ids caution; names that imitate one already used are a
 * caution; versions newer than the cool-off, or that OSV can't vouch for, are held (fail closed).
 */
export async function checkDependencies(input: ScreenInput, ctx: SentinelContext, ports: SentinelPorts): Promise<SentinelFinding[]> {
  const changed = changedCoordinates(input);
  if (changed.length === 0) {
    return [];
  }
  const findings = changed.flatMap((c) => lookAlikes(c, input.dependencies.before));
  findings.push(...(await osvFindings(changed, ports)));
  for (const c of changed) {
    findings.push(...(await cooldown(c, ctx, ports)));
  }
  return findings;
}

function lookAlikes(c: Coordinate, before: readonly Coordinate[]): SentinelFinding[] {
  const known = before.filter((b) => b.ecosystem === c.ecosystem && b.name !== c.name);
  const artifact = (name: string): string => name.split(":").at(-1) ?? name;
  const hit = known.find((b) => artifact(b.name) === artifact(c.name) || isLookAlike(c.name, b.name));
  return hit === undefined
    ? []
    : [{ check: "dependency", severity: "caution", detail: `${c.name} is a look-alike of ${hit.name}, used before` }];
}

async function osvFindings(changed: readonly Coordinate[], ports: SentinelPorts): Promise<SentinelFinding[]> {
  let results: readonly (readonly string[])[];
  try {
    results = await ports.osv(changed);
  } catch {
    return changed.map((c) => ({ check: "dependency", severity: "caution", held: true,
      detail: `${coordKey(c)} held: OSV unreachable, so it can't be vouched for` }));
  }
  return changed.flatMap((c, i): SentinelFinding[] => {
    const ids = results[i] ?? [];
    const malicious = ids.filter((id) => id.startsWith("MAL-"));
    if (malicious.length > 0) {
      return [{ check: "dependency", severity: "quarantine", detail: `${coordKey(c)} is a known malicious package (${malicious.join(", ")})` }];
    }
    return ids.length > 0 ? [{ check: "dependency", severity: "caution", detail: `${coordKey(c)} has known vulnerabilities (${ids.join(", ")})` }] : [];
  });
}

async function cooldown(c: Coordinate, ctx: SentinelContext, ports: SentinelPorts): Promise<SentinelFinding[]> {
  const published = await ports.publishedAt(c);
  const ageHours = published === undefined ? 0 : (ctx.now.getTime() - published.getTime()) / HOUR_MS;
  return ageHours < ctx.dependencyCooldownHours
    ? [{ check: "dependency", severity: "caution", held: true,
        detail: `${coordKey(c)} published less than ${ctx.dependencyCooldownHours} h ago (or unknown); held a night` }]
    : [];
}
