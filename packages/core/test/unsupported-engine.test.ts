import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { SQLOrbit, dialectForEngine, fingerprintOf, normalizeSql } from '../src';
import { UNSUPPORTED_ENGINE_WITHHELD, errorFamilyForEngine } from '../src/sql/normalize';
import { silentLogger } from './helpers';

/**
 * SRC-01, finding N-4. An engine with no verified policy keeps nothing of a statement: not its text, its first word, its length or its quoting. T-SQL
 * reads a bare word as a string after EXEC and needs no ";", so no reading borrowed from another engine can tell a value from a name.
 */
const C = 'zqcanary';
const UNSUPPORTED = ['mssql', 'sqlserver', 'MSSQL', 'oracle', 'oracledb', 'redshift', 'db2', 'snowflake', 'cockroachdb', 'aurora-mysql', 'aurora-postgres', 'tidb', 'pg', 'mysql2', 'maria', 'better-sqlite', 'libsql', 'd1', 'bun:sqlite', 'spanner', 'sap', 'mongodb', 'unknown', 'generic', '', 'constructor', '__proto__'];

describe('engines with no verified policy', () => {
  it('every unlisted label selects the policy that reads nothing', () => {
    for (const label of UNSUPPORTED) assert.equal(dialectForEngine(label), 'generic', label);
  });

  it('the supported labels are exactly the verified ones', () => {
    for (const label of ['mysql', 'MySQL', 'mariadb', 'postgres', 'postgresql']) assert.notEqual(dialectForEngine(label), 'generic', label);
    for (const label of ['sqlite', 'better-sqlite3', 'sqljs', 'capacitor', 'cordova', 'expo', 'nativescript', 'react-native', 'node:sqlite', 'sqlite3']) assert.equal(dialectForEngine(label), 'sqlite', label);
  });

  it('error codes are still read by family, which decides no SQL', () => {
    assert.equal(errorFamilyForEngine('cockroachdb'), 'postgres');
    assert.equal(errorFamilyForEngine('aurora-postgres'), 'postgres');
    assert.equal(errorFamilyForEngine('aurora-mysql'), 'mysql');
    assert.equal(errorFamilyForEngine('mssql'), 'generic');
  });

  const TSQL = [
    `INSERT INTO st EXEC rp ${C}`, `INSERT st EXEC rp ${C}`, `INSERT INTO st EXEC rp [${C}]`,
    `SELECT 1 AS a EXEC wp ${C}`, `UPDATE st SET a = 1 WHERE 1 = 0 EXEC wp ${C}`, `DELETE FROM st WHERE 1 = 0 EXEC wp ${C}`, `WITH x AS (SELECT 1 AS a) SELECT a FROM x EXEC wp ${C}`, `SELECT 1 AS a EXEC wp @p = ${C}`,
    `SELECT 1 AS a CREATE ROLE ${C}`, `SELECT 1 AS a CREATE TABLE st2 (a int)`, `SELECT 1 AS a DROP TABLE IF EXISTS ${C}`, `SELECT 1 AS a GRANT SELECT ON st TO ${C}`,
    `EXEC wp ${C}`, `EXECUTE wp ${C}`, `EXEC sp_addlogin ${C}, ${C}`, `CREATE LOGIN ${C} WITH PASSWORD = '${C}'`, `ALTER LOGIN sa WITH PASSWORD = '${C}'`, `BACKUP DATABASE ${C} TO DISK = '${C}'`, `DBCC CHECKDB(${C})`, `BULK INSERT ${C} FROM '${C}'`, `SET CONTEXT_INFO 0x01 EXEC wp ${C}`, `DECLARE @x varchar(99) = '${C}'; SELECT @x`, `BEGIN TRANSACTION ${C}`, `SAVE TRANSACTION ${C}`,
  ];
  const OTHER = [`SELECT '${C}'`, `SELECT "${C}"`, `SELECT ${C}`, `/*${C}*/`, `-- ${C}`, `${C}`, `SELECT q'[${C}]' FROM dual`, `SET k = ${C}`, `PRAGMA key = ${C}`, `/*!SET GLOBAL init_connect = ${C}*/`, `SELECT 1 /*!; SET GLOBAL init_connect = */ ${C}`, '', ' ', ';', '\u0000', `'${C}`, `"${C}`];

  it('every statement is one constant, the same for every label and every input', () => {
    for (const sql of [...TSQL, ...OTHER]) {
      const r = normalizeSql(sql, { dialect: 'generic' });
      assert.equal(r.sql, UNSUPPORTED_ENGINE_WITHHELD, sql);
      assert.equal(r.fingerprint, fingerprintOf(UNSUPPORTED_ENGINE_WITHHELD));
      assert.equal(r.statementType, 'OTHER', 'not even the first word is read');
      assert.equal(r.classification, 'withheld');
      assert.equal(r.inputTruncated, false, 'not even the length');
      assert.equal(r.remainderRedacted, false, 'not even the quoting');
    }
  });

  it('normalizeSql with no dialect takes this policy: no caller gets structure by default', () => {
    assert.equal(normalizeSql(`SELECT ${C}`).sql, UNSUPPORTED_ENGINE_WITHHELD);
  });

  it('costs nothing, however long the input', () => {
    const huge = `SELECT ${'a,'.repeat(5_000_000)}`;
    const t0 = performance.now();
    // Stops at the limit: on code that reads the input this would otherwise run for many minutes.
    for (let i = 0; i < 1000 && performance.now() - t0 < 200; i++) normalizeSql(huge, { dialect: 'generic', maxInputLength: 10_000_000 });
    assert.ok(performance.now() - t0 < 200);
  });

  for (const engine of ['mssql', 'sqlserver', 'cockroachdb', 'oracle']) {
    it(`${engine}: counts, timing, type and request survive; nothing of the statement does; no heuristic reads it`, () => {
      const lens = new SQLOrbit({ enabled: true, slowQueryThresholdMs: 100 }, silentLogger, { NODE_ENV: 'test' });
      const ctx = lens.beginRequest('GET', '/x');
      for (let i = 0; i < 20; i++) lens.record({ sql: `SELECT * FROM t WHERE id = ${i}; EXEC p ${C}${i}`, parameters: [i], durationMs: 150, startedAt: Date.now(), engine, source: 't', context: ctx });
      lens.endRequest(ctx, 200, '/x');
      const snap = lens.snapshot();
      assert.equal(snap.fingerprints.length, 1);
      const row = snap.fingerprints[0]!;
      assert.equal(row.sql, UNSUPPORTED_ENGINE_WITHHELD);
      assert.equal(row.count, 20);
      assert.equal(row.structureWithheld, true);
      assert.deepEqual(row.engines, [engine]);
      assert.equal(lens.request(ctx.id)!.request.queryCount, 20);
      assert.ok(!snap.warnings.some((w) => w.kind === 'possible-n-plus-one' || w.kind === 'repeated-identical-query'));
      assert.ok(snap.warnings.some((w) => w.kind === 'slow-query'));
      assert.ok(!JSON.stringify([snap, lens.store.getEvents().map((e) => ({ info: e.info, paramHash: e.paramHash }))]).includes(C));
      assert.ok(lens.store.getEvents().every((e) => e.paramHash === undefined));
      lens.close();
    });
  }
});
