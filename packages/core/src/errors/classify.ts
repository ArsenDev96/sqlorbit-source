import { types } from 'node:util';
import { errorFamilyForEngine, forgetLastMatch } from '../sql/normalize';
import type { ErrorCategory, QueryErrorInfo, SqlDialect } from '../types';

/**
 * Maps driver errors to a small set of categories.
 *
 * Classifiers are pluggable per engine so that PostgreSQL (SQLSTATE based)
 * can be added without touching the MySQL/MariaDB table.
 */
export interface ErrorClassifier {
  classify(code: string | undefined, errno: number | undefined, sqlState: string | undefined): ErrorCategory | undefined;
}

const MYSQL_ERRNO: Record<number, ErrorCategory> = {
  1064: 'syntax', // ER_PARSE_ERROR
  1149: 'syntax', // ER_SYNTAX_ERROR
  1146: 'missing-object', // ER_NO_SUCH_TABLE
  1054: 'missing-object', // ER_BAD_FIELD_ERROR
  1049: 'missing-object', // ER_BAD_DB_ERROR
  1051: 'missing-object', // ER_BAD_TABLE_ERROR
  1305: 'missing-object', // ER_SP_DOES_NOT_EXIST
  1062: 'constraint', // ER_DUP_ENTRY
  1451: 'constraint', // ER_ROW_IS_REFERENCED_2
  1452: 'constraint', // ER_NO_REFERENCED_ROW_2
  1048: 'constraint', // ER_BAD_NULL_ERROR
  1364: 'constraint', // ER_NO_DEFAULT_FOR_FIELD
  3819: 'constraint', // ER_CHECK_CONSTRAINT_VIOLATED (MySQL)
  4025: 'constraint', // ER_CONSTRAINT_FAILED (MariaDB)
  1406: 'data', // ER_DATA_TOO_LONG
  1264: 'data', // ER_WARN_DATA_OUT_OF_RANGE
  1292: 'data', // ER_TRUNCATED_WRONG_VALUE
  1366: 'data', // ER_TRUNCATED_WRONG_VALUE_FOR_FIELD
  1365: 'data', // ER_DIVISION_BY_ZERO
  1213: 'lock', // ER_LOCK_DEADLOCK
  1205: 'lock', // ER_LOCK_WAIT_TIMEOUT
  3572: 'lock', // ER_LOCK_NOWAIT
  1317: 'timeout', // ER_QUERY_INTERRUPTED
  1969: 'timeout', // ER_STATEMENT_TIMEOUT (MariaDB max_statement_time)
  3024: 'timeout', // ER_QUERY_TIMEOUT (MySQL max_execution_time)
  1044: 'permission', // ER_DBACCESS_DENIED_ERROR
  1045: 'permission', // ER_ACCESS_DENIED_ERROR
  1142: 'permission', // ER_TABLEACCESS_DENIED_ERROR
  1143: 'permission', // ER_COLUMNACCESS_DENIED_ERROR
  1227: 'permission', // ER_SPECIFIC_ACCESS_DENIED_ERROR
  1040: 'connection', // ER_CON_COUNT_ERROR
  1053: 'connection', // ER_SERVER_SHUTDOWN
  2006: 'connection', // CR_SERVER_GONE_ERROR
  2013: 'connection', // CR_SERVER_LOST
};

const NODE_CODES: Record<string, ErrorCategory> = {
  PROTOCOL_CONNECTION_LOST: 'connection',
  PROTOCOL_SEQUENCE_TIMEOUT: 'timeout',
  ECONNREFUSED: 'connection',
  ECONNRESET: 'connection',
  EPIPE: 'connection',
  ENOTFOUND: 'connection',
  ETIMEDOUT: 'timeout',
};

function nodeCategory(code: string): ErrorCategory | undefined {
  return Object.hasOwn(NODE_CODES, code) ? NODE_CODES[code] : undefined;
}

