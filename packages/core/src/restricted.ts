import { createHmac, randomBytes } from 'node:crypto';

/**
 * Restricted capture (M4, `capture: "restricted"`, the default of `profile: "production"`).
 *
 * What a restricted instance retains about a successful statement is its statement type, timings and counts, and a
 * process-local fingerprint: no SQL text, normalized or not, and no deterministic fingerprint. The deterministic
 * fingerprint of a statement (16 hex digits of a hash of its normalized SQL) is the same in every process, so anyone
 * shown one can confirm a guessed statement by computing its fingerprint; a keyed one cannot be computed without the
 * key, which is random per process and never serialized or logged. It is stable within the process only, so grouping,
 * the N+1 and repeated-query heuristics and the details API work as before.
 *
 * Nothing here protects data from someone who can inspect the process or its heap: statements are still read and
 * normalized transiently while a query is recorded (SECURITY.md).
 */

/** Stored and shown in place of the SQL of every successful statement under restricted capture. */
export const RESTRICTED_SQL = '/* restricted capture: SQL not retained */';

/** Stored and shown in place of a request's path under restricted capture when no route template was reported. */
export const RESTRICTED_PATH = '(path not retained)';

/** Random per process, never serialized or logged. Separate from the parameter-hash and failure-group keys. */
const KEY = randomBytes(32);
const DOMAIN = 'sqlorbit/restricted-fingerprint/v1';

/**
 * Process-local fingerprint of a statement under restricted capture: "r" and the first 16 hex digits of HMAC-SHA256 over a
 * domain label and the statement's deterministic fingerprint. The "r" keeps it apart from deterministic fingerprints
 * (16 hex digits) and failure groups ("x" and 32 hex digits).
 */
export function restrictedFingerprint(fingerprint: string): string {
  return `r${createHmac('sha256', KEY).update(`${DOMAIN}\0${fingerprint}`).digest('hex').slice(0, 16)}`;
}
