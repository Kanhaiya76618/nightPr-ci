import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { markRequest, pendingRequests, writeRunNow } from "../src/control/requests.js";
import { Paths } from "../src/paths.js";

function freshPaths(): Paths {
  return new Paths(mkdtempSync(path.join(tmpdir(), "nc-control-")));
}

describe("control requests", () => {
  it("has no pending requests before anything is written", () => {
    expect(pendingRequests(freshPaths(), "team-a")).toEqual([]);
  });

  it("writes a run-now request and reads it back, oldest first", () => {
    const paths = freshPaths();
    const first = writeRunNow(paths, "team-a", "repo-1", new Date(1_000));
    writeRunNow(paths, "team-a", "repo-2", new Date(2_000));
    expect(existsSync(`${first}.tmp`)).toBe(false);
    const pending = pendingRequests(paths, "team-a");
    expect(pending.map((p) => (p.request?.type === "run-now" ? p.request.repo : undefined))).toEqual(["repo-1", "repo-2"]);
    expect(pending[0]?.request).toMatchObject({ type: "run-now", workspaceId: "team-a", requestedAt: new Date(1_000).toISOString() });
  });

  it("refuses ids that are not safe path segments", () => {
    expect(() => writeRunNow(freshPaths(), "../evil", "repo")).toThrow();
    expect(() => writeRunNow(freshPaths(), "team-a", "Repo/x")).toThrow();
  });

  it("marks handled requests so they are not read again", () => {
    const paths = freshPaths();
    const file = writeRunNow(paths, "team-a", "repo");
    markRequest(file, "done");
    expect(pendingRequests(paths, "team-a")).toEqual([]);
    expect(readdirSync(paths.controlDir("team-a"))).toEqual([`${path.basename(file)}.done`]);
  });

  it("returns an error for broken files and for requests naming another workspace", () => {
    const paths = freshPaths();
    const dir = paths.controlDir("team-a");
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "1-broken.json"), "{not json");
    writeFileSync(
      path.join(dir, "2-other.json"),
      JSON.stringify({ type: "run-now", workspaceId: "team-b", repo: "repo", requestedAt: "x" }),
    );
    writeFileSync(path.join(dir, "3-ignored.txt"), "not a request");
    const pending = pendingRequests(paths, "team-a");
    expect(pending).toHaveLength(2);
    expect(pending.every((p) => p.request === undefined)).toBe(true);
    expect(pending[1]?.error).toBe("request names another workspace");
  });
});
