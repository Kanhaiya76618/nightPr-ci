import { createHash } from "node:crypto";
import { existsSync, linkSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { z } from "zod";
import { SANDBOX_OWNER_START_TOLERANCE_MS } from "../constants.js";
import { pidAlive } from "../supervisor/host-lock.js";
import type { DockerRun } from "../witness/witness.js";

/**
 * Taking over a test-run step after a crash (docs/feedback-notes.md, 2026-12-20). Omega 1.5.0's DockerSandbox
 * holds a cross-process lease on its source root: `<realpath(tmpdir)>/.omega-<uid>/source-root-leases/
 * <sha256[0:4]>/<sha256(realpath(root))>.json` with `{ canonicalRoot, pid, processStartedAtMs, nonce }`
 * (`CrossProcessSourceRootLease`, dist/sandbox.js). A SIGKILLed worker leaves it behind, and Omega refuses
 * every later run on that root. The lease has no host id, so before each run we record who runs the sandbox
 * (`sandbox-owner.json` in the case folder). A lease is cleared only when that record says the same host and
 * the same process wrote it, and that process is dead. A live owner's lease is never touched.
 */

/** The label Omega 1.5.0 puts on every DockerSandbox source container (DOCKER_SOURCE_SANDBOX_LABEL). */
export const OMEGA_SOURCE_CONTAINER_LABEL = "com.futureagi.omega.docker-sandbox";
export const SANDBOX_OWNER_FILE = "sandbox-owner.json";
/** Omega's words when another live process holds the worktree's sandbox lease: the case is busy elsewhere. */
export const LIVE_FOREIGN_LEASE = "foreign live lease";

const LeaseSchema = z.object({
  canonicalRoot: z.string(),
  pid: z.number().int(),
  processStartedAtMs: z.number(),
  nonce: z.string(),
});
type Lease = z.infer<typeof LeaseSchema>;

const OwnerSchema = z.strictObject({
  hostId: z.string().min(1),
  pid: z.number().int(),
  processStartedAtMs: z.number(),
  canonicalRoot: z.string(),
  at: z.string(),
});
export type SandboxOwner = z.infer<typeof OwnerSchema>;

const MountsSchema = z.array(z.object({ Type: z.string().optional(), Source: z.string().optional() }).loose()).nullable();

export interface SandboxRecovery {
  readonly status: "no_lease" | "cleared";
  readonly detail: string;
  readonly removedContainers: readonly string[];
}

/** A lease that must stay: its owner is alive, or nothing proves it was this host's own dead process. */
export class SandboxLeaseRefused extends Error {
  constructor(readonly leasePath: string, reason: string) {
    super(`not clearing the DockerSandbox lease ${leasePath}: ${reason}`);
    this.name = "SandboxLeaseRefused";
  }
}

/** This host's id, as the owner record stores it. */
export function hostId(): string {
  return hostname();
}

/** The process start time, computed the way Omega computes it for the lease. */
export function processStartedAtMs(): number {
  return Math.max(0, Math.floor(Date.now() - process.uptime() * 1_000));
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** Where Omega 1.5.0 keeps the source-root lease of a worktree (the worktree must exist). */
export function sourceRootLeasePath(worktree: string, tempRoot: string = tmpdir()): string {
  const hash = sha256(realpathSync(path.resolve(worktree)));
  const uid = typeof process.getuid === "function" ? String(process.getuid()) : "current-user";
  return path.join(realpathSync(tempRoot), `.omega-${uid}`, "source-root-leases", hash.slice(0, 4), `${hash}.json`);
}

/** Record that this process (on this host) is about to run the sandbox on `worktree`. Written before Omega's lease. */
export function recordSandboxOwner(
  caseDir: string,
  worktree: string,
  who: Partial<Pick<SandboxOwner, "hostId" | "pid" | "processStartedAtMs">> = {},
): void {
  const owner: SandboxOwner = {
    hostId: who.hostId ?? hostId(),
    pid: who.pid ?? process.pid,
    processStartedAtMs: who.processStartedAtMs ?? processStartedAtMs(),
    canonicalRoot: realpathSync(path.resolve(worktree)),
    at: new Date().toISOString(),
  };
  mkdirSync(caseDir, { recursive: true });
  const file = path.join(caseDir, SANDBOX_OWNER_FILE);
  writeFileSync(`${file}.tmp`, `${JSON.stringify(owner)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(`${file}.tmp`, file);
}

export function readSandboxOwner(caseDir: string): SandboxOwner | undefined {
  const file = path.join(caseDir, SANDBOX_OWNER_FILE);
  if (!existsSync(file)) {
    return undefined;
  }
  const parsed = OwnerSchema.safeParse(parseJson(readFileSync(file, "utf8")));
  return parsed.success ? parsed.data : undefined;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** The lease, or undefined when there is none. A lease file we can't trust is refused, never deleted. */
function readLease(leasePath: string): Lease | undefined {
  if (!existsSync(leasePath)) {
    return undefined;
  }
  const stat = lstatSync(leasePath);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new SandboxLeaseRefused(leasePath, "it is not a regular file");
  }
  if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
    throw new SandboxLeaseRefused(leasePath, "it belongs to another user");
  }
  const parsed = LeaseSchema.safeParse(parseJson(readFileSync(leasePath, "utf8")));
  if (!parsed.success) {
    throw new SandboxLeaseRefused(leasePath, "it is not a lease Omega 1.5.0 writes");
  }
  return parsed.data;
}

export interface StaleLeaseCheck {
  readonly lease: Lease;
  readonly owner: SandboxOwner | undefined;
  readonly canonicalRoot: string;
  readonly host: string;
  readonly isAlive: (pid: number) => boolean;
}

/** Why a lease must stay, or undefined when it is this host's own dead process's lease. */
export function staleLeaseRefusal(check: StaleLeaseCheck): string | undefined {
  const { lease, owner } = check;
  if (lease.canonicalRoot !== check.canonicalRoot) {
    return `it names another root (${lease.canonicalRoot})`;
  }
  if (check.isAlive(lease.pid)) {
    return `its owner, process ${lease.pid}, is alive`;
  }
  if (owner === undefined) {
    return `no ${SANDBOX_OWNER_FILE} proves process ${lease.pid} ran on this host`;
  }
  if (owner.hostId !== check.host) {
    return `it was recorded on host ${owner.hostId}, not ${check.host}`;
  }
  if (owner.canonicalRoot !== check.canonicalRoot || owner.pid !== lease.pid
    || Math.abs(owner.processStartedAtMs - lease.processStartedAtMs) > SANDBOX_OWNER_START_TOLERANCE_MS) {
    return `the recorded owner (process ${owner.pid}) did not write it (lease process ${lease.pid})`;
  }
  return undefined;
}

/**
 * Remove exactly the lease we checked: move it aside (atomic), confirm the moved file is still that lease, then
 * delete it. If another process replaced it meanwhile, put theirs back (link never overwrites) and refuse.
 */
function clearLease(leasePath: string, checked: Lease): void {
  const aside = `${leasePath}.reclaim-${process.pid}-${Date.now()}`;
  renameSync(leasePath, aside);
  const moved = LeaseSchema.safeParse(parseJson(readFileSync(aside, "utf8")));
  if (moved.success && moved.data.pid === checked.pid && moved.data.nonce === checked.nonce) {
    rmSync(aside, { force: true });
    return;
  }
  try {
    linkSync(aside, leasePath);
  } finally {
    rmSync(aside, { force: true });
  }
  throw new SandboxLeaseRefused(leasePath, "it changed while it was being cleared");
}

/** Omega source containers (any state) that bind-mount this worktree. */
export async function sandboxContainersFor(docker: DockerRun, worktree: string): Promise<string[]> {
  const roots = new Set([path.resolve(worktree), realpathSync(path.resolve(worktree))]);
  const listed = await docker(["ps", "-a", "--filter", `label=${OMEGA_SOURCE_CONTAINER_LABEL}`, "--format", "{{.ID}}"]);
  if (listed.code !== 0) {
    throw new Error(`docker ps failed: ${listed.stderr.trim()}`);
  }
  const ids = listed.stdout.split("\n").map((l) => l.trim()).filter((l) => l !== "");
  const matches: string[] = [];
  for (const id of ids) {
    const inspected = await docker(["inspect", "--format", "{{json .Mounts}}", id]);
    if (inspected.code !== 0) {
      continue; // Removed between the list and the inspect.
    }
    const mounts = MountsSchema.parse(parseJson(inspected.stdout.trim())) ?? [];
    if (mounts.some((m) => m.Type === "bind" && m.Source !== undefined && roots.has(m.Source))) {
      matches.push(id);
    }
  }
  return matches;
}

async function removeContainers(docker: DockerRun, ids: readonly string[]): Promise<void> {
  for (const id of ids) {
    const removed = await docker(["rm", "-f", "-v", id]);
    if (removed.code !== 0 && !removed.stderr.includes("No such container")) {
      throw new Error(`docker rm ${id} failed: ${removed.stderr.trim()}`);
    }
  }
}

export interface RecoverSandboxInput {
  readonly worktree: string;
  readonly caseDir: string;
  /** The docker CLI; without it leftover containers can't be found, so nothing is cleared. */
  readonly docker?: DockerRun;
  readonly isAlive?: (pid: number) => boolean;
  readonly host?: string;
  readonly tempRoot?: string;
}

/**
 * On a step takeover: if Omega's lease on the case worktree belongs to a dead process of this host (proved by
 * the owner record), remove that process's leftover containers, then the lease, so the step can run again.
 * Throws SandboxLeaseRefused (and changes nothing) in every other case with a lease.
 */
export async function recoverStaleSandbox(input: RecoverSandboxInput): Promise<SandboxRecovery> {
  if (!existsSync(input.worktree)) {
    return { status: "no_lease", detail: "no worktree yet", removedContainers: [] };
  }
  const leasePath = sourceRootLeasePath(input.worktree, input.tempRoot);
  const lease = readLease(leasePath);
  if (lease === undefined) {
    return { status: "no_lease", detail: "no DockerSandbox lease on the worktree", removedContainers: [] };
  }
  const refusal = staleLeaseRefusal({
    lease,
    owner: readSandboxOwner(input.caseDir),
    canonicalRoot: realpathSync(path.resolve(input.worktree)),
    host: input.host ?? hostId(),
    isAlive: input.isAlive ?? pidAlive,
  });
  if (refusal !== undefined) {
    throw new SandboxLeaseRefused(leasePath, refusal);
  }
  if (input.docker === undefined) {
    throw new SandboxLeaseRefused(leasePath, "no docker CLI to remove the dead owner's containers first");
  }
  const containers = await sandboxContainersFor(input.docker, input.worktree);
  await removeContainers(input.docker, containers);
  clearLease(leasePath, lease);
  const removed = containers.length === 0 ? "no leftover container" : `removed container(s) ${containers.join(", ")}`;
  return { status: "cleared", detail: `cleared the stale lease of dead process ${lease.pid}; ${removed}`, removedContainers: containers };
}
