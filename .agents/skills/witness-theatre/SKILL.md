---
name: witness-theatre
description: How NightCrawler proves a web app works in a real Chromium (Witness) and shows the crew working live (Night Theatre) - internal Docker network, Playwright journeys, before/after screenshots, page.screencast video and frames, trace.zip, Omega's recorded and governed browser sessions, narration events with sources, the replay player, and keeping it lag-free for many viewers. Use when writing src/witness, src/theatre, witness/journeys, the Theatre UI page or the Verify stage's Witness gate.
---

# Witness and the Night Theatre

Design: `docs/architecture.md` §19. Verified Playwright and Omega browser facts: `docs/research.md` §7.1–7.2.

## Witness: gate 3 of Verify (web apps only)

Runs only when the repo has a `witness:` block; otherwise the gate is `skipped` ("not needed").

**Containers per run** (all with CPU/memory/PID limits, no secrets):
```bash
docker network create --internal nc-<ws>-<caseId>          # no route to the internet
docker run -d --name app-<caseId> --network nc-<ws>-<caseId> --network-alias app \
  --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges \
  -v "$WORKTREE/target:/app:ro" <jre-image> java -jar /app/<jar>
docker run --rm --network nc-<ws>-<caseId> --init --ipc=host mcr.microsoft.com/playwright:v1.65.1-noble node journeys-runner.js
```
Wait for `witness.app.ready` (HTTP 200 on `http://app:8080/`) with a timeout; a start failure = gate
`failed` with the app log as evidence.

**Journeys** live in `witness/journeys/<repo>/*.ts`, short and deterministic (find owner, add pet, add
visit). A journey passes when its assertions pass, no response is 5xx, and no new console errors appear.

**Recording** (Playwright **1.65.1** everywhere, the exact version Omega's browser package uses;
`fps` exists from 1.64; start `page.screencast` **before** `context.tracing`, or the screencast size can
be ignored):
```ts
const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
const page = await context.newPage();
await page.screencast.start({
  path: `${evidenceDir}/${label}.webm`,
  size: { width: 960, height: 540 }, quality: 60,
  onFrame: ({ data, timestamp }) => frameSink.write(caseId, label, timestamp, data), // throttle to <= 5 fps
});
await context.tracing.start({ screenshots: true, snapshots: true });
await runJourney(page);
await page.screencast.stop();
await context.tracing.stop({ path: `${evidenceDir}/${label}-trace.zip` });
```
**Omega browser** (for "Use of Omega" and safety): run journeys through
`createGovernedBrowserAgent` with `allowedOrigins: ["http://app:8080"]`, and record the session with
`createRecordingBrowserSessionProvider` + `createAgentBrowserJsonlStateStore` under
`state/browser/<ws>/`. **Decided in v3.1:** journeys use plain Playwright (`chromium.connect` to the
container, same major.minor version) plus our own JSONL step log. The Omega agent over `cdpEndpoint`
needs Chromium started with `--enable-automation` and extra switches, and recording over CDP is
unconfirmed (Q9), so it stays optional. The Playwright server has no authentication: never publish its
port outside the internal network.

**Before and after:** run the same journey on the base commit and on the fix branch; save
`before.png` / `after.png` at the decisive step. That pair goes into the PR body.

**Durability:** each journey run is a journaled activity, key `(ws, caseId, commit, journey)`. A rerun
after a crash is safe (disposable containers, same output paths). Evidence push to
`nightcrawler/evidence` is check-before-act by blob SHA, ≤ 5 MB per case; link images by commit SHA.

## Night Theatre: live view and player

**Narration events** (one JSONL line each, written next to normal log lines):
```ts
{ ts, ws, night, caseId, agent, stage, event: "narrate",
  what: "Tirion is changing OwnerController.java",
  why: "testShowOwner throws a NullPointerException (log line 212)",
  source: { type: "log", ref: "runs/petclinic-team/2026-12-21.jsonl#L212", excerpt: "java.lang.NullPointerException at …" } }
```
Every agent narrates at least: what it is about to do, why, and the source it is acting on (`pr`,
`sonar`, `log`, `file`, `doc`, `lesson`, `osv`). Never put a secret or a raw token in a narration line.

**Theatre page** (and a panel on the case page), three columns:
1. Narrated steps, newest first, each linking to its source.
2. What is happening now: Chromium frames (Witness), live diff (`git diff --stat` of the worktree every
   3 s, read-only, while Tirion runs), or test output.
3. Evidence so far: Sentinel verdict, Sonar result, Witness before/after, eval, receipt.

**Player:** replays a finished case from its JSONL events and saved frames: play, pause, 1×/2×/4×,
scrubber. Sync by `ts`. Fallback when frames were thinned: show the nearest frame, and offer the video.

## No lag with many viewers

- Frames are written to `evidence/<ws>/<caseId>/frames/<label>/<ts>.jpg` whether anyone watches or not.
- SSE sends `{ event: "frame", url, ts }` only (≤ 5 per second per case); the API serves frames as
  static files with cache headers. One SSE stream per tab, shared with the log stream.
- Host-wide `browserSlots` semaphore (default 2), leased fairly per workspace.
- After the case: thin frames to one per 2 s; keep video and trace; prune with the workspace's disk quota.

## Tests to write first
Chromium container network is `--internal` and an external `fetch` from a journey fails; a journey
rerun after a simulated crash writes the same evidence paths and pushes no duplicate evidence;
narration events validate against the Zod schema and always carry `source`; the SSE frame stream never
sends image bytes; `browserSlots` never exceeds its limit and serves workspaces by weight.
