/**
 * Public data model of SQLOrbit.
 *
 * Nothing in this file may reference a framework (NestJS, Express) or a
 * database client (TypeORM, mysql2). Adapters translate their own events into
 * {@link RawQueryInput} and the core takes it from there.
 */

/** SQL dialect used by the tokenizer to decide what is a literal and what is an identifier. */
export type SqlDialect = 'mysql' | 'postgres' | 'sqlite' | 'generic';

/** Coarse statement classification derived from the normalized SQL. */
export type StatementType =
  | 'SELECT'
  | 'INSERT'
  | 'UPDATE'
  | 'DELETE'
  | 'REPLACE'
  | 'TRANSACTION'
  | 'DDL'
  | 'SET'
  | 'META'
  | 'CALL'
  | 'OTHER';

/** Normalized error categories. Engine-specific codes are mapped onto these. */
export type ErrorCategory =
  | 'syntax'
  | 'missing-object'
  | 'constraint'
  | 'data'
  | 'lock'
  | 'timeout'
  | 'permission'
  | 'connection'
  | 'unknown';

/**
 * What an instrumentation adapter hands to the core for one finished query.
 *
 * `sql` and `parameters` are raw and potentially sensitive. The core never
 * stores either: SQL is normalized (all literals removed) and parameters are
 * reduced to a count plus an in-memory keyed hash used only to count distinct
 * parameter sets for the N+1 heuristic. When `error` is set, no text of the
 * SQL is stored at all, nothing is derived from it but the fixed statement type,
 * and the parameters are only counted (see {@link FingerprintInfo}).
 */
export interface RawQueryInput {
  sql: string;
  parameters?: unknown;
  /** Wall-clock duration measured by the adapter, in milliseconds. */
  durationMs: number;
  /**
   * Epoch milliseconds at which the query started (e.g. `Date.now()`). A value that is no number from 0 up to the
   * largest a Date can represent (8.64e15) is replaced by the time record() runs.
   */
  startedAt: number;
  /** Error thrown by the driver, if the query failed. Any value but `undefined` and `null` marks the query failed. */
  error?: unknown;
  /**
   * Engine label shown in the dashboard, e.g. "mariadb", "mysql", "postgres". It selects the SQL dialect (see
   * dialectForEngine). For a failed query, a label that is no string is stored as "unknown" and the event kept.
   */
  engine: string;
  /** Adapter label, e.g. "typeorm". For a failed query, one that is no string is stored as "unknown". */
  source: string;
  /** Request context captured when the query *started*. Falls back to the current async context. */
  context?: RequestContext | null;
}

/** Classified database error. Contains no driver-provided text. */
export interface QueryErrorInfo {
  category: ErrorCategory;
  code?: string;
  errno?: number;
  sqlState?: string;
  /**
   * Fixed description chosen from the error number, Node error code or category. The driver's
   * own message is never stored: it can carry data (e.g. a SIGNAL MESSAGE_TEXT built from row values).
   */
  message: string;
}

/**
 * The identity of a failure group: the only labels failed executions are grouped by. Each is one of a fixed set;
 * nothing of the SQL, its parameters, the endpoint, request, adapter, raw engine label or driver error metadata.
 */
export interface FailureGroup {
  readonly dialect: SqlDialect;
  readonly statementType: StatementType;
  readonly category: ErrorCategory;
}

export type TextLimit = 'query-length' | 'input-length' | 'redacted' | 'encoding';

/**
 * Interned, shared information about one row of the fingerprint table.
 *
 * Successful and failed executions never share one. For successful executions the row is one normalized SQL shape:
 * its fingerprint is 16 hex digits derived from the normalized SQL, stable across processes. Failed executions are
 * grouped into failure groups, not by statement: the row holds every failed execution with the same
 * {@link FailureGroup} labels, whichever statements they were. Its `sql` is a fixed text and its `fingerprint` is "x"
 * followed by 32 hex digits of a keyed digest of the group labels, stable within one process only.
 */
