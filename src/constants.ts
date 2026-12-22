/** Every limit the crew uses, in one place (AGENTS.md: constants for every limit). */

/** Omega queue lease window. A killed worker's case is leased again within this window. */
export const LEASE_VISIBILITY_MS = 15_000;
/** Heartbeat: renew the lease this often while a case runs. */
export const LEASE_RENEW_MS = 5_000;
/** How often an idle worker asks the queue for work. */
export const WORKER_POLL_MS = 1_000;
/** Attempts a case gets (a crash costs one). The next lease parks it in Needs you with its last error. */
export const MAX_CASE_ATTEMPTS = 3;
/** The queue's own limit: one lease past MAX_CASE_ATTEMPTS, the one that parks the case. */
export const CASE_MAX_ATTEMPTS = MAX_CASE_ATTEMPTS + 1;
/** Delay before a failed case is retried by the queue. */
export const CASE_RETRY_MS = 30_000;
/** A case busy on another worker is leasable again after this long (no attempt used). */
export const CASE_BUSY_RETRY_MS = 30_000;

/** Child restart backoff: first delay, cap, and the uptime that resets it. */
export const RESTART_BACKOFF_BASE_MS = 500;
export const RESTART_BACKOFF_MAX_MS = 30_000;
export const RESTART_BACKOFF_RESET_AFTER_MS = 60_000;
/** Most workers one host runs. */
export const MAX_WORKERS = 8;
/** How often the supervisor and scheduler look for state/STOP and control requests. */
export const CONTROL_POLL_MS = 1_000;
/** Time children get to exit after SIGTERM before the supervisor kills them. */
export const CHILD_STOP_GRACE_MS = 10_000;

/** A child whose supervisor is gone: the longest one look at the process list may take. */
export const PROCESS_LIST_TIMEOUT_MS = 500;
/** How often the API tries again to listen on a port another program holds. */
export const API_PORT_RETRY_MS = 2_000;

/** Sign-in by email code: how long a code works, and the tries it allows. */
export const LOGIN_CODE_TTL_MS = 10 * 60_000;
export const LOGIN_MAX_TRIES = 5;
/** How long a session lasts. */
export const SESSION_TTL_MS = 12 * 60 * 60_000;
/** Rate limits of the sign-in routes: calls per window, per email and per client address, and the most keys remembered. */
export const LOGIN_WINDOW_MS = 15 * 60_000;
export const LOGIN_SENDS_PER_EMAIL = 5;
export const LOGIN_VERIFIES_PER_EMAIL = 10;
export const LOGIN_STARTS_PER_ADDRESS = 30;
export const LOGIN_VERIFIES_PER_ADDRESS = 60;
export const LOGIN_LIMITER_ENTRIES = 10_000;
export const LOGIN_BODY_MAX_BYTES = 2_048;
/** The mail service's answer to a sign-in code. */
export const MAIL_TIMEOUT_MS = 10_000;

/** The longest reason kept for a case waiting in Needs you, or for how a case ended. */
export const NEEDS_YOU_MAX_CHARS = 2_000;

/** Default per-workspace concurrency cap (SPEC §4.2). */
export const DEFAULT_MAX_CONCURRENT_CASES = 2;
/** Default API port. */
export const DEFAULT_API_PORT = 8787;

/** Journal epoch for a stage's activities. Retries with feedback (M3) use a new epoch. */
export const STAGE_EPOCH_ID = "attempt-1";

/** Sentinel: timeouts on every outside call (OSV, gitleaks, git in the mirror). */
export const OSV_TIMEOUT_MS = 15_000;
export const GITLEAKS_TIMEOUT_MS = 120_000;
export const GIT_TIMEOUT_MS = 30_000;
/** Sentinel: hold dependency versions newer than this (OpenSSF: most malicious packages are found within ~3 days). */
export const DEPENDENCY_COOLDOWN_HOURS = 72;

/** Reproducer: one build + test run in the sandbox. */
export const TEST_RUN_TIMEOUT_MS = 15 * 60_000;
/** Reproducer: how many times tests run (SPEC §5). */
export const TEST_RUNS = 3;
/** Reproducer: the dependency prefetch's limit, and how many output lines explain a run that could not run. */
export const PREFETCH_TIMEOUT_MS = 20 * 60_000;
export const REPRODUCE_REASON_LINES = 30;
/** Reproducer: self-heal rounds after an offline run that is missing artifacts (fetch exactly those, run again). */
export const SELF_HEAL_ROUNDS = 2;
/** Reproducer: the most missing artifacts read from one run's output. */
export const MAX_MISSING_ARTIFACTS = 50;
/** Reproducer: our owner record and Omega's lease each compute the process start time; they may differ by this much. */
export const SANDBOX_OWNER_START_TOLERANCE_MS = 2_000;

/** Fixer: Tirion's own --timeout (seconds) and model request cap (SPEC §6). */
export const TIRION_TIMEOUT_S = 900;
export const TIRION_MAX_MODEL_REQUESTS = 40;
/** Fixer: the supervisor's hard stop, a minute past Tirion's own timeout. */
export const TIRION_SUPERVISOR_TIMEOUT_MS = (TIRION_TIMEOUT_S + 60) * 1_000;
/** Tirion exit code for a lost provider connection: safe to rerun once. */
export const TIRION_EXIT_CONNECTION_LOST = 75;
/** Fixer: how much of a failed Tirion run's stderr goes into the step's error. */
export const TIRION_STDERR_LINES = 20;
export const TIRION_STDERR_MAX_CHARS = 1_500;