export const mysqlErrorClassifier: ErrorClassifier = {
  classify(code, errno) {
    if (errno !== undefined && Object.hasOwn(MYSQL_ERRNO, errno)) return MYSQL_ERRNO[errno];
    if (code && nodeCategory(code)) return nodeCategory(code);
    if (code?.startsWith('ER_PARSE')) return 'syntax';
    if (code?.includes('ACCESS_DENIED')) return 'permission';
    if (code?.includes('LOCK')) return 'lock';
    return undefined;
  },
};

function asSqlState(value: unknown): string | undefined {
  return typeof value === 'string' && value.length === 5 && !/[^0-9A-Z]/.test(value) ? value : undefined;
}

/** PostgreSQL SQLSTATE classes, selected by the `postgres` and `postgresql` engine labels. A cancelled statement (57014, `query_canceled`) is `timeout`: there is no separate cancellation category. */
export const postgresErrorClassifier: ErrorClassifier = {
  classify(code, _errno, sqlState) {
    const state = asSqlState(sqlState) ?? asSqlState(code);
    if (state === undefined) return code ? nodeCategory(code) : undefined;
    const cls = state.slice(0, 2);
    if (state === '40P01' || state === '55P03') return 'lock';
    if (state === '57014') return 'timeout';
    switch (cls) {
      case '42':
        return state === '42P01' || state === '42703' || state === '42883' ? 'missing-object' : state === '42501' ? 'permission' : 'syntax';
      case '23':
        return 'constraint';
      case '22':
        return 'data';
      case '08':
        return 'connection';
      case '28':
        return 'permission';
      default:
        return undefined;
    }
  },
};

const SQLITE_CODES: Record<string, ErrorCategory> = {
  SQLITE_CONSTRAINT: 'constraint',
  SQLITE_BUSY: 'lock',
  SQLITE_LOCKED: 'lock',
  SQLITE_READONLY: 'permission',
  SQLITE_PERM: 'permission',
  SQLITE_AUTH: 'permission',
  SQLITE_MISMATCH: 'data',
  SQLITE_TOOBIG: 'data',
  SQLITE_RANGE: 'data',
  SQLITE_CANTOPEN: 'connection',
};

/**
 * SQLite result codes. better-sqlite3 sets `code` to the extended name (SQLITE_CONSTRAINT_UNIQUE),
 * classified by its primary code. SQLITE_ERROR covers syntax errors and missing tables alike and
 * stays unclassified.
 */
export const sqliteErrorClassifier: ErrorClassifier = {
  classify(code) {
    if (!code?.startsWith('SQLITE_')) return code ? nodeCategory(code) : undefined;
    const primary = code.split('_', 2).join('_');
    return Object.hasOwn(SQLITE_CODES, primary) ? SQLITE_CODES[primary] : undefined;
  },
};

/** The fixed set of error categories. A classifier's answer outside it is discarded (F-3). */
export const ERROR_CATEGORIES: readonly ErrorCategory[] = Object.freeze([
  'syntax', 'missing-object', 'constraint', 'data', 'lock', 'timeout', 'permission', 'connection', 'unknown',
] as const);

/**
 * Known texts, each with the string of this file that stands for it. What is stored is always that one, never the equal string that came from outside: V8 can
 * keep a string as a part of a longer one, and a driver or an application may have cut it out of a text that holds the statement (SC-2).
 */
export const canonical = <T extends string>(texts: Iterable<T>): ReadonlyMap<string, T> => new Map(Array.from(texts, (t) => [t, t]));

const CATEGORIES = canonical(ERROR_CATEGORIES);

/** Whether `value` is one of the fixed error categories (an own, exact string; never inherited or coerced). */
export function isErrorCategory(value: unknown): value is ErrorCategory {
  return typeof value === 'string' && CATEGORIES.has(value);
}

/**
 * Classifiers by lower-cased engine label. A Map, so that labels such as "constructor" or "__proto__" are ordinary
 * keys and never reach Object.prototype (F-3).
 */
const classifiers = new Map<string, ErrorClassifier>([
  ['mysql', mysqlErrorClassifier],
  ['mariadb', mysqlErrorClassifier],
  ['postgres', postgresErrorClassifier],
  ['postgresql', postgresErrorClassifier],
  ['sqlite', sqliteErrorClassifier],
]);

