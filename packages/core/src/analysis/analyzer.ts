import { createHash } from 'node:crypto';
import { matchesAny, type ResolvedOptions } from '../options';
import type { EventStore, StoreCounters } from '../store/event-store';
import type { CollectionStatus } from '../overload';
import { coverageOf, type DiagnosticCoverage } from '../coverage';
import type { ErrorCategory, FailureGroup, QueryErrorInfo, QueryEvent, RequestContext, StatementType, TextLimit, Warning, WarningKind, WarningSample } from '../types';
import { truncateSql } from '../sql/normalize';
import { chooseBucketMs, MAX_TIMELINE_BUCKETS, histogram, percentile, round, summarize, type DurationSummary, type HistogramBucket } from './stats';

/**
 * Turns the retained events into the dashboard model.
 *
 * Everything here is computed on demand from the bounded store, so results
 * always describe the *retained window* (see `window` in the snapshot), never
 * the full lifetime of the process.
 */

export interface FingerprintStats extends DurationSummary {
  fingerprint: string;
  sql: string;
  sqlTruncated: boolean;
  textLimit?: TextLimit;
  /**
   * True for failure groups: the row holds failed executions grouped by dialect, statement type and error category,
   * not one statement. `sql` is the fixed withheld text and `fingerprint` is process-local (see FingerprintInfo).
   */
  sqlWithheld: boolean;
  /** The labels of a failure group (failed executions only); absent for successful shapes and the fallback group. */
  failureGroup?: FailureGroup;
  /** True when `sql` holds a fixed label because a statement's form is not recognized: this row can hold different statements of one kind. */
  structureWithheld?: boolean;
  statementType: StatementType;
  engines: string[];
  errorCount: number;
  slowCount: number;
  firstSeen: number;
  lastSeen: number;
  requestCount: number;
  outsideRequestCount: number;
  endpoints: Array<{ endpoint: string; count: number }>;
  errorCategories: Partial<Record<ErrorCategory, number>>;
  warningKinds: WarningKind[];
}

export interface EndpointStats {
  endpoint: string;
  method: string;
  route: string;
  routeMatched: boolean;
  requests: number;
  queries: number;
  avgQueriesPerRequest: number;
  maxQueriesPerRequest: number;
  dbTimeMs: number;
  avgDbTimeMs: number;
  p95DbTimeMs: number;
  avgResponseMs: number;
  p95ResponseMs: number;
  slowQueries: number;
  errorQueries: number;
  warnings: number;
  statusClasses: Record<string, number>;
}

export interface TimelineBucket {
  start: number;
  count: number;
  p95Ms: number;
  maxMs: number;
  slow: number;
  errors: number;
}

export interface Snapshot {
  generatedAt: number;
  config: {
    slowQueryThresholdMs: number;
    maxEvents: number;
    maxRequests: number;
    maxQueryLength: number;
    sampleRate: number;
    nPlusOneMinRepeats: number;
    nPlusOneMinDistinctParameterSets: number;
    repeatedIdenticalMinRepeats: number;
    /** Budget of accounted retained bytes (M2). */
    maxRetainedBytes: number;
    /** Bound of adapter entries for queries in flight (M2). */
    maxPendingQueries: number;
    /** Operating profile and capture policy (M4). */
    profile: 'development' | 'production';
    capture: 'full' | 'restricted';
  };
  /**
   * Whether this snapshot is a complete record of the queries offered since start or reset, and if not why (M4): sampling,
   * evictions, released pending entries, the exceptional budget, overload suspension, a partial analysis.
   */
  coverage: DiagnosticCoverage;
  /** The analyzed window (all retained data unless `analysis.complete` is false). */
  window: { from: number | null; to: number | null; retainedEvents: number; retainedRequests: number; retainedFingerprints: number };
  counters: StoreCounters;
  /**
   * Resource accounting at the time of the snapshot (M2). `retainedBytes` is an estimate of the store's retained data
   * (events, fingerprints, request records), never a measurement of process memory.
   */
  resources: { retainedBytes: number; maxRetainedBytes: number; pendingQueries: number; maxPendingQueries: number };
  /**
   * What this snapshot's analysis covers (M3). When `complete` is false, the store held more than `maxAnalysisBytes`
   * allowed analyzing at once: only the newest `analyzedEvents` events and the requests that started within them were
   * analyzed, and every list, summary value and warning describes that window only.
   */
  analysis: {
    complete: boolean;
    analyzedEvents: number;
    analyzedRequests: number;
    retainedEvents: number;
    retainedRequests: number;
    /** Estimated working set of building the whole store's analysis (ANALYSIS_BUILD_BYTE_ESTIMATES); an estimate. */
    estimatedBuildBytes: number;
    maxAnalysisBytes: number;
  };
  /** Collection state at the time of the snapshot (M3): active, or suspended by the overload guard, and why. */
  collection: CollectionStatus | null;
  summary: {
    totalQueries: number;
    slowQueries: number;
    errorQueries: number;
    possibleNPlusOne: number;
    repeatedIdentical: number;
    requests: number;
    outsideRequestQueries: number;
    totalDbTimeMs: number;
    avgMs: number;
    p95Ms: number;
    maxMs: number;
  };
  /** Top fingerprints by total time (plus those of listed warnings), SQL shortened to a preview; see SNAPSHOT_LIMITS. */
  fingerprints: FingerprintStats[];
  /** Top endpoints by database time. */
  endpoints: EndpointStats[];
  /** Highest-priority warnings, SQL shortened to a preview. */
  warnings: Warning[];
  /** How many entries of each list were left out of this response. */
  omitted: { fingerprints: number; warnings: number; endpoints: number };
  timeline: { bucketMs: number; buckets: TimelineBucket[] };
  histogram: HistogramBucket[];
}

export interface ExecutionView {
  id: number;
  startedAt: number;
  durationMs: number;
  success: boolean;
  slow: boolean;
  paramCount: number;
  engine: string;
  requestId?: string;
  endpoint?: string;
  requestOffsetMs?: number;
  error?: QueryErrorInfo;
}

export interface FingerprintDetails {
  stats: FingerprintStats;
  histogram: HistogramBucket[];
  executions: ExecutionView[];
  warnings: Warning[];
}

