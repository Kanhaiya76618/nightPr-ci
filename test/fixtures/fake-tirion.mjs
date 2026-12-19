// A stand-in for `tirion` used by test/tirion.test.ts. It reads the task on stdin, records its arguments and
// environment names, edits one file in the -C worktree, and writes a result-json file like Tirion's.
// FAKE_TIRION_MODE=lost-once exits 75 (provider connection lost) on its first run.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";

const args = process.argv.slice(2);
const arg = (name) => args[args.indexOf(name) + 1];
const worktree = arg("-C");
const resultFile = arg("--result-file");
const task = readFileSync(0, "utf8");
const log = path.join(path.dirname(resultFile), "fake-tirion-calls.jsonl");
appendFileSync(log, `${JSON.stringify({ args, task, envKeys: Object.keys(process.env).sort((a, b) => a.localeCompare(b)) })}\n`);

const lostMarker = path.join(path.dirname(resultFile), "lost-once");
if (process.env.FAKE_TIRION_MODE === "lost-once" && !existsSync(lostMarker)) {
  writeFileSync(lostMarker, "1");
  process.exit(75);
}
const target = path.join(worktree, "Owner.java");
writeFileSync(target, `${readFileSync(target, "utf8")}  @NotBlank\n`);
writeFileSync(resultFile, JSON.stringify({
  final_text: "Restored the constraint.",
  outcome: { status: "completed" },
  exit_classification: "success",
  session_id: "fake-session",
  usage: { session: { estimated_usd: 0 } },
}));