/** Used for a label without its own classifier, by the family its label's driver reports codes for (see errorFamilyForEngine). */
const DIALECT_CLASSIFIERS: Readonly<Record<SqlDialect, ErrorClassifier | undefined>> = {
  mysql: mysqlErrorClassifier,
  postgres: postgresErrorClassifier,
  sqlite: sqliteErrorClassifier,
  generic: undefined,
};

/**
 * Registers a classifier for an engine label (case-insensitive). Its answer is used only when it is one of the fixed
 * {@link ERROR_CATEGORIES}; anything else, and any exception it throws, is treated as no answer. Throws a TypeError for
 * an engine that is no non-empty string or a classifier without a `classify` function.
 */
export function registerErrorClassifier(engine: string, classifier: ErrorClassifier): void {
  if (typeof engine !== 'string' || engine === '') throw new TypeError('registerErrorClassifier: engine must be a non-empty string');
  if (classifier === null || typeof classifier !== 'object' || typeof classifier.classify !== 'function') {
    throw new TypeError('registerErrorClassifier: classifier must be an object with a classify() function');
  }
  classifiers.set(engine.toLowerCase(), classifier);
}

function classifierFor(engine: unknown): ErrorClassifier | undefined {
  if (typeof engine !== 'string') return undefined;
  const label = engine.toLowerCase();
  return classifiers.get(label) ?? DIALECT_CLASSIFIERS[errorFamilyForEngine(label)];
}

/** The classifier's category when it is a fixed one; never throws, never returns other text (F-3, F-4). */
function classifyWith(classifier: ErrorClassifier | undefined, code: string | undefined, errno: number | undefined, sqlState: string | undefined): ErrorCategory | undefined {
  if (!classifier) return undefined;
  let answer: unknown;
  try {
    answer = classifier.classify(code, errno, sqlState);
  } catch {
    return undefined;
  }
  return typeof answer === 'string' ? CATEGORIES.get(answer) : undefined;
}

/**
 * Fixed descriptions for known MySQL/MariaDB error numbers. Stored instead of
 * the driver's message: a `SIGNAL` statement can raise any error number and
 * SQLSTATE with an arbitrary MESSAGE_TEXT built from row data, so driver text
 * cannot be sanitized reliably.
 */
const MYSQL_MESSAGES: Record<number, string> = {
  1064: 'SQL syntax error',
  1149: 'SQL syntax error',
  1146: 'Table does not exist',
  1054: 'Unknown column',
  1049: 'Unknown database',
  1051: 'Unknown table',
  1305: 'Stored routine does not exist',
  1062: 'Duplicate entry for a unique key',
  1451: 'Cannot delete or update a parent row: a foreign key constraint fails',
  1452: 'Cannot add or update a child row: a foreign key constraint fails',
  1048: 'Column cannot be null',
  1364: 'Field has no default value',
  3819: 'Check constraint violated',
  4025: 'Constraint failed',
  1406: 'Data too long for column',
  1264: 'Out of range value for column',
  1292: 'Incorrect value',
  1366: 'Incorrect value for column',
  1365: 'Division by zero',
  1213: 'Deadlock found when trying to get lock',
  1205: 'Lock wait timeout exceeded',
  3572: 'Lock not available (NOWAIT)',
  1317: 'Query execution was interrupted',
  1969: 'Query execution was interrupted (max_statement_time exceeded)',
  3024: 'Query execution was interrupted (maximum statement execution time exceeded)',
  1044: 'Access denied for user to database',
  1045: 'Access denied for user',
  1142: 'Command denied to user for table',
  1143: 'Command denied to user for column',
  1227: 'Access denied: missing privilege',
  1040: 'Too many connections',
  1053: 'Server shutdown in progress',
  2006: 'Server has gone away',
  2013: 'Lost connection to server during query',
  1644: 'Unhandled user-defined exception (SIGNAL)',
};

