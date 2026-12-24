# Changelog

## 0.1.0 (not released yet)

The first release. NightCrawler watches your repos overnight, reproduces what broke, has Tirion write a fix, and
proves it with tests, a real browser and SonarQube before a person reviews it.

### What works

- **Seven stages for every case:** Trigger, Screen, Reproduce, Investigate, Change, Verify and Deliver.
- **Four ways a case starts:** red CI, an open SonarQube issue, a pull request, or the nightly bug hunt.
- **Survives `kill -9`:** a killed crew resumes where it stopped, without a second push, pull request or comment.
- **Safe by design:** no code path merges to `main`, approves a pull request, force-pushes or deletes a branch.
- **Web UI and morning report:** watch cases live, and see what was fixed and what needs a person.
- **Several teams at once:** each workspace keeps its own cases, queue and logs.

### Try it

With Node 22.18 or newer, and no keys or Docker:

```bash
npm ci
npm run plug-test
```

### Known limits

- Tried on one real repo so far, [spring-petclinic-night](https://github.com/Kanhaiya76618/spring-petclinic-night).
- Night Bisect works on the recorded case but doesn't run on live cases yet.
- Restarting a case that already has a pull request can fail at the push, because the crew never force-pushes.
- Live runs don't record model spend yet, and the budgets in `nightcrawler.yml` are not enforced.
- Not published on npm. Run it from a clone of the repo.
