# P1 — Never drain a healthy worker without a ready replacement

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A recycled/hot-restarted worker is only drained once its replacement is proven able to serve traffic; a failed or hung replacement cancels the recycle and leaves the old worker serving.

**Architecture:** `DrainCoordinator.recycle()` returns a settle handle and never drains on replacement failure — it cancels instead (and SIGKILLs a hung fork). `Orchestrator.handleWorkerExit` owns the cancel bookkeeping (unmark, crash record, event) through a `pendingReplacements` map, so no event-ordering assumption between worker-level and cluster-level `exit` is required. An opt-in readiness handshake (`restart.readinessTimeoutMs` + `ctx.ready()` IPC) gates the drain on an explicit worker signal, defaulting to today's `online`-triggered behavior.

**Tech Stack:** TypeScript, vitest (fake timers), no new dependencies.

## Global Constraints

- Node >= 22.12.0. Always `source ~/.nvm/nvm.sh && nvm use` before any command.
- Use `corepack pnpm`, never bare `pnpm`.
- No runtime dependencies in `packages/worker-manager` (devDeps only).
- All code, comments, tests in English.
- Biome style: 2-space indent, double quotes, semicolons.
- Public behavior changes → update root `README.md` in the same change + add a changeset.
- CI gate: `corepack pnpm lint && corepack pnpm build && corepack pnpm test`.

**Design invariants (apply to every task):**

