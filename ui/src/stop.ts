import { getToken } from "./token.js";

/** The question asked before anything is sent. */
export const STOP_QUESTION = "Stop all work now?";

export type StopResult = "cancelled" | "requested" | "refused";

/**
 * "Stop everything": ask first, then write only the existing stop control request (the API turns it into
 * `state/STOP`, as `nightcrawler stop` does). Workers finish their current step and exit.
 */
export async function stopEverything(
  ws: string,
  confirm: (question: string) => boolean,
  fetchImpl: typeof fetch = fetch,
): Promise<StopResult> {
  if (!confirm(STOP_QUESTION)) {
    return "cancelled";
  }
  const token = getToken();
  const res = await fetchImpl(`/api/ws/${encodeURIComponent(ws)}/stop`, {
    method: "POST",
    headers: token === "" ? {} : { authorization: `Bearer ${token}` },
  });
  return res.ok ? "requested" : "refused";
}
