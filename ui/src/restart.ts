import { isEndedWithoutFix } from "./stage-cell.js";
import { getToken } from "./token.js";

const title = (s: string): string => `${s.charAt(0).toUpperCase()}${s.slice(1)}`;

/** A case that is not queued or running can restart: failed, waiting in Needs you, or finished (with or without a fix). */
export const canRestart = (status: string): boolean => status === "failed" || status === "needs_person" || status === "done" || isEndedWithoutFix(status);

export const restartQuestion = (stage: string): string => `Restart this case from ${title(stage)}?`;

export type RestartResult = { readonly status: "cancelled" | "requested" } | { readonly status: "refused"; readonly message: string };

/**
 * "Restart from stage": ask first, then write only the restart-from control request. The body names the stage; the
 * workspace and case are in the path, and the token says who may ask.
 */
export async function restartFrom(
  ws: string,
  caseId: string,
  stage: string,
  confirm: (question: string) => boolean,
  fetchImpl: typeof fetch = fetch,
): Promise<RestartResult> {
  if (!confirm(restartQuestion(stage))) {
    return { status: "cancelled" };
  }
  const token = getToken();
  const res = await fetchImpl(`/api/ws/${encodeURIComponent(ws)}/cases/${encodeURIComponent(caseId)}/restart`, {
    method: "POST",
    headers: { ...(token === "" ? {} : { authorization: `Bearer ${token}` }), "content-type": "application/json" },
    body: JSON.stringify({ stage }),
  });
  if (res.ok) {
    return { status: "requested" };
  }
  const body = (await res.json().catch(() => ({}))) as { error?: unknown };
  return { status: "refused", message: typeof body.error === "string" ? body.error : `the API answered ${res.status}` };
}
