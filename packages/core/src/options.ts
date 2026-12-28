import { largestRecordBytes } from './store/event-store';

/**
 * Configuration for the SQLOrbit collector and analyzer.
 */
export interface SQLOrbitOptions {
  /**
   * Operating profile (M4): which defaults apply to the options below that are not set. `"development"` (the default)
   * keeps the defaults documented on each option. `"production"` (experimental, pending qualification) applies the
   * conservative defaults in {@link PRODUCTION_PROFILE_DEFAULTS}: sampling 5 % of requests, smaller retention and
   * pending-query bounds, a smaller exceptional-capture budget, overload protection on and restricted capture (no SQL
   * text, process-local fingerprints, no request paths). An option set explicitly always wins over the profile.
   *
   * A profile never enables SQLOrbit: `enabled` and, outside NODE_ENV "development"/"test", `allowInProduction: true` are
   * still required, exactly as without a profile.
   */
  profile?: SQLOrbitProfile;
  /**
   * What is retained about each query and request (M4). `"full"`: normalized SQL (truncated to `maxQueryLength`), its
   * deterministic fingerprint and the normalized request path, as before M4. `"restricted"`: no SQL text is retained (a
   * fixed label and the statement type instead), fingerprints are keyed with a random per-process key (stable only within
   * the process, so a guessed statement cannot be confirmed by computing its fingerprint), request paths are not retained
   * (only the route template the framework reports), and failed queries keep only their error category. Timings,
   * counts, statement types, failure categories and the N+1 and repeated-query heuristics stay available. Default:
   * `"full"`, or `"restricted"` with `profile: "production"`.
   */
  capture?: SQLOrbitCapture;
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
   * Budget, in accounted bytes, for the diagnostic data the store retains: query events, interned fingerprints (SQL
   * text) and request records, each shared entry counted once (M2). Over it, the oldest event or request record is
   * removed and counted (`evictedForBudget`, `requestsEvictedForBudget`). It applies together with `maxEvents` and
   * `maxRequests`; whichever bound is reached first applies.
   *
   * Accounted bytes are a deterministic estimate (fixed per-object costs plus 2 bytes per character), not a
   * measurement: this is not a limit on process memory or on the heap. Temporary allocations while recording or
   * building a snapshot, the analysis and snapshot caches, adapters' in-flight entries and V8's own overhead are not
   * included (LIMITATIONS.md). An integer from 1 MiB (1 048 576) to 64 GiB, and at least what one query with SQL of
   * `maxQueryLength` characters can add (`largestRecordBytes`). Default: 32 MiB (33 554 432) or 1 KiB per allowed event
   * and request record (`maxEvents` + `maxRequests`), whichever is more (`defaultRetainedBytes`). With every other option
   * at its default this is more than the store can be accounted, so a default configuration retains what it did before.
   */
  maxRetainedBytes?: number;
  /**
   * Queries in flight that adapters keep a pairing entry for, across all adapters, DataSources, runners and Knex
   * instances of this SQLOrbit instance (M2). Past it, the oldest entry is released and counted (`pendingEvicted`);
   * the query itself is not affected, and its completion is recorded without a request or not at all (see the
   * adapter's documentation). Per-adapter limits such as TypeORM `maxPendingPerRunner` still apply. An integer from 1
   * to 1 000 000. Default: 10 000. This is an entry count, not a memory budget.
   */
  maxPendingQueries?: number;
  /**
   * Age after which an adapter's entry for a query in flight is released and counted (`pendingExpired`), so a query
   * that never completes does not keep it until it is displaced (M3). The query itself is not affected; a completion
   * that arrives later is recorded without a request, or not at all, as for any released entry (never paired with
   * another query). Checked when an entry is admitted and once per second by the overload monitor; no timer per query.
   * An integer from 1 000 (1 s) to 86 400 000 (24 h). Default: 900 000 (15 min).
   */
  maxPendingAgeMs?: number;
  /**
   * Budget, in estimated bytes, for building one analysis (snapshot, details) and for keeping it cached (M3). Before a
   * build, its working set is estimated from the retained counts (`ANALYSIS_BUILD_BYTE_ESTIMATES`); when that is over
   * this budget, only the newest events (and the requests of that window) that fit are analyzed, and the snapshot says
   * so (`analysis.complete: false`, counter `analysisPartial`). A built analysis is cached only within this budget too.
   * An estimate, not a limit on memory: the JSON response, V8 overhead and anything outside the analysis are not in it.
   * An integer from 1 MiB to 64 GiB. Default: `maxRetainedBytes` (so the M2 cache budget is unchanged). At the default
   * limits every analysis is complete.
   */
  maxAnalysisBytes?: number;
  /**
   * Bounds the queries kept from sampled-out requests because they were slow or failed (`alwaysCaptureSlowAndFailed`),
   * across this SQLOrbit instance (M3, PRD-03): a token bucket of `burst` captures, refilled at `perSecond`. A slow or
   * failed query of a sampled-out request finding the bucket empty is not recorded and is counted
   * (`exceptionalSkipped`); its request is marked as having uncaptured queries. Decided before any SQL is read. Queries
   * of sampled requests are not affected. Defaults: 100 per second, burst 200; each an integer from 1 to 1 000 000.
   */
  exceptionalCapture?: {
    perSecond?: number;
    burst?: number;
  };
  /**
   * Automatic protection under resource pressure (M3, PRD-04). Once per second (one unreferenced timer, started with
   * the first recorded query or request and stopped by `close()`) SQLOrbit reads three signals: event-loop delay (99th
   * percentile over the last second), V8 heap use relative to its limit, and queries offered to `record()` per
   * second. When any is at or above its threshold for 3 consecutive checks, collection is suspended: queries are
   * counted (`droppedWhileSuspended`) and not recorded; the application's queries are not affected. Collection resumes
   * after a minimum suspension (30 s, doubled for each new suspension within 10 min, at most 10 min) once all three
   * signals have stayed below 70 % of their thresholds for 5 consecutive checks. State and counters are in
   * `sqlOrbit.resources().collection` and the snapshot.
   */
  overload?: {
    /** Default: false; true with `profile: "production"` (M4; M3 defaulted to true). */
    enabled?: boolean;
    /** Event-loop delay threshold, in ms: an integer from 10 to 60 000. Default: 1 000. */
    eventLoopDelayMs?: number;
    /** Heap use threshold, as a fraction of V8's heap limit: from 0.1 to 0.99. Default: 0.9. */
    heapUsedRatio?: number;
    /** Queries offered per second: an integer from 100 to 10 000 000. Default: 20 000. */
    queriesPerSecond?: number;
  };
  /**
   * @deprecated Removed (SRC-01, K-1). Any value throws {@link SQLOrbitConfigError}. It used to declare that every MariaDB and MySQL connection of the process
   * used UTF-8, and a connection's character set can change in ways SQLOrbit cannot see, so the declaration could be wrong without anyone knowing. On those
   * engines a statement is now always read up to its first non-ASCII character. Remove the option; nothing replaces it.
   */
  mysqlClientEncoding?: never;
  /**
   * Fraction (0..1) of HTTP requests whose queries are captured. Decided once
   * per request so that per-request analysis stays coherent. Queries outside a
   * request are sampled individually. Default: 1 (0.05 with `profile: "production"`).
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

/** Operating profiles (M4). */
export type SQLOrbitProfile = 'development' | 'production';
/** Capture policies (M4). */
export type SQLOrbitCapture = 'full' | 'restricted';

export interface ResolvedOptions {
  enabled: boolean;
  /** The operating profile whose defaults applied (M4). */
  profile: SQLOrbitProfile;
  /** The capture policy (M4). */
  capture: SQLOrbitCapture;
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
  maxRetainedBytes: number;
  maxPendingQueries: number;
  maxPendingAgeMs: number;
  maxAnalysisBytes: number;
  exceptionalCapture: { perSecond: number; burst: number };
  overload: { enabled: boolean; eventLoopDelayMs: number; heapUsedRatio: number; queriesPerSecond: number };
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

function positiveInt(name: string, value: number | undefined, fallback: number, max: number, min = 1): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < min || value > max) {
    // A number is shown; any other value only by its kind (it could be a secret; M3, as TypeORM's maxPendingPerRunner since M1).
    throw new SQLOrbitConfigError(`${name} must be an integer between ${min} and ${max} (got ${typeof value === 'number' ? String(value) : kindOf(value)})`);
  }
  return value;
}

