import type { CrewEvent } from "./guide/guideState.js";
import type { LogLine } from "./log-model.js";
import { getToken } from "./token.js";
import type { LiveRecord, WitnessRunData } from "./witness/witness-model.js";

/** A Witness frame as a URL on the API (the bytes are fetched only when shown). */
export interface FrameRef {
  readonly ts: string;
  readonly url: string;
  readonly label: string;
  readonly journey: string;
}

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
  /** From the case's `case.meta` lines (absent until a worker leased the case). */
  readonly repo?: string;
  readonly kind?: string;
  /** The Detective's classification, when it settled the kind of a case opened as `unknown`. */
  readonly classifiedAs?: string;
  /** `owner/name` on GitHub. */
  readonly github?: string;
  readonly ref?: string;
  readonly sha?: string;
  readonly subject?: string;
  readonly pullRequest?: number;
  readonly ciRunId?: number;
  readonly ciRunUrl?: string;
  readonly attempt?: number;
  readonly maxAttempts?: number;
  readonly model?: string;
  /** Why the case waits for a person (e.g. it ran out of attempts, with its last error). */
  readonly needsYou?: string;
  /** How the case ended (recorded by Deliver), and why in the Courier's words. */
  readonly ending?: string;
  readonly endingWhy?: string;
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

/** A non-2xx answer; `status` tells a refused token (401/403) from other failures. */
export class ApiError extends Error {
  constructor(readonly path: string, readonly status: number) {
    super(`${path} answered ${status}`);
    this.name = "ApiError";
  }
}

export const isAuthError = (e: unknown): boolean => e instanceof ApiError && (e.status === 401 || e.status === 403);
export const isNotFound = (e: unknown): boolean => e instanceof ApiError && e.status === 404;

function headers(): Record<string, string> {
  const token = getToken();
  return token === "" ? {} : { authorization: `Bearer ${token}` };
}

async function get<T>(path: string): Promise<T> {
  const res = await fetch(path, { headers: headers() });
  if (!res.ok) {
    throw new ApiError(path, res.status);
  }
  return (await res.json()) as T;
}

export const api = {
  workspaces: () => get<{ workspaces: string[] }>("/api/workspaces").then((r) => r.workspaces),
  cases: (ws: string) => get<{ cases: CaseRow[] }>(`/api/ws/${encodeURIComponent(ws)}/cases`).then((r) => r.cases),
  case: (ws: string, id: string) => get<CaseDetail>(`/api/ws/${encodeURIComponent(ws)}/cases/${encodeURIComponent(id)}`),
  /** The case's saved failing test output (404 when the tests never failed). */
  output: async (ws: string, id: string): Promise<string> => {
    const path = `/api/ws/${encodeURIComponent(ws)}/cases/${encodeURIComponent(id)}/output`;
    const res = await fetch(path, { headers: headers() });
    if (!res.ok) {
      throw new ApiError(path, res.status);
    }
    return res.text();
  },
  /** Whether the crew's stop request is pending (`state/STOP`). */
  crew: () => get<{ stopping: boolean }>("/api/crew"),
  /** The case's saved Witness run (frames as URLs and actions), for replay. */
  witness: (ws: string, id: string) => get<WitnessRunData>(`/api/ws/${encodeURIComponent(ws)}/cases/${encodeURIComponent(id)}/witness`),
  /** The morning report's markdown for one night. */
  report: async (ws: string, night: string): Promise<string> => {
    const path = `/api/ws/${encodeURIComponent(ws)}/reports/${encodeURIComponent(night)}`;
    const res = await fetch(path, { headers: headers() });
    if (!res.ok) {
      throw new ApiError(path, res.status);
    }
    return res.text();
  },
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
interface SseMessage {
  readonly event: string;
  readonly id?: string;
  readonly data?: string;
}

/** Read an SSE response to its end, one message at a time. */
async function readSse(res: Response, onMessage: (m: SseMessage) => void): Promise<void> {
  const reader = res.body?.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const chunk = await reader?.read();
    if (chunk === undefined || chunk.done) {
      return;
    }
    buffer += decoder.decode(chunk.value, { stream: true });
    let end = buffer.indexOf("\n\n");
    while (end >= 0) {
      const lines = buffer.slice(0, end).split("\n");
      buffer = buffer.slice(end + 2);
      const field = (name: string): string | undefined => lines.find((l) => l.startsWith(`${name}: `))?.slice(name.length + 2);
      const id = field("id");
      const data = field("data");
      onMessage({ event: field("event") ?? "message", ...(id === undefined ? {} : { id }), ...(data === undefined ? {} : { data }) });
      end = buffer.indexOf("\n\n");
    }
  }
}

/** The case's live Witness stream: each frame (a URL), action and new run as it happens. Returns a stop function. */
export function streamWitness(ws: string, id: string, onRecord: (r: LiveRecord) => void): () => void {
  const controller = new AbortController();
  const kinds = new Set(["run", "frame", "drop", "action"]);
  const path = `/api/ws/${encodeURIComponent(ws)}/cases/${encodeURIComponent(id)}/witness/live`;
  void fetch(path, { headers: headers(), signal: controller.signal })
    .then((res) => readSse(res, (m) => {
      if (kinds.has(m.event) && m.data !== undefined) {
        onRecord({ ...(JSON.parse(m.data) as object), kind: m.event } as LiveRecord);
      }
    }))
    .catch(() => undefined);
  return () => controller.abort();
}

export function streamEvents(ws: string, onEvent: (e: Narration & LogLine) => void, onLost: () => void): () => void {
  const controller = new AbortController();
  let lastId = "0";
  const connect = async (): Promise<void> => {
    const res = await fetch(`/api/ws/${encodeURIComponent(ws)}/events`, {
      headers: { ...headers(), "last-event-id": lastId },
      signal: controller.signal,
    });
    await readSse(res, (m) => {
      if (m.id !== undefined) {
        lastId = m.id;
      }
      // Frame events are URLs for the Theatre; they aren't crew events for Glim.
      if (m.data !== undefined && m.event !== "reload" && m.event !== "frame") {
        onEvent(JSON.parse(m.data) as Narration & LogLine);
      }
    });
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
