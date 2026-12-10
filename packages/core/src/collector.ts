import { AdapterClaims } from './claims';
import { RequestContextTracker } from './context';
import { classifyError } from './errors/classify';
import { QueryHandoff } from './handoff';
import { MYSQL_CLIENT_ENCODING_REMOVED, SQLOrbitConfigError, matchesAny, resolveOptions, type SQLOrbitOptions, type ResolvedOptions } from './options';
import { MAX_NAMED_PARAMETERS, countParameters, digestExecution, namedParameterKeys } from './params';
import { dialectForEngine, normalizeForRecording, normalizeSql, truncateSql } from './sql/normalize';
import { FAILED_FALLBACK_FINGERPRINT, WITHHELD_SQL, failedGroupFingerprint, failureGroup, knownStatementType } from './sql/withheld';
import { errorKind } from './errors/safe-log';
import { EventStore } from './store/event-store';
import type { FailureGroup, QueryEvent, RawQueryInput, RequestContext, SqlDialect, StatementType } from './types';
import { pagingOf, withoutPaging } from './analysis/paging';
import { buildSnapshot, fingerprintDetails, releaseAnalysis, requestDetails, type Snapshot, type FingerprintDetails, type RequestDetails } from './analysis/analyzer';

export interface SQLOrbitLogger {
  warn(message: string): void;
  error(message: string): void;
}

const defaultLogger: SQLOrbitLogger = {
  warn: (m) => console.warn(`[SQLOrbit] ${m}`),
  error: (m) => console.error(`[SQLOrbit] ${m}`),
};

/** Largest epoch-milliseconds value a Date can represent (ECMAScript time value limit, year 275760). */
const MAX_TIMESTAMP_MS = 8.64e15;

/**
 * Whether `value` is a start time SQLOrbit stores as given: a number of epoch milliseconds from 1970 up to the largest
 * value a Date can represent (R-1). Anything else (a BigInt, NaN, ±Infinity, a negative or out-of-range number, any
 * other type) is replaced by the record time.
 */
function supportedTimestamp(value: unknown): value is number {
  return typeof value === 'number' && value >= 0 && value <= MAX_TIMESTAMP_MS;
}

/**
 * The collector. One instance per application; independent of any web
 * framework or database library. Creating one has no side effects: nothing is
 * instrumented until an adapter is attached explicitly.
 *
 * Adapters call {@link SQLOrbit.record} for every finished query and use
 * {@link SQLOrbit.context} to scope HTTP requests. When disabled, every entry
 * point returns immediately and adapters are expected not to install hooks.
 * {@link SQLOrbit.close} removes everything adapters installed.
 */
export class SQLOrbit {
  readonly options: ResolvedOptions;
  readonly context = new RequestContextTracker();
  /** Lets a query-builder adapter and a driver adapter agree on who records a query (see QueryHandoff). */
  readonly handoff = new QueryHandoff();
  /** Lets adapters that would record the same queries without a hand-off refuse to run together (see AdapterClaims). */
  readonly claims = new AdapterClaims();
  readonly store: EventStore;
  private logger: SQLOrbitLogger;
  private internalErrorLogged = false;
  private isClosed = false;
  private readonly teardowns = new Set<() => void>();

  constructor(options: SQLOrbitOptions = {}, logger: SQLOrbitLogger = defaultLogger, env: NodeJS.ProcessEnv = process.env) {
    this.options = resolveOptions(options, env);
    this.logger = logger;
    this.store = new EventStore(this.options.maxEvents, this.options.maxRequests);
    if (this.options.startupWarning) {
      try {
        this.logger.warn(this.options.startupWarning);
      } catch {
        // a failing logger must not break startup
      }
    }
  }

  /**
   * @deprecated Removed (SRC-01, K-1): always throws {@link SQLOrbitConfigError}. It used to state that every MariaDB and MySQL connection of the process
   * used UTF-8, and SQLOrbit cannot observe a connection's character set for the life of the connection. Remove the call; nothing replaces it.
   */
  declareMysqlClientEncoding(_encoding?: unknown): never {
    throw new SQLOrbitConfigError(MYSQL_CLIENT_ENCODING_REMOVED);
  }

