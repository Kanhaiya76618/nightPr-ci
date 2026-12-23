# 🌙 NightCrawler: night of 2026-12-22 · petclinic-team
9 case(s) · model spend not recorded · 7 resume(s)

## ⚠️ Needs you
- Sonar java:S4684 in src/main/java/org/springframework/samples/petclinic/owner/OwnerController.java: Replace this persistent entity with a simple POJO or DTO object: sonar_issue is required but was skipped: the local analyzer does not report java:S4684 in src/main/java/org/springframework/samples/petclinic/owner/OwnerController.java before the fix, so it can't prove the issue is gone → PR #2
- Sonar java:S4684 in src/main/java/org/springframework/samples/petclinic/owner/VisitController.java: Replace this persistent entity with a simple POJO or DTO object: sonar_issue is required but was skipped: the local analyzer does not report java:S4684 in src/main/java/org/springframework/samples/petclinic/owner/VisitController.java before the fix, so it can't prove the issue is gone → PR #3
- Sonar java:S4684 in src/main/java/org/springframework/samples/petclinic/owner/PetController.java: Replace this persistent entity with a simple POJO or DTO object: sonar_issue is required but was skipped: the local analyzer does not report java:S4684 in src/main/java/org/springframework/samples/petclinic/owner/PetController.java before the fix, so it can't prove the issue is gone → PR #4
- Bug in src/main/java/org/springframework/samples/petclinic/owner/PetController.java: Strings and Boxed types should be compared using "equals()": cloud_gate failed: SonarQube Cloud PR gate ERROR → PR #5
- Bug in src/main/java/org/springframework/samples/petclinic/owner/OwnerController.java: Replace this persistent entity with a simple POJO or DTO object: eval failed: score 0.63: 70 changed lines; disables a test → PR #6

## ✅ Fixed (guard · tests ×3 · Sonar check · SonarQube gate · eval · receipt)
- CI red on night-integration: sonar → PR #1

## ℹ️ Not reproduced or report-only
- Bug in src/main/java/org/springframework/samples/petclinic/owner/PetController.java: Replace this persistent entity with a simple POJO or DTO object: could not reproduce: all test runs passed
- Bug in src/main/java/org/springframework/samples/petclinic/owner/VisitController.java: Replace this persistent entity with a simple POJO or DTO object: could not reproduce: all test runs passed
- Repo bug hunt on petclinic-night: 4 proved bug(s) queued as repo_bug cases; 0 suspected, not proven

## 🔁 Durability
- 06:38 UTC Resumed case 0420a10596f5 at Verify (stage 6 of 7). Skipped 5 finished stages and 88 finished steps.
- 06:48 UTC Resumed case 0420a10596f5 at Verify (stage 6 of 7). Skipped 5 finished stages and 95 finished steps.
- 07:16 UTC Resumed case c20e3c00a810 at Reproduce (stage 3 of 7). Skipped 2 finished stages and 16 finished steps.
- 07:30 UTC Resumed case eda77a0649f0 at Reproduce (stage 3 of 7). Skipped 2 finished stages and 16 finished steps.
- 07:50 UTC Resumed case 08f45ca93452 at Reproduce (stage 3 of 7). Skipped 2 finished stages and 16 finished steps.
- 07:57 UTC Resumed case 08f45ca93452 at Verify (stage 6 of 7). Skipped 5 finished stages and 26 finished steps.
- 04:05 UTC Resumed case 4b4187c888fd at Change (stage 5 of 7). Skipped 4 finished stages and 22 finished steps.
