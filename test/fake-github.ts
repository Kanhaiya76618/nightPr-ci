/**
 * A recorded, stateful stand-in for the GitHub REST API (one repo), used as `fetch` by the live client tests.
 * Every request is recorded; state changes happen when the request is received, so a test can drop the
 * response (a crash between "GitHub said yes" and the journal write).
 */
export interface RecordedRequest {
  readonly method: string;
  readonly path: string;
  readonly body: unknown;
  readonly headers: Record<string, string>;
}

interface Pull {
  number: number;
  node_id: string;
  head: { ref: string; sha: string };
  base: { ref: string };
  draft: boolean;
  merged: boolean;
  body?: string;
}

export interface FakeFailure {
  readonly method: string;
  readonly pathStartsWith: string;
  readonly status: number;
  readonly times: number;
  readonly headers?: Record<string, string>;
  readonly message?: string;
  /** Apply the change, then answer with the failure (a 502 after the write landed). */
  readonly afterApply?: boolean;
}

/** A GitHub Actions run with its jobs (newest first in `workflowRuns`, as GitHub lists them). */
export interface FakeRun {
  readonly id: number;
  readonly workflow_id: number;
  readonly head_branch: string;
  readonly head_sha: string;
  readonly status: string;
  readonly conclusion: string | null;
  readonly jobs: readonly { readonly id: number; readonly name: string; readonly conclusion: string | null; readonly html_url?: string }[];
}

const refusedToken = (): Response => Response.json({ message: "Resource not accessible by personal access token" }, { status: 403 });

export class FakeGithub {
  readonly requests: RecordedRequest[] = [];
  readonly refs = new Map<string, string>();
  readonly pulls: Pull[] = [];
  readonly comments = new Map<number, string[]>();
  readonly labels = new Map<number, string[]>();
  readonly issues: { number: number; title: string; body: string }[] = [];
  readonly reviews = new Map<number, { commit_id: string; body: string; event: string; comments: { path: string; line: number; body: string }[] }[]>();
  readonly ancestors = new Set<string>();
  readonly workflowRuns: FakeRun[] = [];
  /** Commit statuses per SHA. */
  readonly statuses = new Map<string, { context: string; state: string }[]>();
  /** Read permissions the token lacks: those reads answer 403. */
  readonly denied = new Set<"contents" | "actions" | "statuses" | "pulls">();
  failures: FakeFailure[] = [];
  defaultBranch = "main";
  admin = false;
  /** A fine-grained token's own "Administration" permission (what `actions/permissions` needs). */
  tokenAdministration = false;
  scopes: string | undefined = undefined;

  constructor(readonly repo = "o/r") {}

  /** Write requests (anything but GET). */
  writes(): RecordedRequest[] {
    return this.requests.filter((r) => r.method !== "GET");
  }

