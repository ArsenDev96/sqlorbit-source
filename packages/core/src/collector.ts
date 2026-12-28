import { AsyncResource } from 'node:async_hooks';
import { types } from 'node:util';
import { AdapterClaims } from './claims';
import { RequestContextTracker } from './context';
import { classifyError } from './errors/classify';
import { QueryHandoff } from './handoff';
import { MYSQL_CLIENT_ENCODING_REMOVED, SQLOrbitConfigError, matchesAny, resolveOptions, type SQLOrbitOptions, type ResolvedOptions } from './options';
import { digestExecution, parametersOf } from './params';
import { detachedCopy, dialectForEngine, forgetLastMatch, normalizeForRecording, normalizeSql, truncateSql } from './sql/normalize';
import { FAILED_FALLBACK_FINGERPRINT, WITHHELD_SQL, failedGroupFingerprint, failureGroup, knownStatementType } from './sql/withheld';
import { errorKind } from './errors/safe-log';
import { EventStore, type StoreCounters } from './store/event-store';
import { PendingQueries } from './pending';
import { OverloadGuard, OverloadMonitor, TokenBucket, type CollectionStatus } from './overload';
import type { FailureGroup, QueryEvent, RawQueryInput, RequestContext, SqlDialect, StatementType } from './types';
import { pagingClause, pagingOf } from './analysis/paging';
import { RESTRICTED_PATH, RESTRICTED_SQL, restrictedFingerprint } from './restricted';
import { coverageOf, type DiagnosticCoverage } from './coverage';
import { buildSnapshot, cachedAnalysisBytes, fingerprintDetails, releaseAnalysis, requestDetails, type Snapshot, type FingerprintDetails, type RequestDetails } from './analysis/analyzer';

export interface SQLOrbitLogger {
  warn(message: string): void;
  error(message: string): void;
}