export interface RequestDetails {
  request: RequestView;
  queries: Array<ExecutionView & { fingerprint: string; sql: string; sqlWithheld: boolean; structureWithheld?: boolean; failureGroup?: FailureGroup; statementType: StatementType }>;
  warnings: Warning[];
}

export interface RequestView {
  id: string;
  endpoint: string;
  method: string;
  route: string;
  startedAt: number;
  finished: boolean;
  durationMs?: number;
  statusCode?: number;
  queryCount: number;
  dbTimeMs: number;
  errorCount: number;
  /** Queries of the request not recorded because of suspension or the exceptional budget (M3); absent when none. */
  uncapturedQueries?: number;
}

export function endpointOf(r: RequestContext): string {
  return `${r.method} ${r.route ?? r.path}`;
}

function toRequestView(r: RequestContext): RequestView {
  return {
    id: r.id,
    endpoint: endpointOf(r),
    method: r.method,
    route: r.route ?? r.path,
    startedAt: r.startedAt,
    finished: r.finished,
    durationMs: r.durationMs,
    statusCode: r.statusCode,
    queryCount: r.queryCount,
    dbTimeMs: round(r.dbTimeMs),
    errorCount: r.errorCount,
    ...(r.uncaptured ? { uncapturedQueries: r.uncaptured } : {}),
  };
}

function toExecution(e: QueryEvent): ExecutionView {
  return {
    id: e.id,
    startedAt: e.startedAt,
    durationMs: round(e.durationMs, 3),
    success: e.success,
    slow: e.slow,
    paramCount: e.paramCount,
    engine: e.engine,
    requestId: e.request?.id,
    endpoint: e.request ? endpointOf(e.request) : undefined,
    requestOffsetMs: e.requestOffsetMs,
    error: e.error,
  };
}

function warningId(kind: WarningKind, fingerprint: string, endpoint = ''): string {
  return createHash('sha1').update(`${kind}\0${fingerprint}\0${endpoint}`).digest('hex').slice(0, 12);
}

/** Largest value of `pick` over `items` (0 when empty). A loop, not Math.max(...spread), which overflows the stack for large arrays. */
function maxOf<T>(items: readonly T[], pick: (item: T) => number): number {
  let max = 0;
  for (const item of items) {
    const v = pick(item);
    if (v > max) max = v;
  }
  return max;
}

/**
 * Whether enough executions with enough different values repeat one SELECT. Pagination loops do so with moving paging values, and are no N+1 pattern
 * (see paging.ts). So an OFFSET-paginated shape is judged by its rows: the values other than LIMIT/OFFSET, e.g. "first 3 comments" loaded once per
 * post. An execution whose row is not known (its paging clause could not be isolated) says nothing about that: it neither makes the pattern nor
 * makes it pagination.
 */
function repeatsPerRow(occ: PatternOccurrence, { minRepeats, minDistinctParameterSets }: ResolvedOptions['nPlusOne']): boolean {
  switch ((occ.compared[0] as QueryEvent).info.paging) {
    case 'keyset':
      return false;
    case 'offset':
      return occ.rowsKnown >= minRepeats && occ.rowDistinct >= minDistinctParameterSets;
    default:
      return occ.compared.length >= minRepeats && occ.distinct >= minDistinctParameterSets;
  }
}

const NPLUSONE_CAVEATS = [
  'Heuristic: SQLOrbit only sees SQL shape, timing and how many distinct parameter sets were used. It cannot see intent.',
  'Batching or joining is not always faster. Measure before and after any change.',
  'Only queries issued inside the same HTTP request are compared. Background jobs are not analyzed.',
];

const REPEATED_CAVEATS = [
  'Repeating a query can be correct, e.g. re-reading after a write, locking reads, polling or retries.',
  'Heuristic: SQLOrbit cannot know whether the underlying data changed between executions.',
];

const TIMING_CAVEAT =
  'Durations are measured in the application around the driver call. They include network latency and time spent queued behind other commands on the same connection, and are affected by server load and locks. SQLOrbit does not run EXPLAIN and cannot tell why a query was slow.';

const ERROR_MESSAGE_CAVEAT = 'The database’s own error message is not stored (it can contain row data); the text is a fixed description of the error code.';

const STRUCTURE_WITHHELD_CAVEAT =
  'The text of this statement is withheld, in whole or from some point on, because SQLOrbit could not read its form, its quoting or its encoding safely, so a value in it could not be told from a name. ' +
  'This row groups statements by that fixed text only: it can hold different statements.';
const WITHHELD_CAVEAT =
  'The SQL of failed statements is withheld: a rejected statement can hold a value where a name belongs. Failed executions are ' +
  'grouped by database dialect, statement type and error category only, not by statement: one failure group can hold failures ' +
  'of different statements, and it is kept apart from successful executions. Its fingerprint changes when the process restarts. ' +
  'The request, endpoint, timing and error code locate each failure.';

/** "postgres · SELECT · missing-object". */
function groupLabel(group: FailureGroup): string {
  return `${group.dialect} · ${group.statementType} · ${group.category}`;
}

/**
 * Where a failed row's executions are, for warning text: their failure group, or for the fallback row (the group
 * fingerprint could not be computed, so it has no labels) the ungrouped failed executions, which can have any dialect,
 * statement type and error category (R-4).
 */
function failedRowPlace(fp: FingerprintStats): string {
  return fp.failureGroup ? `in the failure group ${groupLabel(fp.failureGroup)}` : 'that could not be assigned to a failure group (ungrouped)';
}

const UNGROUPED_CAVEAT =
  'Ungrouped failed executions: the failure-group fingerprint could not be computed for them, so they are collected in one row ' +
  'whatever their dialect, statement type and error category. The row’s statement type OTHER describes none of them.';

const UNGROUPED_ADVICE = 'These failures can have different causes. Use the error codes, requests and endpoints of the executions below to find each one.';