/** Historian: lessons expire after this many days; this many are recalled into Tirion's prompt. */
export const LESSON_TTL_DAYS = 90;
export const RECALLED_LESSONS = 5;
/** Historian: merged PRs read on the first night, and the GitHub read timeout. */
export const LEARN_MERGED_PRS = 50;
export const GITHUB_TIMEOUT_MS = 15_000;
/** Live GitHub client: attempts per call, first backoff (doubles), and the longest rate-limit wait. */
export const GITHUB_MAX_ATTEMPTS = 4;
export const GITHUB_RETRY_BASE_MS = 1_000;
export const GITHUB_RATE_LIMIT_MAX_WAIT_MS = 60_000;
/** Case sources: open PRs and Sonar issues read per poll, and the most new cases one workspace gets a night. */
export const POLL_OPEN_PRS = 30;
/** Actions runs of night-integration read per poll, and the jobs read per red run. */
export const CI_RUNS_PAGE = 5;
export const CI_JOBS_PAGE = 100;
export const POLL_SONAR_ISSUES = 100;
export const MAX_NEW_CASES_PER_NIGHT = 50;
/** How often the scheduler reads each live case source (per workspace, repo and source). */
export const SOURCE_POLL_MS = 5 * 60_000;
/** A failing source waits SOURCE_POLL_MS, then twice that, and so on, up to this. */
export const SOURCE_BACKOFF_MAX_MS = 60 * 60_000;
/** doctor: how long each reachability check may take. */
export const DOCTOR_COMMAND_TIMEOUT_MS = 10_000;
/** Live cases: a git fetch or push to the target; a package registry lookup; the failing-output excerpt kept. */
export const GIT_FETCH_TIMEOUT_MS = 5 * 60_000;
export const REGISTRY_TIMEOUT_MS = 15_000;
export const FAILING_OUTPUT_MAX_CHARS = 8_000;
/** Failing output kept for the Detective: lines after a Surefire failure header (assertion message, first frames). */
export const FAILURE_BLOCK_LINES = 8;
/** Stack frames kept right after an assertion message. */
export const FAILURE_BLOCK_FRAMES = 2;
/** The failing-output excerpt's file name in the case folder. */
export const FAILING_OUTPUT_FILE = "failing-output.txt";

/** Hunter: leads proved per repo hunt (`hunt.repo.maxCandidates`) and per PR; failing output shown in a review comment. */
export const HUNT_REPO_MAX_LEADS = 5;
export const HUNT_PR_MAX_LEADS = 3;
/** A repo_bug case's proof test, carried in its queue payload: the most it may hold (a bigger proof is not carried). */
export const PROOF_CONTENT_MAX_CHARS = 64_000;
export const PROOF_PATH_MAX_CHARS = 300;
export const PROOF_RULE_MAX_CHARS = 200;
export const PROOF_CLAIM_MAX_CHARS = 1_000;
/** Hunter: SonarQube issues read per hunt (its largest page), so ranking sees every bug before the cap. */
export const SONAR_LEADS_PAGE = 500;
export const REVIEW_OUTPUT_MAX_CHARS = 1_500;
/** Courier: the longest one-line quote in a PR body. */
export const PR_BODY_INLINE_MAX_CHARS = 300;

/** Witness: host-wide Chromium runs, a slot's lease (renewed while a journey runs), and how often a waiter looks again. */
export const BROWSER_SLOTS = 2;
export const BROWSER_SLOT_LEASE_MS = 60_000;
export const BROWSER_SLOT_POLL_MS = 1_000;
/** Witness: frames kept per second; the CDP screencast's quality, largest size and frame skip; the browser viewport. */
export const WITNESS_MAX_FPS = 5;
export const WITNESS_FRAME_QUALITY = 60;
export const WITNESS_SCREENCAST_MAX_WIDTH = 1280;
export const WITNESS_SCREENCAST_MAX_HEIGHT = 800;
export const WITNESS_SCREENCAST_EVERY_NTH_FRAME = 2;
export const WITNESS_VIEWPORT = { width: 1280, height: 720 } as const;
/** Witness: most frames kept per case (all journeys, before and after); the oldest are dropped first. */
export const WITNESS_MAX_FRAMES_PER_CASE = 600;
/** Witness: the app's start-up wait; one journey's limit. */
export const WITNESS_APP_READY_MS = 120_000;
export const WITNESS_JOURNEY_TIMEOUT_MS = 5 * 60_000;

/** Verifier: SonarQube MCP Server call timeout; SonarQube Cloud request timeout and PR-gate wait. */
export const SONAR_MCP_TIMEOUT_MS = 60_000;
export const SONAR_TIMEOUT_MS = 15_000;
export const SONAR_GATE_BUDGET_MS = 15 * 60_000;
export const SONAR_POLL_START_MS = 5_000;
export const SONAR_POLL_MAX_MS = 60_000;
/** Verifier: the eval passes at this score (nightcrawler.yml `eval.minScore`). */
export const EVAL_MIN_SCORE = 0.7;
/** Verifier: one retry with feedback, then park (docs/architecture.md §5). */
export const VERIFY_ATTEMPTS = 2;

/** plug-test: how long to wait for each phase. */
export const PLUG_TEST_PHASE_TIMEOUT_MS = 120_000;
/** plug-test: simulated GitHub response latency in replay mode (the gap the kill lands in). */
export const PLUG_TEST_GITHUB_LATENCY_MS = 4_000;
/** plug-test --docker: each Reproduce run sleeps this long in the real DockerSandbox (the gap the kill lands in). */
export const PLUG_TEST_SANDBOX_SLEEP_S = 8;
/** plug-test --docker: the image the sandbox runs (override with NC_PLUG_SANDBOX_IMAGE). */
export const PLUG_TEST_SANDBOX_IMAGE = "alpine:3.20";
