import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Paths, packageRoot } from "../src/paths.js";
import { waitFor } from "./helpers.js";

const CONFIG = path.join(packageRoot(), "nightcrawler.yml");
const savedArgv = process.argv;
let out: string[];
let err: string[];
let root: string;

beforeEach(() => {
  out = [];
  err = [];
  root = mkdtempSync(path.join(tmpdir(), "nc-cli-"));
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => out.push(String(chunk)) > 0);
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => err.push(String(chunk)) > 0);
});

afterEach(() => {
  process.argv = savedArgv;
  process.exitCode = undefined;
  vi.restoreAllMocks();
});

/** Import the CLI with these arguments (it runs `main` on import) and wait for its exit code. */
async function cli(...args: string[]): Promise<number> {
  process.argv = [process.execPath, "nightcrawler", ...args];
  process.exitCode = undefined;
  vi.resetModules();
  await import("../src/index.js");
  await waitFor(() => process.exitCode !== undefined);
  return Number(process.exitCode);
}

describe("nightcrawler CLI", () => {
  it("prints usage for no command or --help, and exits 2 for an unknown one", async () => {
    expect(await cli()).toBe(0);
    expect(out.join("")).toMatch(/^Usage: nightcrawler/);
    expect(await cli("--help")).toBe(0);
    expect(await cli("dance")).toBe(2);
  });

  it("stop writes state/STOP", async () => {
    expect(await cli("stop", "--root", root)).toBe(0);
    expect(existsSync(new Paths(root).stopFile)).toBe(true);
  });

  it("run-now writes a control request for a repo with a recorded case", async () => {
    expect(await cli("run-now", "petclinic-team", "petclinic-night", "--root", root, "--config", CONFIG)).toBe(0);
    expect(readdirSync(new Paths(root).controlDir("petclinic-team"))).toHaveLength(1);
  });

  it("run-now refuses missing arguments, unknown repos and repos without a recording", async () => {
    expect(await cli("run-now", "petclinic-team", "--root", root, "--config", CONFIG)).toBe(1);
    expect(await cli("run-now", "petclinic-team", "nope", "--root", root, "--config", CONFIG)).toBe(1);
    expect(await cli("run-now", "crew-self", "nightpr-ci", "--root", root, "--config", CONFIG)).toBe(1);
    expect(err.join("")).toMatch(/usage: nightcrawler run-now[\s\S]*no repo nope[\s\S]*replays\/crew-self\/nightpr-ci/);
  });

  it("report writes the morning report, and refuses an unknown workspace", async () => {
    expect(await cli("report", "petclinic-team", "2026-12-19", "--root", root, "--config", CONFIG)).toBe(0);
    expect(out.join("")).toMatch(/Nothing needed doing tonight\.[\s\S]*written: .*reports\/petclinic-team\/2026-12-19\.md/);
    expect(await cli("report", "nope", "--root", root, "--config", CONFIG)).toBe(1);
  });

  it("plug-test without --replay explains that the live test needs GitHub", async () => {
    expect(await cli("plug-test")).toBe(1);
    expect(err.join("")).toMatch(/run: nightcrawler plug-test --replay/);
  });

  it("runs the scheduler and worker children until state/STOP", async () => {
    const paths = new Paths(root);
    mkdirSync(paths.state, { recursive: true });
    writeFileSync(paths.stopFile, "stop\n");
    expect(await cli("child", "scheduler", "--root", root, "--config", CONFIG)).toBe(0);
    expect(await cli("child", "worker", "--worker-id", "h-w1", "--root", root, "--config", CONFIG)).toBe(0);
  });

  it("refuses unknown child roles and bad numbers", async () => {
    expect(await cli("child", "painter", "--root", root, "--config", CONFIG)).toBe(1);
    expect(await cli("child", "api", "--api-port", "many", "--root", root, "--config", CONFIG)).toBe(1);
    expect(err.join("")).toMatch(/unknown child role painter[\s\S]*--api-port must be a whole number/);
  });
});