/** What {@link SQLOrbit.resources} reports (M2). */
export interface ResourceStats {
  /** Accounted bytes of retained events, fingerprints and request records: an estimate, not process memory. */
  retainedBytes: number;
  /** The `maxRetainedBytes` budget. */
  maxRetainedBytes: number;
  retainedEvents: number;
  retainedRequests: number;
  retainedFingerprints: number;
  /** Accounted bytes of the cached analysis (snapshot and details), 0 when none is cached; budgeted separately, see ANALYSIS_BYTE_ESTIMATES. */
  analysisCacheBytes: number;
  /** Adapter entries for queries in flight, across all adapters. */
  pendingQueries: number;
  /** The `maxPendingQueries` bound. */
  maxPendingQueries: number;
  /** The `maxPendingAgeMs` bound (M3). */
  maxPendingAgeMs: number;
  /** The `maxAnalysisBytes` budget (M3). */
  maxAnalysisBytes: number;
  /** Whether collection is active or suspended by the overload guard, why, and the last signals read (M3). */
  collection: CollectionStatus;
  /** The `exceptionalCapture` budget and the captures available in it now (M3). */
  exceptionalCapture: { perSecond: number; burst: number; available: number };
  /** A copy of the store counters, including what was evicted, dropped or not retained and why. */
  counters: StoreCounters;
  /** Whether the retained data is a complete record of the queries offered since start or reset, and if not why (M4). */
  coverage: DiagnosticCoverage;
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
 * SQLOrbit's own copy of the patterns of `ignoreQueries` or `nPlusOne.ignore`. Matching moves the `lastIndex` of a RegExp, and the configured ones
 * belong to the application. Only an ordinary RegExp has a copy that is sure to match alike, so any other is refused: a subclass, a Proxy, or one
 * with properties of its own, such as `test` (an ordinary one has `lastIndex` only).
 */
function ownPatterns(name: string, patterns: ReadonlyArray<string | RegExp>): Array<string | RegExp> {
  return patterns.map((p, i) => {
    if (typeof p === 'string') return p;
    if (types.isRegExp(p) && Object.getPrototypeOf(p) === RegExp.prototype && Reflect.ownKeys(p).length === 1) return new RegExp(p);
    throw new SQLOrbitConfigError(`${name}[${i}] must be an ordinary RegExp, not a subclass, a Proxy or one with properties of its own (such as test or exec); use a literal or new RegExp(source, flags)`);
  });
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
  /** Adapters' entries for queries in flight, bounded by `maxPendingQueries` across all adapters (M2; see PendingQueries). */
  readonly pending: PendingQueries;
  /**
   * @internal Not part of the supported API (M4); read the state through {@link SQLOrbit.collectionStatus} or {@link SQLOrbit.resources}.
   * The overload state machine (M3). Fed once per second by the monitor; `check()` can also be called with a sample, which is how its hysteresis is
   * tested. Its state decides whether queries are recorded.
   */
  readonly overload: OverloadGuard;
  /** Budget of slow and failed queries kept from sampled-out requests (M3, `exceptionalCapture`). */
  private readonly exceptional: TokenBucket;
  private readonly monitor: OverloadMonitor;
  /** The async context of construction: the monitor's timer is created in it, never in a request's (see startMonitor). */
  private readonly monitorScope: AsyncResource;
  private monitorStarted = false;
  /** Queries offered to record() while enabled; read by the monitor as a rate. */
  private offered = 0;
  private logger: SQLOrbitLogger;
  private internalErrorLogged = false;
  private isClosed = false;
  private readonly teardowns = new Set<() => void>();

  constructor(options: SQLOrbitOptions = {}, logger: SQLOrbitLogger = defaultLogger, env: NodeJS.ProcessEnv = process.env) {
    const resolved = resolveOptions(options, env);
    this.options = {
      ...resolved,
      ignoreQueries: ownPatterns('ignoreQueries', resolved.ignoreQueries),
      nPlusOne: { ...resolved.nPlusOne, ignore: ownPatterns('nPlusOne.ignore', resolved.nPlusOne.ignore) },
    };
    this.logger = logger;
    this.store = new EventStore(this.options.maxEvents, this.options.maxRequests, this.options.maxRetainedBytes);
    // Counted in the store's counters at the time of the eviction, so reset() zeroes it with the others.
    this.pending = new PendingQueries(
      this.options.maxPendingQueries,
      () => void this.store.counters.pendingEvicted++,
      this.options.maxPendingAgeMs,
      () => void this.store.counters.pendingExpired++,
    );
    this.overload = new OverloadGuard({
      eventLoopDelayMs: this.options.overload.eventLoopDelayMs,
      heapUsedRatio: this.options.overload.heapUsedRatio,
      queriesPerSecond: this.options.overload.queriesPerSecond,
    });
    this.exceptional = new TokenBucket(this.options.exceptionalCapture.perSecond, this.options.exceptionalCapture.burst);
    this.monitor = SQLOrbit.monitorFor(new WeakRef(this));
    this.monitorScope = new AsyncResource('SQLOrbitOverloadMonitor');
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
    this.monitor.stop();
    // Adapters release their entries in their teardowns; anything left (an adapter without one) is released here.
    this.pending.clear();
    releaseAnalysis(this.store);
  }

  /**
   * Resource accounting (M2), without the dashboard: accounted bytes of retained data and their budget, adapter entries
   * for queries in flight and their bound, and the counters that say what was not retained and why. A copy: reading it
   * changes nothing. Accounted bytes are an estimate of SQLOrbit's retained data, not of process memory.
   */
  resources(): ResourceStats {
    const collection = this.collectionStatus();
    return {
      retainedBytes: this.store.retainedBytes,
      maxRetainedBytes: this.store.maxRetainedBytes,
      retainedEvents: this.store.eventCount,
      retainedRequests: this.store.requestCount,
      retainedFingerprints: this.store.fingerprintCount,
      analysisCacheBytes: cachedAnalysisBytes(this.store),
      pendingQueries: this.pending.size,
      maxPendingQueries: this.pending.max,
      maxPendingAgeMs: this.options.maxPendingAgeMs,
      maxAnalysisBytes: this.options.maxAnalysisBytes,
      collection,
      exceptionalCapture: { perSecond: this.exceptional.perSecond, burst: this.exceptional.burst, available: this.exceptional.available() },
      counters: { ...this.store.counters },
      coverage: coverageOf(this.options, this.store.counters, collection),
    };
  }

  /**
   * The overload monitor of an instance, which its timer holds only weakly: an instance that is never closed can still be
   * garbage-collected, and its monitor then stops at its next tick (before M3 no timer referred to an instance). Built in
   * a static method so that its closures share no scope with closures that hold `this` (V8 keeps one context per scope).
   */
  private static monitorFor(self: WeakRef<SQLOrbit>): OverloadMonitor {
    return new OverloadMonitor(
      (sample, now) => {
        const lens = self.deref();
        lens?.overload.check(sample, now);
        lens?.pending.expire(now);
      },
      () => self.deref()?.offered,
    );
  }

  /** Collection state (M3): active or suspended by the overload guard, and the last signals read. */
  collectionStatus(): CollectionStatus {
    return this.overload.status(this.monitor.running);
  }

  /**
   * Whether an adapter needs to time a query of `request` at all (M3, PRD-03 early sampling). False only when nothing
   * about the query can be recorded: SQLOrbit is disabled or closed, or the request is sampled out and
   * `alwaysCaptureSlowAndFailed` is off. Both are fixed for the life of a request, so the answer is the same at a
   * query's start and at its completion; an adapter that skips a start skips its completion too. With
   * `alwaysCaptureSlowAndFailed` on (the default), a sampled-out query is still timed: whether it is slow or fails is
   * known only when it ends. Overload suspension and the exceptional budget change over time and are decided in
   * record() instead, before any SQL is read. Queries outside a request are sampled individually, at record().
   */
  wantsTiming(request: RequestContext | undefined): boolean {
    if (!this.enabled) return false;
    return request === undefined || request.sampled || this.options.alwaysCaptureSlowAndFailed;
  }

  /**
   * Starts the overload monitor once, on the first query or request (M3). Creating a SQLOrbit instance stays free of
   * side effects. The timer is created in the async context of construction: created inside a request, it would keep
   * that request's context (and anything an application stored in it) alive for the life of the process.
   */
  private startMonitor(): void {
    this.monitorStarted = true;
    if (!this.options.overload.enabled || !this.enabled) return;
    try {
      this.monitorScope.runInAsyncScope(() => this.monitor.start());
    } catch (err) {
      this.logError(`overload monitor not started (${errorKind(err)})`);
    }
  }

  /** Counts a query of `request` that could have been recorded but was not (M3): its request is marked incomplete. */
  private uncaptured(request: RequestContext | undefined): void {
    if (request) request.uncaptured = (request.uncaptured ?? 0) + 1;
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

  /**
   * Starts a request scope. `sampled` is decided here, once per request. Under restricted capture (M4) the path is not
   * read at all: the request is grouped by the route template the framework reports when it ends, or by a fixed label.
   */
  beginRequest(method: string, rawPath: string): RequestContext {
    if (!this.monitorStarted) this.startMonitor();
    const sampled = this.options.sampleRate >= 1 || Math.random() < this.options.sampleRate;
    if (this.options.capture === 'restricted') {
      const ctx = this.context.create(method, '/', sampled);
      ctx.path = RESTRICTED_PATH;
      return ctx;
    }
    return this.context.create(method, rawPath, sampled);
  }

  /** Marks a request finished and stores its record. */
  endRequest(ctx: RequestContext, statusCode: number | undefined, route: string | undefined): void {
    if (ctx.finished) return;
    ctx.finished = true;
    ctx.durationMs = Date.now() - ctx.startedAt;
    ctx.statusCode = statusCode;
    if (route) {
      // A copy of its own: an adapter can build the template from slices of the request URL (Express: a mount's
      // template from `req.baseUrl`), and a slice or concatenation keeps the whole URL, query string included,
      // reachable for as long as this record is retained (M1.1, F1).
      ctx.route = detachedCopy(route.length > 256 ? route.slice(0, 256) : route);
      // Learned route words only serve grouping of paths, which restricted capture does not read (M4).
      if (this.options.capture === 'full') this.context.learnRoute(ctx.route);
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
        // Fixed text only: the exception can come from a custom classifier, an ignore pattern or other application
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

    this.offered++;
    if (!this.monitorStarted) this.startMonitor();
    // Sampling, suspension and the exceptional budget are all decided before any normalization work.
    const sampled = request ? request.sampled : o.sampleRate >= 1 || Math.random() < o.sampleRate;
    if (!sampled && !(o.alwaysCaptureSlowAndFailed && (slow || failed))) {
      this.store.counters.sampledOut++;
      return undefined;
    }
    if (this.overload.state === 'suspended') {
      this.store.counters.droppedWhileSuspended++;
      this.uncaptured(request);
      return undefined;
    }
    if (!sampled) {
      // Kept only because it is slow or failed (alwaysCaptureSlowAndFailed): bounded per instance (M3, PRD-03).
      if (!this.exceptional.take()) {
        this.store.counters.exceptionalSkipped++;
        this.uncaptured(request);
        return undefined;
      }
      this.store.counters.exceptionalAdmitted++;
    }

    try {
      return failed ? this.recordFailed(input, request, durationMs, startedAt, slow) : this.recordSucceeded(input, request, durationMs, startedAt, slow);
    } finally {
      // The rules below clear the last RegExp subject themselves. Code of the application that they reach (a toString(), a matcher, P-1) can set another (PRD-07).
      forgetLastMatch();
    }
  }

  /**
   * A successful statement: one row per normalized SQL shape. The statement, its labels and its parameters are read before the request's
   * counters move, so one that cannot be recorded is not counted either. Parameters that cannot be read do not prevent the recording.
   */
  private recordSucceeded(input: RawQueryInput, request: RequestContext | undefined, durationMs: number, startedAt: number, slow: boolean): QueryEvent | undefined {
    const o = this.options;
    const { normalized, canonical, bindings } = normalizeForRecording(typeof input.sql === 'string' ? input.sql : String(input.sql), {
      dialect: dialectForEngine(input.engine),
      maxInputLength: o.maxInputLength,
    });
    if (o.ignoreQueries.length && this.ignored(normalized.sql)) {
      this.store.counters.ignored++;
      return undefined;
    }
    const restricted = o.capture === 'restricted';
    // Copies: a label that was cut out of a longer string would keep that string (SC-2, SC-5).
    const engine = detachedCopy(input.engine.slice(0, 32));
    const source = detachedCopy(input.source.slice(0, 32));
    // Classified once, for the count, the paging clause and the digest alike (A-2).
    const parameters = parametersOf(input);
    const structureWithheld = normalized.classification === 'withheld';
    let info;
    if (restricted) {
      // Restricted capture (M4): no SQL text and no deterministic fingerprint is retained, only a keyed one (restricted.ts).
      info = this.store.intern(restrictedFingerprint(normalized.fingerprint), RESTRICTED_SQL, false, normalized.statementType, false, undefined, structureWithheld);
      // nPlusOne.ignore is matched here, against what is not retained: the deterministic fingerprint and the normalized SQL.
      if (info.nPlusOneIgnored === undefined) info.nPlusOneIgnored = o.nPlusOne.ignore.length > 0 && this.matchedNow(o.nPlusOne.ignore, normalized.fingerprint, normalized.sql);
    } else {
      const truncated = truncateSql(normalized.sql, o.maxQueryLength);
      const partial = truncated.truncated || normalized.inputTruncated || normalized.remainderRedacted;
      const textLimit = normalized.encodingUnverified ? 'encoding' : normalized.remainderRedacted ? 'redacted' : normalized.inputTruncated ? 'input-length' : truncated.truncated ? 'query-length' : undefined;
      info = this.store.intern(normalized.fingerprint, truncated.sql, partial, normalized.statementType, false, undefined, structureWithheld, textLimit);
    }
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
    const paging = canonical !== undefined && info.paging === 'offset' ? pagingClause(canonical, parameters, bindings) : undefined;
    const digest = select && canonical !== undefined ? digestExecution(canonical, parameters, paging) : undefined;
    const paramHash = digest?.hash;
    const rowKeyHash = digest?.rowHash;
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
      paramCount: parameters.count,
      paramHash,
      // Parameters that could not be read to the end are not known in full either. A plain property, not a spread: a spread in this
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
    // Each field is read once: a getter could give something else the next time.
    const labelOf = (label: unknown) => (typeof label === 'string' ? label : 'unknown');
    const engine = labelOf(input.engine);
    const source = labelOf(input.source);
    const classified = classifyError(input.error, engine); // never throws; category is one of the fixed set
    // Restricted capture (M4) keeps only the category and its fixed description, not the driver's code, errno or SQLSTATE.
    const error = o.capture === 'restricted' ? { category: classified.category, message: classified.message } : classified;
    let dialect: SqlDialect = 'generic';
    let statementType: StatementType = 'OTHER';
    try {
      dialect = dialectForEngine(engine);
      const normalized = normalizeSql(typeof input.sql === 'string' ? input.sql : String(input.sql), { dialect, maxInputLength: o.maxInputLength });
      statementType = knownStatementType(normalized.statementType);
      // ignoreQueries applies to the normalized SQL as for any statement; only the outcome is used (L-2).
      if (o.ignoreQueries.length && this.ignored(normalized.sql)) {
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
    const paramCount = parametersOf(input).count; // 0 for parameters that cannot be read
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
      // Copies, as for a successful statement.
      engine: detachedCopy(engine.slice(0, 32)),
      source: detachedCopy(source.slice(0, 32)),
      success: false,
      error,
      slow,
      paramCount,
      request,
      requestOffsetMs: request ? Math.max(0, startedAt - request.startedAt) : undefined,
    });
  }

  /**
   * Whether `ignoreQueries` drops a statement. A RegExp pattern that matches would leave the whole normalized statement, beyond what the store
   * keeps of it and of a failed statement nothing at all, as the last RegExp subject (PRD-01, PRD-07).
   */
  private ignored(sql: string): boolean {
    return this.matchedNow(this.options.ignoreQueries, sql);
  }

  /** matchesAny, leaving no matched text behind as the last RegExp subject (PRD-07). */
  private matchedNow(patterns: ReadonlyArray<string | RegExp>, ...candidates: string[]): boolean {
    try {
      return matchesAny(patterns, ...candidates);
    } finally {
      forgetLastMatch();
    }
  }

  snapshot(now = Date.now()): Snapshot {
    return buildSnapshot(this.store, this.options, now, { size: this.pending.size, max: this.pending.max }, this.collectionStatus());
  }

  fingerprint(fingerprint: string): FingerprintDetails | undefined {
    return fingerprintDetails(this.store, this.options, fingerprint);
  }

  request(requestId: string): RequestDetails | undefined {
    return requestDetails(this.store, this.options, requestId);
  }

  /**
   * Discards every retained event, request and fingerprint, and what was derived from them: the analysis the dashboard reuses and every
   * dashboard handler's cached snapshot body (PRD-17). Recording, instrumentations, learned route words and dashboard sessions stay as they are.
   */
  reset(): void {
    this.store.clear();
    // The budget starts full again; the overload state does not change (it reflects the process, not the data).
    this.exceptional.refill();
    releaseAnalysis(this.store);
    for (const fn of resetHooks.get(this) ?? []) {
      try {
        fn();
      } catch (err) {
        // Fixed text only, as for teardowns (F-4).
        this.logError(`reset hook failed (${errorKind(err)})`);
      }
    }
  }
}

/** Functions {@link SQLOrbit.reset} runs, per instance. Kept outside the class, so not part of its public API. */
const resetHooks = new WeakMap<SQLOrbit, Set<() => void>>();

/**
 * Registers a function {@link SQLOrbit.reset} runs after discarding the data, to drop a cache built from it (the dashboard handler's snapshot
 * body). Returns a function that unregisters it. Not exported from the package.
 */
export function onReset(lens: SQLOrbit, fn: () => void): () => void {
  let hooks = resetHooks.get(lens);
  if (!hooks) resetHooks.set(lens, (hooks = new Set()));
  const registered = hooks;
  registered.add(fn);
  return () => void registered.delete(fn);
}

export function createSQLOrbit(options?: SQLOrbitOptions, logger?: SQLOrbitLogger): SQLOrbit {
  return new SQLOrbit(options, logger);
}