  /** @deprecated Always false: no MariaDB or MySQL statement is read past its first non-ASCII character (SRC-01, K-1). */
  get mysqlClientEncodingEstablished(): false {
    return false;
  }

  /** True when configured on and not yet closed. Adapters install nothing when false. */
  get enabled(): boolean {
    return this.options.enabled && !this.isClosed;
  }

  /** True after {@link SQLOrbit.close}. */
  get closed(): boolean {
    return this.isClosed;
  }

  setLogger(logger: SQLOrbitLogger): void {
    this.logger = logger;
  }

  /**
   * Registers a function that {@link SQLOrbit.close} calls (adapters register
   * their own removal here). Returns a function that unregisters it. After
   * close, `fn` runs immediately.
   */
  onClose(fn: () => void): () => void {
    if (this.isClosed) {
      this.runTeardown(fn);
      return () => undefined;
    }
    this.teardowns.add(fn);
    return () => void this.teardowns.delete(fn);
  }

  /**
   * Stops recording and removes every instrumentation and dashboard server
   * registered through {@link SQLOrbit.onClose}, in reverse order of
   * registration. Idempotent and never throws. Retained data stays readable
   * until the instance is garbage-collected.
   */
  close(): void {
    if (this.isClosed) return;
    this.isClosed = true;
    const fns = [...this.teardowns].reverse();
    this.teardowns.clear();
    for (const fn of fns) this.runTeardown(fn);
    releaseAnalysis(this.store);
  }

  private runTeardown(fn: () => void): void {
    try {
      fn();
    } catch (err) {
      // Fixed text only: an exception's message can carry data (F-4).
      this.logError(`teardown failed (${errorKind(err)})`);
    }
  }

  /** Logs without throwing: a failing application logger must not break record() or close(). */
  private logError(message: string): void {
    try {
      this.logger.error(message);
    } catch {
      // nothing left to report to
    }
  }

  /** Starts a request scope. `sampled` is decided here, once per request. */
  beginRequest(method: string, rawPath: string): RequestContext {
    const sampled = this.options.sampleRate >= 1 || Math.random() < this.options.sampleRate;
    return this.context.create(method, rawPath, sampled);
  }

  /** Marks a request finished and stores its record. */
  endRequest(ctx: RequestContext, statusCode: number | undefined, route: string | undefined): void {
    if (ctx.finished) return;
    ctx.finished = true;
    ctx.durationMs = Date.now() - ctx.startedAt;
    ctx.statusCode = statusCode;
    if (route) {
      ctx.route = route.length > 256 ? route.slice(0, 256) : route;
      this.context.learnRoute(ctx.route);
    }
    if (ctx.sampled || ctx.queryCount > 0) this.store.addRequest(ctx);
  }

  /**
   * Records one finished query. Never throws: instrumentation must not break
   * the application. Internal failures are counted and logged once.
   */
  record(input: RawQueryInput): QueryEvent | undefined {
    if (!this.enabled) return undefined;
    try {
      return this.recordUnsafe(input);
    } catch (err) {
      this.store.counters.internalErrors++;
      if (!this.internalErrorLogged) {
        this.internalErrorLogged = true;
        // Fixed text only: the exception can come from a custom classifier, a parameter Proxy or other application
        // code, and its message can carry the values SQLOrbit withholds everywhere else (F-4).
        this.logError(`failed to record a query (${errorKind(err)}; further errors are only counted)`);
      }
      return undefined;
    }
  }

