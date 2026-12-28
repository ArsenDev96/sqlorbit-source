import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import diagnosticsChannel from 'node:diagnostics_channel';
import mysql from 'mysql2';
import { DashboardHandler, SQLOrbit, type DashboardRequest, type DashboardRoute } from '@sqlorbit/core';
import { instrumentMysql2 } from '@sqlorbit/mysql2';
import { CONTRACT_LITERALS, CONTRACT_SQL, assertNoLiterals, literalScanControls, type ContractOutputs } from '../../../tests/support/engine-contract-controls';
import { findLiterals } from '../../../tests/support/literal-scan';

/**
 * SRC-01, X-5: the engine contract of @sqlorbit/mysql2. mysql2's tracing events carry no connection, so the adapter cannot see which server
 * answered, and SQLOrbit sends no query of its own. The label is the application's statement about the server. The default, "mysql", and
 * "mariadb" select the rules verified on MySQL and MariaDB. A server that speaks their protocol with a grammar of its own must be labelled as
 * itself, and then nothing of its SQL is read. Offline: Node's own TracingChannel, as mysql2 publishes. Synthetic markers only.
 *
 * The literals are looked for in every output channel, in strings only (a CI run on Windows showed why): see tests/support/engine-contract-controls.ts.
 */
const UNSUPPORTED = '/* statement withheld: unsupported engine */';
const tc = (diagnosticsChannel as unknown as {
  tracingChannel(name: string): { tracePromise<T>(fn: () => Promise<T>, ctx: object): Promise<T> };
}).tracingChannel('mysql2:query');

async function record(options: { engine?: string } | undefined, delayMs = 0): Promise<ContractOutputs> {
  const lens = new SQLOrbit({ enabled: true }, { warn() {}, error() {} }, { NODE_ENV: 'test' });
  const dispose = instrumentMysql2(lens, options);
  const ctx = lens.beginRequest('GET', '/contract');
  try {
    await lens.context.run(ctx, () =>
      tc.tracePromise(() => new Promise((r) => setTimeout(() => r([[], []]), delayMs)), {
        query: CONTRACT_SQL,
        values: [],
        database: 'd',
        serverAddress: 'h',
        serverPort: 3306,
      }),
    );
    await new Promise((r) => setImmediate(r));
  } finally {
    dispose();
  }
  lens.endRequest(ctx, 200, '/contract');
  const events = lens.store.getEvents();
  assert.equal(events.length, 1);
  const fingerprint = lens.fingerprint(events[0]!.info.fingerprint);
  const request = lens.request(ctx.id);
  assert.ok(fingerprint && request);
  const out = JSON.parse(JSON.stringify({ events, snapshot: lens.snapshot(), fingerprint, request })) as ContractOutputs;
  lens.close();
  return out;
}

describe('@sqlorbit/mysql2: engine contract (X-5)', () => {
  it('by default the label is "mysql" and the MySQL rules read the SQL, literals removed', async () => {
    const out = await record(undefined);
    assert.equal(out.events[0]!.engine, 'mysql');
    assertNoLiterals(out);
  });

  it('"mariadb" selects the same rules', async () => {
    assertNoLiterals(await record({ engine: 'mariadb' }));
  });

  for (const label of ['tidb', 'vitess', 'planetscale', 'singlestore', 'aurora-mysql', 'percona-xtradb-cluster', 'mysql ', 'mysql2']) {
    it(`a server labelled ${JSON.stringify(label)} is not read: one constant label, no text`, async () => {
      const out = await record({ engine: label });
      assert.equal(out.events[0]!.info.statementType, 'OTHER');
      assertNoLiterals(out, UNSUPPORTED, [...CONTRACT_LITERALS, /\bt\b WHERE/, /SELECT a/]);
    });
  }

  it('the label is kept as given, at most 32 characters, and selects no rules by prefix', async () => {
    const out = await record({ engine: `mysql${'x'.repeat(40)}` });
    assert.equal(out.events[0]!.engine.length, 32);
    assert.equal(out.events[0]!.info.sql, UNSUPPORTED);
  });
});

describe('@sqlorbit/mysql2: engine contract, literal-scan controls', () => {
  literalScanControls((delayMs) => record(undefined, delayMs));
});

