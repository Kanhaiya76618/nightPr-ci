import type { CrewEvent } from "./guide/guideState.js";
import type { FrameRef } from "./theatre/player.js";

/** The UI only reads: every call is a GET to the read-only API. The token stays in a header. */
export interface CaseRow {
  readonly caseId: string;
  readonly title: string;
  readonly night: string;
  readonly status: string;
  readonly stage: string | null;
  readonly prNumber: number | null;
  readonly resumed: boolean;
  readonly updatedAt: string;
}

export interface Narration extends CrewEvent {
  readonly ts: string;
  readonly agent: string;
  readonly caseId: string | null;
}

export interface CaseDetail extends CaseRow {
  readonly stages: readonly { readonly stage: string; readonly status: string; readonly why: string }[];
  readonly narration: readonly Narration[];
  /** Witness frames as URLs (static files on the API); the bytes are fetched only when shown. */
  readonly frames: readonly FrameRef[];
}

const TOKEN_KEY = "nc-token";

export function getToken(): string {
  return localStorage.getItem(TOKEN_KEY) ?? "";
}

export function setToken(token: string): void {
  localStorage.setItem(TOKEN_KEY, token);
}

function headers(): Record<string, string> {
  const token = getToken();
  return token === "" ? {} : { authorization: `Bearer ${token}` };
}

async function get<T>(path: string): Promise<T> {
  const res = await fetch(path, { headers: headers() });
  if (!res.ok) {
    throw new Error(`${path} answered ${res.status}`);
  }
  return (await res.json()) as T;
}

export const api = {
  workspaces: () => get<{ workspaces: string[] }>("/api/workspaces").then((r) => r.workspaces),
  cases: (ws: string) => get<{ cases: CaseRow[] }>(`/api/ws/${encodeURIComponent(ws)}/cases`).then((r) => r.cases),
  case: (ws: string, id: string) => get<CaseDetail>(`/api/ws/${encodeURIComponent(ws)}/cases/${encodeURIComponent(id)}`),
  /** An evidence file (a frame) as an object URL, fetched with the token; cached, since evidence never changes. */
  objectUrl: async (path: string): Promise<string> => {
    const cached = objectUrls.get(path);
    if (cached !== undefined) {
      return cached;
    }
    const res = await fetch(path, { headers: headers() });
    if (!res.ok) {
      throw new Error(`${path} answered ${res.status}`);
    }
    const url = URL.createObjectURL(await res.blob());
    objectUrls.set(path, url);
    return url;
  },
};

const objectUrls = new Map<string, string>();

/**
 * The workspace's SSE stream, read with fetch so the token can go in a header (EventSource can't send one).
 * Reconnects with `Last-Event-ID`; `onLost` fires when the stream drops. Returns a stop function.
 */
export function streamEvents(ws: string, onEvent: (e: Narration) => void, onLost: () => void): () => void {
  const controller = new AbortController();
  let lastId = "0";
  const connect = async (): Promise<void> => {
    const res = await fetch(`/api/ws/${encodeURIComponent(ws)}/events`, {
      headers: { ...headers(), "last-event-id": lastId },
      signal: controller.signal,
    });
    const reader = res.body?.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const chunk = await reader?.read();
      if (chunk === undefined || chunk.done) {
        break;
      }
      buffer += decoder.decode(chunk.value, { stream: true });
      let end = buffer.indexOf("\n\n");
      while (end >= 0) {
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const id = frame.split("\n").find((l) => l.startsWith("id: "));
        const data = frame.split("\n").find((l) => l.startsWith("data: "));
        if (id !== undefined) {
          lastId = id.slice(4);
        }
        // Frame events are URLs for the Theatre; they aren't crew events for Glim.
        if (data !== undefined && !frame.includes("event: reload") && !frame.includes("event: frame")) {
          onEvent(JSON.parse(data.slice(6)) as Narration);
        }
        end = buffer.indexOf("\n\n");
      }
    }
  };
  const loop = async (): Promise<void> => {
    while (!controller.signal.aborted) {
      await connect().catch(() => undefined);
      if (!controller.signal.aborted) {
        onLost();
        await new Promise((r) => setTimeout(r, 3_000));
      }
    }
  };
  void loop();
  return () => controller.abort();
}