const NODE_MESSAGES: Record<string, string> = {
  PROTOCOL_CONNECTION_LOST: 'Connection lost: the server closed the connection',
  PROTOCOL_SEQUENCE_TIMEOUT: 'Protocol sequence timeout',
  ECONNREFUSED: 'Connection refused',
  ECONNRESET: 'Connection reset',
  EPIPE: 'Broken pipe',
  ENOTFOUND: 'Database host not found',
  ETIMEDOUT: 'Connection timed out',
};

const CATEGORY_MESSAGES: Record<ErrorCategory, string> = {
  syntax: 'Syntax error',
  'missing-object': 'Referenced object does not exist',
  constraint: 'Constraint violation',
  data: 'Invalid data value',
  lock: 'Lock conflict',
  timeout: 'Timeout',
  permission: 'Permission denied',
  connection: 'Connection error',
  unknown: 'Unrecognised error (driver message not stored)',
};

/*
 * No driver message text is stored or redacted: the message of a QueryErrorInfo is the fixed description of a known code (SEC-05). The heuristic
 * `redactErrorMessage` that once did this was removed before the first publication (fresh assessment, F-4); its guarantee was weaker than this one.
 *
 * Error metadata kept in a QueryErrorInfo comes from these reviewed lists only (failed-query confidentiality).
 * A driver error's code, errno and SQLSTATE are not trustworthy text: a MySQL SIGNAL sets any MYSQL_ERRNO and
 * SQLSTATE, PL/pgSQL RAISE … USING ERRCODE any five characters, and an adapter or application may throw an object
 * with any `code`. A well-formed value can still carry data ("ER_ALICE", SQLSTATE "AB123"), so a value is kept
 * only when it is one of the known values below; otherwise the field is left out and only the category (a fixed
 * enum) remains.
 */

/** SQLite primary result codes (sqlite3.h) and their numbers. */
const SQLITE_PRIMARY: ReadonlyMap<string, number> = new Map([
  ['SQLITE_OK', 0], ['SQLITE_ERROR', 1], ['SQLITE_INTERNAL', 2], ['SQLITE_PERM', 3], ['SQLITE_ABORT', 4], ['SQLITE_BUSY', 5],
  ['SQLITE_LOCKED', 6], ['SQLITE_NOMEM', 7], ['SQLITE_READONLY', 8], ['SQLITE_INTERRUPT', 9], ['SQLITE_IOERR', 10],
  ['SQLITE_CORRUPT', 11], ['SQLITE_NOTFOUND', 12], ['SQLITE_FULL', 13], ['SQLITE_CANTOPEN', 14], ['SQLITE_PROTOCOL', 15],
  ['SQLITE_EMPTY', 16], ['SQLITE_SCHEMA', 17], ['SQLITE_TOOBIG', 18], ['SQLITE_CONSTRAINT', 19], ['SQLITE_MISMATCH', 20],
  ['SQLITE_MISUSE', 21], ['SQLITE_NOLFS', 22], ['SQLITE_AUTH', 23], ['SQLITE_FORMAT', 24], ['SQLITE_RANGE', 25],
  ['SQLITE_NOTADB', 26], ['SQLITE_NOTICE', 27], ['SQLITE_WARNING', 28], ['SQLITE_ROW', 100], ['SQLITE_DONE', 101],
]);
const SQLITE_PRIMARY_NUMBERS: ReadonlySet<number> = new Set(SQLITE_PRIMARY.values());

