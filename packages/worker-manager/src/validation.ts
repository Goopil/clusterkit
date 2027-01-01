import type {
  HealthConfig,
  OrchestratorConfig,
  ResolvedConfig,
  RestartConfig,
  ShutdownConfig,
  WorkersConfig,
} from "./types";

// ============================================================================
// Error
// ============================================================================

export class WorkerManagerValidationError extends Error {
  constructor(
    public readonly field: string,
    message: string,
  ) {
    super(`Invalid option '${field}': ${message}`);
    this.name = "WorkerManagerValidationError";
    Error.captureStackTrace?.(this, WorkerManagerValidationError);
  }
}

// ============================================================================
// Helpers
// ============================================================================

function assertRange(val: unknown, field: string, min: number, max: number): void {
  if (!Number.isFinite(val) || (val as number) < min || (val as number) > max) {
    const maxStr = max === Infinity ? "+∞" : String(max);
    throw new WorkerManagerValidationError(field, `must be a finite number between ${min} and ${maxStr} (got ${val})`);
  }
}

function assertPositiveInteger(val: unknown, field: string): void {
  if (!Number.isInteger(val) || (val as number) < 1) {
    throw new WorkerManagerValidationError(field, `must be a positive integer >= 1 (got ${val})`);
  }
}

function assertNonNegativeInteger(val: unknown, field: string): void {
  if (!Number.isInteger(val) || (val as number) < 0) {
    throw new WorkerManagerValidationError(field, `must be a non-negative integer (got ${val})`);
  }
}

function assertPlainObject(val: unknown, field: string): void {
  if (val === undefined) {
    return;
  }
  if (val === null || typeof val !== "object" || Array.isArray(val)) {
    throw new WorkerManagerValidationError(field, "must be a plain object");
  }
}

const FORBIDDEN_ENV_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Reject env objects carrying prototype-pollution keys (`__proto__`,
 * `constructor`, `prototype`) with a `WorkerManagerValidationError`.
 *
 * `Object.keys` only enumerates own enumerable properties, so a `__proto__`
 * set through the object-literal syntax (prototype assignment, not a real
 * property) is invisible here — which is the safe case.
 */
export function assertSafeEnvObject(env: Record<string, string | undefined> | undefined, source: string): void {
  const bad = env && Object.keys(env).find((key) => FORBIDDEN_ENV_KEYS.has(key));
  if (bad) {
    throw new WorkerManagerValidationError(source, `contains forbidden key '${bad}'`);
  }
}

// ============================================================================
// Sub-validators
// ============================================================================

const DANGEROUS_ARG_PATTERNS = [
  /^--require(?:[=\s]|$)/,
  /^--eval(?:[=\s]|$)/,
  /^--print(?:[=\s]|$)/,
  /^--inspect(?:-brk|-port|[=\s]|$)/,
  /^--import(?:[=\s]|$)/,
  /^--(?:experimental-)?loader(?:[=\s]|$)/,
  // Prefix match covers flag variants sharing the same side effect
  // (--cpu-prof-dir, --heap-prof-name, --report-dir, --report-signal, ...).
  /^--(?:tls-keylog|cpu-prof|heap-prof|report-|diagnostic-dir|redirect-warnings)/,
  /^-r(?:$|\s)/,
  /^-e(?:$|\s)/,
  /^-p(?:$|\s)/,
];

function validateExecArgv(execArgv: unknown): void {
  if (execArgv === undefined) {
    return;
  }
  if (!Array.isArray(execArgv)) {
    throw new WorkerManagerValidationError("workers.execArgv", "must be an array of strings");
  }
  const hasInvalidArg = execArgv.some((arg) => typeof arg !== "string" || !arg.trim());
  if (hasInvalidArg) {
    throw new WorkerManagerValidationError("workers.execArgv", "must contain only non-empty strings");
  }
  const dangerousArg = execArgv.find((arg) => DANGEROUS_ARG_PATTERNS.some((p) => p.test(arg.trim())));
  if (dangerousArg) {
    throw new WorkerManagerValidationError(
      "workers.execArgv",
      `contains a potentially dangerous flag '${dangerousArg}' (--require, --eval, --inspect, etc. are blocked)`,
    );
  }
}