/** For failure groups: the same advice without implying one statement. */
const GROUP_ADVICE: Record<ErrorCategory, string> = {
  syntax: 'The database rejected these statements as invalid SQL. Use the requests and endpoints below to find how they are built.',
  'missing-object': 'A referenced database, table, column or routine did not exist in the connected schema. A pending migration, a wrong database name or a value spliced into the SQL where a name belongs are common causes.',
  constraint: 'A constraint (unique key, foreign key, NOT NULL, CHECK) rejected these writes. This may be expected if the application relies on constraints to detect conflicts.',
  data: 'A value did not fit the column type or range.',
  lock: 'Deadlocks or lock-wait timeouts occurred. These are often transient under concurrency; transaction scope and retry handling are worth reviewing.',
  timeout: 'Statements or connections timed out.',
  permission: 'The database user lacks a privilege these statements require.',
  connection: 'The connection to the database failed or was lost.',
  unknown: 'The errors could not be classified. See the error codes of the executions below.',
};

const ERROR_ADVICE: Record<ErrorCategory, string> = {
  syntax: 'The database rejected the statement as invalid SQL. Check how this statement is built.',
  'missing-object': 'A referenced database, table, column or routine does not exist in the connected schema. A pending migration or a wrong database name are common causes.',
  constraint: 'A constraint (unique key, foreign key, NOT NULL, CHECK) rejected the write. This may be expected if the application relies on constraints to detect conflicts.',
  data: 'A value did not fit the column type or range.',
  lock: 'A deadlock or lock-wait timeout occurred. These are often transient under concurrency; transaction scope and retry handling are worth reviewing.',
  timeout: 'The statement or connection timed out.',
  permission: 'The database user lacks a privilege required by this statement.',
  connection: 'The connection to the database failed or was lost.',
  unknown: 'The error could not be classified. See the error code.',
};

interface RequestGroup {
  request: RequestContext;
  events: QueryEvent[];
}

interface PatternOccurrence {
  request: RequestContext;
  /** The executions whose parameters were read in full, in order. They alone decide the findings: all below but `repeats` and `totalMs` is of these. */
  compared: QueryEvent[];
  /** All executions and their time, for the text of a finding. Never compared with a threshold. */
  repeats: number;
  totalMs: number;
  /** Distinct parameter sets. */
  distinct: number;
  maxIdentical: number;
  /** Executions for which the parameter set without the LIMIT/OFFSET values is known, and how many distinct ones there are. */
  rowsKnown: number;
  rowDistinct: number;
  /** The compared execution of another shape before the first of this one. */
  preceding?: QueryEvent;
}

function groupByRequest(events: QueryEvent[]): Map<string, RequestGroup> {
  const groups = new Map<string, RequestGroup>();
  for (const e of events) {
    if (!e.request) continue;
    let g = groups.get(e.request.id);
    if (!g) {
      g = { request: e.request, events: [] };
      groups.set(e.request.id, g);
    }
    g.events.push(e);
  }
  return groups;
}

/** F-6: a failure group is no SQL shape, and a failed execution returned no rows: neither can be an N+1 or a repeated query. Only successful, wholly known SELECTs are. */
function feedsPatterns(e: QueryEvent): boolean {
  return e.success && !e.info.sqlWithheld && !e.info.structureWithheld && !e.patternsUnreadable && e.info.statementType === 'SELECT';
}

/** DI-3: only an execution whose parameters were read in full is compared with others. */
const isCompared = (e: QueryEvent): boolean => e.paramHash !== undefined && !e.paramsIncomplete;

/**
 * The shapes repeated within one request. Linear in the request's events (A-1): each shape's preceding SELECT is the last compared execution
 * before the shape's first, recorded in the one pass that groups them. Every compared execution before a shape's first is of another shape.
 *
 * An execution that is not compared only adds to the totals: for the events given here, the findings, their order among each other and what they point at
 * are the same without it. Which events are given here, and which warnings of all kinds the snapshot has room for, is decided elsewhere (analysisWindow,
 * SNAPSHOT_LIMITS), and there every execution counts.
 */
function patternOccurrences(group: RequestGroup): PatternOccurrence[] {
  const totals = new Map<string, { repeats: number; totalMs: number }>();
  const byFp = new Map<string, { list: QueryEvent[]; preceding?: QueryEvent }>();
  let lastCompared: QueryEvent | undefined;
  for (const e of group.events) {
    if (!feedsPatterns(e)) continue;
    const { fingerprint } = e.info;
    const total = totals.get(fingerprint);
    if (total) {
      total.repeats++;
      total.totalMs += e.durationMs;
    } else totals.set(fingerprint, { repeats: 1, totalMs: e.durationMs });
    if (!isCompared(e)) continue;
    let entry = byFp.get(fingerprint);
    if (!entry) byFp.set(fingerprint, (entry = { list: [], preceding: lastCompared }));
    entry.list.push(e);
    lastCompared = e;
  }
  const out: PatternOccurrence[] = [];
  for (const [fingerprint, { list, preceding }] of byFp) {
    if (list.length < 2) continue;
    const perHash = new Map<string, number>();
    const rowKeys = new Set<string>();
    let rowsKnown = 0;
    for (const e of list) {
      const hash = e.paramHash as string;
      perHash.set(hash, (perHash.get(hash) ?? 0) + 1);
      if (e.rowKeyHash === undefined) continue;
      rowsKnown++;
      rowKeys.add(e.rowKeyHash);
    }
    let maxIdentical = 0;
    for (const c of perHash.values()) if (c > maxIdentical) maxIdentical = c;
    const { repeats, totalMs } = totals.get(fingerprint) as { repeats: number; totalMs: number };
    out.push({ request: group.request, compared: list, repeats, totalMs, distinct: perHash.size, maxIdentical, rowsKnown, rowDistinct: rowKeys.size, preceding });
  }
  return out;
}

/** Takes a finding, and the id of the first execution that makes it: of findings of equal rank, the one that began first comes first. */
type Add = (first: number, warning: Warning) => void;

interface WarningAccumulator {
  kind: WarningKind;
  fingerprint: string;
  sql: string;
  endpoint: string;
  occurrences: PatternOccurrence[];
}

