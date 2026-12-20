---
"@goopil/clusterkit": minor
---

Fail fast on an unrecoverable fleet (#497). A drained event loop carrying a failure exit code now logs the reason once and hard-exits with code 1 after a one-second grace — previously the async log write re-armed the drained loop, so the `beforeExit` handler echoed itself (88k lines / ~20 MB in 5 s in production), rotating away the crash evidence. A graceful shutdown also no longer resets a recorded failure exit code (breaker trip, empty fleet, shutdown error) to 0: supervisors now see the failure immediately instead of a healthy-looking `Complete` task followed by a healthcheck rollback.