function validateWorkersOptions(workers: WorkersConfig): void {
  if (workers.count !== undefined && workers.count !== "auto") {
    assertPositiveInteger(workers.count, "workers.count");
  }
  if (workers.maxAgeMs !== undefined && workers.maxAgeMs !== 0) {
    assertRange(workers.maxAgeMs, "workers.maxAgeMs", 1_000, Infinity);
  }
  if (workers.maxRssMb !== undefined) {
    assertNonNegativeInteger(workers.maxRssMb, "workers.maxRssMb");
  }
  if (workers.env !== undefined && (typeof workers.env !== "object" || Array.isArray(workers.env))) {
    throw new WorkerManagerValidationError("workers.env", "must be a plain object");
  }
  assertSafeEnvObject(workers.env, "workers.env");
  if (workers.env && "NODE_OPTIONS" in workers.env) {
    process.emitWarning(
      "workers.env contains NODE_OPTIONS — it can bypass execArgv restrictions (--require is allowed in NODE_OPTIONS). Avoid it.",
      "ClusterKitSecurityWarning",
    );
  }
  validateExecArgv(workers.execArgv);
}

function validateRestartOptions(restart: RestartConfig): void {
  if (restart.crashThreshold !== undefined) {
    assertPositiveInteger(restart.crashThreshold, "restart.crashThreshold");
  }
  if (restart.crashWindowMs !== undefined) {
    assertRange(restart.crashWindowMs, "restart.crashWindowMs", 1_000, 600_000);
  }
  if (restart.backoffMs !== undefined) {
    assertRange(restart.backoffMs, "restart.backoffMs", 0, 60_000);
  }
  if (restart.maxBackoffMs !== undefined) {
    assertRange(restart.maxBackoffMs, "restart.maxBackoffMs", 1_000, 300_000);
  }
  if (restart.backoffMultiplier !== undefined) {
    assertRange(restart.backoffMultiplier, "restart.backoffMultiplier", 1, 10);
  }
  if (restart.stabilityWindowMs !== undefined) {
    assertRange(restart.stabilityWindowMs, "restart.stabilityWindowMs", 0, 600_000);
  }
  if (restart.bootFailQuarantine !== undefined) {
    if (!Number.isInteger(restart.bootFailQuarantine) || restart.bootFailQuarantine < 0) {
      throw new WorkerManagerValidationError("restart.bootFailQuarantine", "must be a non-negative integer");
    }
  }
  if (restart.readinessTimeoutMs !== undefined) {
    if (!Number.isInteger(restart.readinessTimeoutMs) || restart.readinessTimeoutMs < 0) {
      throw new WorkerManagerValidationError("restart.readinessTimeoutMs", "must be a non-negative integer");
    }
  }
}

function validateShutdownOptions(shutdown: ShutdownConfig): void {
  if (shutdown.timeoutMs !== undefined) {
    assertRange(shutdown.timeoutMs, "shutdown.timeoutMs", 1_000, 60_000);
  }
  if (shutdown.ackTimeoutMs !== undefined) {
    assertRange(shutdown.ackTimeoutMs, "shutdown.ackTimeoutMs", 500, 30_000);
  }
  if (shutdown.sigtermDelayMs !== undefined) {
    assertRange(shutdown.sigtermDelayMs, "shutdown.sigtermDelayMs", 100, 10_000);
  }
  if (shutdown.sigintDelayMs !== undefined) {
    assertRange(shutdown.sigintDelayMs, "shutdown.sigintDelayMs", 100, 10_000);
  }
  if (shutdown.messagePrefix !== undefined) {
    if (typeof shutdown.messagePrefix !== "string" || !shutdown.messagePrefix.trim()) {
      throw new WorkerManagerValidationError("shutdown.messagePrefix", "must be a non-empty string");
    }
    if (shutdown.messagePrefix.includes(":")) {
      throw new WorkerManagerValidationError("shutdown.messagePrefix", "must not contain ':' (reserved separator)");
    }
  }
}

function validateHealthOptions(health: HealthConfig): void {
  if (health.heartbeatMs !== undefined) {
    assertNonNegativeInteger(health.heartbeatMs, "health.heartbeatMs");
    if (health.heartbeatMs > 0 && health.heartbeatMs < 100) {
      throw new WorkerManagerValidationError("health.heartbeatMs", "must be >= 100 when enabled (IPC protection)");
    }
  }
  if (health.wedgedTimeoutMs !== undefined) {
    assertNonNegativeInteger(health.wedgedTimeoutMs, "health.wedgedTimeoutMs");
  }
  if (health.degradedAfterMs !== undefined) {
    assertNonNegativeInteger(health.degradedAfterMs, "health.degradedAfterMs");
  }
  if (health.maxEventLoopLagMs !== undefined) {
    assertNonNegativeInteger(health.maxEventLoopLagMs, "health.maxEventLoopLagMs");
  }
  if (health.lagRecycleBeats !== undefined) {
    if (!Number.isInteger(health.lagRecycleBeats) || health.lagRecycleBeats < 1) {
      throw new WorkerManagerValidationError("health.lagRecycleBeats", "must be an integer >= 1");
    }
  }
  if (health.lagSpikeMs !== undefined) {
    assertNonNegativeInteger(health.lagSpikeMs, "health.lagSpikeMs");
  }
}

