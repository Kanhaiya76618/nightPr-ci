import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { canRestart, restartFrom, restartQuestion } from "../src/restart.js";

const g = globalThis as unknown as { sessionStorage?: { getItem: (k: string) => string | null } };

beforeEach(() => {
  g.sessionStorage = { getItem: (k) => (k === "nc-token" ? "tok" : null) };
});
afterEach(() => {
  delete g.sessionStorage;
});

describe("Restart from stage", () => {
  it("is offered for a failed, Needs-you or finished case, never a queued or running one", () => {
    expect(["failed", "needs_person", "done", "running", "pending"].map(canRestart)).toEqual([true, true, true, false, false]);
  });

  it("asks first and sends nothing on no", async () => {
    const confirm = vi.fn(() => false);
    const fetchImpl = vi.fn();
    expect(await restartFrom("ws", "0420a10596f5", "reproduce", confirm, fetchImpl)).toEqual({ status: "cancelled" });
    expect(confirm).toHaveBeenCalledWith("Restart this case from Reproduce?");
    expect(restartQuestion("verify")).toBe("Restart this case from Verify?");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("on yes posts only the stage (the workspace is in the path and the token), and reports a refusal in its words", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ ok: true, requested: true }), { status: 202 }));
    expect(await restartFrom("ws", "0420a10596f5", "reproduce", () => true, fetchImpl)).toEqual({ status: "requested" });
    expect(fetchImpl).toHaveBeenCalledWith("/api/ws/ws/cases/0420a10596f5/restart", {
      method: "POST", headers: { authorization: "Bearer tok", "content-type": "application/json" }, body: JSON.stringify({ stage: "reproduce" }),
    });
    const refused = vi.fn(async () => new Response(JSON.stringify({ error: "case x is running" }), { status: 409 }));
    expect(await restartFrom("ws", "0420a10596f5", "reproduce", () => true, refused)).toEqual({ status: "refused", message: "case x is running" });
  });
});
