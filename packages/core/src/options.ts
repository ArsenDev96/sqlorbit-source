/**
 * Configuration for the SQLOrbit collector and analyzer.
 */
export interface SQLOrbitOptions {
  /**
   * Master switch. When omitted, SQLOrbit is enabled only if NODE_ENV is exactly
   * "development" or "test". Any other value (including unset) means disabled.
   */
  enabled?: boolean;
  /**
   * Must be set to `true` in addition to `enabled: true` for SQLOrbit to run
   * when NODE_ENV is anything other than exactly "development" or "test":
   * "production", "prod", "staging", any other value, and unset. Collection
   * there is intentional only; a warning is logged at startup. Default: false.
   */
  allowInProduction?: boolean;
  /** Queries at or above this duration are marked slow. Default: 200 ms. */
  slowQueryThresholdMs?: number;
  /** Maximum retained query events (ring buffer). Default: 5000. */
  maxEvents?: number;
  /** Maximum retained finished request records (ring buffer). Default: 2000. */
  maxRequests?: number;
  /** Maximum stored length of a normalized SQL string. Default: 2000 characters. */
  maxQueryLength?: number;
  /**
   * Raw SQL longer than this is only partially tokenized (the rest is
   * discarded, never stored). Bounds CPU cost for huge bulk statements.
   * Default: 50 000 characters.
   */
  maxInputLength?: number;
  /**
   * @deprecated Removed (SRC-01, K-1). Any value throws {@link SQLOrbitConfigError}. It used to declare that every MariaDB and MySQL connection of the process
   * used UTF-8, and a connection's character set can change in ways SQLOrbit cannot see, so the declaration could be wrong without anyone knowing. On those
   * engines a statement is now always read up to its first non-ASCII character. Remove the option; nothing replaces it.
   */
  mysqlClientEncoding?: never;
  /**
   * Fraction (0..1) of HTTP requests whose queries are captured. Decided once
   * per request so that per-request analysis stays coherent. Queries outside a
   * request are sampled individually. Default: 1.
   */
  sampleRate?: number;
  /** Keep slow and failed queries even from sampled-out requests. Default: true. */
  alwaysCaptureSlowAndFailed?: boolean;
  /** Queries whose *normalized* SQL matches any entry are dropped (strings match by substring). */
  ignoreQueries?: Array<string | RegExp>;
  /** Tuning for the possible-N+1 heuristic. */
  nPlusOne?: {
    /** Minimum executions of the same SELECT fingerprint in one request. Default: 5. */
    minRepeats?: number;
    /** Minimum distinct parameter sets among those executions. Default: 5. */
    minDistinctParameterSets?: number;
    /** Fingerprints or normalized-SQL patterns that are never reported. */
    ignore?: Array<string | RegExp>;
  };
  /** Same SELECT with identical parameters repeated in one request. */
  repeatedIdentical?: {
    /** Default: 5. */
    minRepeats?: number;
  };
}

export interface ResolvedOptions {
  enabled: boolean;
  disabledReason?: string;
  /**
   * Startup warning: SQLOrbit runs outside development/test (`allowInProduction`), or
   * `enabled: true` was refused there. Logged by the SQLOrbit constructor.
   */
  startupWarning?: string;
  slowQueryThresholdMs: number;
  maxEvents: number;
  maxRequests: number;
  maxQueryLength: number;
  maxInputLength: number;
  sampleRate: number;
  alwaysCaptureSlowAndFailed: boolean;
  ignoreQueries: Array<string | RegExp>;
  nPlusOne: { minRepeats: number; minDistinctParameterSets: number; ignore: Array<string | RegExp> };
  repeatedIdentical: { minRepeats: number };
}

/**
 * What every removed way of declaring a MariaDB or MySQL client character set says (SRC-01, K-1): the `mysqlClientEncoding` option,
 * `SQLOrbit.declareMysqlClientEncoding()` and `verifyMysql2ClientEncoding()` in @sqlorbit/mysql2.
 */
export const MYSQL_CLIENT_ENCODING_REMOVED =
  'declaring a MariaDB or MySQL client character set is no longer supported (mysqlClientEncoding, declareMysqlClientEncoding, verifyMysql2ClientEncoding). ' +
  "SQLOrbit cannot observe a connection's effective character set for the life of the connection, so such a declaration could become wrong unseen (SRC-01, K-1). " +
  'Remove the call or option: nothing replaces it. Statements on those engines are read up to their first non-ASCII character; see LIMITATIONS.md.';