function detectPatternWarnings(groups: Map<string, RequestGroup>, o: ResolvedOptions, add: Add): void {
  const acc = new Map<string, WarningAccumulator>();
  for (const group of groups.values()) {
    for (const occ of patternOccurrences(group)) {
      const info = (occ.compared[0] as QueryEvent).info;
      const endpoint = endpointOf(group.request);
      let kind: WarningKind | undefined;
      if (
        repeatsPerRow(occ, o.nPlusOne) &&
        !info.nPlusOneIgnored &&
        !matchesAny(o.nPlusOne.ignore, info.fingerprint, info.sql, endpoint)
      ) {
        kind = 'possible-n-plus-one';
      } else if (occ.maxIdentical >= o.repeatedIdentical.minRepeats) {
        kind = 'repeated-identical-query';
      }
      if (!kind) continue;
      const key = `${kind}\0${info.fingerprint}\0${endpoint}`;
      let a = acc.get(key);
      if (!a) acc.set(key, (a = { kind, fingerprint: info.fingerprint, sql: info.sql, endpoint, occurrences: [] }));
      a.occurrences.push(occ);
    }
  }

  const firstOf = (occ: PatternOccurrence): number => (occ.compared[0] as QueryEvent).id;
  for (const a of acc.values()) {
    const occ = [...a.occurrences].sort((x, y) => y.request.startedAt - x.request.startedAt || firstOf(x) - firstOf(y));
    let first = Infinity;
    for (const x of occ) first = Math.min(first, firstOf(x));
    const maxRepeats = maxOf(occ, (x) => x.repeats);
    const maxDistinct = maxOf(occ, (x) => x.distinct);
    const maxIdentical = maxOf(occ, (x) => x.maxIdentical);
    const samples: WarningSample[] = occ.slice(0, 5).map((x) => ({
      requestId: x.request.id,
      endpoint: endpointOf(x.request),
      repeats: x.repeats,
      distinctParameterSets: x.distinct,
      totalDurationMs: round(x.totalMs),
      precedingFingerprint: x.preceding?.info.fingerprint,
      precedingSql: x.preceding?.info.sql,
      startedAt: x.request.startedAt,
    }));
    const requestsWord = occ.length === 1 ? 'request' : 'requests';
    if (a.kind === 'possible-n-plus-one') {
      add(first, {
        id: warningId(a.kind, a.fingerprint, a.endpoint),
        kind: a.kind,
        severity: 'warning',
        heuristic: true,
        fingerprint: a.fingerprint,
        sql: a.sql,
        endpoint: a.endpoint,
        title: 'Possible N+1 query pattern (heuristic)',
        explanation:
          `In ${occ.length} ${requestsWord} to ${a.endpoint}, this SELECT ran up to ${maxRepeats} times in a single request ` +
          `with up to ${maxDistinct} different parameter sets. Repeating one query shape per row of an earlier result is ` +
          `the typical signature of an N+1 pattern (for example, loading a relation inside a loop).`,
        suggestion:
          'If each execution loads data for one row of a previous result, loading it in one round trip (a JOIN through a relation, ' +
          'or one WHERE ... IN (...) query) may help. If the repetition is intentional, add the fingerprint to nPlusOne.ignore.',
        caveats: NPLUSONE_CAVEATS,
        evidence: {
          summary:
            `${occ.length} ${requestsWord}; up to ${maxRepeats} executions with up to ${maxDistinct} distinct parameter sets in one request ` +
            `(thresholds: ≥ ${o.nPlusOne.minRepeats} executions and ≥ ${o.nPlusOne.minDistinctParameterSets} distinct parameter sets).`,
          occurrences: occ.length,
          metrics: { requests: occ.length, maxRepeats, maxDistinctParameterSets: maxDistinct, minRepeats: o.nPlusOne.minRepeats, minDistinctParameterSets: o.nPlusOne.minDistinctParameterSets },
          samples,
        },
      });
    } else {
      add(first, {
        id: warningId(a.kind, a.fingerprint, a.endpoint),
        kind: a.kind,
        severity: 'info',
        heuristic: true,
        fingerprint: a.fingerprint,
        sql: a.sql,
        endpoint: a.endpoint,
        title: 'Identical query repeated within a request',
        explanation:
          `In ${occ.length} ${requestsWord} to ${a.endpoint}, this SELECT ran up to ${maxIdentical} times with identical ` +
          `parameter values in a single request.`,
        suggestion: 'If the result cannot change between these executions, reusing the first result would avoid extra round trips.',
        caveats: REPEATED_CAVEATS,
        evidence: {
          summary: `${occ.length} ${requestsWord}; up to ${maxIdentical} identical executions in one request.`,
          occurrences: occ.length,
          metrics: { requests: occ.length, maxIdenticalRepeats: maxIdentical, minRepeats: o.repeatedIdentical.minRepeats },
          samples,
        },
      });
    }
  }
}

