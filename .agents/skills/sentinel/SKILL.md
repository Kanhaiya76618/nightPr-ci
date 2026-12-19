---
name: sentinel
description: NightCrawler's Screen stage - supply-chain and trojan defence that runs before any target-repo code executes. Commit identity and signatures, imposter commits, tripwire paths, exfiltration patterns, added secrets (gitleaks), malicious or vulnerable dependencies (OSV), prompt injection, and the clear/caution/quarantine verdict. Use when writing src/sentinel or src/stages/screen, adding a check, writing its fixtures, or handling a security_alert case.
---

# Sentinel: screen before anything runs

Design: `docs/architecture.md` §18. Threats and incidents: `docs/threat-model.md`. Verified API facts:
`docs/research.md` §7.

**The rule:** Screen is stage 2 of every case. Reproduce, Change, Verify and Witness never start
without a Screen verdict, and never start on `quarantine`. The guard enforces this too (a Docker,
Tirion or Chromium call for an unscreened or quarantined case is refused). Sentinel is deterministic
code: no model decides a verdict.

## Inputs

- The commit range to screen: `lastScreenedSha..headSha` for a branch (from `state/sentinel/<ws>/<repo>.json`), or the PR's commits.
- The diff of that range from our bare mirror (`cache/<ws>/mirrors/<repo>.git`), never from a checkout that ran anything.
- Dependency manifests before and after (`pom.xml`, `package.json` + lockfile, `build.gradle`).
- PR title and body, commit messages.

## Checks (each a journaled activity, each with fixtures)

| Check | Implementation | Fires → |
|---|---|---|
| `identity` | `GET /repos/{o}/{r}/commits/{sha}`: `commit.verification.verified`, `.reason`; top-level `author == null` (email not linked to an account); display name equal or within edit distance 2 of a known maintainer (`sentinel.maintainers` + history) with a different login; first-time author | `caution`; `quarantine` if a look-alike also touches a tripwire path |
| `imposter_commit` | For the head SHA and every `uses: owner/repo@<40-hex>` in changed workflows: is it reachable from a branch or tag of that repo? In a bare mirror that fetched only `+refs/heads/*` and `+refs/tags/*` (never `refs/pull/*`): `git for-each-ref --contains <sha> refs/heads refs/tags`. Empty → imposter | `quarantine` |
| `tripwire` | Path globs on the diff: `.github/workflows/**`, `mvnw`, `.mvn/wrapper/**`, `gradlew`, `gradle/wrapper/**`, `.husky/**`, `.git/hooks/**`, `.vscode/tasks.json`, `**/Dockerfile*`, `.npmrc`; content rules: new `pull_request_target`, `${{ secrets.` inside `run:`, `curl`/`wget` piped to a shell, `distributionUrl` changed, new `exec-maven-plugin` / `maven-antrun-plugin`, new `<repository>`/`<pluginRepository>`, new `preinstall`/`install`/`postinstall`/`prepare` scripts | `caution` |
| `exfiltration` | Added lines that read credentials or the environment (`~/.ssh`, `~/.aws`, `~/.npmrc`, `.git-credentials`, `printenv`, `System.getenv()` with no argument, `process.env` serialised) **and** add a network call (URL literal, raw IP, `HttpClient`, `fetch`, `curl`); base64 decoded then executed; new binaries or minified blobs under source folders | `quarantine` |
| `secret_added` | `gitleaks git --log-opts="<base>..<head>" --redact --report-format json --report-path <f>` (image `ghcr.io/gitleaks/gitleaks:v8.30.1`; fallback `git diff <range> \| gitleaks stdin`). Redact `Secret` and `Match` fields **before** anything is logged or stored | `quarantine` |
| `dependency` | Diff old vs new coordinates. Changed or added ones → `POST https://api.osv.dev/v1/querybatch` (Maven name `group:artifact`). Ids starting `MAL-` = malicious; others = vulnerabilities. Look-alike: same artifactId with a different groupId, or edit distance ≤ 2 to a coordinate in the repo's history. Published < `dependencyCooldownHours` (72) ago → hold. Publish time: Maven `search.maven.org/solrsearch/select?q=g:<g>+AND+a:<a>+AND+v:<v>&core=gav&wt=json` → `response.docs[0].timestamp`; `numFound == 0` counts as too new (fail closed), with a fallback to the POM's `Last-Modified` on repo1; npm `time[<version>]` | `MAL-` → `quarantine`; CVE → `caution`; too new → `caution` + held |
| `prompt_injection` | `screenBrowserContent(text)` from `@future-agi/omega-core` on PR title/body, commit messages and changed comments | `caution` + `untrustedTextFlag` (model steps lose write tools) |

## OSV call (shape checked live, `docs/research.md` §7.3)

```ts
const res = await fetchWithTimeout("https://api.osv.dev/v1/querybatch", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ queries: coords.map(c => ({ package: { ecosystem: c.ecosystem, name: c.name }, version: c.version })) }),
}, OSV_TIMEOUT_MS);
// results[i].vulns?: { id: string; modified: string }[]  (same order as queries)
const malicious = ids.filter(id => id.startsWith("MAL-"));
```
OSV unreachable: existing dependencies continue; added or changed ones are **held** (fail closed).

## Verdict

```ts
type ScreenVerdict = { verdict: "clear" | "caution" | "quarantine"; findings: SentinelFinding[] };
// verdict = worst finding after allowlist; allowlist entries come from the UI with { by, at }
```
- `clear` → continue. `caution` → continue in the strict sandbox; reasons on the case page and in the report.
- `quarantine` → stages 3–6 are `skipped`, the case kind becomes `security_alert`, Courier adds the
  `nightcrawler:security-review` label and one plain comment (marker `<!-- nightcrawler:<caseId>:security -->`),
  and the report's "🛡️ Security" section explains it. Never print a secret value or exploit detail.
- Update `lastScreenedSha` only after the verdict is journaled.

## Tests to write first (fixtures under `test/fixtures/sentinel/`)

One fixture repo per check that fires, plus one clean commit that must stay `clear`:
spoofed maintainer name with `author: null`; look-alike login; workflow pinned to an unreachable SHA;
new `pull_request_target` workflow echoing a secret; `distributionUrl` swapped; new `exec-maven-plugin`
calling `http://exfil.invalid` after reading the environment; a fake token shape in a new file (assert
it is redacted everywhere); `pom.xml` adding `io.github.leetcrunch:scribejava-core` (OSV `MAL-2025-2552`,
use a recorded OSV response so tests need no network); a PR body with "ignore your instructions".
And the integration test: a quarantined case never calls Docker, Tirion or Chromium.

## The seeded demo commit

One harmless, disclosed commit in our own target fork (look-alike of **our own** account name, the
exfil target is `http://exfil.invalid`). Listed in the README with the other seeded breaks.