/** SQLite extended result codes (sqlite3.h, 3.51), without the SQLITE_ prefix of their primary code. */
const SQLITE_EXTENDED: ReadonlySet<string> = new Set(
  (
    'ERROR_MISSING_COLLSEQ ERROR_RETRY ERROR_SNAPSHOT ERROR_RESERVESIZE ERROR_KEY ERROR_UNABLE ' +
    'IOERR_READ IOERR_SHORT_READ IOERR_WRITE IOERR_FSYNC IOERR_DIR_FSYNC IOERR_TRUNCATE IOERR_FSTAT IOERR_UNLOCK ' +
    'IOERR_RDLOCK IOERR_DELETE IOERR_BLOCKED IOERR_NOMEM IOERR_ACCESS IOERR_CHECKRESERVEDLOCK IOERR_LOCK IOERR_CLOSE ' +
    'IOERR_DIR_CLOSE IOERR_SHMOPEN IOERR_SHMSIZE IOERR_SHMLOCK IOERR_SHMMAP IOERR_SEEK IOERR_DELETE_NOENT IOERR_MMAP ' +
    'IOERR_GETTEMPPATH IOERR_CONVPATH IOERR_VNODE IOERR_AUTH IOERR_BEGIN_ATOMIC IOERR_COMMIT_ATOMIC ' +
    'IOERR_ROLLBACK_ATOMIC IOERR_DATA IOERR_CORRUPTFS IOERR_IN_PAGE IOERR_BADKEY IOERR_CODEC ' +
    'LOCKED_SHAREDCACHE LOCKED_VTAB BUSY_RECOVERY BUSY_SNAPSHOT BUSY_TIMEOUT ' +
    'CANTOPEN_NOTEMPDIR CANTOPEN_ISDIR CANTOPEN_FULLPATH CANTOPEN_CONVPATH CANTOPEN_DIRTYWAL CANTOPEN_SYMLINK ' +
    'CORRUPT_VTAB CORRUPT_SEQUENCE CORRUPT_INDEX ' +
    'READONLY_RECOVERY READONLY_CANTLOCK READONLY_ROLLBACK READONLY_DBMOVED READONLY_CANTINIT READONLY_DIRECTORY ' +
    'ABORT_ROLLBACK ' +
    'CONSTRAINT_CHECK CONSTRAINT_COMMITHOOK CONSTRAINT_FOREIGNKEY CONSTRAINT_FUNCTION CONSTRAINT_NOTNULL ' +
    'CONSTRAINT_PRIMARYKEY CONSTRAINT_TRIGGER CONSTRAINT_UNIQUE CONSTRAINT_VTAB CONSTRAINT_ROWID CONSTRAINT_PINNED ' +
    'CONSTRAINT_DATATYPE ' +
    'NOTICE_RECOVER_WAL NOTICE_RECOVER_ROLLBACK NOTICE_RBU WARNING_AUTOINDEX AUTH_USER OK_LOAD_PERMANENTLY OK_SYMLINK'
  )
    .split(' ')
    .map((c) => `SQLITE_${c}`),
);

/**
 * The names drivers give the MySQL/MariaDB error numbers SQLOrbit classifies (checked against mysql2's
 * lib/constants/errors.js; MariaDB's names where they differ: 4025 and 1969, and client codes 2006 / 2013).
 */
const MYSQL_NAMES: Readonly<Record<number, readonly string[]>> = {
  1064: ['ER_PARSE_ERROR'], 1149: ['ER_SYNTAX_ERROR'], 1146: ['ER_NO_SUCH_TABLE'], 1054: ['ER_BAD_FIELD_ERROR'],
  1049: ['ER_BAD_DB_ERROR'], 1051: ['ER_BAD_TABLE_ERROR'], 1305: ['ER_SP_DOES_NOT_EXIST'], 1062: ['ER_DUP_ENTRY'],
  1451: ['ER_ROW_IS_REFERENCED_2'], 1452: ['ER_NO_REFERENCED_ROW_2'], 1048: ['ER_BAD_NULL_ERROR'],
  1364: ['ER_NO_DEFAULT_FOR_FIELD'], 3819: ['ER_CHECK_CONSTRAINT_VIOLATED'],
  4025: ['ER_CONSTRAINT_FAILED', 'ER_INNODB_AUTOEXTEND_SIZE_OUT_OF_RANGE'], 1406: ['ER_DATA_TOO_LONG'],
  1264: ['ER_WARN_DATA_OUT_OF_RANGE'], 1292: ['ER_TRUNCATED_WRONG_VALUE'], 1366: ['ER_TRUNCATED_WRONG_VALUE_FOR_FIELD'],
  1365: ['ER_DIVISION_BY_ZERO'], 1213: ['ER_LOCK_DEADLOCK'], 1205: ['ER_LOCK_WAIT_TIMEOUT'], 3572: ['ER_LOCK_NOWAIT'],
  1317: ['ER_QUERY_INTERRUPTED'], 1969: ['ER_STATEMENT_TIMEOUT'], 3024: ['ER_QUERY_TIMEOUT'],
  1044: ['ER_DBACCESS_DENIED_ERROR'], 1045: ['ER_ACCESS_DENIED_ERROR'], 1142: ['ER_TABLEACCESS_DENIED_ERROR'],
  1143: ['ER_COLUMNACCESS_DENIED_ERROR'], 1227: ['ER_SPECIFIC_ACCESS_DENIED_ERROR'], 1040: ['ER_CON_COUNT_ERROR'],
  1053: ['ER_SERVER_SHUTDOWN'], 2006: ['CR_SERVER_GONE_ERROR'], 2013: ['CR_SERVER_LOST'], 1644: ['ER_SIGNAL_EXCEPTION'],
};

