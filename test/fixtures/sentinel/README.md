# Sentinel fixtures

One file per check that fires, plus `clean.json`, which must stay `clear`. Each file holds a Screen input
(`input`, the shape of `ScreenInputSchema`) and the recorded outside answers (`recorded`: reachable SHAs,
redacted gitleaks results, OSV ids and publish times), so the tests need no network, git mirror or gitleaks.

The fake token in `secret-added.json` is a made-up shape, not a real credential. `malicious-dep.json` uses
the Maven coordinate OSV lists as `MAL-2025-2552` (`docs/research.md` §7.3).
