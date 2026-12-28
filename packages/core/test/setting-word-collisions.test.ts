import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { assertKeptOrWithheld, STATEMENT_WITHHELD } from './helpers';
import { normalizeSql } from '@sqlorbit/core';
import { allOutputsOf } from './helpers';

/**
 * Retest of an earlier development commit. The kept words of V-1 and V-2 applied to any setting, so a secret equal to one stayed visible: on SQLCipher
 * `PRAGMA key = full` opens the database with the passphrase "full", and PostgreSQL stores `SET app.db_password = postgres`. A word
 * now stays only for the setting it belongs to. Live probes: internal verification records, not published.
 */
const sqlite = (sql: string) => normalizeSql(sql, { dialect: 'sqlite' }).sql;
const pg = (sql: string) => normalizeSql(sql, { dialect: 'postgres' }).sql;

const PRAGMA_WORDS = 'on off true false yes no wal delete truncate persist memory normal full extra exclusive file default none incremental fast passive restart utf8 utf16 utf16le utf16be'.split(' ');
const POSTGRES_WORDS = 'on off true false local none auto utf8 latin1 sql_ascii unicode utc gmt public pg_catalog iso iso_8601 postgres postgres_verbose sql_standard sql german dmy mdy ymd hex escape origin replica debug debug1 debug2 debug3 debug4 debug5 log info notice warning error fatal panic content document'.split(' ');

describe('setting-word collisions: SQLite PRAGMA', () => {
  it('no word stays on a pragma it does not belong to', () => {
    for (const word of PRAGMA_WORDS) {
      for (const name of ['key', 'rekey', 'hexkey', 'textkey', 'cipher', 'cipher_salt', 'my_extension_secret', 'x']) {
        for (const sql of [`PRAGMA ${name} = ${word}`, `PRAGMA ${name}(${word})`, `PRAGMA main.${name} = ${word}`, `PRAGMA ${name.toUpperCase()} = ${word.toUpperCase()}`]) {
          const out = sqlite(sql);
          assert.ok(out.endsWith('?') || out.endsWith('(?)'), `${sql} -> ${out}`);
        }
      }
    }
  });

  it('a word of one pragma does not carry over to another', () => {
    for (const [name, word] of [['journal_mode', 'full'], ['journal_mode', 'normal'], ['synchronous', 'wal'], ['temp_store', 'wal'], ['locking_mode', 'full'], ['foreign_keys', 'wal'], ['encoding', 'on'], ['wal_checkpoint', 'on'], ['auto_vacuum', 'on'], ['secure_delete', 'full']]) {
      assert.equal(sqlite(`PRAGMA ${name} = ${word}`).toLowerCase(), `pragma ${name} = ?`, `${name} = ${word}`);
    }
  });

  it('a quoted pragma name proves nothing', () => {
    assert.equal(sqlite('PRAGMA "journal_mode" = WAL'), 'PRAGMA ? = ?');
    assert.equal(sqlite('PRAGMA [foreign_keys] = ON'), 'PRAGMA [foreign_keys] = ?');
  });

  it('keeps the settings of SQLite\'s own pragmas, so their fingerprints do not change', () => {
    for (const sql of [
      'PRAGMA journal_mode = WAL',
      'PRAGMA journal_mode = DELETE',
      'PRAGMA main.journal_mode = TRUNCATE',
      'PRAGMA journal_mode(MEMORY)',
      'PRAGMA journal_mode = PERSIST',
      'PRAGMA journal_mode = OFF',
      'PRAGMA synchronous = NORMAL',
      'PRAGMA synchronous = FULL',
      'PRAGMA synchronous = EXTRA',
      'PRAGMA synchronous = OFF',
      'PRAGMA foreign_keys = ON',
      'PRAGMA foreign_keys = OFF',
      'PRAGMA foreign_keys(ON)',
      'PRAGMA defer_foreign_keys = yes',
      'PRAGMA trusted_schema = OFF',
      'PRAGMA query_only = ON',
      'PRAGMA legacy_alter_table = ON',
      'PRAGMA temp_store = MEMORY',
      'PRAGMA temp_store = FILE',
      'PRAGMA temp_store = DEFAULT',
      'PRAGMA locking_mode = EXCLUSIVE',
      'PRAGMA locking_mode = NORMAL',
      'PRAGMA auto_vacuum = INCREMENTAL',
      'PRAGMA auto_vacuum = NONE',
      'PRAGMA auto_vacuum = FULL',
      'PRAGMA secure_delete = FAST',
      'PRAGMA secure_delete = ON',
      'PRAGMA encoding = utf8',
      'PRAGMA encoding = utf16le',
      'PRAGMA wal_checkpoint(TRUNCATE)',
      'PRAGMA wal_checkpoint(PASSIVE)',
      'PRAGMA wal_checkpoint(FULL)',
      'PRAGMA wal_checkpoint(RESTART)',
      'PRAGMA table_info(users)',
      'PRAGMA busy_timeout = ?',
    ]) assert.equal(sqlite(sql), sql);
    assert.equal(sqlite('PRAGMA recursive_triggers = TRUE'), 'PRAGMA recursive_triggers = ?'); // SC-1: a Boolean is a value
  });

  it('gives a passphrase that is a kept word the fingerprint of any other', () => {
    const fp = (sql: string) => normalizeSql(sql, { dialect: 'sqlite' }).fingerprint;
    assert.equal(fp('PRAGMA key = full'), fp('PRAGMA key = anything'));
    assert.equal(fp('PRAGMA key = full'), fp("PRAGMA key = 'anything'"));
    assert.notEqual(fp('PRAGMA journal_mode = WAL'), fp('PRAGMA journal_mode = DELETE'));
  });

  it('keeps the word out of events, snapshot, details, fingerprints and the authenticated API', async () => {
    const out = await allOutputsOf('sqlite', ['PRAGMA key = ZQFULLZQ', 'PRAGMA key = full', 'PRAGMA rekey = memory']);
    assert.ok(!/= FULL|= memory/.test(out), out.slice(0, 300));
    assert.ok(out.includes('PRAGMA KEY = ?'), 'the check looks at real output');
  });
});