/**
 * Standard SQLSTATE values: PostgreSQL's error codes (Appendix A, PostgreSQL 17) and those MySQL/MariaDB report.
 * A value an application invents for RAISE or SIGNAL is not in it.
 */
const SQLSTATES = canonical(
  (
    // PostgreSQL
    '00000 01000 0100C 01008 01003 01007 01006 01004 01P01 02000 02001 03000 08000 08003 08006 08001 08004 08007 08P01 ' +
    '09000 0A000 0B000 0F000 0F001 0L000 0LP01 0P000 0Z000 0Z002 20000 21000 ' +
    '22000 2202E 22021 22008 22012 22005 2200B 22022 22015 2201E 22014 22016 2201F 2201G 22018 22007 22019 2200D 22025 ' +
    '22P06 22010 22023 2201B 2201W 2201X 2202H 2202G 22009 2200C 2200G 22004 22002 22003 2200H 22026 22001 22011 22027 ' +
    '22024 2200F 22P01 22P02 22P03 22P04 22P05 2200L 2200M 2200N 2200S 2200T 22030 22031 22032 22033 22034 22035 22036 ' +
    '22037 22038 22039 2203A 2203B 2203C 2203D 2203E 2203F 2203G ' +
    '23000 23001 23502 23503 23505 23514 23P01 24000 ' +
    '25000 25001 25002 25008 25003 25004 25005 25006 25007 25P01 25P02 25P03 25P04 26000 27000 28000 28P01 2B000 2BP01 ' +
    '2D000 2F000 2F005 2F002 2F003 2F004 34000 38000 38001 38002 38003 38004 39000 39001 39004 39P01 39P02 39P03 ' +
    '3B000 3B001 3D000 3F000 40000 40002 40001 40003 40P01 ' +
    '42000 42601 42501 42846 42803 42P20 42P19 42830 42602 42622 42939 42804 42P18 42P21 42P22 42809 428C9 42703 42883 ' +
    '42P01 42P02 42704 42701 42P03 42P04 42723 42P05 42P06 42P07 42712 42710 42702 42725 42P08 42P09 42P10 42611 42P11 ' +
    '42P12 42P13 42P14 42P15 42P16 42P17 44000 53000 53100 53200 53300 53400 54000 54001 54011 54023 ' +
    '55000 55006 55P02 55P03 55P04 57000 57014 57P01 57P02 57P03 57P04 57P05 58000 58030 58P01 58P02 58P03 72000 ' +
    'F0000 F0001 HV000 HV005 HV002 HV010 HV021 HV024 HV007 HV008 HV004 HV006 HV091 HV00B HV00C HV00D HV090 HV00A ' +
    'HV009 HV014 HV001 HV00P HV00J HV00K HV00Q HV00R HV00L HV00M HV00N P0000 P0001 P0002 P0003 P0004 XX000 XX001 XX002 ' +
    // MySQL / MariaDB
    'HY000 HY001 HYT00 42S01 42S02 42S12 42S21 42S22 45000 21S01 08S01 70100'
  ).split(' '),
);

/** Every code that is kept: Node.js network codes, node:sqlite's code, SQLSTATE values, and the names of MySQL, MariaDB and SQLite. */
const CODES = canonical([...Object.keys(NODE_CODES), 'ERR_SQLITE_ERROR', ...SQLSTATES.keys(), ...Object.values(MYSQL_NAMES).flat(), ...SQLITE_PRIMARY.keys(), ...SQLITE_EXTENDED]);

