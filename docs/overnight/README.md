# One night, unattended

[`2026-12-22.jsonl`](2026-12-22.jsonl) is the crew's own log from 22 December 19:04 to 23 December 09:26 (India time;
the log itself is in UTC): 14 hours 22 minutes on a laptop, 2,409 lines. The only edit is the home folder path, written
as `~`.

| What the log shows | Count |
|---|---|
| Longest gap between two entries | 5 min 55 s |
| Repeat alerts recognised and skipped (`case.deduped`) | 2,236 |
| Network failures it carried on after (`poll.failed`) | 3 |
| Cases queued and finished (the nightly bug hunt and two bug cases) | 3 |

It was mostly a quiet night: almost every line is the Watchman seeing an alert it already knows and leaving it alone.
The bug hunt proved two bugs, but both fix cases ended with "could not reproduce". That was our bug: the proof test did
not travel with the case. We fixed it in the morning and ran the hunt again, which led to pull requests 5 and 6.

[`morning-report-2026-12-22.md`](morning-report-2026-12-22.md) is the report for the whole log file of that night. The
file also covers the day before the unattended run and the morning after it, so it lists more cases than the three
above. We made it on 23 December with `nightcrawler report`, after fixing how the report counts cases.
