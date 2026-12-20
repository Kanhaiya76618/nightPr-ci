import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { STOP_QUESTION, stopEverything } from "../src/stop.js";
import { StopButton } from "../src/ui/StopButton.js";

const g = globalThis as unknown as { sessionStorage?: { getItem: (k: string) => string | null } };

beforeEach(() => {
  g.sessionStorage = { getItem: (k) => (k === "nc-token" ? "tok" : null) };
});
afterEach(() => {
  delete g.sessionStorage;
});

describe("Stop everything", () => {
  it("asks first and does nothing when the answer is no", async () => {
    const confirm = vi.fn(() => false);
    const fetchImpl = vi.fn();
    expect(await stopEverything("petclinic-team", confirm, fetchImpl)).toBe("cancelled");
    expect(confirm).toHaveBeenCalledWith("Stop all work now?");
    expect(STOP_QUESTION).toBe("Stop all work now?");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("on yes, only posts the stop request for the workspace, with the token", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ ok: true, stopping: true }), { status: 202 }));
    expect(await stopEverything("petclinic-team", () => true, fetchImpl)).toBe("requested");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledWith("/api/ws/petclinic-team/stop", { method: "POST", headers: { authorization: "Bearer tok" } });
  });

  it("reports a refused request instead of claiming it stopped", async () => {
    const fetchImpl = vi.fn(async () => new Response("{}", { status: 404 }));
    expect(await stopEverything("petclinic-team", () => true, fetchImpl)).toBe("refused");
  });

  it("is a red button with an icon and a label", () => {
    const html = renderToStaticMarkup(createElement(StopButton, { ws: "petclinic-team" }));
    expect(html).toMatch(/^<button type="button" class="btn btn-danger"><span aria-hidden="true">■<\/span> Stop everything<\/button>/);
  });
});
