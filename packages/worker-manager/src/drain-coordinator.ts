import type { Worker } from "node:cluster";
import type { Logger, ResolvedConfig, WorkerMetrics } from "./types";

/**
 * Settle result of a recycle started by {@link DrainCoordinator.recycle}.
 */
export interface RecycleHandle {
  /** Resolves once the recycle settles. `true` = the replacement failed
   * (crashed, hung, or shutdown started) and the old worker was left in
   * service — the caller must not wait for the old worker's exit. */
  readonly settled: Promise<boolean>;
}

/**
 * Drains replaced workers in a bounded way: notify via IPC, disconnect, then
 * escalate SIGTERM → SIGKILL if the worker does not exit on its own.
 * Used by age-based recycling (via Orchestrator.handleWorkerRecycle) and by
 * hot restarts (restartWorkers → awaitBoundedWorkerExit).
 *
 * A replacement that fails (exit before it could take over) or hangs at boot
 * never causes the old worker to be drained: the recycle is cancelled instead
 * (a hung fork is SIGKILLed), and the bookkeeping lives in the Orchestrator
 * via its pendingReplacements map.
 */
export class DrainCoordinator {
  private readonly cfg: ResolvedConfig;
  private readonly log: Logger | null;
  private readonly metrics: WorkerMetrics;
  private readonly isShuttingDown: () => boolean;
  private readonly shutdownType: string;

  // Replacement id → settle fn for in-flight recycles (shutdown settles all).
  private readonly inFlightRecycles = new Map<number, (cancelled: boolean) => void>();
  // Replacement id → armed readiness gate (populated when the handshake is on).
  private readonly awaitingReady = new Map<number, { drain: () => void; timer: NodeJS.Timeout }>();

  constructor(
    cfg: ResolvedConfig,
    log: Logger | null,
    metrics: WorkerMetrics,
    deps: { isShuttingDown: () => boolean },
  ) {
    this.cfg = cfg;
    this.log = log;
    this.metrics = metrics;
    this.isShuttingDown = deps.isShuttingDown;
    this.shutdownType = `${cfg.shutdown.messagePrefix}:shutdown`;
  }

  /**
   * Budget for a recycled/replaced worker to exit on its own: the full
   * shutdown escalation window (graceful timeout + signal delays) plus a
   * margin, after which it is force-killed.
   */
  private get workerDrainBudgetMs(): number {
    return this.cfg.shutdown.timeoutMs + this.cfg.shutdown.sigtermDelayMs + this.cfg.shutdown.sigintDelayMs + 5_000;
  }