function fingerprintWarnings(fp: FingerprintStats, events: QueryEvent[], o: ResolvedOptions, add: Add): void {
  if (fp.slowCount > 0) {
    const slow = events.filter((e) => e.slow);
    const slowest = [...slow].sort((a, b) => b.durationMs - a.durationMs).slice(0, 5);
    add((slow[0] as QueryEvent).id, {
      id: warningId('slow-query', fp.fingerprint),
      kind: 'slow-query',
      severity: 'warning',
      heuristic: false,
      fingerprint: fp.fingerprint,
      sql: fp.sql,
      title: fp.sqlWithheld ? `Slow failed executions (≥ ${o.slowQueryThresholdMs} ms)` : `Slow executions (≥ ${o.slowQueryThresholdMs} ms)`,
      explanation: fp.sqlWithheld
        ? `${fp.slowCount} of ${fp.count} retained failed executions ${failedRowPlace(fp)} took at least ` +
          `the configured threshold of ${o.slowQueryThresholdMs} ms (p95 ${fp.p95Ms} ms, max ${fp.maxMs} ms). They can come from different statements.`
        : `${fp.slowCount} of ${fp.count} retained executions took at least the configured threshold of ${o.slowQueryThresholdMs} ms ` +
          `(p95 ${fp.p95Ms} ms, max ${fp.maxMs} ms). A slow query is not necessarily incorrect.`,
      suggestion: fp.sqlWithheld
        ? 'Use the requests, endpoints and times below to find the statements; a timeout or lock wait often shows as a slow failure.'
        : 'If durations are consistently high, examine the query plan yourself in a safe environment and review indexes and result sizes.',
      caveats: fp.sqlWithheld ? [TIMING_CAVEAT, WITHHELD_CAVEAT, ...(fp.failureGroup ? [] : [UNGROUPED_CAVEAT])] : fp.structureWithheld ? [TIMING_CAVEAT, STRUCTURE_WITHHELD_CAVEAT] : [TIMING_CAVEAT],
      evidence: {
        summary: `${fp.slowCount}/${fp.count} executions ≥ ${o.slowQueryThresholdMs} ms`,
        occurrences: fp.slowCount,
        metrics: { slowCount: fp.slowCount, count: fp.count, thresholdMs: o.slowQueryThresholdMs, p95Ms: fp.p95Ms, maxMs: fp.maxMs },
        samples: slowest.map((e) => ({
          requestId: e.request?.id,
          endpoint: e.request ? endpointOf(e.request) : undefined,
          durationMs: round(e.durationMs, 3),
          startedAt: e.startedAt,
        })),
      },
    });
  }
  if (fp.errorCount > 0) {
    const failed = events.filter((e) => !e.success);
    const latest = failed[failed.length - 1] as QueryEvent;
    const category = latest.error?.category ?? 'unknown';
    // The fallback row has no labels: no single category describes it (R-4).
    const ungrouped = fp.sqlWithheld && !fp.failureGroup;
    add((failed[0] as QueryEvent).id, {
      id: warningId('query-error', fp.fingerprint),
      kind: 'query-error',
      severity: 'warning',
      heuristic: false,
      fingerprint: fp.fingerprint,
      sql: fp.sql,
      title: ungrouped ? 'Ungrouped failed executions' : fp.sqlWithheld ? `Failed queries (${category})` : `Query failed (${category})`,
      explanation:
        (ungrouped
          ? `${fp.errorCount} retained failed ${fp.errorCount === 1 ? 'execution' : 'executions'} ${failedRowPlace(fp)}; ` +
            `they can have different dialects, statement types and error categories (${Object.entries(fp.errorCategories).map(([c, n]) => `${c}: ${n}`).join(', ')}). `
          : fp.sqlWithheld
            ? `${fp.errorCount} retained failed ${fp.errorCount === 1 ? 'execution' : 'executions'} ${failedRowPlace(fp)}. ` +
              `A failure group collects failed executions by dialect, statement type and error category; they can come from different statements. `
            : `${fp.errorCount} of ${fp.count} retained executions failed. `) +
        `Most recent: ${latest.error?.code ?? 'no code'}${latest.error?.errno ? ` (${latest.error.errno})` : ''}: ${latest.error?.message ?? ''}`,
      suggestion: ungrouped ? UNGROUPED_ADVICE : fp.sqlWithheld ? GROUP_ADVICE[category] : ERROR_ADVICE[category],
      caveats: ungrouped ? [ERROR_MESSAGE_CAVEAT, WITHHELD_CAVEAT, UNGROUPED_CAVEAT] : fp.sqlWithheld ? [ERROR_MESSAGE_CAVEAT, WITHHELD_CAVEAT] : [ERROR_MESSAGE_CAVEAT],
      evidence: {
        summary: Object.entries(fp.errorCategories)
          .map(([c, n]) => `${c}: ${n}`)
          .join(', '),
        occurrences: fp.errorCount,
        metrics: { errorCount: fp.errorCount, count: fp.count },
        samples: failed
          .slice(-5)
          .reverse()
          .map((e) => ({
            requestId: e.request?.id,
            endpoint: e.request ? endpointOf(e.request) : undefined,
            startedAt: e.startedAt,
            durationMs: round(e.durationMs, 3),
            errorCode: e.error?.code,
            errorCategory: e.error?.category,
            errorMessage: e.error?.message,
          })),
      },
    });
  }
}

function computeFingerprintStats(events: QueryEvent[]): Map<string, { stats: FingerprintStats; events: QueryEvent[] }> {
  const byFp = new Map<string, QueryEvent[]>();
  for (const e of events) {
    let list = byFp.get(e.info.fingerprint);
    if (!list) byFp.set(e.info.fingerprint, (list = []));
    list.push(e);
  }
  const out = new Map<string, { stats: FingerprintStats; events: QueryEvent[] }>();
  for (const [fingerprint, list] of byFp) {
    const info = (list[0] as QueryEvent).info;
    const endpoints = new Map<string, number>();
    const requests = new Set<string>();
    const engines = new Set<string>();
    const errorCategories: Partial<Record<ErrorCategory, number>> = {};
    let errorCount = 0;
    let slowCount = 0;
    let outside = 0;
    for (const e of list) {
      engines.add(e.engine);
      if (e.slow) slowCount++;
      if (!e.success) {
        errorCount++;
        const c = e.error?.category ?? 'unknown';
        errorCategories[c] = (errorCategories[c] ?? 0) + 1;
      }
      if (e.request) {
        requests.add(e.request.id);
        const ep = endpointOf(e.request);
        endpoints.set(ep, (endpoints.get(ep) ?? 0) + 1);
      } else {
        outside++;
      }
    }
    const stats: FingerprintStats = {
      fingerprint,
      sql: info.sql,
      sqlTruncated: info.sqlTruncated,
      ...(info.textLimit ? { textLimit: info.textLimit } : {}),
      sqlWithheld: info.sqlWithheld,
      ...(info.failureGroup ? { failureGroup: info.failureGroup } : {}),
      ...(info.structureWithheld ? { structureWithheld: true } : {}),
      statementType: info.statementType,
      engines: [...engines],
      ...summarize(list.map((e) => e.durationMs)),
      errorCount,
      slowCount,
      firstSeen: (list[0] as QueryEvent).startedAt,
      lastSeen: (list[list.length - 1] as QueryEvent).startedAt,
      requestCount: requests.size,
      outsideRequestCount: outside,
      endpoints: [...endpoints.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 10)
        .map(([endpoint, count]) => ({ endpoint, count })),
      errorCategories,
      warningKinds: [],
    };
    out.set(fingerprint, { stats, events: list });
  }
  return out;
}