function validateCrossFieldConstraints(resolved: ResolvedConfig): void {
  const totalKillDelay = resolved.shutdown.sigtermDelayMs + resolved.shutdown.sigintDelayMs;
  if (totalKillDelay >= resolved.shutdown.timeoutMs) {
    throw new WorkerManagerValidationError(
      "shutdown.timeoutMs",
      `must be greater than shutdown.sigtermDelayMs + shutdown.sigintDelayMs (${totalKillDelay}ms)`,
    );
  }
  if (resolved.shutdown.ackTimeoutMs >= resolved.shutdown.timeoutMs) {
    throw new WorkerManagerValidationError(
      "shutdown.ackTimeoutMs",
      `must be less than shutdown.timeoutMs (${resolved.shutdown.timeoutMs}ms)`,
    );
  }
  if (resolved.restart.backoffMs > resolved.restart.maxBackoffMs) {
    throw new WorkerManagerValidationError(
      "restart.maxBackoffMs",
      `must be greater than or equal to restart.backoffMs (${resolved.restart.backoffMs}ms)`,
    );
  }
  if ((resolved.health.wedgedTimeoutMs ?? 0) > 0) {
    if ((resolved.health.heartbeatMs ?? 0) <= 0) {
      throw new WorkerManagerValidationError("health.wedgedTimeoutMs", "requires health.heartbeatMs > 0");
    }
    if (resolved.health.wedgedTimeoutMs < 2 * resolved.health.heartbeatMs) {
      throw new WorkerManagerValidationError(
        "health.wedgedTimeoutMs",
        `must be >= 2 × health.heartbeatMs (${resolved.health.heartbeatMs}ms)`,
      );
    }
  }
  if ((resolved.health.maxEventLoopLagMs ?? 0) > 0 && (resolved.health.heartbeatMs ?? 0) <= 0) {
    throw new WorkerManagerValidationError("health.maxEventLoopLagMs", "requires health.heartbeatMs > 0");
  }
  if (resolved.health.lagSpikeMs > 0 && resolved.health.heartbeatMs <= 0) {
    throw new WorkerManagerValidationError("health.lagSpikeMs", "requires health.heartbeatMs > 0");
  }
}

// ============================================================================
// Validate + apply defaults
// ============================================================================

const DEFAULTS = {
  logger: null,
  workers: {
    count: "auto" as const,
    env: undefined,
    execArgv: undefined,
    maxAgeMs: 0,
    maxRssMb: 0,
  },
  restart: {
    crashThreshold: 5,
    crashWindowMs: 60_000,
    backoffMs: 1_000,
    maxBackoffMs: 30_000,
    backoffMultiplier: 2,
    stabilityWindowMs: 30_000,
    bootFailQuarantine: 0,
    readinessTimeoutMs: 0,
  },
  shutdown: {
    timeoutMs: 12_000,
    ackTimeoutMs: 3_000,
    messagePrefix: "__wm",
    sigtermDelayMs: 2_000,
    sigintDelayMs: 1_000,
  },
  health: {
    heartbeatMs: 0,
    wedgedTimeoutMs: 0,
    degradedAfterMs: 0,
    maxEventLoopLagMs: 0,
    lagRecycleBeats: 3,
    lagSpikeMs: 0,
  },
  clusterModule: undefined,
} satisfies ResolvedConfig;

const ALLOWED_ROOT_KEYS = new Set(["logger", "workers", "restart", "shutdown", "health", "clusterModule"]);

// Known keys per config section, used to warn about misplaced or unknown
// section keys (e.g. `health.maxRssMb` — the option lives in `workers`).
const KNOWN_SECTION_KEYS: Record<string, Set<string>> = {
  workers: new Set(["count", "env", "execArgv", "maxAgeMs", "maxRssMb"]),
  restart: new Set([
    "crashThreshold",
    "crashWindowMs",
    "backoffMs",
    "maxBackoffMs",
    "backoffMultiplier",
    "stabilityWindowMs",
    "bootFailQuarantine",
    "readinessTimeoutMs",
  ]),
  shutdown: new Set(["timeoutMs", "ackTimeoutMs", "messagePrefix", "sigtermDelayMs", "sigintDelayMs"]),
  health: new Set([
    "heartbeatMs",
    "wedgedTimeoutMs",
    "degradedAfterMs",
    "maxEventLoopLagMs",
    "lagRecycleBeats",
    "lagSpikeMs",
  ]),
};

const KEY_TO_SECTION: Map<string, string> = new Map();
for (const [section, keys] of Object.entries(KNOWN_SECTION_KEYS)) {
  for (const key of keys) {
    KEY_TO_SECTION.set(key, section);
  }
}

