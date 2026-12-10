import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as core from '@sqlorbit/core';
import { mysqlError } from './helpers';

const { classifyError } = core;

describe('redactErrorMessage is gone (F-4)', () => {
  it('is not exported: the collector stores fixed text for every error, and a weaker heuristic must not look like its redaction', () => {
    assert.equal('redactErrorMessage' in core, false);
    assert.equal((core as Record<string, unknown>).redactErrorMessage, undefined);
  });
});

describe('classifyError (MySQL/MariaDB)', () => {
  const cases: Array<[string, number, string]> = [
    ['ER_PARSE_ERROR', 1064, 'syntax'],
    ['ER_NO_SUCH_TABLE', 1146, 'missing-object'],
    ['ER_BAD_FIELD_ERROR', 1054, 'missing-object'],
    ['ER_DUP_ENTRY', 1062, 'constraint'],
    ['ER_NO_REFERENCED_ROW_2', 1452, 'constraint'],
    ['ER_DATA_TOO_LONG', 1406, 'data'],
    ['ER_LOCK_DEADLOCK', 1213, 'lock'],
    ['ER_LOCK_WAIT_TIMEOUT', 1205, 'lock'],
    ['ER_STATEMENT_TIMEOUT', 1969, 'timeout'],
    ['ER_TABLEACCESS_DENIED_ERROR', 1142, 'permission'],
  ];
  for (const [code, errno, category] of cases) {
    it(`${code} -> ${category}`, () => {
      const info = classifyError(mysqlError(code, errno, 'x'), 'mariadb');
      assert.equal(info.category, category);
      assert.equal(info.code, code);
      assert.equal(info.errno, errno);
    });
  }

  it('classifies Node network errors', () => {
    assert.equal(classifyError(Object.assign(new Error('connect'), { code: 'ECONNREFUSED' }), 'mysql').category, 'connection');
    assert.equal(classifyError(Object.assign(new Error('lost'), { code: 'PROTOCOL_CONNECTION_LOST' }), 'mysql').category, 'connection');
  });

  it('unwraps TypeORM QueryFailedError.driverError and redacts the message', () => {
    const driverError = mysqlError('ER_DUP_ENTRY', 1062, "Duplicate entry 'bob@example.com' for key 'email'", '23000');
    const wrapped = Object.assign(new Error('Query failed'), { name: 'QueryFailedError', driverError, parameters: ['bob@example.com'] });
    const info = classifyError(wrapped, 'mariadb');
    assert.equal(info.category, 'constraint');
    assert.equal(info.sqlState, '23000');
    assert.ok(!JSON.stringify(info).includes('bob'));
  });

  it('falls back to unknown for unrecognised errors and non-error values', () => {
    assert.equal(classifyError(new Error('weird'), 'mariadb').category, 'unknown');
    assert.equal(classifyError('a string', 'mariadb').category, 'unknown');
    assert.equal(classifyError(undefined, 'mariadb').message, 'Unknown error');
  });

  it('never stores driver message text; SIGNAL messages are withheld (audit SEC-05)', () => {
    const signal = classifyError(mysqlError('ER_SIGNAL_EXCEPTION', 1644, 'Withdrawal refused for alice@example.com, PIN 123', '45000'), 'mariadb');
    assert.equal(signal.message, 'Unhandled user-defined exception (SIGNAL)');
    assert.equal(signal.errno, 1644);
    assert.equal(signal.sqlState, '45000');
    // SIGNAL can set any MYSQL_ERRNO / SQLSTATE: imitating a known error still yields only the fixed text.
    const disguised = classifyError(mysqlError('ER_DUP_ENTRY', 1062, 'Refund for bob@example.com blocked', '23000'), 'mariadb');
    assert.equal(disguised.message, 'Duplicate entry for a unique key');
    assert.equal(disguised.category, 'constraint');
    // Unrecognised codes keep metadata only.
    const custom = classifyError(Object.assign(new Error('carol@example.com owes 42'), { errno: 5001, sqlState: '45001', sqlMessage: 'carol@example.com owes 42' }), 'mariadb');
    assert.equal(custom.message, 'Unrecognised error (driver message not stored)');
    const pgRaise = classifyError({ code: 'P0001', message: 'dave@example.com is locked' }, 'postgres');
    const network = classifyError(Object.assign(new Error('connect ECONNREFUSED 10.1.2.3:3306'), { code: 'ECONNREFUSED' }), 'mysql');
    assert.equal(network.message, 'Connection refused');
    for (const info of [signal, disguised, custom, pgRaise, network]) {
      for (const secret of ['alice', 'bob', 'carol', 'dave', '123', '42', '10.1.2.3']) assert.ok(!info.message.includes(secret), `${secret} in ${info.message}`);
    }
  });

  it('does not resolve error codes through Object.prototype', () => {
    assert.equal(classifyError({ code: 'constructor', message: 'x' }, 'mysql').category, 'unknown');
    assert.equal(classifyError({ code: 'toString', message: 'x' }, 'postgres').category, 'unknown');
  });

  it('classifies PostgreSQL SQLSTATE codes through the same interface', () => {
    assert.equal(classifyError({ code: '23505', message: 'dup' }, 'postgres').category, 'constraint');
    assert.equal(classifyError({ code: '42P01', message: 'missing' }, 'postgres').category, 'missing-object');
    assert.equal(classifyError({ code: '40P01', message: 'deadlock' }, 'postgres').category, 'lock');
  });

  it('classifies SQLite result codes by their primary code and never stores the message', () => {
    const dup = classifyError({ code: 'SQLITE_CONSTRAINT_UNIQUE', message: 'UNIQUE constraint failed: t.email (alice@example.com)' }, 'sqlite');
    assert.deepEqual([dup.category, dup.code, dup.message], ['constraint', 'SQLITE_CONSTRAINT_UNIQUE', 'Constraint violation']);
    assert.equal(classifyError({ code: 'SQLITE_BUSY', message: 'x' }, 'sqlite').category, 'lock');
    assert.equal(classifyError({ code: 'SQLITE_READONLY_DBMOVED', message: 'x' }, 'sqlite').category, 'permission');
    // SQLITE_ERROR is used for syntax errors and missing tables alike.
    const generic = classifyError({ code: 'SQLITE_ERROR', message: 'no such table: secret_table' }, 'sqlite');
    assert.equal(generic.category, 'unknown');
    assert.doesNotMatch(generic.message, /secret_table/);
    assert.equal(classifyError({ code: 'SQLITE_toString', message: 'x' }, 'sqlite').category, 'unknown');
    assert.equal(classifyError({ code: 'ECONNRESET', message: 'x' }, 'sqlite').category, 'connection');
  });
});