/**
 * Range of `maxRetainedBytes` (M2). `default` is the floor of the default; `perEntry` scales it with the entry limits
 * (see {@link defaultRetainedBytes}).
 */
export const RETAINED_BYTES_LIMITS = { min: 1_048_576, default: 33_554_432, perEntry: 1024, max: 68_719_476_736 } as const;

/**
 * The default `maxRetainedBytes`: 32 MiB, or 1 KiB per event and request record allowed by `maxEvents` and
 * `maxRequests` if that is more. An event of a short or repeated statement is accounted well below 1 KiB, so raising
 * the entry limits keeps retaining that many such events; what the default bounds is long distinct SQL, whose text
 * the entry limits alone let grow to `maxEvents` × `maxQueryLength` characters.
 */
export function defaultRetainedBytes(maxEvents: number, maxRequests: number): number {
  return Math.max(RETAINED_BYTES_LIMITS.default, RETAINED_BYTES_LIMITS.perEntry * (maxEvents + maxRequests));
}
/**
 * Defaults of `profile: "production"` (M4, experimental), for every option it changes; an option set explicitly wins. Chosen
 * from the M2 and M3 measurements (PERFORMANCE.md): with the profile's entry limits, 2 000 events and 1 000 request records
 * of restricted capture were accounted at about 1.2 MB, and full capture of 2 000 distinct 500-character statements needs
 * under 4 MB, so `maxRetainedBytes` 16 MiB leaves the entry limits in charge; `maxInputLength` 10 000 bounds tokenizer work per statement, and
 * the exceptional budget keeps at most 10 slow or failed queries per second of sampled-out requests.
 */
