---
"@goopil/clusterkit": minor
---

Replacement lifecycle fail-safe: a replacement that crashes before it was ready (or hangs at boot) no longer drains the
healthy worker it replaces — the recycle is cancelled, the old worker keeps serving, and a new
`worker:replacement-failed` event fires. Failed replacements still count toward the crash-loop circuit breaker. Also
adds an opt-in readiness handshake (`restart.readinessTimeoutMs` + `ctx.ready()`): with the handshake enabled, a
replaced worker is drained only after its replacement signals readiness, instead of at the cluster `online` event.