function computeEndpointStats(requests: RequestContext[], events: QueryEvent[], warnings: Warning[]): EndpointStats[] {
  /** `first`: the first request seen, whose method and route describe an endpoint without finished requests. */
  type Bucket = { first: RequestContext; reqs: RequestContext[]; slow: number; errors: number; queries: number; dbTime: number };
  const byEndpoint = new Map<string, Bucket>();
  const bucketOf = new Map<RequestContext, Bucket>(); // endpointOf builds a string; once per request
  const get = (r: RequestContext) => {
    let v = bucketOf.get(r);
    if (v) return v;
    const key = endpointOf(r);
    v = byEndpoint.get(key);
    if (!v) byEndpoint.set(key, (v = { first: r, reqs: [], slow: 0, errors: 0, queries: 0, dbTime: 0 }));
    bucketOf.set(r, v);
    return v;
  };
  for (const r of requests) get(r).reqs.push(r);
  for (const e of events) {
    const r = e.request;
    if (!r) continue;
    // A request record can be evicted (e.g. by many query-less requests) while its queries are
    // still retained; such finished requests still count for their endpoint.
    const seen = bucketOf.has(r);
    const v = get(r);
    if (!seen && r.finished) v.reqs.push(r);
    v.queries++;
    v.dbTime += e.durationMs;
    if (e.slow) v.slow++;
    if (!e.success) v.errors++;
  }
  const warningCount = new Map<string, number>();
  for (const w of warnings) if (w.endpoint) warningCount.set(w.endpoint, (warningCount.get(w.endpoint) ?? 0) + 1);

  const out: EndpointStats[] = [];
  for (const [endpoint, v] of byEndpoint) {
    const sample = v.reqs[0] ?? v.first;
    const finished = v.reqs;
    const qpr = finished.map((r) => r.queryCount);
    const db = finished.map((r) => r.dbTimeMs).sort((a, b) => a - b);
    const resp = finished.map((r) => r.durationMs ?? 0).sort((a, b) => a - b);
    const statusClasses: Record<string, number> = {};
    for (const r of finished) {
      const cls = r.statusCode ? `${Math.floor(r.statusCode / 100)}xx` : 'unknown';
      statusClasses[cls] = (statusClasses[cls] ?? 0) + 1;
    }
    const n = finished.length;
    out.push({
      endpoint,
      method: sample.method,
      route: sample.route ?? sample.path,
      routeMatched: Boolean(sample.route),
      requests: n,
      queries: v.queries,
      avgQueriesPerRequest: n ? round(qpr.reduce((s, x) => s + x, 0) / n) : 0,
      maxQueriesPerRequest: maxOf(qpr, (x) => x),
      dbTimeMs: round(v.dbTime),
      avgDbTimeMs: n ? round(db.reduce((s, x) => s + x, 0) / n) : 0,
      p95DbTimeMs: round(percentile(db, 95)),
      avgResponseMs: n ? round(resp.reduce((s, x) => s + x, 0) / n) : 0,
      p95ResponseMs: round(percentile(resp, 95)),
      slowQueries: v.slow,
      errorQueries: v.errors,
      warnings: warningCount.get(endpoint) ?? 0,
      statusClasses,
    });
  }
  return out.sort((a, b) => b.dbTimeMs - a.dbTimeMs);
}

function timeline(events: QueryEvent[], wallClockNow: number): { bucketMs: number; buckets: TimelineBucket[] } {
  if (events.length === 0) return { bucketMs: 1000, buckets: [] };
  // Events are stored in completion order, and the wall clock can step backwards (NTP, VM resume):
  // span the buckets from the earliest to the latest of the events and the current time.
  // The collector stores only supported start times; values that are no finite number (an event added to the store
  // directly, or a non-finite `now`) are left out of the span and counted in the last bucket (R-1).
  let from = Infinity;
  let latest = -Infinity;
  for (const e of events) {
    if (!Number.isFinite(e.startedAt)) continue;
    if (e.startedAt < from) from = e.startedAt;
    if (e.startedAt > latest) latest = e.startedAt;
  }
  const clock = Number.isFinite(wallClockNow) ? wallClockNow : Date.now();
  if (from === Infinity) from = latest = clock;
  const now = Math.max(clock, latest);
  const bucketMs = chooseBucketMs(Math.max(1, now - from));
  const start = Math.floor(from / bucketMs) * bucketMs;
  // chooseBucketMs keeps this at most 62; the explicit bound holds whatever the span (R-1).
  const count = Math.min(MAX_TIMELINE_BUCKETS, Math.floor((now - start) / bucketMs) + 1);
  const durations: number[][] = Array.from({ length: count }, () => []);
  const slow = new Array<number>(count).fill(0);
  const errors = new Array<number>(count).fill(0);
  for (const e of events) {
    const i = Number.isFinite(e.startedAt) ? Math.min(count - 1, Math.max(0, Math.floor((e.startedAt - start) / bucketMs))) : count - 1;
    (durations[i] as number[]).push(e.durationMs);
    if (e.slow) slow[i] = (slow[i] as number) + 1;
    if (!e.success) errors[i] = (errors[i] as number) + 1;
  }
  return {
    bucketMs,
    buckets: durations.map((d, i) => {
      const sorted = d.sort((a, b) => a - b);
      return {
        start: start + i * bucketMs,
        count: d.length,
        p95Ms: round(percentile(sorted, 95)),
        maxMs: round(sorted[sorted.length - 1] ?? 0),
        slow: slow[i] as number,
        errors: errors[i] as number,
      };
    }),
  };
}

interface AnalysisScope {
  complete: boolean;
  retainedEvents: number;
  retainedRequests: number;
  estimatedBuildBytes: number;
}

interface Analysis {
  scope: AnalysisScope;
  events: QueryEvent[];
  requests: RequestContext[];
  fps: Map<string, { stats: FingerprintStats; events: QueryEvent[] }>;
  warnings: Warning[];
  endpoints: EndpointStats[];
  all: DurationSummary;
}

/**
 * Last analysis per store. Reused while the store version is unchanged, so several dashboard tabs
 * polling an idle application, and the details requests that follow a snapshot, do not repeat the
 * work. With `maxAgeMs` (the dashboard handler), also reused while it is younger than that and the
 * store has not been cleared, so that new queries do not trigger a new analysis per request.
 */
const analysisCache = new WeakMap<EventStore, { version: string; generation: number; at: number; options: ResolvedOptions; analysis: Analysis; bytes: number }>();

