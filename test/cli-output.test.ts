import { afterEach, describe, expect, it, vi } from "vitest";
import { errorText, say, sleep, warn } from "../src/cli/output.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("cli output", () => {
  it("writes one line to stdout and stderr", () => {
    const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    say("hello");
    warn("careful");
    expect(out).toHaveBeenCalledWith("hello\n");
    expect(err).toHaveBeenCalledWith("careful\n");
  });

  it("sleeps for at least the given time", async () => {
    const start = Date.now();
    await sleep(20);
    expect(Date.now() - start).toBeGreaterThanOrEqual(15);
  });

  it("turns errors and other values into text", () => {
    expect(errorText(new Error("boom"))).toBe("boom");
    expect(errorText(42)).toBe("42");
  });
});