export const PRODUCTION_PROFILE_DEFAULTS = Object.freeze({
  sampleRate: 0.05,
  maxEvents: 2000,
  maxRequests: 1000,
  maxQueryLength: 500,
  maxInputLength: 10_000,
  maxRetainedBytes: 16_777_216,
  maxPendingQueries: 2000,
  maxPendingAgeMs: 300_000,
  exceptionalCapture: Object.freeze({ perSecond: 10, burst: 50 }),
  overloadEnabled: true,
  capture: 'restricted' as SQLOrbitCapture,
});

/** Range and default of `maxPendingQueries` (M2). */
export const PENDING_QUERIES_LIMITS = { min: 1, default: 10_000, max: 1_000_000 } as const;
/** Range and default of `maxPendingAgeMs` (M3). */
export const PENDING_AGE_LIMITS = { min: 1000, default: 900_000, max: 86_400_000 } as const;
/** Ranges and defaults of `exceptionalCapture` (M3). */
export const EXCEPTIONAL_CAPTURE_LIMITS = { perSecond: { min: 1, default: 100, max: 1_000_000 }, burst: { min: 1, default: 200, max: 1_000_000 } } as const;
/** Ranges and defaults of `overload` (M3). */
export const OVERLOAD_LIMITS = {
  eventLoopDelayMs: { min: 10, default: 1000, max: 60_000 },
  heapUsedRatio: { min: 0.1, default: 0.9, max: 0.99 },
  queriesPerSecond: { min: 100, default: 20_000, max: 10_000_000 },
} as const;

/** A value from a fixed set of strings; anything else throws, showing only the value's kind unless it is a short plain word. */
function choiceOption<T extends string>(name: string, value: unknown, choices: readonly T[], fallback: T): T {
  if (value === undefined) return fallback;
  if (typeof value === 'string' && (choices as readonly string[]).includes(value)) return value as T;
  throw new SQLOrbitConfigError(`${name} must be one of ${choices.map((c) => `"${c}"`).join(', ')} (got ${typeof value === 'string' ? 'another string' : kindOf(value)})`);
}