  private recordUnsafe(input: RawQueryInput): QueryEvent | undefined {
    const o = this.options;
    const request = input.context === undefined ? this.context.current() : (input.context ?? undefined);
    const durationMs = Number.isFinite(input.durationMs) && input.durationMs >= 0 ? input.durationMs : 0;
    // One policy for successful and failed events (R-1): a start time that is no supported epoch-milliseconds value
    // (a BigInt, NaN, ±Infinity, a negative number or one beyond what a Date can represent) is replaced by the
    // record time. The timeline bounds its own allocation as well (MAX_TIMELINE_BUCKETS in analysis/stats.ts).
    const startedAt = supportedTimestamp(input.startedAt) ? input.startedAt : Date.now();
    const failed = input.error !== undefined && input.error !== null;
    const slow = durationMs >= o.slowQueryThresholdMs;

    // Sampling happens before any normalization work.
    const sampled = request ? request.sampled : o.sampleRate >= 1 || Math.random() < o.sampleRate;
    if (!sampled && !(o.alwaysCaptureSlowAndFailed && (slow || failed))) {
      this.store.counters.sampledOut++;
      return undefined;
    }

    return failed ? this.recordFailed(input, request, durationMs, startedAt, slow) : this.recordSucceeded(input, request, durationMs, startedAt, slow);
  }

  /**
   * A successful statement: one row per normalized SQL shape. Everything that can throw runs before the request's
   * counters move, so a statement that cannot be recorded is not counted either.
   */
  private recordSucceeded(input: RawQueryInput, request: RequestContext | undefined, durationMs: number, startedAt: number, slow: boolean): QueryEvent | undefined {
    const o = this.options;
    const { normalized, canonical } = normalizeForRecording(typeof input.sql === 'string' ? input.sql : String(input.sql), {
      dialect: dialectForEngine(input.engine),
      maxInputLength: o.maxInputLength,
    });
    if (o.ignoreQueries.length && matchesAny(o.ignoreQueries, normalized.sql)) {
      this.store.counters.ignored++;
      return undefined;
    }
    const truncated = truncateSql(normalized.sql, o.maxQueryLength);
    const engine = input.engine.slice(0, 32);
    const source = input.source.slice(0, 32);
    // A named-parameter object's keys are listed once, for the count, the digest and the paging clause alike (A-2).
    const ownKeys = namedParameterKeys(input.parameters);
    const paramCount = ownKeys ? ownKeys.length : countParameters(input.parameters);
    const structureWithheld = normalized.classification === 'withheld';
    const partial = truncated.truncated || normalized.inputTruncated || normalized.remainderRedacted;
    const textLimit = normalized.encodingUnverified ? 'encoding' : normalized.remainderRedacted ? 'redacted' : normalized.inputTruncated ? 'input-length' : truncated.truncated ? 'query-length' : undefined;
    const info = this.store.intern(normalized.fingerprint, truncated.sql, partial, normalized.statementType, false, undefined, structureWithheld, textLimit);
    // Paging is classified once per shape, from the full normalized SQL (not the stored, truncated copy), by the shape's first execution that is
    // wholly known, not by its first execution: one that is not feeds no heuristic, and deciding from it would leave a later pagination loop of
    // the same shape reported as N+1 (DI-2).
    if (!info.pagingDecided && normalized.patternsReadable) {
      info.paging = normalized.statementType === 'SELECT' ? pagingOf(normalized.sql) : undefined;
      info.pagingDecided = true;
    }
    const select = info.statementType === 'SELECT';
    // Only SELECTs feed the N+1 heuristic; skip hashing work for other statements.
    // The literal-preserving text is part of the hashed input so that inline literals ("WHERE id = 7") count as distinct values just like bound
    // parameters, while a comment, whitespace or keyword case does not (D-2): those leave one statement one statement.
    // A statement whose whole structure is not known feeds no heuristic, so no digest of its text is made at all, keyed or not (findings N-6, D-1).
    const unpaged =
      canonical !== undefined && info.paging === 'offset' && (ownKeys === undefined || ownKeys.length <= MAX_NAMED_PARAMETERS) ? withoutPaging(canonical, input.parameters) : undefined;
    const digest = select && canonical !== undefined ? digestExecution(canonical, input.parameters, ownKeys) : undefined;
    const paramHash = digest?.hash;
    const rowKeyHash = unpaged ? digestExecution(unpaged.sql, unpaged.parameters)?.hash : undefined;
    if (request) {
      request.queryCount++;
      request.dbTimeMs += durationMs;
    }
    return this.store.addEvent({
      startedAt,
      durationMs,
      info,
      engine,
      source,
      success: true,
      slow,
      paramCount,
      paramHash,
      // Parameters that could not be read at all are not known to be identical either. A plain property, not a spread: a spread in this
      // literal puts every event, of any statement, on a slower object-creation path.
      paramsIncomplete: select && canonical !== undefined && !digest?.complete ? true : undefined,
      rowKeyHash,
      patternsUnreadable: normalized.patternsReadable ? undefined : true,
      request,
      requestOffsetMs: request ? Math.max(0, startedAt - request.startedAt) : undefined,
    });
  }

