---
name: morning-report
description: How NightCrawler writes the morning report (Discord/Slack, markdown, UI) - order, tone, honesty rules, links and the fields it needs. Use when writing src/report, the Courier's wording prompt, the report UI page, or the demo's opening scene.
---

# The morning report

One report per workspace per night, delivered at the end of the night to the Discord/Slack webhook,
`reports/<ws>/<date>.md` and the UI. It competes for the "Best Morning Report" bonus: clear, useful,
**honest about what went wrong**, and fun to read.

## Order (always)

1. **Header**: night, workspace, hours run, cases, spend vs budget, crashes and resumes.
2. **❌ What went wrong**, first, never hidden: refused fixes, failed evals, infra errors, timeouts,
   dead-lettered cases, budget stops.
3. **🛡️ Security** (only when Sentinel quarantined or cautioned something): what was held back and
   why, in plain words, and "nothing from it ran". Never a secret value, never exploit detail.
4. **⚠️ Needs you**: major upgrades with plans, flaky tests with history, PRs waiting for review.
5. **✅ Fixed**: each with the gates it passed (tests ×3, Witness, the Sonar check, SonarQube gate, eval),
   the culprit commit if bisected, and the PR link.
6. **🐞 Bugs found**: confirmed bugs (each proved by a test that failed before the fix) with PR or
   review links and "learned from" PRs; then a count of "suspected, not proven" behind a link.
7. **❓ Questions for you**: what agents weren't sure about, with the default they took.
8. **📈 Health**: weather icons for the last nights.
9. **🔁 Durability**: every kill and resume with times, and `duplicates: 0`.

## Rules

- Every claim links to its evidence: PR, proof receipt, Sonar gate, log line, trace.
- Numbers come from the database, never from a model. The model (Courier) only words the sentences
  around facts it is given, with `tools: []`.
- Short: fits on a phone screen without scrolling more than twice. Details are behind links.
- Plain words. No "successfully", no hype. Say "refused" and "parked" when that is what happened.
- If nothing happened, say so in one line. That is a good night.
- Times in the workspace's time zone (default IST).

## Format (Discord markdown)

```
🌙 NightCrawler: night of Dec 21 → 06:30 IST · petclinic-team
Ran 7h 12m unattended · 14 cases · $3.40 of $8.00 · 1 crash, resumed

❌ What went wrong
  • Fix for 7c1e failed eval twice (weakened an assertion): refused, parked → case link
⚠️ Needs you
  • Spring Boot 2.7 → 3.x is a major upgrade: plan in issue #35
🛡️ Security
  • Held back commit 9e1f0aa: look-alike author, unsigned, adds a plugin that calls out. Nothing ran.
✅ Fixed (tests ×3 · Witness · Sonar check ✓ · Sonar gate ✓ · eval ✓ · receipt)
  • Compile error from a1b2c3d (bisect: 6 probes) → PR #31
🐞 Bugs found (proved by a failing test)
  • Owner page 500s with no pets → PR #36 (learned from PR #41)
📈 ☀️ ⛅ ☀️
🔁 03:12 killed · 03:13 resumed at Verify (6/7), skipped 5 stages, 0 duplicates
```

## Extras if there is time

- A 30-second voice note of the report (macOS `say -o report.aiff` then convert, or a TTS API),
  attached to the Discord message.
- A "shift handover" line from the crew ("Watchman out. Coffee's on you.") — one line, at the end.

## Delivery is a side effect

Sending the webhook is a journaled activity keyed by `(ws, night, "report")` with check-before-act on a
stored message id, so a crash during delivery never posts the report twice.