export class SQLOrbitConfigError extends Error {
  constructor(message: string) {
    super(`SQLOrbit configuration error: ${message}`);
    this.name = 'SQLOrbitConfigError';
  }
}

/**
 * The own enumerable properties of an options object, copied into an object without a prototype
 * (security assessment SA-05). An option the application did not set reads as `undefined` even
 * when `Object.prototype` has been polluted elsewhere in the process (`{"__proto__": {"enabled":
 * true}}` through a vulnerable merge), so inherited values can never enable SQLOrbit, supply a
 * token or loosen a limit. Anything that is not an object yields an empty one.
 */
export function ownOptions<T extends object>(value: T | null | undefined): Partial<T> {
  const out = Object.create(null) as Record<string, unknown>;
  if (value !== null && typeof value === 'object') for (const key of Object.keys(value)) out[key] = (value as Record<string, unknown>)[key];
  return out as Partial<T>;
}

/** A value's kind for error messages, never the value itself (it could be a secret). */
function kindOf(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'an array';
  const type = typeof value;
  return type === 'object' || type === 'undefined' ? `an ${type}` : `a ${type}`;
}

/**
 * A copy of the elements of an array option (G1 verification finding G1-I4). A missing index (a
 * sparse array such as `[, 'localhost']`) is refused: reading it would fall through to the array's
 * prototype, where a polluted `Array.prototype`, or an array given its own prototype, supplies an
 * entry nobody configured. Later changes to the caller's array do not apply.
 */
export function ownArray(name: string, value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new SQLOrbitConfigError(`${name} must be an array (got ${kindOf(value)})`);
  const out: unknown[] = [];
  for (let i = 0; i < value.length; i++) {
    if (!Object.hasOwn(value, i)) throw new SQLOrbitConfigError(`${name} has no entry at index ${i} (a sparse array); list every entry explicitly`);
    out.push(value[i]);
  }
  return out;
}

/**
 * Checks that an optional callback option is a function (G1-I5), so a wrong type fails at startup
 * instead of with a 500, or silently, once requests arrive.
 */
export function assertOptionalFunction(name: string, value: unknown): void {
  if (value !== undefined && typeof value !== 'function') throw new SQLOrbitConfigError(`${name} must be a function (got ${kindOf(value)})`);
}

/** `ignoreQueries` and `nPlusOne.ignore`: own, dense entries, each a non-empty string or a RegExp. */
function patternList(name: string, value: unknown): Array<string | RegExp> {
  if (value === undefined) return [];
  return ownArray(name, value).map((entry, i) => {
    if (entry instanceof RegExp) return entry;
    if (typeof entry === 'string' && entry !== '') return entry;
    // An empty string is contained in every statement: it would silently ignore them all.
    throw new SQLOrbitConfigError(`${name}[${i}] must be a non-empty string or a RegExp (got ${entry === '' ? 'an empty string' : kindOf(entry)})`);
  });
}

function positiveInt(name: string, value: number | undefined, fallback: number, max: number): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new SQLOrbitConfigError(`${name} must be an integer between 1 and ${max} (got ${String(value)})`);
  }
  return value;
}

/** Resolves defaults and validates. Throws {@link SQLOrbitConfigError} on invalid input. */
/** The only NODE_ENV values treated as development. Everything else, including unset, is production-like. */
const DEVELOPMENT_ENVIRONMENTS = new Set(['development', 'test']);

/** NODE_ENV for messages: a short plain label, never an arbitrary value (it could hold anything). */
function environmentLabel(nodeEnv: string | undefined): string {
  if (nodeEnv === undefined || nodeEnv === '') return 'unset';
  return /^[A-Za-z0-9_.-]{1,32}$/.test(nodeEnv) ? `"${nodeEnv}"` : 'a nonstandard value';
}