/**
 * Accounted bytes of a cached analysis (M2): per fingerprint (its statistics and list of events), per event (its place
 * in the copied lists) and per request record. Rounded up from heap measurements on Node.js 22 (about 730 to 790 bytes
 * per fingerprint, 16 per event); an estimate, not a measurement.
 */
export const ANALYSIS_BYTE_ESTIMATES = { fingerprint: 1024, event: 32, request: 128 } as const;

/**
 * Estimated working set of building one analysis (M3): what the build allocates, garbage included, per analyzed
 * event, fingerprint and request, plus a fixed part. Set above the largest allocation measured per analyzed event on
 * Node.js 22.22.3 and 24.22.2 with no collection during the build: up to 2.74 KB per event of a distinct fingerprint
 * (one build of 31 961 such events allocated between 38 and 86 MB in repeated runs, depending on how far the JIT had
 * optimized the analysis), 0.6 KB per event of a repeated one, 3.7 KB per request with its events (M3 report). An
 * estimate: one build can allocate more, and it is no limit on process memory.
 */
export const ANALYSIS_BUILD_BYTE_ESTIMATES = { event: 1152, fingerprint: 1792, request: 2048, base: 65_536 } as const;

/** Estimated build working set for `events` events, at most `fingerprints` distinct, and `requests` requests. */
export function analysisBuildBytes(events: number, fingerprints: number, requests: number): number {
  const e = ANALYSIS_BUILD_BYTE_ESTIMATES;
  return e.base + e.event * events + e.fingerprint * Math.min(events, fingerprints) + e.request * requests;
}

/**
 * The newest `k` events whose analysis fits `budget`, with the requests that started within them (M3). Conservative:
 * every event of the window may be a distinct fingerprint (up to the store's count) and may bring one request.
 */
function analysisWindow(events: QueryEvent[], requests: RequestContext[], fingerprints: number, budget: number): { events: QueryEvent[]; requests: RequestContext[] } {
  let lo = 0;
  let hi = events.length;
  const fits = (k: number) => analysisBuildBytes(k, fingerprints, Math.min(k, requests.length)) <= budget;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fits(mid)) lo = mid;
    else hi = mid - 1;
  }
  const windowEvents = events.slice(events.length - lo);
  const from = windowEvents[0]?.startedAt;
  let windowRequests: RequestContext[] = [];
  if (from !== undefined) {
    const later = requests.filter((r) => r.startedAt >= from);
    windowRequests = later.length > lo ? later.slice(later.length - lo) : later;
  }
  return { events: windowEvents, requests: windowRequests };
}

/**
 * Accounted bytes of the analysis now cached for `store`, 0 when none is (M2). The cache has a budget of its own, equal
 * to `maxRetainedBytes` and separate from it: an analysis estimated above it is used for the call that built it and not
 * kept (`analysisNotCached`), so the next snapshot or details request builds it again.
 */
export function cachedAnalysisBytes(store: EventStore): number {
  return analysisCache.get(store)?.bytes ?? 0;
}

/** Drops the retained analysis of `store` (called by `SQLOrbit.close()`). */
export function releaseAnalysis(store: EventStore): void {
  analysisCache.delete(store);
}

function analyze(store: EventStore, o: ResolvedOptions, now = Date.now(), maxAgeMs = 0): Analysis {
  const version = store.version;
  const cached = analysisCache.get(store);
  if (
    cached &&
    cached.options === o &&
    (cached.version === version || (cached.generation === store.generation && now >= cached.at && now - cached.at < maxAgeMs))
  ) {
    return cached.analysis;
  }
  const allEvents = store.getEvents();
  const allRequests = store.getRequests();
  const estimatedBuildBytes = analysisBuildBytes(allEvents.length, store.fingerprintCount, allRequests.length);
  const complete = estimatedBuildBytes <= o.maxAnalysisBytes;
  const { events, requests } = complete ? { events: allEvents, requests: allRequests } : analysisWindow(allEvents, allRequests, store.fingerprintCount, o.maxAnalysisBytes);
  if (!complete) store.counters.analysisPartial++;
  const fps = computeFingerprintStats(events);
  const warnings: Warning[] = [];
  const began = new Map<Warning, number>();
  const add: Add = (first, warning) => {
    warnings.push(warning);
    began.set(warning, first);
  };
  detectPatternWarnings(groupByRequest(events), o, add);
  for (const { stats, events: list } of fps.values()) fingerprintWarnings(stats, list, o, add);
  for (const w of warnings) {
    const fp = fps.get(w.fingerprint);
    if (fp && !fp.stats.warningKinds.includes(w.kind)) fp.stats.warningKinds.push(w.kind);
  }
  const severityRank = { warning: 0, info: 1 } as const;
  const kindRank: Record<WarningKind, number> = { 'possible-n-plus-one': 0, 'query-error': 1, 'slow-query': 2, 'repeated-identical-query': 3 };
  // A complete order: which of equal findings the snapshot shows, when it does not show all, depends on the executions that make them and on nothing else.
  warnings.sort(
    (a, b) =>
      severityRank[a.severity] - severityRank[b.severity] ||
      kindRank[a.kind] - kindRank[b.kind] ||
      b.evidence.occurrences - a.evidence.occurrences ||
      (began.get(a) as number) - (began.get(b) as number),
  );
  const analysis: Analysis = {
    scope: { complete, retainedEvents: allEvents.length, retainedRequests: allRequests.length, estimatedBuildBytes },
    events,
    requests,
    fps,
    warnings,
    endpoints: computeEndpointStats(requests, events, warnings),
    all: summarize(events.map((e) => e.durationMs)),
  };
  const bytes = ANALYSIS_BYTE_ESTIMATES.fingerprint * fps.size + ANALYSIS_BYTE_ESTIMATES.event * events.length + ANALYSIS_BYTE_ESTIMATES.request * requests.length;
  if (bytes <= o.maxAnalysisBytes) {
    analysisCache.set(store, { version, generation: store.generation, at: now, options: o, analysis, bytes });
  } else {
    // Over its budget: not kept. The previous analysis, older than this one, is not kept either.
    analysisCache.delete(store);
    store.counters.analysisNotCached++;
  }
  return analysis;
}

