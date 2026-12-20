import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { readWitnessRun, witnessRun, parseWitnessLines } from "../src/witness/journal.js";
import { MASK, WitnessJournalWriter, maskTyped } from "../src/witness/journal-writer.js";

const WS = "team-a";
const CASE = "0123456789ab";
const ids = (label: "before" | "after" = "after", journey = "find-owner") => ({ workspaceId: WS, caseId: CASE, label, journey });

function setup(): { dir: string; file: string } {
  const dir = mkdtempSync(path.join(tmpdir(), "nc-wj-"));
  return { dir, file: path.join(dir, "witness.jsonl") };
}

function frameFile(dir: string, label: string, journey: string, ts: number): string {
  const rel = `frames/${label}/${journey}/${ts}.jpg`;
  mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  writeFileSync(path.join(dir, rel), Buffer.from([0xff, 0xd8]));
  return rel;
}

const records = (file: string): Record<string, unknown>[] =>
  readFileSync(file, "utf8").split("\n").filter((l) => l !== "").map((l) => JSON.parse(l) as Record<string, unknown>);

describe("typed values are masked when they look secret", () => {
  it("masks by field name and by the value's shape, and keeps plain words", () => {
    expect(maskTyped("Max", "Last name")).toBe("Max");
    expect(maskTyped("George Franklin", "Owner")).toBe("George Franklin");
    expect(maskTyped("hunter2", "Password")).toBe(MASK);
    expect(maskTyped("abc", "API key")).toBe(MASK);
    expect(maskTyped("ghp_0123456789abcdefghijABCDEFGHIJ012345", "Search")).toBe(MASK);
    expect(maskTyped("sk-proj-abc123", "Note")).toBe(MASK);
    expect(maskTyped("Bearer abc.def", "Header")).toBe(MASK);
    expect(maskTyped("eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig", "x")).toBe(MASK);
    expect(maskTyped("a8F3kq92LmZ0pX7wQ4rT", "Comment")).toBe(MASK);
    expect(maskTyped("-----BEGIN PRIVATE KEY-----", "x")).toBe(MASK);
  });
});

describe("the Witness journal (written by the runner as it goes)", () => {
  it("stamps every frame and action with workspaceId and caseId, and masks typed secrets", () => {
    const { dir, file } = setup();
    const w = new WitnessJournalWriter(file, dir, ids());
    w.start({ width: 1280, height: 720 }, 1_000);
    w.frame(frameFile(dir, "after", "find-owner", 1_100), 1_100);
    w.action({ ts: 1_200, url: "http://app:8080/login", action: "type", target: { role: "textbox", name: "Password" }, value: "hunter2", x: 10, y: 20, result: "pass" });
    w.action({ ts: 1_300, url: "http://app:8080/owners/find", action: "type", target: { role: "textbox", name: "Last name" }, value: "Max", result: "pass" });
    const all = records(file);
    expect(all.map((r) => r["kind"])).toEqual(["run", "frame", "action", "action"]);
    expect(all.every((r) => r["workspaceId"] === WS && r["caseId"] === CASE)).toBe(true);
    expect(all[2]).toMatchObject({ value: MASK, step: 1, frame: "frames/after/find-owner/1100.jpg", target: { role: "textbox", name: "Password" } });
    expect(all[3]).toMatchObject({ value: "Max", step: 2 });
    expect(readFileSync(file, "utf8")).not.toContain("hunter2");
  });

  it("caps frames per case and drops the oldest, files included, also across runner processes", () => {
    const { dir, file } = setup();
    const first = new WitnessJournalWriter(file, dir, ids("before"), 3);
    first.start({ width: 1280, height: 720 }, 1);
    const before = [10, 20].map((t) => frameFile(dir, "before", "find-owner", t));
    before.forEach((f, i) => first.frame(f, 10 * (i + 1)));
    const second = new WitnessJournalWriter(file, dir, ids("after"), 3);
    second.start({ width: 1280, height: 720 }, 30);
    const after = [40, 50, 60].map((t) => frameFile(dir, "after", "find-owner", t));
    after.forEach((f, i) => second.frame(f, 40 + 10 * i));
    expect(existsSync(path.join(dir, before[0]!))).toBe(false);
    expect(existsSync(path.join(dir, before[1]!))).toBe(false);
    expect(after.every((f) => existsSync(path.join(dir, f)))).toBe(true);
    const run = readWitnessRun(file, WS, CASE);
    expect(run.frames.map((f) => f.file)).toEqual(after);
    expect(run.frames[0]?.url).toBe(`/api/ws/${WS}/cases/${CASE}/frames/after/find-owner/40.jpg`);
  });

  it("reads only this workspace's records, and only the latest run of each journey (a rerun after a crash)", () => {
    const { dir, file } = setup();
    const crashed = new WitnessJournalWriter(file, dir, ids());
    crashed.start({ width: 1280, height: 720 }, 1);
    crashed.action({ ts: 2, url: "http://app:8080/", action: "goto", result: "pass" });
    const rerun = new WitnessJournalWriter(file, dir, ids());
    rerun.start({ width: 1280, height: 720 }, 3);
    rerun.action({ ts: 4, url: "http://app:8080/owners/find", action: "goto", result: "pass" });
    writeFileSync(file, `${readFileSync(file, "utf8")}${JSON.stringify({ kind: "action", workspaceId: "team-b", caseId: CASE, label: "after", journey: "find-owner", ts: 5, step: 9, url: "http://app:8080/secret", action: "goto", result: "pass" })}\nnot json\n`);
    const run = readWitnessRun(file, WS, CASE);
    expect(run.actions.map((a) => a.url)).toEqual(["http://app:8080/owners/find"]);
    expect(run.viewport).toEqual({ width: 1280, height: 720 });
    expect(parseWitnessLines(readFileSync(file, "utf8"), "team-b", CASE)).toHaveLength(1);
    expect(witnessRun([], WS, CASE)).toEqual({ frames: [], actions: [], viewport: { width: 1280, height: 720 } });
  });

  it("is empty when no browser check ran", () => {
    const { file } = setup();
    expect(readWitnessRun(file, WS, CASE).frames).toEqual([]);
  });
});