  /**
   * A failed statement (see sql/withheld.ts). Its SQL is withheld and it joins the failure group of its three
   * validated labels: dialect, statement type and error category (F-1). Nothing is derived from the SQL but the fixed
   * statement type, and nothing from the parameters but their count: no keyed hash of either is kept (F-6).
   *
   * Fail closed (F-5): SQL that cannot be read or normalized, an ignore pattern that throws, an engine or source that
   * is no string, an error that cannot be classified and a parameter object that cannot be counted all leave the
   * event recorded and counted, with the fixed fallback for the value concerned, never with any text of the SQL.
   */
  private recordFailed(input: RawQueryInput, request: RequestContext | undefined, durationMs: number, startedAt: number, slow: boolean): QueryEvent | undefined {
    const o = this.options;
    const engine = typeof input.engine === 'string' ? input.engine : 'unknown';
    const source = typeof input.source === 'string' ? input.source : 'unknown';
    const error = classifyError(input.error, engine); // never throws; category is one of the fixed set
    let dialect: SqlDialect = 'generic';
    let statementType: StatementType = 'OTHER';
    try {
      dialect = dialectForEngine(engine);
      const normalized = normalizeSql(typeof input.sql === 'string' ? input.sql : String(input.sql), { dialect, maxInputLength: o.maxInputLength });
      statementType = knownStatementType(normalized.statementType);
      // ignoreQueries applies to the normalized SQL as for any statement; only the outcome is used (L-2).
      if (o.ignoreQueries.length && matchesAny(o.ignoreQueries, normalized.sql)) {
        this.store.counters.ignored++;
        return undefined;
      }
    } catch {
      // Unreadable SQL or a throwing ignore pattern: the event is kept, statement type OTHER unless already known.
    }
    const group = failureGroup(dialect, statementType, error.category);
    let fingerprint = FAILED_FALLBACK_FINGERPRINT;
    let grouped: FailureGroup | undefined;
    try {
      fingerprint = failedGroupFingerprint(group);
      grouped = group;
    } catch {
      // Recorded under the fixed fallback, with no group labels; never with any text of the SQL.
    }
    let paramCount = 0;
    try {
      paramCount = countParameters(input.parameters);
    } catch {
      // a parameter object that cannot be counted counts as none
    }
    const info = this.store.intern(fingerprint, WITHHELD_SQL, false, grouped ? grouped.statementType : 'OTHER', true, grouped);
    if (request) {
      request.queryCount++;
      request.dbTimeMs += durationMs;
      request.errorCount++;
    }
    return this.store.addEvent({
      startedAt,
      durationMs,
      info,
      engine: engine.slice(0, 32),
      source: source.slice(0, 32),
      success: false,
      error,
      slow,
      paramCount,
      request,
      requestOffsetMs: request ? Math.max(0, startedAt - request.startedAt) : undefined,
    });
  }

  snapshot(now = Date.now()): Snapshot {
    return buildSnapshot(this.store, this.options, now);
  }

  fingerprint(fingerprint: string): FingerprintDetails | undefined {
    return fingerprintDetails(this.store, this.options, fingerprint);
  }

  request(requestId: string): RequestDetails | undefined {
    return requestDetails(this.store, this.options, requestId);
  }

  reset(): void {
    this.store.clear();
  }
}

export function createSQLOrbit(options?: SQLOrbitOptions, logger?: SQLOrbitLogger): SQLOrbit {
  return new SQLOrbit(options, logger);
}
