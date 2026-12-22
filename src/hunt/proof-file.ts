import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { checkProofPath, type GuardPolicy } from "../guard/rules.js";
import type { Proof } from "../schemas/case.js";

/**
 * A repo_bug's proof test, written into the case worktree before Reproduce runs the tests (docs/architecture.md §17.2).
 * Check-before-act: the same file with the same content is already ours (a crash, a resume or restart-from), so it is
 * left alone. Anything else at that path, a path the base commit already has, a symlink on the way, or a path outside
 * the test folders is refused: a proof is always a new test file.
 */
export const ProofWriteSchema = z.strictObject({
  status: z.enum(["written", "already_there", "refused"]),
  path: z.string(),
  reason: z.string().optional(),
});
export type ProofWrite = z.infer<typeof ProofWriteSchema>;

type EntryKind = "none" | "symlink" | "dir" | "file";

function entryKind(file: string): EntryKind {
  try {
    const st = lstatSync(file);
    if (st.isSymbolicLink()) {
      return "symlink";
    }
    return st.isDirectory() ? "dir" : "file";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return "none";
    }
    throw error;
  }
}

/** Why a folder on the way to the proof test can't hold it; undefined when every one is a real folder or missing. */
function blockedFolder(root: string, testPath: string): string | undefined {
  const segments = testPath.split("/").slice(0, -1);
  for (let i = 1; i <= segments.length; i++) {
    const rel = segments.slice(0, i).join("/");
    const kind = entryKind(path.join(root, rel));
    if (kind === "symlink") {
      return `${rel} is a symbolic link`;
    }
    if (kind === "file") {
      return `${rel} is a file, not a folder`;
    }
  }
  return undefined;
}

/**
 * Write the proof test under `root` (the case worktree). `inBase` says whether the commit under test already has a file
 * at that path (git), so a file of the repository is never taken for our own proof.
 */
export async function writeProofFile(
  root: string,
  proof: Pick<Proof, "testPath" | "content">,
  policy: GuardPolicy,
  inBase: (file: string) => Promise<boolean>,
): Promise<ProofWrite> {
  const refused = (reason: string): ProofWrite => ({ status: "refused", path: proof.testPath, reason });
  const violation = checkProofPath(proof.testPath, policy);
  if (violation !== undefined) {
    return refused(`${proof.testPath}: ${violation.detail}`);
  }
  if (await inBase(proof.testPath)) {
    return refused(`${proof.testPath} is already in the repository: a proof is always a new file`);
  }
  const blocked = blockedFolder(root, proof.testPath);
  if (blocked !== undefined) {
    return refused(blocked);
  }
  const full = path.join(root, proof.testPath);
  const kind = entryKind(full);
  if (kind === "symlink" || kind === "dir") {
    return refused(`${proof.testPath} is a ${kind === "symlink" ? "symbolic link" : "folder"}`);
  }
  if (kind === "file") {
    return readFileSync(full, "utf8") === proof.content
      ? { status: "already_there", path: proof.testPath }
      : refused(`another file is already at ${proof.testPath}: it is never overwritten`);
  }
  mkdirSync(path.dirname(full), { recursive: true });
  // `wx`: fails rather than overwrite if something appeared meanwhile.
  writeFileSync(full, proof.content, { encoding: "utf8", flag: "wx" });
  return { status: "written", path: proof.testPath };
}