describe('classifyError: only reviewed code, errno and SQLSTATE values are kept (failed-query confidentiality)', () => {
  const fields = (error: unknown, engine: string) => {
    const { code, errno, sqlState } = classifyError(error, engine);
    return { code, errno, sqlState };
  };

  it('well-formed but unknown values are left out; the category is still derived from them', () => {
    // A SIGNAL with an invented MYSQL_ERRNO and SQLSTATE, a format-valid but unknown name.
    assert.deepEqual(fields({ code: 'ER_ALICE_OWES_42', errno: 5001, sqlState: 'AB123' }, 'mariadb'), { code: undefined, errno: undefined, sqlState: undefined });
    const custom = classifyError(Object.assign(new Error('carol@example.com owes 42'), { errno: 5001, sqlState: '45001', sqlMessage: 'carol' }), 'mariadb');
    assert.deepEqual([custom.errno, custom.sqlState, custom.category], [undefined, undefined, 'unknown']);
    // PL/pgSQL RAISE ... USING ERRCODE = 'U0042' (user-defined) vs the standard raise_exception P0001.
    assert.deepEqual(fields({ code: 'U0042' }, 'postgres'), { code: undefined, errno: undefined, sqlState: undefined });
    assert.equal(classifyError({ code: 'P0001' }, 'postgres').code, 'P0001');
    // An unknown class still classifies by its first two characters, without keeping the code.
    assert.deepEqual([classifyError({ code: '23ZZZ' }, 'postgres').category, classifyError({ code: '23ZZZ' }, 'postgres').code], ['constraint', undefined]);
    // SQLite: an unknown extended code becomes its primary code; an unknown primary is dropped.
    assert.equal(classifyError({ code: 'SQLITE_CONSTRAINT_ALICE' }, 'sqlite').code, 'SQLITE_CONSTRAINT');
    assert.equal(classifyError({ code: 'SQLITE_SECRET_VALUE' }, 'sqlite').code, undefined);
    assert.equal(classifyError({ code: 'SQLITE_CONSTRAINT_UNIQUE' }, 'sqlite').code, 'SQLITE_CONSTRAINT_UNIQUE');
    // Free-form codes from adapters or applications.
    for (const code of ['EFAKE', 'hunter2', 'ER_', 'SQLITE_', '00000x', 'ECONNREFUSED ', 'econnrefused', 'constructor', '__proto__', 'x'.repeat(64)]) {
      assert.equal(classifyError({ code }, 'mysql').code, undefined, code);
    }
  });

  it('known values are kept unchanged for every engine family', () => {
    assert.deepEqual(fields({ code: 'ER_DUP_ENTRY', errno: 1062, sqlState: '23000' }, 'mysql'), { code: 'ER_DUP_ENTRY', errno: 1062, sqlState: '23000' });
    assert.deepEqual(fields({ code: 'ER_INNODB_AUTOEXTEND_SIZE_OUT_OF_RANGE', errno: 4025, sqlState: '23000' }, 'mariadb'), { code: 'ER_INNODB_AUTOEXTEND_SIZE_OUT_OF_RANGE', errno: 4025, sqlState: '23000' });
    assert.deepEqual(fields({ code: 'ER_SIGNAL_EXCEPTION', errno: 1644, sqlState: '45000' }, 'mariadb'), { code: 'ER_SIGNAL_EXCEPTION', errno: 1644, sqlState: '45000' });
    for (const code of ['23505', '42P01', '42703', '40P01', '55P03', '57014', '42601', '08006', 'XX000']) assert.equal(classifyError({ code }, 'postgres').code, code);
    assert.deepEqual(fields({ code: 'SQLITE_BUSY', errno: 5 }, 'sqlite'), { code: 'SQLITE_BUSY', errno: 5, sqlState: undefined });
    assert.equal(classifyError({ code: 'ERR_SQLITE_ERROR', errcode: 1 }, 'sqlite').code, 'ERR_SQLITE_ERROR');
    for (const code of ['ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'ENOTFOUND', 'ETIMEDOUT', 'PROTOCOL_CONNECTION_LOST', 'PROTOCOL_SEQUENCE_TIMEOUT']) {
      assert.equal(classifyError({ code }, 'generic').code, code);
    }
  });

  it('rejects malformed explicit SQLSTATE values before classification and allowlisting', () => {
    for (const property of ['sqlState', 'sqlstate']) {
      for (const value of ['23505-fixture', '23505\n', '23', '23!AB', '23aBC']) {
        const info = classifyError({ [property]: value }, 'postgres');
        assert.deepEqual([info.sqlState, info.category], [undefined, 'unknown']);
      }
      const known = classifyError({ [property]: '23505' }, 'postgres');
      assert.deepEqual([known.sqlState, known.category], ['23505', 'constraint']);
    }
  });

  it('uses valid fallback metadata and permits category-only results for unlisted SQLSTATE values', () => {
    const alternate = classifyError({ sqlState: '23', sqlstate: '23505' }, 'postgres');
    assert.deepEqual([alternate.sqlState, alternate.category], ['23505', 'constraint']);
    const code = classifyError({ sqlState: '23505-fixture', code: '40P01' }, 'postgres');
    assert.deepEqual([code.sqlState, code.code, code.category], [undefined, '40P01', 'lock']);
    const unlisted = classifyError({ sqlState: '23ZZZ' }, 'postgres');
    assert.deepEqual([unlisted.sqlState, unlisted.category], [undefined, 'constraint']);
    for (const malformed of ['23!AB', '23505-fixture']) {
      assert.equal(classifyError({ code: malformed }, 'postgres').category, 'unknown');
    }
  });

  it('numbers: errno only from the MySQL table or SQLite primary codes, never for other engines', () => {
    assert.equal(classifyError({ errno: 1054 }, 'mysql').errno, 1054);
    for (const errno of [1, 7331, 65535, -1, 1.5, Number.MAX_SAFE_INTEGER]) assert.equal(classifyError({ errno }, 'mysql').errno, undefined, String(errno));
    assert.equal(classifyError({ errno: 19 }, 'sqlite').errno, 19);
    assert.equal(classifyError({ errno: 2067 }, 'sqlite').errno, undefined);
    assert.equal(classifyError({ errno: -111, code: 'ECONNREFUSED' }, 'postgres').errno, undefined);
    assert.equal(classifyError({ errno: 1062 }, 'generic').errno, undefined);
    assert.equal(classifyError({ errno: '1062' }, 'mysql').errno, undefined);
  });

  it('unexpected error values and throwing getters yield only fixed metadata', () => {
    const throwing = Object.defineProperties({}, {
      code: { get() { throw new Error('secret_code'); } },
      errno: { get() { throw new Error('secret_errno'); } },
      sqlState: { get() { throw new Error('secret_state'); } },
    });
    const proxy = new Proxy({}, { get() { throw new Error('secret_proxy'); } });
    const values: unknown[] = [throwing, proxy, null, 0, '', 'SQLITE_BUSY', Symbol('s'), [], () => 1, { code: 42 }, { code: { toString: () => 'ER_DUP_ENTRY' } },
      { driverError: { driverError: { driverError: { code: 'secret_deep' } } } }, { code: new String('ER_DUP_ENTRY') }, { sqlState: 23000 }];
    for (const value of values) {
      for (const engine of ['mysql', 'postgres', 'sqlite', 'generic']) {
        const info = classifyError(value, engine);
        assert.doesNotMatch(JSON.stringify(info), /secret/);
        assert.ok(info.code === undefined, `${engine}: ${String(info.code)}`);
        assert.ok(info.errno === undefined && info.sqlState === undefined);
      }
    }
  });
});