/**
 * Bounds of the snapshot response. The list views show one line of SQL per row; full SQL,
 * evidence and executions come from the details endpoints. Summary counts cover everything
 * analyzed: all retained data unless `analysis.complete` is false (M3).
 */
export const SNAPSHOT_LIMITS = { fingerprints: 1000, warnings: 500, endpoints: 500, sqlPreviewChars: 400 } as const;

function preview(sql: string): string {
  return truncateSql(sql, SNAPSHOT_LIMITS.sqlPreviewChars).sql;
}

/** In-flight adapter entries for the snapshot's `resources` (M2); SQLOrbit.snapshot() passes its own. */
export interface PendingView {
  size: number;
  max: number;
}

export function buildSnapshot(
  store: EventStore,
  o: ResolvedOptions,
  now = Date.now(),
  pending: PendingView = { size: 0, max: o.maxPendingQueries },
  collection: CollectionStatus | null = null,
): Snapshot {
  const { scope, events, requests, fps, warnings, endpoints, all } = analyze(store, o, now);
  const shownWarnings = warnings.slice(0, SNAPSHOT_LIMITS.warnings).map((w) => ({
    ...w,
    sql: preview(w.sql),
    evidence: { ...w.evidence, samples: w.evidence.samples.map((s) => (s.precedingSql ? { ...s, precedingSql: preview(s.precedingSql) } : s)) },
  }));
  // Top fingerprints by total time, plus every fingerprint a listed warning points at.
  const byTotal = [...fps.values()].map((x) => x.stats).sort((a, b) => b.totalMs - a.totalMs);
  const listed = new Set(byTotal.slice(0, SNAPSHOT_LIMITS.fingerprints));
  for (const w of shownWarnings) {
    const fp = fps.get(w.fingerprint);
    if (fp) listed.add(fp.stats);
  }
  const fingerprints = byTotal.filter((fp) => listed.has(fp)).map((fp) => ({ ...fp, sql: preview(fp.sql) }));
  return {
    generatedAt: now,
    config: {
      slowQueryThresholdMs: o.slowQueryThresholdMs,
      maxEvents: o.maxEvents,
      maxRequests: o.maxRequests,
      maxQueryLength: o.maxQueryLength,
      sampleRate: o.sampleRate,
      nPlusOneMinRepeats: o.nPlusOne.minRepeats,
      nPlusOneMinDistinctParameterSets: o.nPlusOne.minDistinctParameterSets,
      repeatedIdenticalMinRepeats: o.repeatedIdentical.minRepeats,
      maxRetainedBytes: o.maxRetainedBytes,
      maxPendingQueries: o.maxPendingQueries,
      profile: o.profile,
      capture: o.capture,
    },
    coverage: coverageOf(o, store.counters, collection, scope.complete),
    window: {
      from: events[0]?.startedAt ?? null,
      to: events[events.length - 1]?.startedAt ?? null,
      retainedEvents: events.length,
      retainedRequests: requests.length,
      retainedFingerprints: fps.size,
    },
    counters: { ...store.counters },
    resources: { retainedBytes: store.retainedBytes, maxRetainedBytes: store.maxRetainedBytes, pendingQueries: pending.size, maxPendingQueries: pending.max },
    analysis: {
      complete: scope.complete,
      analyzedEvents: events.length,
      analyzedRequests: requests.length,
      retainedEvents: scope.retainedEvents,
      retainedRequests: scope.retainedRequests,
      estimatedBuildBytes: scope.estimatedBuildBytes,
      maxAnalysisBytes: o.maxAnalysisBytes,
    },
    collection,
    summary: {
      totalQueries: events.length,
      slowQueries: events.filter((e) => e.slow).length,
      errorQueries: events.filter((e) => !e.success).length,
      possibleNPlusOne: warnings.filter((w) => w.kind === 'possible-n-plus-one').length,
      repeatedIdentical: warnings.filter((w) => w.kind === 'repeated-identical-query').length,
      requests: requests.length,
      outsideRequestQueries: events.filter((e) => !e.request).length,
      totalDbTimeMs: all.totalMs,
      avgMs: all.avgMs,
      p95Ms: all.p95Ms,
      maxMs: all.maxMs,
    },
    fingerprints,
    endpoints: endpoints.slice(0, SNAPSHOT_LIMITS.endpoints),
    warnings: shownWarnings,
    omitted: {
      fingerprints: fps.size - fingerprints.length,
      warnings: warnings.length - shownWarnings.length,
      endpoints: Math.max(0, endpoints.length - SNAPSHOT_LIMITS.endpoints),
    },
    timeline: timeline(events, now),
    histogram: histogram(events.map((e) => e.durationMs)),
  };
}

/** With `maxAgeMs`, may use an analysis up to that old (see analyze()). */
export function fingerprintDetails(store: EventStore, o: ResolvedOptions, fingerprint: string, now = Date.now(), maxAgeMs = 0): FingerprintDetails | undefined {
  const { fps, warnings } = analyze(store, o, now, maxAgeMs);
  const entry = fps.get(fingerprint);
  if (!entry) return undefined;
  return {
    stats: entry.stats,
    histogram: histogram(entry.events.map((e) => e.durationMs)),
    executions: entry.events.slice(-100).reverse().map(toExecution),
    warnings: warnings.filter((w) => w.fingerprint === fingerprint),
  };
}

export function requestDetails(store: EventStore, o: ResolvedOptions, requestId: string): RequestDetails | undefined {
  const events = store.getEvents().filter((e) => e.request?.id === requestId);
  const request = events[0]?.request ?? store.getRequests().find((r) => r.id === requestId);
  if (!request) return undefined;
  const warnings: Warning[] = [];
  detectPatternWarnings(new Map([[request.id, { request, events }]]), o, (_, warning) => warnings.push(warning));
  return {
    request: toRequestView(request),
    queries: events.map((e) => ({ ...toExecution(e), fingerprint: e.info.fingerprint, sql: e.info.sql, sqlWithheld: e.info.sqlWithheld, ...(e.info.structureWithheld ? { structureWithheld: true } : {}), ...(e.info.failureGroup ? { failureGroup: e.info.failureGroup } : {}), statementType: e.info.statementType })),
    warnings,
  };
}