export function resolveOptions(input: SQLOrbitOptions = {}, env: NodeJS.ProcessEnv = process.env): ResolvedOptions {
  // Own properties only, here and in the nested objects (SA-05).
  const options = ownOptions(input);
  const nPlusOne = ownOptions(options.nPlusOne);
  const repeatedIdentical = ownOptions(options.repeatedIdentical);
  if (options.enabled !== undefined && typeof options.enabled !== 'boolean') {
    throw new SQLOrbitConfigError(`enabled must be true or false (got ${typeof options.enabled})`);
  }
  if (options.allowInProduction !== undefined && typeof options.allowInProduction !== 'boolean') {
    throw new SQLOrbitConfigError(`allowInProduction must be true or false (got ${typeof options.allowInProduction})`);
  }
  const nodeEnv = Object.hasOwn(env, 'NODE_ENV') ? env.NODE_ENV : undefined;
  const development = nodeEnv !== undefined && DEVELOPMENT_ENVIRONMENTS.has(nodeEnv);
  const label = environmentLabel(nodeEnv);
  let enabled: boolean;
  let disabledReason: string | undefined;
  let startupWarning: string | undefined;
  if (options.enabled === undefined) {
    enabled = development;
    if (!enabled) disabledReason = `NODE_ENV is ${label}; SQLOrbit is enabled by default only when NODE_ENV is "development" or "test"`;
  } else {
    enabled = options.enabled;
    if (!enabled) disabledReason = 'enabled: false';
  }
  // Outside development/test, collection needs a second, explicit opt-in. Unknown and missing
  // NODE_ENV values are treated as production: guessing "development" would fail open.
  if (enabled && !development) {
    if (options.allowInProduction === true) {
      startupWarning =
        `SQLOrbit is enabled while NODE_ENV is ${label} (allowInProduction: true). It records normalized SQL, ` +
        'routes and timings of this process in memory and serves them on its dashboard to authenticated users. ' +
        'Review SECURITY.md before running it in production.';
    } else {
      enabled = false;
      disabledReason = `NODE_ENV is ${label}; outside "development" and "test", SQLOrbit also requires allowInProduction: true`;
      startupWarning = `SQLOrbit stays disabled: enabled is true, but ${disabledReason}.`;
    }
  }

  if ((options as { mysqlClientEncoding?: unknown }).mysqlClientEncoding !== undefined) throw new SQLOrbitConfigError(MYSQL_CLIENT_ENCODING_REMOVED);
  const slow = options.slowQueryThresholdMs ?? 200;
  if (!Number.isFinite(slow) || slow < 0) throw new SQLOrbitConfigError('slowQueryThresholdMs must be a non-negative number');
  const sampleRate = options.sampleRate ?? 1;
  if (!Number.isFinite(sampleRate) || sampleRate < 0 || sampleRate > 1) {
    throw new SQLOrbitConfigError('sampleRate must be between 0 and 1');
  }

  const minRepeats = positiveInt('nPlusOne.minRepeats', nPlusOne.minRepeats, 5, 10_000);
  if (minRepeats < 2) throw new SQLOrbitConfigError('nPlusOne.minRepeats must be at least 2');

  return {
    enabled,
    disabledReason,
    startupWarning,
    slowQueryThresholdMs: slow,
    maxEvents: positiveInt('maxEvents', options.maxEvents, 5000, 1_000_000),
    maxRequests: positiveInt('maxRequests', options.maxRequests, 2000, 1_000_000),
    maxQueryLength: positiveInt('maxQueryLength', options.maxQueryLength, 2000, 1_000_000),
    maxInputLength: positiveInt('maxInputLength', options.maxInputLength, 50_000, 10_000_000),
    sampleRate,
    alwaysCaptureSlowAndFailed: options.alwaysCaptureSlowAndFailed ?? true,
    ignoreQueries: patternList('ignoreQueries', options.ignoreQueries),
    nPlusOne: {
      minRepeats,
      minDistinctParameterSets: positiveInt('nPlusOne.minDistinctParameterSets', nPlusOne.minDistinctParameterSets, minRepeats, 10_000),
      ignore: patternList('nPlusOne.ignore', nPlusOne.ignore),
    },
    repeatedIdentical: {
      minRepeats: positiveInt('repeatedIdentical.minRepeats', repeatedIdentical.minRepeats, 5, 10_000),
    },
  };
}

export function matchesAny(patterns: ReadonlyArray<string | RegExp>, ...candidates: string[]): boolean {
  for (const pattern of patterns) {
    for (const candidate of candidates) {
      if (typeof pattern === 'string') {
        if (candidate.includes(pattern)) return true;
      } else {
        pattern.lastIndex = 0; // a /g or /y RegExp is stateful across .test() calls
        if (pattern.test(candidate)) return true;
      }
    }
  }
  return false;
}
