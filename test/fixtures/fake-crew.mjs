// A stand-in for `nightcrawler start` used by test/plug-test.test.ts. It writes the night-log lines and
// replay GitHub effects the real crew writes, so plug-test's kill, restart and counting can be tested
// in seconds. First start: push + PR, then hang until SIGKILLed. Second start: resume and finish.
// NC_FAKE_CREW_MODE=duplicate-pr makes the second start open the PR again.
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { clearInterval, setInterval } from "node:timers";

const root = process.argv[process.argv.indexOf("--root") + 1];
const ws = "petclinic-team";
const caseId = "280058eb0668";
const logFile = path.join(root, "runs", ws, "2026-12-19.jsonl");
const effectsFile = path.join(root, "state", "replay-github", ws, "effects.jsonl");
const marker = path.join(root, "fake-crew-started");
const stopFile = path.join(root, "state", "STOP");

function append(file, value) {
  mkdirSync(path.dirname(file), { recursive: true });
  appendFileSync(file, `${JSON.stringify(value)}\n`);
}

function log(event, extra = {}) {
  append(logFile, { ts: new Date().toISOString(), ws, caseId, agent: "fake", event, detail: "", ...extra });
}

function effect(kind, key) {
  append(effectsFile, { ts: new Date().toISOString(), ws, kind, key });
}

const branch = `nightcrawler/${caseId}`;
if (!existsSync(marker)) {
  writeFileSync(marker, "1");
  effect("push", `${branch}@abc`);
  effect("pr", branch);
  log("github.effect", { stage: "verify", step: "open-draft-pr" });
  setInterval(() => undefined, 1000);
} else {
  if (process.env.NC_FAKE_CREW_MODE === "duplicate-pr") {
    effect("pr", branch);
  }
  effect("comment", `1#<!-- nightcrawler:${caseId}:report -->`);
  effect("label", "1#nightcrawler");
  effect("merge", `night-integration<-abc`);
  log("case.resumed", { detail: `Resumed case ${caseId} at Verify (stage 6 of 7).` });
  log("case.completed");
  const timer = setInterval(() => {
    if (existsSync(stopFile)) {
      clearInterval(timer);
      process.exit(0);
    }
  }, 50);
}