1. `drainOldWorker` may only run after the replacement is `online` (readiness disabled) or signalled `ready` (readiness enabled) or at the readiness ceiling.
2. Replacement `exit` before settle → cancel the recycle; the old worker is never touched.
3. Replacement stuck before `online` at the failsafe budget → SIGKILL the replacement; the old worker is never touched. The kill's `exit` then routes through the normal failure bookkeeping.
4. Cancel bookkeeping (unmark old worker, record crash without queueing a restart, emit `worker:replacement-failed`) lives in `Orchestrator.handleWorkerExit`, gated by `pendingReplacements` — synchronous with capacity math.
5. A cancelled recycle must NOT queue a restart fork (the old worker covers the slot; the restart queue's capacity math would double-fork).
6. Shutdown settles all in-flight recycles (`settleAllForShutdown`) so the roll never hangs on an unsettled promise.

---

### Task 1: Primitives — `unmarkRecycling` + breaker-safe failure record

**Files:**

- Modify: `packages/worker-manager/src/worker-manager.ts` (after `isMarkedForRecycling`, ~line 148)
- Modify: `packages/worker-manager/src/restart-coordinator.ts` (extract trip block ~lines 133-153, add method)
- Test: existing suites only (behavior covered end-to-end in Task 3)

**Interfaces:**

- Produces: `WorkerManager.unmarkRecycling(workerId: number): void`
- Produces: `RestartCoordinator.recordReplacementFailure(): void` — records a crash in the breaker, applies trip side effects, never queues a restart, never touches quarantine.

- [x] **Step 1: Add `unmarkRecycling` to WorkerManager**

```ts
  /** Clear a recycling mark — the recycle was cancelled (replacement failed). */
  unmarkRecycling(workerId: number): void {
    this.recyclingWorkerIds.delete(workerId);
  }
```

- [x] **Step 2: Extract the breaker-trip block in RestartCoordinator into a helper and add `recordReplacementFailure`**

Replace the trip block inside `onWorkerCrash` (lines 133-153) with a call to the new helper, then add:

```ts
  /**
   * Record a failed replacement's crash without queueing a restart: the slot
   * it was meant to fill is still occupied by the old worker, which stays in
   * service. The circuit breaker still counts the crash — repeated failed
   * replacements (e.g. a bad env overlay) trip it like any crash loop.
   */
  recordReplacementFailure(): void {
    this.crashTracker.record();
    this.reactToBreakerIfTripped();
  }

  /** Shared breaker-trip reaction: flag the exit code, warn once, notify. */
  private reactToBreakerIfTripped(): void {
    if (!this.crashTracker.isTripped()) {
      // Breaker no longer tripped (reset or window slid) — a future trip warns again
      this.breakerWarningEmitted = false;
      return;
    }
    const tripInfo = { crashCount: this.crashTracker.count, windowMs: this.cfg.restart.crashWindowMs };
    this.log?.error("Crash loop detected — stopping restarts", tripInfo);
    // A tripped breaker self-terminates the primary once the fleet drains,
    // and exit 0 would mask the crash. Cleared by resetCircuitBreaker() or
    // restored capacity (Orchestrator.handleWorkerOnline).
    process.exitCode = 1;
    this.releaseEmptyFleetHold(); // no more forks are coming — let the loop drain
    // The default logger is null: without this, a minimal setup loses
    // restart capacity with zero output. One warning per trip.
    if (!this.breakerWarningEmitted) {
      this.breakerWarningEmitted = true;
      process.emitWarning(
        "Crash loop detected — stopping worker restarts. Fix the cause, then call resetCircuitBreaker() to re-arm.",
        "ClusterKitCrashLoop",
      );
    }
    this.deps.onBreakerTripped(tripInfo);
    this.metrics.crashLoopBackoffs++;
  }
```

`onWorkerCrash` becomes (quarantine branch and queue push unchanged):

```ts
    // ALWAYS record, even if restart is locked
    this.crashTracker.record();

    // An empty fleet cannot recover once the event loop drains (all
    // restart/backoff timers are unref'd): flag a failure exit code so
    // supervisors never read the death of the primary as a clean stop.
    // Cleared when capacity is restored (Orchestrator.handleWorkerOnline).
    // The hold keeps the loop alive while the queue re-forks — the flag
    // describes "capacity down", not "process doomed".
    if (this.metrics.activeWorkers === 0) {
      process.exitCode = 1;
    }

    this.reactToBreakerIfTripped();
    if (this.crashTracker.isTripped()) return;

    // Queue restart and process asynchronously
    this.pendingRestartQueue.push({ kind: "crash", workerId, code, signal });
    if (this.metrics.activeWorkers === 0) this.armEmptyFleetHold(); // before returning to the loop
    this.kickRestartQueue();
```

- [x] **Step 3: Run the untouched suites to confirm the refactor is behavior-neutral**

Run: `source ~/.nvm/nvm.sh && nvm use && corepack pnpm --filter @goopil/clusterkit exec vitest run test/restart-coordinator.test.ts test/worker-manager.test.ts`
Expected: PASS (no behavior change).

- [x] **Step 4: Commit**

```bash
git add packages/worker-manager/src/worker-manager.ts packages/worker-manager/src/restart-coordinator.ts
git commit -m "feat(worker-manager): add unmarkRecycling and a no-restart failure record"
```

---

### Task 2: DrainCoordinator — cancel on failure instead of draining

**Files:**

- Modify: `packages/worker-manager/src/drain-coordinator.ts`
- Test: `packages/worker-manager/test/drain-coordinator.test.ts`

**Interfaces:**

- Consumes: `RestartCoordinator` changes from Task 1 (not used here — drain side only).
- Produces: `export interface RecycleHandle { readonly settled: Promise<boolean> }` — resolves `true` when the recycle was cancelled (replacement failed/hung or shutdown started), `false` when the old worker was drained. Task 3 consumes this.
- Produces: `DrainCoordinator.settleAllForShutdown(): void` (used in Task 3).
- Behavior change: the two `drainOldWorker()` triggers on replacement failure (`exit` before online, failsafe timeout) become cancels; the failsafe additionally SIGKILLs the stuck replacement.

- [x] **Step 1: Rewrite the failing unit tests**

In `test/drain-coordinator.test.ts`, replace the test `"drains the old worker when the replacement dies before coming online"` (line 67) with:

```ts
it("keeps the old worker in service when the replacement dies before coming online", async () => {
  const { drainer } = makeDrainer();
  const oldWorker = stuckWorker(1);
  const newWorker = new MockWorker(2);

  const handle = drainer.recycle(oldWorker, newWorker);
  newWorker.emit("exit", 1, null);
  await vi.advanceTimersByTimeAsync(0);

  expect(oldWorker.isConnected()).toBe(true); // never drained
  expect(oldWorker.disconnect).not.toHaveBeenCalled();
  await expect(handle.settled).resolves.toBe(true);
});
```

Replace the test `"drains the old worker when the replacement never comes online (failsafe)"` (line 144) with:

```ts
it("kills a replacement stuck before online and keeps the old worker (failsafe)", async () => {
  const { drainer } = makeDrainer();
  const oldWorker = stuckWorker(1);
  const newWorker = new MockWorker(2); // never online, never exits

  const handle = drainer.recycle(oldWorker, newWorker);

  // Failsafe budget = timeoutMs + sigtermDelayMs + sigintDelayMs + 5s = 6.5s
  await vi.advanceTimersByTimeAsync(6_499);
  expect(oldWorker.isConnected()).toBe(true);
  expect(newWorker.process.kill).not.toHaveBeenCalledWith("SIGKILL");

  await vi.advanceTimersByTimeAsync(2);
  expect(newWorker.process.kill).toHaveBeenCalledWith("SIGKILL");
  expect(oldWorker.isConnected()).toBe(true); // old worker still serving
  await expect(handle.settled).resolves.toBe(true);
});
```

- [x] **Step 2: Run to verify the new tests fail**

Run: `source ~/.nvm/nvm.sh && nvm use && corepack pnpm --filter @goopil/clusterkit exec vitest run test/drain-coordinator.test.ts`
Expected: FAIL — `handle.settled` does not exist; old behavior drains the old worker.

- [x] **Step 3: Implement**

In `src/drain-coordinator.ts` add above the class:

```ts
/** Settle result of a recycle started by {@link DrainCoordinator.recycle}. */
export interface RecycleHandle {
  /** Resolves once the recycle settles. `true` = the replacement failed
   * (crashed, hung, or shutdown started) and the old worker was left in
   * service — the caller must not wait for the old worker's exit. */
  readonly settled: Promise<boolean>;
}
```

Replace `recycle()` (lines 45-85) with:

```ts
  recycle(oldWorker: Worker, newWorker: Worker): RecycleHandle {
    let settled = false;
    let replacementOnline = false;
    let readinessTimer: NodeJS.Timeout | undefined;
    let settle!: (cancelled: boolean) => void;
    const settledPromise = new Promise<boolean>((resolve) => {
      settle = resolve;
    });

    const finish = (cancelled: boolean): void => {
      if (settled) return;
      settled = true;
      this.inFlightRecycles.delete(newWorker.id);
      clearTimeout(drainFailsafeTimer);
      if (readinessTimer) clearTimeout(readinessTimer);
      this.awaitingReady.delete(newWorker.id);
      settle(cancelled);
    };

    const drainOldWorker = (): void => {
      if (settled) return;
      finish(false);
      this.drainRecycledWorker(oldWorker);
    };

    // The replacement failed before it could take over: abandon the recycle —
    // the old worker keeps serving. Orchestrator.handleWorkerExit owns the
    // bookkeeping (unmark, crash record, event) via its pendingReplacements
    // map, so the restart queue never double-forks over the surviving worker.
    const cancelRecycle = (killHungFork: boolean): void => {
      if (settled) return;
      finish(true);
      // A hung fork must not keep its slot occupied forever: kill it — its
      // exit then routes through the normal replacement-failure bookkeeping.
      if (killHungFork && !newWorker.isDead()) {
        try {
          newWorker.process.kill("SIGKILL");
        } catch {
          /* already dead */
        }
      }
    };

    this.inFlightRecycles.set(newWorker.id, finish);

    newWorker.once("exit", () => {
      if (settled || this.isShuttingDown()) return;
      this.log?.warn("Replacement failed before it was ready — old worker stays in service", {
        workerId: oldWorker.id,
        newWorkerId: newWorker.id,
      });
      cancelRecycle(false);
    });

    newWorker.once("online", () => {
      replacementOnline = true;
      if (this.isShuttingDown()) {
        finish(true);
        return;
      }
      if (settled) return;
      drainOldWorker();
    });

    // Failsafe: a fork stuck before "online" (boot hang) that never exits
    // would keep its slot occupied forever. Kill it; the old worker stays in
    // service and the SIGKILL's exit carries the failure bookkeeping.
    const drainFailsafeTimer = setTimeout(() => {
      if (replacementOnline || settled) return;
      if (this.isShuttingDown()) {
        finish(true);
        return;
      }
      this.log?.warn("Replacement never came online in time — killing it; old worker stays in service", {
        workerId: oldWorker.id,
        newWorkerId: newWorker.id,
      });
      cancelRecycle(true);
    }, this.workerDrainBudgetMs);
    drainFailsafeTimer.unref();

    return { settled: settledPromise };
  }
```

Add the two state maps next to the existing fields:

```ts
  // Replacement id → settle fn for in-flight recycles (shutdown settles all).
  private readonly inFlightRecycles = new Map<number, (cancelled: boolean) => void>();
  // Replacement id → armed readiness gate (populated in a later change).
  private readonly awaitingReady = new Map<number, { drain: () => void; timer: NodeJS.Timeout }>();
```

Add the shutdown settle method:

```ts
  /** Settle every in-flight recycle at shutdown start: the shutdown sequence
   * owns all workers from that point, and a roll awaiting a settle must not
   * hang past shutdown initiation. */
  settleAllForShutdown(): void {
    for (const finish of [...this.inFlightRecycles.values()]) finish(true);
  }
```

Update the class doc comment: the recycle now watches the replacement's `online`/`exit` with a bounded failsafe that kills a hung fork — a failed replacement cancels the recycle instead of draining the old worker.

- [x] **Step 4: Run the drain suite**

Run: `source ~/.nvm/nvm.sh && nvm use && corepack pnpm --filter @goopil/clusterkit exec vitest run test/drain-coordinator.test.ts`
Expected: PASS (the SIGTERM/SIGKILL escalation and shutdown-guard tests are unchanged).

- [x] **Step 5: Commit**

```bash
git add packages/worker-manager/src/drain-coordinator.ts packages/worker-manager/test/drain-coordinator.test.ts
git commit -m "feat(drain): cancel the recycle when the replacement fails; keep the old worker serving"
```

---

### Task 3: Orchestrator wiring — cancel bookkeeping, event, roll integration

**Files:**

- Modify: `packages/worker-manager/src/orchestrator.ts`
- Modify: `packages/worker-manager/src/types.ts` (new event)
- Test: `packages/worker-manager/test/orchestrator.test.ts`

**Interfaces:**

- Consumes: `RecycleHandle` (Task 2), `unmarkRecycling` + `recordReplacementFailure` (Task 1).
- Produces: event `"worker:replacement-failed": [data: { oldWorkerId: number; replacementWorkerId: number; pid: number }]` in `OrchestratorEvents`.
- Produces: private `handleWorkerRecycle` returns `RecycleHandle` (callback usages ignore the return value — source-compatible).

- [x] **Step 1: Add the event type**

In `src/types.ts`, inside `OrchestratorEvents` after `"worker:quarantined"`:

```ts
  /** A replacement worker failed before taking over (crashed, or killed at
   * boot after hanging): its old worker was left in service and the recycle
   * was cancelled. Listeners that stopped routing work at `worker:draining`
   * can resume routing on this event. */
  "worker:replacement-failed": [data: { oldWorkerId: number; replacementWorkerId: number; pid: number }];
```

- [x] **Step 2: Write the failing orchestrator tests**

In `test/orchestrator.test.ts`, inside the `restartWorkers()` describe, replace the test `"drains the old worker when the replacement dies before coming online"` (line 1482) with:

```ts
it("keeps the old workers in service when replacements crash before online", async () => {
  vi.useFakeTimers();
  const orchestrator = await setupPrimary(2, FAST_SHUTDOWN);

  const failedEvents: Array<{ oldWorkerId: number; replacementWorkerId: number }> = [];
  orchestrator.on("worker:replacement-failed", (d) => failedEvents.push(d));

  // Replacements crash before ever emitting "online".
  let doomedId = 1000;
  vi.spyOn(mockCluster, "fork").mockImplementation((_env?: NodeJS.ProcessEnv) => {
    const worker = new MockWorker(doomedId++);
    mockCluster.workers[worker.id] = worker;
    setImmediate(() => worker.simulateCrash(1, null));
    return worker;
  });

  const restartPromise = orchestrator.restartWorkers({ staggerMs: 0, reason: "test" });
  expect(await settleWithinBudget(restartPromise, 30_000)).toBe("resolved");

  // Old workers were NOT drained: they are still serving.
  expect(mockCluster.workers[1]?.isDead()).toBe(false);
  expect(mockCluster.workers[2]?.isDead()).toBe(false);
  expect(failedEvents).toHaveLength(2);

  // No duplicate fork: exactly one replacement per old worker.
  expect(Object.keys(mockCluster.workers).length).toBe(4);
});
```

Replace `"completes restart and resets restartInProgress when replacement never comes online"` (line 1377) with:

```ts
it("completes restart and resets restartInProgress when replacement never comes online", async () => {
  vi.useFakeTimers();
  const orchestrator = await setupPrimary(2, FAST_SHUTDOWN);

  const restartStartEvents: Array<{ reason: string; workerIds: number[] }> = [];
  const restartCompleteEvents: Array<{ restartedWorkerIds: number[]; reason: string }> = [];
  orchestrator.on("restart:start", (d) => restartStartEvents.push(d));
  orchestrator.on("restart:complete", (d) => restartCompleteEvents.push(d));

  // Replacements never reach "online" (OOM at boot): the failsafe kills
  // them at the drain budget and the roll completes with nothing restarted.
  const forkSpy = mockForkNeverOnline();

  const restartPromise = orchestrator.restartWorkers({ staggerMs: 0, reason: "stuck" });
  expect(await settleWithinBudget(restartPromise, 30_000)).toBe("resolved");

  expect(restartCompleteEvents).toHaveLength(1);
  expect(restartCompleteEvents[0].restartedWorkerIds).toEqual([]);

  // restartInProgress must be released — a second call is not ignored.
  forkSpy.mockRestore();
  for (const w of Object.values(mockCluster.workers)) {
    w!.autoExitOnDisconnect = true;
  }
  const second = orchestrator.restartWorkers({ staggerMs: 0, reason: "after-stuck" });
  expect(await settleWithinBudget(second, 30_000)).toBe("resolved");
  expect(restartStartEvents).toHaveLength(2);
  expect(restartCompleteEvents).toHaveLength(2);
});
```

Replace `"forces SIGKILL when old worker never exits during restart"` (line 1408) with a test of the new target of the SIGKILL:

```ts
it("SIGKILLs a hung replacement, not the old worker", async () => {
  vi.useFakeTimers();
  const orchestrator = await setupPrimary(2, FAST_SHUTDOWN);

  const oldWorker = mockCluster.workers[1]!;
  const forkSpy = mockForkNeverOnline();

  const restartPromise = orchestrator.restartWorkers({ staggerMs: 0, reason: "test" });
  expect(await settleWithinBudget(restartPromise, 30_000)).toBe("resolved");

  // The stuck replacement was killed by the drain failsafe; the old
  // worker was never signalled.
  expect(forkSpy.mock.results.length).toBeGreaterThan(0);
  const hungReplacement = Object.values(mockCluster.workers).find((w) => w!.id > 1000)!;
  expect(hungReplacement.process.kill).toHaveBeenCalledWith("SIGKILL");
  expect(oldWorker.process.kill).not.toHaveBeenCalled();
  expect(oldWorker.isDead()).toBe(false);
  forkSpy.mockRestore();
});
```

Add a breaker test after it:

```ts
it("trips the breaker after repeated failed replacements", async () => {
  vi.useFakeTimers();
  const orchestrator = await setupPrimary(1, { restart: { crashThreshold: 2, backoffMs: 0 }, ...FAST_SHUTDOWN });

  const trippedEvents: Array<{ crashCount: number }> = [];
  orchestrator.on("circuit-breaker:tripped", (d) => trippedEvents.push(d));

  let doomedId = 1000;
  vi.spyOn(mockCluster, "fork").mockImplementation((_env?: NodeJS.ProcessEnv) => {
    const worker = new MockWorker(doomedId++);
    mockCluster.workers[worker.id] = worker;
    setImmediate(() => worker.simulateCrash(1, null));
    return worker;
  });

  await orchestrator.restartWorkers({ staggerMs: 0, reason: "test" });

  // Two failed replacements recorded through the same breaker.
  expect(trippedEvents).toHaveLength(1);
  expect(orchestrator.getHealth().ready).toBe(false);
});
```

- [x] **Step 3: Run to verify the new tests fail**

Run: `source ~/.nvm/nvm.sh && nvm use && corepack pnpm --filter @goopil/clusterkit exec vitest run test/orchestrator.test.ts`
Expected: FAIL — old workers are drained today; the event does not exist.

- [x] **Step 4: Implement the orchestrator changes**

`src/orchestrator.ts`:

1. Import the handle type: add `RecycleHandle` to the `DrainCoordinator` import line (it is exported from `./drain-coordinator`).
2. Add state next to `recycleReasons` (line ~73):

```ts
  // In-flight recycles: replacement worker id → old worker id. A replacement
  // that exits before settling its recycle is a replacement failure, not a
  // fleet crash — the old worker stays in service.
  private readonly pendingReplacements = new Map<number, number>();
```

3. Replace `handleWorkerRecycle` (line ~778):

```ts
  private handleWorkerRecycle(oldWorker: Worker, newWorker: Worker): RecycleHandle {
    const ageMs = this.workerManager.getWorkerAge(oldWorker.id);
    const reason = this.recycleReasons.get(oldWorker.id) ?? "maxAge";
    this.recycleReasons.delete(oldWorker.id);
    // Draining fires at the recycle decision — before the network drain starts —
    // so listeners can stop routing new work to this worker immediately. A
    // later worker:replacement-failed event means the recycle was cancelled.
    this.safeEmit("worker:draining", { workerId: oldWorker.id, pid: oldWorker.process.pid ?? 0, reason });
    this.safeEmit("worker:recycle", { workerId: oldWorker.id, pid: oldWorker.process.pid ?? 0, ageMs, reason });
    this.pendingReplacements.set(newWorker.id, oldWorker.id);
    return this.drainCoordinator.recycle(oldWorker, newWorker, (cancelled) => {
      // On success the replacement becomes a normal worker; on failure the
      // cleanup below in handleWorkerExit owns the map entry.
      if (!cancelled) this.pendingReplacements.delete(newWorker.id);
    });
  }
```

4. In `handleWorkerExit`, insert the replacement-failure branch between the shutdown branch (ends line ~707) and `recomputeFleetHealth()` (line ~711):

```ts
    // A failed replacement: the drain coordinator left its old worker in
    // service — cancel the recycle instead of queueing a duplicate fork.
    const replacedWorkerId = this.pendingReplacements.get(worker.id);
    if (replacedWorkerId !== undefined) {
      this.pendingReplacements.delete(worker.id);
      const oldStillServing = this.workerManager.getActiveWorkers().some((w) => w.id === replacedWorkerId);
      if (oldStillServing) {
        this.workerManager.unmarkRecycling(replacedWorkerId);
        this.restartCoordinator.recordReplacementFailure();
        this.safeEmit("worker:replacement-failed", {
          oldWorkerId: replacedWorkerId,
          replacementWorkerId: worker.id,
          pid: worker.process.pid ?? 0,
        });
        this.recomputeFleetHealth();
        return;
      }
      // The old worker died too: the normal crash path below is the only
      // remaining way to restore capacity.
    }
```

5. In `rollWorkers` (line ~567), replace the recycle + wait block:

```ts
      const recycle = this.handleWorkerRecycle(oldWorker, newWorker);

      // A cancelled recycle (replacement failed) leaves the old worker in
      // service: do not wait for its exit and do not count it as restarted.
      if (await recycle.settled) continue;

      await this.drainCoordinator.awaitBoundedWorkerExit(oldWorker);

      restartedWorkerIds.push(oldWorker.id);
```

6. In `shutdownPrimary` (line ~814), after `this.workerManager.stopRecycling()`:

```ts
this.drainCoordinator.settleAllForShutdown();
this.pendingReplacements.clear();
```

7. Pass an `onSettled` callback through `DrainCoordinator.recycle` (Task 2's signature gains a third parameter):

```ts
  recycle(
    oldWorker: Worker,
    newWorker: Worker,
    onSettled?: (cancelled: boolean) => void,
  ): RecycleHandle {
```

and call it synchronously inside `finish`, right after `settle(cancelled)`:

```ts
onSettled?.(cancelled);
```

- [x] **Step 5: Run the orchestrator suite**

Run: `source ~/.nvm/nvm.sh && nvm use && corepack pnpm --filter @goopil/clusterkit exec vitest run test/orchestrator.test.ts`
Expected: PASS. If the shutdown-abort test (`does not emit restart:complete when shutdown aborts the roll`) fails because its recycle settles differently, adjust that test's comments only — its assertions (no `restart:complete`, no extra fork) must still hold unchanged.

- [x] **Step 6: Full package suite + lint**

Run: `source ~/.nvm/nvm.sh && nvm use && corepack pnpm --filter @goopil/clusterkit test && corepack pnpm lint`
Expected: PASS.

- [x] **Step 7: Commit**

```bash
git add packages/worker-manager/src/orchestrator.ts packages/worker-manager/src/types.ts packages/worker-manager/src/drain-coordinator.ts packages/worker-manager/test/orchestrator.test.ts
git commit -m "feat(orchestrator): cancel recycles on replacement failure, emit worker:replacement-failed"
```

---

### Task 4: Opt-in readiness handshake (`restart.readinessTimeoutMs` + `ctx.ready()`)

**Files:**

- Modify: `packages/worker-manager/src/types.ts` (config + worker context docs)
- Modify: `packages/worker-manager/src/validation.ts` (default, key set, validation)
- Modify: `packages/worker-manager/src/worker-context.ts`
- Modify: `packages/worker-manager/src/orchestrator.ts` (worker-side signal + primary-side routing)
- Modify: `packages/worker-manager/src/drain-coordinator.ts` (readiness gate)
- Test: `packages/worker-manager/test/validation.test.ts`, `test/drain-coordinator.test.ts`, `test/orchestrator.test.ts`

**Interfaces:**

- Consumes: everything from Tasks 1-3.
- Produces: config `restart.readinessTimeoutMs?: number` (default 0 = disabled).
- Produces: `WorkerStartContext.ready(): void` — worker → primary IPC `{ type: "<messagePrefix>:ready" }`.
- Produces: `DrainCoordinator.replacementReady(replacementWorkerId: number): void`.

- [x] **Step 1: Config plumbing (types, defaults, validation)**

`src/types.ts` — in `RestartConfig` after `bootFailQuarantine`:

```ts
  /** Max time in ms a replacement worker has to signal readiness (`ctx.ready()`)
   * before the worker it replaces is drained anyway. 0 = handshake disabled —
   * the old worker is drained as soon as the replacement is online. @default 0 */
  readinessTimeoutMs?: number;
```

In `ResolvedConfig.restart` add `readinessTimeoutMs: number;`.

`src/validation.ts`:

- `DEFAULTS.restart`: add `readinessTimeoutMs: 0,` (line ~270 block).
- Validation, next to the `bootFailQuarantine` check (line ~155):

```ts
if (restart.readinessTimeoutMs !== undefined) {
  if (!Number.isInteger(restart.readinessTimeoutMs) || restart.readinessTimeoutMs < 0) {
    throw new WorkerManagerValidationError("restart.readinessTimeoutMs", "must be a non-negative integer");
  }
}
```

- Known-keys set for `restart` (line ~303): add `"readinessTimeoutMs"`.
- Resolution (line ~381): add `readinessTimeoutMs: restart.readinessTimeoutMs ?? DEFAULTS.restart.readinessTimeoutMs,`.

Test in `test/validation.test.ts` (follow the file's existing assert style):

```ts
it("accepts a non-negative readinessTimeoutMs and defaults to 0", () => {
  const resolved = validateConfig({ restart: { readinessTimeoutMs: 30_000 } });
  expect(resolved.restart.readinessTimeoutMs).toBe(30_000);
  expect(validateConfig({}).restart.readinessTimeoutMs).toBe(0);
  expect(() => validateConfig({ restart: { readinessTimeoutMs: -1 } })).toThrow(WorkerManagerValidationError);
  expect(() => validateConfig({ restart: { readinessTimeoutMs: 1.5 } })).toThrow(WorkerManagerValidationError);
});
```

- [x] **Step 2: Write the failing gate tests**

`test/drain-coordinator.test.ts` — extend `makeDrainer`:

```ts
function makeDrainer(overrides: { isShuttingDown?: () => boolean; readinessTimeoutMs?: number } = {}) {
  const metrics = makeMetrics();
  const cfg: ResolvedConfig = {
    ...config,
    restart: { ...config.restart, readinessTimeoutMs: overrides.readinessTimeoutMs ?? 0 },
  };
  const drainer = new DrainCoordinator(cfg, null, metrics, {
    isShuttingDown: overrides.isShuttingDown ?? (() => false),
  });
  return { drainer, metrics };
}
```

Add `readinessTimeoutMs: 0` to the file's `config.restart` literal. New tests:

```ts
it("readiness mode: drains the old worker only when the replacement signals ready", async () => {
  const { drainer } = makeDrainer({ readinessTimeoutMs: 10_000 });
  const oldWorker = stuckWorker(1);
  const newWorker = new MockWorker(2);

  drainer.recycle(oldWorker, newWorker);
  newWorker.emit("online");
  await vi.advanceTimersByTimeAsync(9_999);
  expect(oldWorker.isConnected()).toBe(true); // still waiting for ready

  drainer.replacementReady(newWorker.id);
  await vi.advanceTimersByTimeAsync(0);
  expect(oldWorker.isConnected()).toBe(false); // drained on ready
});

it("readiness mode: drains anyway at the ceiling when the replacement never signals ready", async () => {
  const { drainer } = makeDrainer({ readinessTimeoutMs: 10_000 });
  const oldWorker = stuckWorker(1);
  const newWorker = new MockWorker(2);

  drainer.recycle(oldWorker, newWorker);
  newWorker.emit("online");

  await vi.advanceTimersByTimeAsync(10_000);
  expect(oldWorker.isConnected()).toBe(false); // ceiling drain
});

it("readiness mode: keeps the old worker when the replacement exits before signalling ready", async () => {
  const { drainer } = makeDrainer({ readinessTimeoutMs: 10_000 });
  const oldWorker = stuckWorker(1);
  const newWorker = new MockWorker(2);

  drainer.recycle(oldWorker, newWorker);
  newWorker.emit("online");
  newWorker.emit("exit", 1, null);
  await vi.advanceTimersByTimeAsync(0);

  expect(oldWorker.isConnected()).toBe(true);
});
```

- [x] **Step 3: Run to verify the gate tests fail**

Run: `source ~/.nvm/nvm.sh && nvm use && corepack pnpm --filter @goopil/clusterkit exec vitest run test/drain-coordinator.test.ts test/validation.test.ts`
Expected: FAIL — no readiness branch, no `replacementReady`.

- [x] **Step 4: Implement the gate**

`src/drain-coordinator.ts` — replace the `online` listener block inside `recycle()` (the `drainOldWorker()` fall-through) with:

```ts
newWorker.once("online", () => {
  replacementOnline = true;
  if (this.isShuttingDown()) {
    finish(true);
    return;
  }
  if (settled) return;
  if (this.cfg.restart.readinessTimeoutMs > 0) {
    // Readiness gate: wait for the explicit ready signal, with a ceiling
    // for apps that never signal (non-adopting or wedged at init).
    const timer = setTimeout(() => {
      this.log?.warn("Replacement never signalled ready in time — draining old worker anyway", {
        workerId: oldWorker.id,
        newWorkerId: newWorker.id,
      });
      this.awaitingReady.delete(newWorker.id);
      drainOldWorker();
    }, this.cfg.restart.readinessTimeoutMs);
    timer.unref();
    readinessTimer = timer;
    this.awaitingReady.set(newWorker.id, { drain: drainOldWorker, timer });
    return;
  }
  drainOldWorker();
});
```

Add the public method:

```ts
  /** A replacement signalled readiness: drain the old worker it replaces. */
  replacementReady(replacementWorkerId: number): void {
    const gate = this.awaitingReady.get(replacementWorkerId);
    if (!gate) return;
    this.awaitingReady.delete(replacementWorkerId);
    clearTimeout(gate.timer);
    gate.drain();
  }
```

- [x] **Step 5: Worker-side signal and primary-side routing**

`src/worker-context.ts` — extend the interface:

```ts
  /**
   * Signal that this worker is ready to serve traffic. Honoured when
   * `restart.readinessTimeoutMs > 0`: the worker being replaced is only
   * drained once its replacement has signalled ready (or at the ceiling).
   * Without the handshake configured this is a harmless no-op IPC message.
   */
  ready(): void;
```

Extend `createWorkerStartContext` options with `signalReady: () => void` and return `ready: options.signalReady`.

`src/orchestrator.ts`:

1. Field next to `shutdownAckType` (line ~57): `private readonly readyType: string;` and in the constructor: `this.readyType = `${this.cfg.shutdown.messagePrefix}:ready`;`
2. Message routing in the constructor's `setupEventHandlers` third callback:

```ts
      (worker, msg) => {
        if (isTypedMessage(msg, this.readyType)) {
          this.drainCoordinator.replacementReady(worker.id);
          return;
        }
        this.healthMonitor.onWorkerMessage(worker.id, worker.process.pid ?? 0, msg);
      },
```

3. In `startWorker` (line ~934), pass the signal through:

```ts
await start?.(
  createWorkerStartContext({
    reusePort,
    registerShutdown: (cb) => this.registerOnShutdown(cb),
    signalReady: () => {
      try {
        process.send?.({ type: this.readyType });
      } catch {
        /* IPC channel closed — the primary falls back to the ceiling */
      }
    },
  }),
);
```

Orchestrator routing test (add to `test/orchestrator.test.ts`, in the restart describe):

```ts
it("readiness handshake: old worker drains only after the replacement signals ready", async () => {
  vi.useFakeTimers();
  const orchestrator = await setupPrimary(1, {
    restart: { readinessTimeoutMs: 5_000 },
    ...FAST_SHUTDOWN,
  });

  const oldWorker = mockCluster.workers[1]!;
  oldWorker.autoExitOnDisconnect = true;

  const restartPromise = orchestrator.restartWorkers({ staggerMs: 0, reason: "ready-test" });
  await vi.advanceTimersByTimeAsync(0); // replacement forks + comes online

  const replacementId = Math.max(...Object.keys(mockCluster.workers).map(Number));
  expect(oldWorker.isConnected()).toBe(true); // gate holds

  // The replacement signals readiness over IPC.
  mockCluster.workers[replacementId]!.emit("message", { type: "__wm:ready" });
  await restartPromise;

  expect(oldWorker.isDead()).toBe(true); // drained after ready
});
```

- [x] **Step 6: Run package tests + build (public type changed)**

Run: `source ~/.nvm/nvm.sh && nvm use && corepack pnpm build && corepack pnpm --filter @goopil/clusterkit test`
Expected: PASS.

- [x] **Step 7: Commit**

```bash
git add packages/worker-manager/src packages/worker-manager/test
git commit -m "feat(worker): opt-in readiness handshake gates the drain on ctx.ready()"
```

---

### Task 5: Docs, changeset, full gate

**Files:**

- Modify: `README.md`
- Modify: `AGENTS.md` (one architecture line)
- Create: `.changeset/<generated>.md` via the CLI

- [x] **Step 1: README**

In the README section covering recycling / hot restart, add:

````markdown
### Replacement readiness (opt-in)

By default a replaced worker is drained as soon as its replacement is `online`
(the process started). If your workers do slow initialization (database
connections, cache warm-up), opt in to the readiness handshake:

```ts
new Orchestrator({
  restart: { readinessTimeoutMs: 30_000 },
  // ...
});
```
````

```ts
await orchestrator.run(async (ctx) => {
  const server = ctx.listen(app);
  await warmUp();
  ctx.ready(); // the old worker is drained only after this
});
```

Guarantees:

- A replacement that crashes (or hangs at boot) never takes the old worker
  down: the recycle is cancelled, the old worker keeps serving, and a
  `worker:replacement-failed` event is emitted. Repeated failures still feed
  the crash-loop circuit breaker.
- With the handshake enabled, the old worker is drained only after
  `ctx.ready()` — or at `readinessTimeoutMs` if the replacement never signals.
````

- [x] **Step 2: AGENTS.md architecture note**

Update the `drain-coordinator.ts` line to:

```markdown
- `drain-coordinator.ts` — bounded drain of replaced workers (IPC shutdown → disconnect →
  SIGTERM → SIGKILL), shared by age-based recycling and hot restarts. A replacement that
  fails (exit before ready, boot hang) cancels the recycle: the old worker stays in service
  (bookkeeping in `handleWorkerExit` via `pendingReplacements`). Optional readiness
  handshake: `restart.readinessTimeoutMs` + worker `ctx.ready()` IPC gate the drain.
````

- [x] **Step 3: Changeset**

Run: `source ~/.nvm/nvm.sh && nvm use && corepack pnpm changeset`
Create a **minor** bump for `@goopil/clusterkit`: "Replacement lifecycle fail-safe: a failed or hung replacement no longer drains the healthy worker it replaces (cancels the recycle, emits `worker:replacement-failed`); opt-in readiness handshake (`restart.readinessTimeoutMs` + `ctx.ready()`) delays the drain until the replacement signals readiness." Commit it with the next task's commit or amend into Task 4's if not yet pushed.

- [x] **Step 4: Full CI gate**

Run: `source ~/.nvm/nvm.sh && nvm use && corepack pnpm lint && corepack pnpm build && corepack pnpm test && corepack pnpm test:packages`
Expected: PASS. (SO_REUSEPORT / e2e-health Linux suites are Docker-only and run in CI.)

- [x] **Step 5: Commit docs**

```bash
git add README.md AGENTS.md .changeset
git commit -m "docs: replacement readiness handshake and recycle fail-safe"
```

---

## Après P1 — backlog (notes from the audit)

Verified findings awaiting work, in recommended order:

1. **CK-004 (P2)** — global shutdown deadline. Stages stack: `ackTimeoutMs` (3s) + exit wait (12s) + signal escalation (~3s) + callback failsafe (12s) ≈ 30s worst case against `timeoutMs: 12s`. Fix: compute a remaining global budget per stage in `ShutdownCoordinator`, enforce in `killWorkerGradually` and the callback failsafe.
2. **CK-006 (P2)** — shutdown callback failures are swallowed (`runShutdownCallbacks` logs, worker still `process.exit(0)`). Fix: metrics counter + event + opt-in exit-code flag (non-zero on cleanup failure — keep opt-in to avoid supervisor restart loops).
3. **CK-007 (P2)** — failure-injection tests for concurrent crash × roll × breaker × shutdown. Extend the Linux `e2e-health` chaos suite; code guards already exist (verified: serialized restart loop, recycling-aware capacity math, `isDead()` re-checks, fork-time breaker check).
4. **CK-008 (P3)** — benchmarks: add a WebSocket workload (echo server; measure throughput + connections dropped during a mid-benchmark `restartWorkers`) and a persistent-HTTP-connections workload; that also answers the analyst's question 6. Then optionally 10/50/100-worker scaling runs.
5. **CK-005 (P3)** — split `shutdown-ack` (received) from `shutdown-complete` (cleanup done) IPC messages; today the worker's `exit` is the real completion signal, so this is observability polish only.