describe('setting-word collisions: PostgreSQL settings', () => {
  it('no word stays on a setting it does not belong to', () => {
    for (const word of POSTGRES_WORDS) {
      for (const name of ['app.db_password', 'app.token', 'x', 'application_name', 'my.secret', 'role.x', 'cluster_name']) {
        for (const sql of [
          `SET ${name} = ${word}`,
          `SET ${name} TO ${word}`,
          `SET LOCAL ${name} = ${word}`,
          `SET SESSION ${name} = ${word}`,
          `ALTER ROLE r SET ${name} = ${word}`,
          `ALTER DATABASE d SET ${name} TO ${word}`,
          `ALTER SYSTEM SET ${name} = ${word}`,
          `ALTER FUNCTION f() SET ${name} = ${word}`,
          `CREATE FUNCTION f() RETURNS int LANGUAGE sql SET ${name} = ${word} AS 'x'`,
        ]) {
          const out = pg(sql);
          assert.ok(!new RegExp(`(=|TO) ${word}\\b`, 'i').test(out), `${sql} -> ${out}`);
        }
      }
    }
  });

  it('a word of one setting does not carry over to another', () => {
    for (const [name, word] of [['search_path', 'postgres'], ['search_path', 'on'], ['client_encoding', 'public'], ['bytea_output', 'on'], ['client_min_messages', 'public'], ['datestyle', 'hex'], ['enable_seqscan', 'public'], ['xmloption', 'on'], ['session_replication_role', 'on'], ['timezone', 'public']]) {
      assert.equal(pg(`SET ${name} = ${word}`), `SET ${name} = ?`, `${name} = ${word}`);
    }
    assert.equal(pg('SET search_path = public, postgres'), 'SET search_path = public, ?');
    assert.equal(pg('SET app.path = "$user"'), 'SET app.path = ?');
    assert.equal(pg('SET TIME ZONE public'), 'SET TIME ZONE ?');
    assert.equal(pg('SET NAMES public'), 'SET NAMES ?');
    assert.equal(pg('SET XML OPTION postgres'), 'SET XML OPTION ?');
  });

  it('a quoted or qualified setting name proves nothing', () => {
    assert.equal(pg('SET "search_path" = public'), 'SET "search_path" = ?');
    assert.equal(pg('SET app.search_path = public'), 'SET app.search_path = ?');
    assert.equal(pg('SET search_path.x = public'), 'SET search_path.x = ?');
  });

  it("keeps the settings of PostgreSQL's own variables, so their fingerprints do not change", () => {
    for (const sql of [
      'SET search_path = public',
      'SET search_path TO public, pg_catalog',
      'SET search_path = "$user", public',
      'SET LOCAL search_path = public',
      'ALTER ROLE r SET search_path = public',
      'ALTER DATABASE d SET search_path TO public',
      'ALTER FUNCTION f() SET search_path = public',
      'CREATE FUNCTION f() RETURNS int LANGUAGE sql SET search_path = pg_catalog, public AS ?',
      'SET client_encoding TO UTF8',
      'SET NAMES utf8',
      'SET client_min_messages = warning',
      'ALTER SYSTEM SET log_min_messages = warning',
      'SET log_min_error_statement = error',
      'SET standard_conforming_strings = ON',
      'SET row_security = OFF',
      'SET enable_seqscan = OFF',
      'SET LOCAL enable_hashjoin = ON',
      'SET xmloption = content',
      'SET XML OPTION document',
      'SET bytea_output = hex',
      'SET session_replication_role = replica',
      'SET session_replication_role = origin',
      'SET synchronous_commit = OFF',
      'SET LOCAL synchronous_commit = LOCAL',
      'SET DateStyle = iso, mdy',
      'SET IntervalStyle = postgres',
      'SET IntervalStyle = iso_8601',
      'SET TIME ZONE UTC',
      'SET TIME ZONE LOCAL',
      'SET timezone = utc',
      'SET plan_cache_mode = auto',
      'SET log_statement = none',
      'SET transaction_read_only = ON',
      'SET app.x = DEFAULT',
      'SET app.x TO DEFAULT',
      'SET x FROM CURRENT',
    ]) assertKeptOrWithheld(pg(sql), sql, sql);
    assert.equal(pg('SET check_function_bodies = FALSE'), 'SET check_function_bodies = ?'); // SC-1: a Boolean is a value
  });

  it('gives a value that is a kept word the fingerprint of any other', () => {
    const fp = (sql: string) => normalizeSql(sql, { dialect: 'postgres' }).fingerprint;
    assert.equal(fp('SET app.db_password = postgres'), fp('SET app.db_password = anything'));
    assert.equal(fp('SET app.db_password = postgres'), fp("SET app.db_password = 'anything'"));
    assert.notEqual(fp('SET enable_seqscan = on'), fp('SET enable_seqscan = off'));
  });

  it('keeps the word out of events, snapshot, details, fingerprints and the authenticated API', async () => {
    const out = await allOutputsOf('postgres', ['SET app.db_password = postgres', 'ALTER ROLE r SET app.token = public', 'SET app.flag = on']);
    assert.ok(!/= postgres|= public|= ON/.test(out), out.slice(0, 300));
    assert.ok(out.includes('SET app.db_password = ?'), 'the check looks at real output');
  });
});