/**
 * SC-1, finding of the alpha.2 scope assessment (2026-12-26). mysql2's query() writes its values into the text before it publishes the statement, a
 * Boolean, null or undefined as an unquoted word. The text here is made by the installed driver's own format(), and the event is published on Node's TracingChannel as
 * mysql2 does. Every output is scanned: stored events, snapshot, details, the authenticated API and the log. Offline, synthetic values only.
 */
const TOKEN = randomBytes(32).toString('base64url');
/** The words in captured SQL. A JSON `true` or `null` of the API is no string, and is not scanned. */
const BARE_VALUE = /\b(?:true|false|null)\b/i;
const SQL = 'SELECT id FROM accounts WHERE is_flagged = ? AND id = ?';

const get = (route: DashboardRoute, param?: string): DashboardRequest => ({
  route, basePath: '/__sqlorbit', secure: false, remoteAddress: '127.0.0.1', peerAddress: '127.0.0.1', raw: {},
  headers: { host: 'localhost:3000', authorization: `Bearer ${TOKEN}` }, ...(param === undefined ? {} : { param }),
});

/** Records the statement with `flag` and returns the SQL that is shown and every string any output holds. */
async function observe(flag: boolean | null | undefined, capture?: 'restricted') {
  const log: string[] = [];
  const logger = { warn: (...a: unknown[]) => void log.push(a.map(String).join(' ')), error: (...a: unknown[]) => void log.push(a.map(String).join(' ')) };
  const lens = new SQLOrbit({ enabled: true, slowQueryThresholdMs: 0.001, ...(capture ? { capture } : {}) }, logger, { NODE_ENV: 'test' });
  const dispose = instrumentMysql2(lens);
  const values = [flag, 7];
  const ctx = lens.beginRequest('GET', '/accounts');
  try {
    for (let i = 0; i < 6; i++) {
      await lens.context.run(ctx, () => tc.tracePromise(async () => [[], []], { query: mysql.format(SQL, values), values, database: 'd', serverAddress: 'h', serverPort: 3306 }));
    }
  } finally {
    dispose();
  }
  lens.endRequest(ctx, 200, '/accounts');
  const events = lens.store.getEvents();
  assert.equal(events.length, 6);
  const fingerprint = events[0]!.info.fingerprint;
  const handler = new DashboardHandler(lens, { auth: { token: TOKEN }, assets: { get: () => undefined } });
  const api: string[] = [];
  for (const r of [get('api-snapshot'), get('api-fingerprint', fingerprint), get('api-request', ctx.id)]) {
    const response = await handler.handle(r);
    assert.equal(response.status, 200, r.route);
    api.push(String(response.body));
  }
  const outputs = { events, snapshot: lens.snapshot(), fingerprint: lens.fingerprint(fingerprint), request: lens.request(ctx.id), api: api.map((b) => JSON.parse(b) as unknown), log };
  const hits = findLiterals(outputs, [BARE_VALUE]);
  lens.close();
  return { sql: events[0]!.info.sql, fingerprint, parameterCounts: events.map((e) => e.paramCount), hits };
}

describe('@sqlorbit/mysql2: Boolean and null parameters of query() (SC-1)', () => {
  it('the driver writes the value into the text: the case is real', () => {
    assert.equal(mysql.format(SQL, [true, 7]), 'SELECT id FROM accounts WHERE is_flagged = true AND id = 7');
    assert.equal(mysql.format(SQL, [false, 7]), 'SELECT id FROM accounts WHERE is_flagged = false AND id = 7');
    for (const nothing of [null, undefined]) assert.equal(mysql.format(SQL, [nothing, 7]), 'SELECT id FROM accounts WHERE is_flagged = NULL AND id = 7');
  });

  it('no output holds the value, and the values cannot be told apart', async () => {
    const seen = [await observe(true), await observe(false), await observe(null), await observe(undefined)];
    assert.deepEqual(seen.filter((o) => o.hits.length > 0).map((o) => o.sql), []);
    for (const o of seen) {
      assert.equal(o.sql, 'SELECT id FROM accounts WHERE is_flagged = ? AND id = ?');
      assert.deepEqual(o.parameterCounts, [2, 2, 2, 2, 2, 2]);
    }
    assert.equal(new Set(seen.map((o) => o.fingerprint)).size, 1);
  });

  it('restricted capture keeps no text, as before', async () => {
    for (const flag of [true, null]) {
      const o = await observe(flag, 'restricted');
      assert.deepEqual(o.hits, []);
      assert.ok(!o.sql.includes('accounts'), o.sql);
    }
  });
});