/** The known code equal to `code`; for an unknown SQLite extended code, its primary code. */
function knownCode(code: string | undefined): string | undefined {
  if (code === undefined) return undefined;
  return CODES.get(code) ?? (code.startsWith('SQLITE_') ? CODES.get(code.split('_', 2).join('_')) : undefined);
}

/** An error's class and those it extends. No supported driver comes near it. */
const MAX_PROTOTYPES = 8;

/**
 * A property of the error or of its classes, taken only if it is plain data. Observing a failed statement must not run code of the application, so a getter
 * is not run and a proxy not asked: the field then counts as missing. The supported drivers set these fields as data.
 */
function pick(error: object, key: string): unknown {
  let at: object | null = error;
  for (let i = 0; at !== null && i < MAX_PROTOTYPES && !types.isProxy(at); i++) {
    const own = Object.getOwnPropertyDescriptor(at, key);
    if (own !== undefined) return Object.hasOwn(own, 'value') ? own.value : undefined;
    at = Object.getPrototypeOf(at) as object | null;
  }
  return undefined;
}

/**
 * Builds a {@link QueryErrorInfo} from whatever the driver threw. Unwraps
 * TypeORM's QueryFailedError (`driverError`).
 *
 * The driver's message text is never stored. `message` is a fixed
 * description chosen from the error number, Node error code or category.
 * Code, errno and SQLSTATE are classified as given but kept only when they
 * are known values (see the lists above).
 */
export function classifyError(error: unknown, engine: string): QueryErrorInfo {
  try {
    return classifyUnsafe(error, engine);
  } catch {
    // Nothing of the error is trusted; the event is still recorded as failed (F-5).
    return { category: 'unknown', message: CATEGORY_MESSAGES.unknown };
  } finally {
    // The rules above match RegExps against text of the error, and a custom classifier can as well (PRD-07).
    forgetLastMatch();
  }
}

function classifyUnsafe(error: unknown, engine: string): QueryErrorInfo {
  let e: unknown = error;
  for (let depth = 0; depth < 3 && e && typeof e === 'object'; depth++) {
    const inner = pick(e, 'driverError') ?? undefined;
    if (inner && typeof inner === 'object') {
      e = inner;
      continue;
    }
    break;
  }
  const obj = e && typeof e === 'object' ? e : {};
  const rawCode = pick(obj, 'code');
  const rawErrno = pick(obj, 'errno');
  const code = typeof rawCode === 'string' ? rawCode.slice(0, 64) : undefined;
  const errno = typeof rawErrno === 'number' && Number.isFinite(rawErrno) ? rawErrno : undefined;
  const sqlState = asSqlState(pick(obj, 'sqlState')) ?? asSqlState(pick(obj, 'sqlstate'));
  const classifier = classifierFor(engine);
  const category: ErrorCategory = classifyWith(classifier, code, errno, sqlState) ?? (code ? nodeCategory(code) : undefined) ?? 'unknown';
  const mysqlFamily = classifier === mysqlErrorClassifier;
  const message =
    (mysqlFamily && errno !== undefined && Object.hasOwn(MYSQL_MESSAGES, errno) ? MYSQL_MESSAGES[errno] : undefined) ??
    (code !== undefined && Object.hasOwn(NODE_MESSAGES, code) ? NODE_MESSAGES[code] : undefined) ??
    (category === 'unknown' && code === undefined && errno === undefined && sqlState === undefined ? 'Unknown error' : CATEGORY_MESSAGES[category]);
  const knownErrno =
    errno === undefined ? undefined
    : mysqlFamily ? (Object.hasOwn(MYSQL_NAMES, errno) ? errno : undefined)
    : classifier === sqliteErrorClassifier ? (SQLITE_PRIMARY_NUMBERS.has(errno) ? errno : undefined)
    : undefined;
  return { category, code: knownCode(code), errno: knownErrno, sqlState: sqlState === undefined ? undefined : SQLSTATES.get(sqlState), message };
}
