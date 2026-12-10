import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import diagnosticsChannel from 'node:diagnostics_channel';
import { MYSQL_CLIENT_ENCODING_REMOVED, SQLOrbit, SQLOrbitConfigError } from '@sqlorbit/core';
import { instrumentMysql2, verifyMysql2ClientEncoding } from '@sqlorbit/mysql2';

/**
 * SRC-01, K-1: verifyMysql2ClientEncoding is removed. It rejects with the same error as the option, sends nothing to what it is given, and leaves the
 * reading as it was: a statement is read up to its first non-ASCII character. Offline: Node's own TracingChannel, as mysql2 publishes.
 */
const M = 'zqk1marker';
const removed = (e: unknown) => e instanceof SQLOrbitConfigError && e.message.includes(MYSQL_CLIENT_ENCODING_REMOVED);
const tc = (diagnosticsChannel as unknown as { tracingChannel(n: string): { tracePromise<T>(fn: () => Promise<T>, ctx: object): Promise<T> } }).tracingChannel('mysql2:query');

/** Something that answers as a UTF-8 connection would have, and counts what it is sent. */
function utf8Answering() {
  const sent: string[] = [];
  const answer = (sql: string) => (sent.push(sql), Promise.resolve([[{ c: 'utf8mb4', h: 'C3A9E282AC' }], []]));
  return { sent, target: { query: answer, promise: () => ({ query: answer }) } };
}

describe('@sqlorbit/mysql2: verifyMysql2ClientEncoding is removed (K-1)', () => {
  for (const enabled of [true, false]) {
    it(`rejects with the removal error and sends nothing (SQLOrbit ${enabled ? 'enabled' : 'disabled'})`, async () => {
      const lens = new SQLOrbit({ enabled }, { warn() {}, error() {} }, { NODE_ENV: 'test' });
      const { sent, target } = utf8Answering();
      await assert.rejects(verifyMysql2ClientEncoding(lens, target), removed);
      for (const odd of [undefined, null, {}, 'x']) await assert.rejects(verifyMysql2ClientEncoding(lens, odd), removed);
      assert.deepEqual(sent, []);
      assert.equal(lens.mysqlClientEncodingEstablished, false);
      lens.close();
    });
  }

  it('after it, a non-ASCII statement through the adapter is still cut, and the marker reaches no output', async () => {
    const lens = new SQLOrbit({ enabled: true }, { warn() {}, error() {} }, { NODE_ENV: 'test' });
    const dispose = instrumentMysql2(lens, { engine: 'mariadb' });
    try {
      await verifyMysql2ClientEncoding(lens, utf8Answering().target).catch(() => undefined);
      await tc.tracePromise(() => Promise.resolve([[], []]), { query: `SELECT 'café' AS ${M}`, values: [], database: 'd', serverAddress: 'h', serverPort: 3306 });
      await new Promise((r) => setImmediate(r));
    } finally {
      dispose();
    }
    const events = lens.store.getEvents();
    assert.equal(events.length, 1);
    assert.equal(events[0]?.info.sql, 'SELECT ? /* rest redacted: encoding not verified */');
    assert.doesNotMatch(JSON.stringify([events, lens.snapshot()]), new RegExp(M));
    lens.close();
  });
});
