import { createHmac, randomBytes } from 'node:crypto';
import { ERROR_CATEGORIES, canonical } from '../errors/classify';
import type { ErrorCategory, FailureGroup, SqlDialect, StatementType } from '../types';

/**
 * Failed statements (G1 / SRC-01 failed-query confidentiality).
 *
 * A statement the database rejected may hold a value in any position: an unquoted value reads as a
 * column name (`WHERE api_key = sk_live_x`), and once a statement is malformed no tokenizer rule can
 * tell names from values. The SQL of every event recorded as failed is therefore withheld
 * completely: its stored text is {@link WITHHELD_SQL}, the same for every input.
 *
 * Failed events are grouped into failure groups, not by statement (F-1). The group is identified only by three fixed,
 * validated labels: the dialect, the statement type and the error category. No text of the SQL, its normalized form,
 * its parameters, the endpoint, the request, the adapter, the raw engine label or any driver error metadata enters
 * the group identity. Statements that differ only in a value therefore always share a group, whether a chosen value
 * matches a secret or not; different statements with the same labels share one too.
 */

/** Stored and shown in place of the SQL of every failed statement. Plural: a failure group holds many statements. */
export const WITHHELD_SQL = '/* failed statements: SQL withheld */';

/**
 * Used only if the group digest itself cannot be computed (it cannot fail with validated labels). Outside the digest's
 * namespace in practice (a digest equal to it has probability 2^-128). Such events carry no failure group.
 */
export const FAILED_FALLBACK_FINGERPRINT = `x${'0'.repeat(32)}`;

/** Random per process, never serialized or logged. Separate from the parameter-hash key. */
const KEY = randomBytes(32);
const DOMAIN = 'sqlorbit/failed-group/v2';

const DIALECTS = canonical<SqlDialect>(['mysql', 'postgres', 'sqlite', 'generic']);
const STATEMENT_TYPES = canonical<StatementType>(['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'REPLACE', 'TRANSACTION', 'DDL', 'SET', 'META', 'CALL', 'OTHER']);
const CATEGORIES = canonical(ERROR_CATEGORIES);

// What the next three return is always the string of the fixed set, never the equal one that was given (see canonical).

/** `type` when it is one of the fixed statement types, otherwise OTHER: never arbitrary text. */
export function knownStatementType(type: unknown): StatementType {
  return (typeof type === 'string' ? STATEMENT_TYPES.get(type) : undefined) ?? 'OTHER';
}

/** `dialect` when it is one of the fixed dialects, otherwise generic. */
export function knownDialect(dialect: unknown): SqlDialect {
  return (typeof dialect === 'string' ? DIALECTS.get(dialect) : undefined) ?? 'generic';
}

/** `category` when it is one of the fixed error categories, otherwise unknown. */
export function knownCategory(category: unknown): ErrorCategory {
  return (typeof category === 'string' ? CATEGORIES.get(category) : undefined) ?? 'unknown';
}

/** The failure group of a failed event: each label validated against its fixed set, whatever the caller passes. */
export function failureGroup(dialect: unknown, statementType: unknown, category: unknown): FailureGroup {
  return Object.freeze({ dialect: knownDialect(dialect), statementType: knownStatementType(statementType), category: knownCategory(category) });
}

/**
 * Fingerprint of a failure group: "x" and the first 32 hex digits of HMAC-SHA256 over the domain label and the three
 * labels, each re-validated here. None of them contains NUL, so the encoding is unambiguous. Stable within this process
 * only; the "x" and the length keep it apart from the 16-hex-digit fingerprints of successful statements.
 */
export function failedGroupFingerprint(group: FailureGroup): string {
  const g = failureGroup(group.dialect, group.statementType, group.category);
  return `x${createHmac('sha256', KEY).update(`${DOMAIN}\0${g.dialect}\0${g.statementType}\0${g.category}`).digest('hex').slice(0, 32)}`;
}