  readonly fetch = (async (input: string | URL, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input));
    const method = (init.method ?? "GET").toUpperCase();
    const headers = (init.headers ?? {}) as Record<string, string>;
    const body = typeof init.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
    const path = `${url.pathname}${url.search}`;
    this.requests.push({ method, path, body, headers });
    const failure = this.failures.find((f) => f.method === method && path.startsWith(f.pathStartsWith) && f.times > 0);
    if (failure !== undefined) {
      this.failures = this.failures.map((f) => (f === failure ? { ...f, times: f.times - 1 } : f));
      if (failure.afterApply === true) {
        this.route(method, url, body);
      }
      return Response.json({ message: failure.message ?? "fail" }, { status: failure.status, headers: failure.headers ?? {} });
    }
    return this.route(method, url, body);
  }) as unknown as typeof fetch;

  private route(method: string, url: URL, body: unknown): Response {
    const prefix = `/repos/${this.repo}`;
    const p = decodeURIComponent(url.pathname);
    const b = (body ?? {}) as Record<string, unknown>;
    if (p === "/graphql") {
      const id = String((b["variables"] as Record<string, unknown> | undefined)?.["id"] ?? "");
      const pull = this.pulls.find((x) => x.node_id === id);
      if (pull !== undefined) {
        pull.draft = false;
      }
      return Response.json({ data: { markPullRequestReadyForReview: { pullRequest: { isDraft: false } } } });
    }
    if (!p.startsWith(prefix)) {
      return Response.json({ message: "Not Found" }, { status: 404 });
    }
    const rest = p.slice(prefix.length);
    const handled = this.repoRoute(method, rest, url.searchParams, b);
    return handled ?? Response.json({ message: "Not Found" }, { status: 404 });
  }

  private repoRoute(method: string, rest: string, q: URLSearchParams, b: Record<string, unknown>): Response | undefined {
    if (rest === "" && method === "GET") {
      const h: Record<string, string> = this.scopes === undefined ? {} : { "x-oauth-scopes": this.scopes };
      return Response.json({ full_name: this.repo, default_branch: this.defaultBranch, permissions: { admin: this.admin, push: true, pull: true } }, { headers: h });
    }
    if (rest === "/actions/permissions" && method === "GET") {
      return this.tokenAdministration
        ? Response.json({ enabled: true })
        : refusedToken();
    }
    const ci = method === "GET" ? this.ciRoute(rest, q) : undefined;
    if (ci !== undefined) {
      return ci;
    }
    if (rest.startsWith("/git/ref/heads/") && method === "GET") {
      const sha = this.refs.get(rest.slice("/git/ref/heads/".length));
      return sha === undefined ? undefined : Response.json({ object: { sha } }, { headers: { etag: `"ref-${sha}"` } });
    }
    if (rest === "/git/refs" && method === "POST") {
      this.refs.set(String(b["ref"]).slice("refs/heads/".length), String(b["sha"]));
      return Response.json({ ref: b["ref"] }, { status: 201 });
    }
    if (rest.startsWith("/git/refs/heads/") && method === "PATCH") {
      if (b["force"] !== false) {
        return Response.json({ message: "force not allowed in fake" }, { status: 422 });
      }
      this.refs.set(rest.slice("/git/refs/heads/".length), String(b["sha"]));
      return Response.json({ ok: true });
    }
    return this.pullRoute(method, rest, q, b) ?? this.issueRoute(method, rest, b) ?? this.compareRoute(method, rest);
  }

  private ciRoute(rest: string, q: URLSearchParams): Response | undefined {
    if (rest === "/pulls" && this.denied.has("pulls")) {
      return refusedToken();
    }
    if (rest.startsWith("/branches/")) {
      const name = rest.slice("/branches/".length);
      const sha = this.refs.get(name);
      if (this.denied.has("contents")) {
        return refusedToken();
      }
      return sha === undefined ? Response.json({ message: "Branch not found" }, { status: 404 }) : Response.json({ name, commit: { sha } });
    }
    if (rest.startsWith("/actions/runs")) {
      if (this.denied.has("actions")) {
        return refusedToken();
      }
      if (rest === "/actions/runs") {
        const runs = this.workflowRuns.filter((r) => r.head_branch === q.get("branch")).slice(0, Number(q.get("per_page") ?? 30));
        return Response.json({ total_count: runs.length, workflow_runs: runs.map(({ jobs: _jobs, ...r }) => r) });
      }
      const run = this.workflowRuns.find((r) => rest === `/actions/runs/${r.id}/jobs`);
      return run === undefined ? undefined : Response.json({ total_count: run.jobs.length, jobs: run.jobs });
    }
    if (rest.startsWith("/commits/") && rest.endsWith("/status")) {
      const ref = rest.slice("/commits/".length, -"/status".length);
      return this.denied.has("statuses") ? refusedToken() : Response.json({ state: "pending", statuses: this.statuses.get(this.refs.get(ref) ?? ref) ?? [] });
    }
    return undefined;
  }

  private pullRoute(method: string, rest: string, q: URLSearchParams, b: Record<string, unknown>): Response | undefined {
    if (rest === "/pulls" && method === "GET") {
      const head = q.get("head")?.split(":").at(-1);
      return Response.json(this.pulls.filter((x) => !x.merged && (head === undefined || x.head.ref === head)));
    }
    if (rest === "/pulls" && method === "POST") {
      const number = this.pulls.length + 1;
      const pull: Pull = { number, node_id: `PR_${number}`, head: { ref: String(b["head"]), sha: this.refs.get(String(b["head"])) ?? "" },
        base: { ref: String(b["base"]) }, draft: b["draft"] === true, merged: false, body: String(b["body"] ?? "") };
      this.pulls.push(pull);
      return Response.json(pull, { status: 201 });
    }
    const m = /^\/pulls\/(\d+)(\/\w+)?$/.exec(rest);
    const pull = m === null ? undefined : this.pulls.find((x) => x.number === Number(m[1]));
    if (m === null || pull === undefined) {
      return undefined;
    }
    if (m[2] === undefined && method === "GET") {
      return Response.json(pull);
    }
    if (m[2] === undefined && method === "PATCH") {
      pull.body = String(b["body"]);
      return Response.json(pull);
    }
    if (m[2] === "/merge" && method === "PUT") {
      if (pull.draft) {
        return Response.json({ message: "Pull Request is still a draft" }, { status: 405 });
      }
      pull.merged = true;
      this.ancestors.add(`${String(b["sha"])}->${pull.base.ref}`);
      return Response.json({ merged: true });
    }
    if (m[2] === "/reviews") {
      const list = this.reviews.get(pull.number) ?? [];
      if (method === "POST") {
        const comments = (b["comments"] as { path: string; line: number; body: string }[] | undefined) ?? [];
        this.reviews.set(pull.number, [...list, { commit_id: String(b["commit_id"]), body: String(b["body"]), event: String(b["event"]), comments }]);
        return Response.json({ id: list.length + 1 });
      }
      return Response.json(list.map(({ comments: _c, ...r }) => r));
    }
    if (m[2] === "/comments" && method === "GET") {
      return Response.json((this.reviews.get(pull.number) ?? []).flatMap((r) => r.comments));
    }
    return undefined;
  }

  private issueRoute(method: string, rest: string, b: Record<string, unknown>): Response | undefined {
    if (rest.startsWith("/issues") && rest.split("?")[0] === "/issues") {
      if (method === "POST") {
        const number = 1000 + this.issues.length + 1;
        this.issues.push({ number, title: String(b["title"]), body: String(b["body"]) });
        return Response.json({ number }, { status: 201 });
      }
      return Response.json(this.issues);
    }
    const m = /^\/issues\/(\d+)\/(comments|labels)$/.exec(rest);
    if (m === null) {
      return undefined;
    }
    const n = Number(m[1]);
    if (m[2] === "comments") {
      const list = this.comments.get(n) ?? [];
      if (method === "POST") {
        this.comments.set(n, [...list, String(b["body"])]);
        return Response.json({ id: list.length + 1 }, { status: 201 });
      }
      return Response.json(list.map((body) => ({ body })));
    }
    const list = this.labels.get(n) ?? [];
    if (method === "POST") {
      this.labels.set(n, [...list, ...((b["labels"] as string[] | undefined) ?? [])]);
      return Response.json([]);
    }
    return Response.json(list.map((name) => ({ name })));
  }

  private compareRoute(method: string, rest: string): Response | undefined {
    const m = /^\/compare\/([^.]+)\.\.\.(.+)$/.exec(rest);
    if (m === null || method !== "GET") {
      return undefined;
    }
    return Response.json({ status: this.ancestors.has(`${m[1]}->${m[2]}`) ? "ahead" : "diverged" });
  }
}