function warnUnknownSectionKeys(section: string, value: Record<string, unknown>): void {
  for (const key of Object.keys(value)) {
    if (KNOWN_SECTION_KEYS[section].has(key)) continue;
    // Keys in KEY_TO_SECTION are known in exactly one section; a key that is
    // unknown in `section` therefore always suggests a different section.
    const otherSection = KEY_TO_SECTION.get(key);
    const hint = otherSection ? ` — did you mean '${otherSection}.${key}'?` : "";
    process.emitWarning(
      `Unknown option '${section}.${key}'${hint} The option will be ignored.`,
      "ClusterKitConfigWarning",
    );
  }
}

export function validateConfig(config: OrchestratorConfig = {}): ResolvedConfig {
  const configRecord = config as Record<string, unknown>;
  const unsupportedField = Object.keys(configRecord).find((key) => !ALLOWED_ROOT_KEYS.has(key));
  if (unsupportedField) {
    throw new WorkerManagerValidationError(unsupportedField, "is not a supported option");
  }

  assertPlainObject(config.workers, "workers");
  assertPlainObject(config.restart, "restart");
  assertPlainObject(config.shutdown, "shutdown");
  assertPlainObject(config.health, "health");

  const workers = config.workers ?? {};
  const restart = config.restart ?? {};
  const shutdown = config.shutdown ?? {};
  const health = config.health ?? {};

  warnUnknownSectionKeys("workers", workers);
  warnUnknownSectionKeys("restart", restart);
  warnUnknownSectionKeys("shutdown", shutdown);
  warnUnknownSectionKeys("health", health);

  validateWorkersOptions(workers);
  validateRestartOptions(restart);
  validateShutdownOptions(shutdown);
  validateHealthOptions(health);

  const resolvedConfig: ResolvedConfig = {
    logger: config.logger ?? DEFAULTS.logger,
    clusterModule: config.clusterModule,
    workers: {
      count: workers.count ?? DEFAULTS.workers.count,
      env: workers.env ?? DEFAULTS.workers.env,
      execArgv: workers.execArgv ?? DEFAULTS.workers.execArgv,
      maxAgeMs: workers.maxAgeMs ?? DEFAULTS.workers.maxAgeMs,
      maxRssMb: workers.maxRssMb ?? DEFAULTS.workers.maxRssMb,
    },
    restart: {
      crashThreshold: restart.crashThreshold ?? DEFAULTS.restart.crashThreshold,
      crashWindowMs: restart.crashWindowMs ?? DEFAULTS.restart.crashWindowMs,
      backoffMs: restart.backoffMs ?? DEFAULTS.restart.backoffMs,
      maxBackoffMs: restart.maxBackoffMs ?? DEFAULTS.restart.maxBackoffMs,
      backoffMultiplier: restart.backoffMultiplier ?? DEFAULTS.restart.backoffMultiplier,
      stabilityWindowMs: restart.stabilityWindowMs ?? DEFAULTS.restart.stabilityWindowMs,
      bootFailQuarantine: restart.bootFailQuarantine ?? DEFAULTS.restart.bootFailQuarantine,
      readinessTimeoutMs: restart.readinessTimeoutMs ?? DEFAULTS.restart.readinessTimeoutMs,
    },
    shutdown: {
      timeoutMs: shutdown.timeoutMs ?? DEFAULTS.shutdown.timeoutMs,
      ackTimeoutMs: shutdown.ackTimeoutMs ?? DEFAULTS.shutdown.ackTimeoutMs,
      messagePrefix: shutdown.messagePrefix ?? DEFAULTS.shutdown.messagePrefix,
      sigtermDelayMs: shutdown.sigtermDelayMs ?? DEFAULTS.shutdown.sigtermDelayMs,
      sigintDelayMs: shutdown.sigintDelayMs ?? DEFAULTS.shutdown.sigintDelayMs,
    },
    health: {
      heartbeatMs: health.heartbeatMs ?? DEFAULTS.health.heartbeatMs,
      wedgedTimeoutMs: health.wedgedTimeoutMs ?? DEFAULTS.health.wedgedTimeoutMs,
      degradedAfterMs: health.degradedAfterMs ?? DEFAULTS.health.degradedAfterMs,
      maxEventLoopLagMs: health.maxEventLoopLagMs ?? DEFAULTS.health.maxEventLoopLagMs,
      lagRecycleBeats: health.lagRecycleBeats ?? DEFAULTS.health.lagRecycleBeats,
      lagSpikeMs: health.lagSpikeMs ?? DEFAULTS.health.lagSpikeMs,
    },
  };

  validateCrossFieldConstraints(resolvedConfig);

  return resolvedConfig;
}
