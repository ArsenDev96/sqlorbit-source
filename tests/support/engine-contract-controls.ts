import { it } from 'node:test';
import assert from 'node:assert/strict';
import type { FingerprintDetails, QueryEvent, RequestDetails, Snapshot } from '@sqlorbit/core';
import { findLiterals, numericToken, withEveryNumber } from './literal-scan';

/**
 * Shared by the engine-contract tests of @sqlorbit/pg and @sqlorbit/mysql2 (SRC-01, X-5). Both record
 * `SELECT a FROM t WHERE k = 'lit_marker' AND n = 42` in one request and look for its literals in every output channel. A CI run on Windows showed that
 * `/lit_marker|42/` over the serialized snapshot matches a duration of 0.42 ms; the checks here read SQL-bearing fields exactly and scan strings
 * only, and the controls below show that timing cannot fail them while a real literal still does.
 */
export const CONTRACT_SQL = "SELECT a FROM t WHERE k = 'lit_marker' AND n = 42";
export const CONTRACT_NORMALIZED = 'SELECT a FROM t WHERE k = ? AND n = ?';
export const CONTRACT_LITERALS = [/lit_marker/, numericToken(42)];

/** Every output channel of one recorded statement, serialized as the API would send it. */
export interface ContractOutputs {
  events: QueryEvent[];
  snapshot: Snapshot;
  fingerprint: FingerprintDetails;
  request: RequestDetails;
}

/** Each SQL-bearing field holds exactly `sql`, and no string or key anywhere in the output matches `patterns`. */
export function assertNoLiterals(out: ContractOutputs, sql = CONTRACT_NORMALIZED, patterns = CONTRACT_LITERALS): void {
  assert.deepEqual(out.events.map((e) => e.info.sql), [sql], 'event');
  assert.deepEqual(out.snapshot.fingerprints.map((f) => f.sql), [sql], 'snapshot fingerprints');
  assert.equal(out.fingerprint.stats.sql, sql, 'fingerprint details');
  assert.deepEqual(out.request.queries.map((q) => q.sql), [sql], 'request details');
  assert.deepEqual(findLiterals(out, patterns), [], 'no string in any channel holds a literal');
}

const LEAKS = [
  "SELECT a FROM t WHERE k = 'lit_marker' AND n = ?",
  'SELECT a FROM t WHERE k = ? AND n = 42',
  'SELECT a FROM t WHERE k = ? AND n=42',
  'SELECT a FROM t WHERE k = ? AND n IN (42)',
  'SELECT a FROM t WHERE k = ? AND n = -42',
  '42',
];

const SQL_FIELDS: Array<[string, (o: ContractOutputs, s: string) => void]> = [
  ['event', (o, s) => void (o.events[0]!.info.sql = s)],
  ['snapshot fingerprints', (o, s) => void (o.snapshot.fingerprints[0]!.sql = s)],
  ['fingerprint details', (o, s) => void (o.fingerprint.stats.sql = s)],
  ['request details', (o, s) => void (o.request.queries[0]!.sql = s)],
];

const OTHER_SITES: Array<[string, (o: ContractOutputs) => void]> = [
  ['request endpoint', (o) => void (o.request.request.endpoint = 'GET /contract?n=42')],
  ['an event string', (o) => void (o.events[0]!.source = "adapter k = 'lit_marker'")],
  ['a snapshot key', (o) => void ((o.snapshot.counters as unknown as Record<string, number>)['n = 42'] = 1)],
  ['a nested array', (o) => void (o.snapshot.fingerprints[0]!.engines = ['engine', 'n = 42'])],
];

/** The controls, registered inside the caller's describe(). `record(delayMs)` records CONTRACT_SQL under the default label. */
export function literalScanControls(record: (delayMs?: number) => Promise<ContractOutputs>): void {
  it('timing is not a literal: real durations around 0, 1, 5 and 42 ms', async () => {
    for (const delayMs of [0, 1, 5, 42]) assertNoLiterals(await record(delayMs));
  });

  it('timing is not a literal: every number in the output set to a value containing 42', async () => {
    const out = await record();
    for (const n of [0.42, 42, 0.0042, 420, 1042.42, 42.42, 0.042, 4242, 1762542424242]) {
      const variant = withEveryNumber(out, n) as ContractOutputs;
      assert.match(JSON.stringify(variant), /lit_marker|42/, `the old whole-text assertion would have failed on ${n}`);
      assertNoLiterals(variant);
    }
  });

  it('a digest containing 42 is not a literal', async () => {
    const out = await record();
    out.snapshot.fingerprints[0]!.fingerprint = `a42b${out.snapshot.fingerprints[0]!.fingerprint.slice(4)}`;
    out.fingerprint.stats.fingerprint = '0042ff42';
    assertNoLiterals(out);
  });

  it('the numeric token matches the literal, not numbers that contain its digits', () => {
    const token = numericToken(42);
    for (const s of ['42', 'n = 42', 'n=42', 'n IN (42)', 'n = -42', 'LIMIT 42,', "'42'"]) assert.match(s, token, s);
    for (const s of ['0.42', '420', '1042', '4.2', 'a42f', '42.5', 'x42', '42_a']) assert.doesNotMatch(s, token, s);
  });

  it('negative control: a string or numeric literal in any SQL-bearing field fails', async () => {
    const clean = await record();
    for (const [field, set] of SQL_FIELDS) {
      for (const leak of LEAKS) {
        const out = structuredClone(clean);
        set(out, leak);
        assert.notDeepEqual(findLiterals(out, CONTRACT_LITERALS), [], `the scan alone catches ${field}: ${leak}`);
        assert.throws(() => assertNoLiterals(out), assert.AssertionError, `${field}: ${leak}`);
      }
    }
  });

  it('negative control: a literal in a string outside the SQL fields, or in a key, fails', async () => {
    const clean = await record();
    for (const [site, inject] of OTHER_SITES) {
      const out = structuredClone(clean);
      inject(out);
      assert.notDeepEqual(findLiterals(out, CONTRACT_LITERALS), [], site);
      assert.throws(() => assertNoLiterals(out), assert.AssertionError, site);
    }
  });
}