function booleanOption(name: string, value: unknown, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') throw new SQLOrbitConfigError(`${name} must be true or false (got ${kindOf(value)})`);
  return value;
}

/** A finite number in [min, max]; NaN, ±Infinity and non-numbers throw. */
function boundedNumber(name: string, value: unknown, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new SQLOrbitConfigError(`${name} must be a number between ${min} and ${max} (got ${typeof value === 'number' ? String(value) : kindOf(value)})`);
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
  for (const name of ['exceptionalCapture', 'overload'] as const) {
    const v: unknown = options[name];
    if (v !== undefined && (v === null || typeof v !== 'object' || Array.isArray(v))) throw new SQLOrbitConfigError(`${name} must be an object (got ${kindOf(v)})`);
  }
  const exceptional = ownOptions(options.exceptionalCapture);
  const overload = ownOptions(options.overload);
  // The profile only chooses defaults (M4); it is resolved before anything else and never touches enabled/allowInProduction.
  const profile = choiceOption<SQLOrbitProfile>('profile', options.profile, ['development', 'production'], 'development');
  const P = profile === 'production' ? PRODUCTION_PROFILE_DEFAULTS : undefined;
  const capture = choiceOption<SQLOrbitCapture>('capture', options.capture, ['full', 'restricted'], P ? P.capture : 'full');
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
      // Unchanged for the development profile with full capture, the only configuration before M4.
      startupWarning =
        profile === 'development' && capture === 'full'
          ? `SQLOrbit is enabled while NODE_ENV is ${label} (allowInProduction: true). It records normalized SQL, ` +
            'routes and timings of this process in memory and serves them on its dashboard to authenticated users. ' +
            'Review SECURITY.md before running it in production.'
          : capture === 'restricted'
          ? `SQLOrbit is enabled while NODE_ENV is ${label} (allowInProduction: true, profile "${profile}", capture "restricted"). It records ` +
            'timings, statement types, route templates and process-local query fingerprints of this process in memory (no SQL text, no request paths). ' +
            'Review SECURITY.md before running it in production.'
          : profile === 'production'
          ? // An explicit capture: "full" overrides the profile's restricted capture (M5): say so, and do not assume a dashboard.
            `SQLOrbit is enabled while NODE_ENV is ${label} (allowInProduction: true, profile "production", capture "full"). ` +
            'capture: "full" overrides the profile\'s restricted capture: it records normalized SQL, request paths, ' +
            'routes and timings of this process in memory, readable through its API and on its dashboard if one is served. ' +
            'Review SECURITY.md before running it in production.'
          : `SQLOrbit is enabled while NODE_ENV is ${label} (allowInProduction: true, profile "${profile}", capture "full"). It records normalized SQL, ` +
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
  const sampleRate = options.sampleRate ?? (P ? P.sampleRate : 1);
  if (!Number.isFinite(sampleRate) || sampleRate < 0 || sampleRate > 1) {
    throw new SQLOrbitConfigError('sampleRate must be between 0 and 1');
  }

  const minRepeats = positiveInt('nPlusOne.minRepeats', nPlusOne.minRepeats, 5, 10_000);
  if (minRepeats < 2) throw new SQLOrbitConfigError('nPlusOne.minRepeats must be at least 2');

  const maxEvents = positiveInt('maxEvents', options.maxEvents, P ? P.maxEvents : 5000, 1_000_000);
  const maxRequests = positiveInt('maxRequests', options.maxRequests, P ? P.maxRequests : 2000, 1_000_000);
  const maxQueryLength = positiveInt('maxQueryLength', options.maxQueryLength, P ? P.maxQueryLength : 2000, 1_000_000);
  const maxRetainedBytes = positiveInt(
    'maxRetainedBytes',
    options.maxRetainedBytes,
    // The profile's budget, unless explicit entry limits need more (the M2 rule: 1 KiB per allowed event and request record).
    P ? Math.max(P.maxRetainedBytes, RETAINED_BYTES_LIMITS.perEntry * (maxEvents + maxRequests)) : defaultRetainedBytes(maxEvents, maxRequests),
    RETAINED_BYTES_LIMITS.max,
    RETAINED_BYTES_LIMITS.min,
  );
  // Cross-limit check (M2): the newest query must always fit, or the budget would have to drop it.
  const largest = largestRecordBytes(maxQueryLength);
  if (maxRetainedBytes < largest) {
    throw new SQLOrbitConfigError(
      `maxRetainedBytes (${maxRetainedBytes}) is smaller than what one query with maxQueryLength ${maxQueryLength} can need (${largest} accounted bytes); raise maxRetainedBytes or lower maxQueryLength`,
    );
  }

  return {
    enabled,
    profile,
    capture,
    disabledReason,
    startupWarning,
    slowQueryThresholdMs: slow,
    maxEvents,
    maxRequests,
    maxQueryLength,
    maxInputLength: positiveInt('maxInputLength', options.maxInputLength, P ? P.maxInputLength : 50_000, 10_000_000),
    maxRetainedBytes,
    maxPendingQueries: positiveInt('maxPendingQueries', options.maxPendingQueries, P ? P.maxPendingQueries : PENDING_QUERIES_LIMITS.default, PENDING_QUERIES_LIMITS.max, PENDING_QUERIES_LIMITS.min),
    maxPendingAgeMs: positiveInt('maxPendingAgeMs', options.maxPendingAgeMs, P ? P.maxPendingAgeMs : PENDING_AGE_LIMITS.default, PENDING_AGE_LIMITS.max, PENDING_AGE_LIMITS.min),
    maxAnalysisBytes: positiveInt('maxAnalysisBytes', options.maxAnalysisBytes, maxRetainedBytes, RETAINED_BYTES_LIMITS.max, RETAINED_BYTES_LIMITS.min),
    exceptionalCapture: {
      perSecond: positiveInt('exceptionalCapture.perSecond', exceptional.perSecond, P ? P.exceptionalCapture.perSecond : EXCEPTIONAL_CAPTURE_LIMITS.perSecond.default, EXCEPTIONAL_CAPTURE_LIMITS.perSecond.max, EXCEPTIONAL_CAPTURE_LIMITS.perSecond.min),
      burst: positiveInt('exceptionalCapture.burst', exceptional.burst, P ? P.exceptionalCapture.burst : EXCEPTIONAL_CAPTURE_LIMITS.burst.default, EXCEPTIONAL_CAPTURE_LIMITS.burst.max, EXCEPTIONAL_CAPTURE_LIMITS.burst.min),
    },
    overload: {
      // Off by default for development use, on with the production profile (M4 decision).
      enabled: booleanOption('overload.enabled', overload.enabled, P ? P.overloadEnabled : false),
      eventLoopDelayMs: positiveInt('overload.eventLoopDelayMs', overload.eventLoopDelayMs, OVERLOAD_LIMITS.eventLoopDelayMs.default, OVERLOAD_LIMITS.eventLoopDelayMs.max, OVERLOAD_LIMITS.eventLoopDelayMs.min),
      heapUsedRatio: boundedNumber('overload.heapUsedRatio', overload.heapUsedRatio, OVERLOAD_LIMITS.heapUsedRatio.default, OVERLOAD_LIMITS.heapUsedRatio.min, OVERLOAD_LIMITS.heapUsedRatio.max),
      queriesPerSecond: positiveInt('overload.queriesPerSecond', overload.queriesPerSecond, OVERLOAD_LIMITS.queriesPerSecond.default, OVERLOAD_LIMITS.queriesPerSecond.max, OVERLOAD_LIMITS.queriesPerSecond.min),
    },
    sampleRate,
    alwaysCaptureSlowAndFailed: booleanOption('alwaysCaptureSlowAndFailed', options.alwaysCaptureSlowAndFailed, true),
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