export interface FingerprintInfo {
  fingerprint: string;
  /** Normalized SQL, truncated to `maxQueryLength`; for failure groups the fixed withheld text. */
  sql: string;
  /** True when `sql` is not all of the normalized statement, for any reason: see {@link textLimit}. */
  sqlTruncated: boolean;
  /**
   * Why `sql` stops where it does. `query-length`: only the stored copy is cut at maxQueryLength, and the whole statement was read. `input-length`: the
   * input was only read up to maxInputLength. `redacted`: its quoting was ambiguous. `encoding`: a non-ASCII character was reached on MariaDB or MySQL, whose
   * client character set SQLOrbit never assumes (SRC-01, K-1). Absent when `sql` is whole.
   */
  textLimit?: TextLimit;
  /** True for failure groups: `sql` is the fixed withheld text, never derived from any statement. */
  sqlWithheld: boolean;
  /** The labels of a failure group (failed executions only). Absent for successful shapes and for the fallback group. */
  failureGroup?: FailureGroup;
  /**
   * True when a statement's form is not on the list in sql/statement-policy.ts: `sql` holds a fixed label from that statement on, so this
   * row can hold different statements of one kind. Absent otherwise.
   */
  structureWithheld?: boolean;
  statementType: StatementType;
  /** Pagination style detected from the full normalized SQL (internal, used by the N+1 heuristic). */
  paging?: 'offset' | 'keyset';
  /**
   * True once `paging` has been decided, from the first execution whose structure is wholly known (internal). An execution that is not
   * (a dropped executable comment, a cut input) decides nothing, so it cannot leave a later pagination loop unrecognized (DI-2).
   */
  pagingDecided?: boolean;
  /**
   * Restricted capture only (M4): whether `nPlusOne.ignore` matched the statement's deterministic fingerprint or normalized
   * SQL when it was first recorded, since neither is retained (internal).
   */
  nPlusOneIgnored?: boolean;
  /** Number of retained events referencing this object (internal bookkeeping). */
  refCount: number;
}

/** One captured SQL execution, as kept in the bounded store. */
export interface QueryEvent {
  id: number;
  startedAt: number;
  durationMs: number;
  info: FingerprintInfo;
  engine: string;
  source: string;
  success: boolean;
  error?: QueryErrorInfo;
  slow: boolean;
  paramCount: number;
  /**
   * Keyed hash (HMAC with a per-process random key) of the SQL literals and parameter values.
   * Used for in-process query analysis. Visible on recorded events and omitted from
   * dashboard HTTP responses. Never set for failed executions.
   */
  paramHash?: string;
  /**
   * True when not every parameter value was read in full (a bound was reached, or a value's content cannot be read). `paramHash` is then missing or
   * covers only what was read, so this execution has no part in deciding an N+1 or repeated-query finding (DI-3). Internal only.
   */
  paramsIncomplete?: true;
  /**
   * Like `paramHash`, but without the LIMIT/OFFSET values, for OFFSET-paginated SELECTs whose
   * paging clause could be isolated and whose other values were read in full. Visible on recorded events and omitted from dashboard HTTP responses.
   */
  rowKeyHash?: string;
  /**
   * True when this execution's whole structure is not known: its input was cut, or a comment the server may run was dropped. The N+1 and repeated-query checks
   * do not read it, since two such executions may be different statements (D-1). Counts, timing and slow detection do.
   */
  patternsUnreadable?: boolean;
  /** Request this query ran in, if any. */
  request?: RequestContext;
  /** Milliseconds between request start and query start. */
  requestOffsetMs?: number;
}

/** Mutable per-request record shared by all events of one HTTP request. */
export interface RequestContext {
  id: string;
  method: string;
  /** Grouping key from the raw path: no request-supplied segment unless a route template declared it, see normalizePath(). */
  path: string;
  /** Route template (e.g. "/users/:id") once the framework has matched it. */
  route?: string;
  startedAt: number;
  sampled: boolean;
  finished: boolean;
  durationMs?: number;
  statusCode?: number;
  queryCount: number;
  dbTimeMs: number;
  errorCount: number;
  /**
   * Queries of this request that could have been recorded but were not: collection was suspended, or the
   * `exceptionalCapture` budget was empty (M3). Absent when none. `queryCount` counts recorded queries only.
   */
  uncaptured?: number;
}

export type WarningKind = 'possible-n-plus-one' | 'repeated-identical-query' | 'slow-query' | 'query-error';

export interface WarningSample {
  requestId?: string;
  endpoint?: string;
  repeats?: number;
  distinctParameterSets?: number;
  totalDurationMs?: number;
  precedingFingerprint?: string;
  precedingSql?: string;
  durationMs?: number;
  startedAt?: number;
  errorCode?: string;
  errorCategory?: ErrorCategory;
  errorMessage?: string;
}

export interface Warning {
  id: string;
  kind: WarningKind;
  severity: 'info' | 'warning';
  /** True when the warning is an inference rather than a direct measurement. */
  heuristic: boolean;
  fingerprint: string;
  sql: string;
  endpoint?: string;
  title: string;
  explanation: string;
  suggestion?: string;
  caveats: string[];
  evidence: {
    summary: string;
    occurrences: number;
    /**
     * Exact measured values and the thresholds they were compared with, over all
     * retained occurrences (not only the samples). Keys depend on `kind`:
     * - possible-n-plus-one: requests, maxRepeats, maxDistinctParameterSets, minRepeats, minDistinctParameterSets
     * - repeated-identical-query: requests, maxIdenticalRepeats, minRepeats
     * - slow-query: slowCount, count, thresholdMs, p95Ms, maxMs
     * - query-error: errorCount, count
     */
    metrics: Record<string, number>;
    samples: WarningSample[];
  };
}