  /**
   * Drain orchestration for a replaced worker: watch the replacement's
   * "online" (drain the old worker) and "exit" (replacement died at boot —
   * drain anyway) events, with a bounded failsafe for a replacement that
   * never reaches either.
   */
  recycle(oldWorker: Worker, newWorker: Worker, onSettled?: (cancelled: boolean) => void): RecycleHandle {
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
      onSettled?.(cancelled);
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

    // Drain the old worker once the replacement is online — gated on the
    // explicit ready signal when the readiness handshake is enabled, with the
    // configured ceiling for apps that never signal (non-adopting or wedged
    // at init).
    newWorker.once("online", () => {
      replacementOnline = true;
      if (this.isShuttingDown()) {
        finish(true);
        return;
      }
      if (settled) return;
      if (this.cfg.restart.readinessTimeoutMs > 0) {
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

  /** Settle every in-flight recycle at shutdown start: the shutdown sequence
   * owns all workers from that point, and a roll awaiting a settle must not
   * hang past shutdown initiation. */
  settleAllForShutdown(): void {
    for (const finish of [...this.inFlightRecycles.values()]) finish(true);
  }

  /** A replacement signalled readiness: drain the old worker it replaces. */
  replacementReady(replacementWorkerId: number): void {
    const gate = this.awaitingReady.get(replacementWorkerId);
    if (!gate) return;
    this.awaitingReady.delete(replacementWorkerId);
    clearTimeout(gate.timer);
    gate.drain();
  }

  /**
   * Wait for a recycled worker to exit during a hot restart, with a bounded
   * wait: if the worker outlives the total shutdown budget (graceful timeout
   * + signal delays) plus a margin, force-kill it so the rolling restart
   * cannot deadlock on an "exit" event that never arrives (e.g. replacement
   * never came online and the drain escalation in `recycle` never armed).
   *
   * Implemented with an explicit setTimeout race instead of
   * `once(worker, "exit", { signal: AbortSignal.timeout(ms) })` because
   * AbortSignal.timeout is backed by native timers that never fire under
   * vitest fake timers.
   */
  async awaitBoundedWorkerExit(worker: Worker): Promise<void> {
    // The worker may have died between the snapshot and this call: its "exit"
    // event already fired, so waiting for it would stall for the full budget.
    if (worker.isDead()) return;

    const exitWaitMs = this.workerDrainBudgetMs;

    await new Promise<void>((resolve) => {
      let settled = false;
      let graceTimer: NodeJS.Timeout | undefined;

      const settle = () => {
        if (settled) return;
        settled = true;
        clearTimeout(waitTimer);
        if (graceTimer) clearTimeout(graceTimer);
        worker.removeListener("exit", onExit);
        worker.removeListener("exit", onGracePeriodExit);
        resolve();
      };

      const onExit = () => settle();
      const onGracePeriodExit = () => settle();

      const waitTimer = setTimeout(() => {
        this.log?.warn("Old worker did not exit in time during restart, forcing kill", {
          workerId: worker.id,
          pid: worker.process.pid ?? 0,
        });
        try {
          if (!worker.isDead()) {
            worker.process.kill("SIGKILL");
            this.metrics.forcedKills++;
          }
        } catch {
          /* already dead */
        }
        // Best-effort: give the force-killed worker a short grace period to
        // emit "exit" before moving on to the next worker in the roll.
        graceTimer = setTimeout(settle, 2_000);
        graceTimer.unref();
        worker.once("exit", onGracePeriodExit);
      }, exitWaitMs);
      waitTimer.unref();

      worker.once("exit", onExit);
    });
  }

  /**
   * Drain a recycled worker: request shutdown, disconnect, then escalate to
   * SIGTERM and SIGKILL if the worker does not exit on its own.
   */
  private drainRecycledWorker(oldWorker: Worker): void {
    // A worker can exit concurrently with the drain: its IPC write then fails
    // with 'write EPIPE'/'channel closed', which Node surfaces as an ASYNC
    // 'error' event on worker.process (child_process._send) — after the sync
    // try/catch below has passed, and fatal to the primary without a
    // listener. Route send errors to a no-op callback (Worker.send delegates
    // to process.send, which routes send errors to a callback when given)
    // and keep a no-op 'error' listener on the process for the worker's
    // remaining lifetime: disconnect()'s internal send accepts no callback,
    // so its failure can only be absorbed by the listener (same pattern as
    // ShutdownCoordinator.initiateShutdown).
    const swallowError = (): void => {};
    oldWorker.process.on("error", swallowError);

    try {
      oldWorker.send({ type: this.shutdownType }, swallowError);
      if (!oldWorker.isDead()) oldWorker.disconnect();
    } catch {
      /* worker already dead */
    }

    if (oldWorker.isDead()) return;

    // Escalate on the same budget as a coordinated shutdown: the worker keeps
    // its full graceful window (shutdown.timeoutMs) before SIGTERM, then the
    // same SIGTERM→SIGINT→SIGKILL escalation window (sigtermDelayMs +
    // sigintDelayMs) before SIGKILL — matching what
    // ShutdownCoordinator.killWorkerGradually would spend on it.
    // Calling disconnect() again is a no-op on an already-disconnected
    // worker, so we must escalate to signals to prevent a stuck worker
    // from leaking.
    //
    // The sigkillTimer's exit listener is registered inside the
    // forceKillTimer callback — so if the worker exits after SIGTERM
    // (before the SIGKILL window), the timer is cleared. Both
    // listeners use once(), so no listener accumulation across recycles.
    const forceKillTimer = setTimeout(() => {
      if (!oldWorker.isDead() && !this.isShuttingDown()) {
        try {
          oldWorker.process.kill("SIGTERM");
        } catch {
          /* already dead */
        }
        const sigkillTimer = setTimeout(() => {
          if (!oldWorker.isDead() && !this.isShuttingDown()) {
            try {
              oldWorker.process.kill("SIGKILL");
              this.metrics.forcedKills++;
            } catch {
              /* already dead */
            }
          }
        }, this.cfg.shutdown.sigtermDelayMs + this.cfg.shutdown.sigintDelayMs);
        sigkillTimer.unref();
        oldWorker.once("exit", () => clearTimeout(sigkillTimer));
      }
    }, this.cfg.shutdown.timeoutMs);
    forceKillTimer.unref();
    oldWorker.once("exit", () => clearTimeout(forceKillTimer));
  }
}
