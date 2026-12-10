import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import pg from 'pg';
import { DashboardHandler, SQLOrbit, type DashboardRequest, type DashboardRoute } from '@sqlorbit/core';
import { instrumentPg } from '@sqlorbit/pg';
import { PG_SKIP_REASON, randomToken, silentLogger, testPg } from '../support/db';

/**
 * X-2, on a real PostgreSQL, through the real adapter, collector and dashboard handler. SQL/XML writes the name it is given into the result, so a bare word there is a value (R-5),
 * and `U&"…" [UESCAPE '…']` is one name to the server and up to five tokens to this code. A row counts only if the server ran the statement and returned the word.
 */
const M = 'zqxmlnamemark';
const TOKEN = randomToken();
const api = (route: DashboardRoute, param?: string): DashboardRequest => ({ route, basePath: '/__sqlorbit', secure: false, remoteAddress: '127.0.0.1', peerAddress: '127.0.0.1', raw: {}, headers: { host: 'localhost:3000', authorization: `Bearer ${TOKEN}` }, ...(param === undefined ? {} : { param }) });

const conf = testPg();
describe('X-2: SQL/XML names on a real PostgreSQL', { skip: conf ? false : PG_SKIP_REASON }, () => {
  let client: pg.Client;
  before(async () => {
    client = new pg.Client(conf!);
    await client.connect();
  });
  after(async () => {
    await client?.end();
  });

  async function execute(sql: string) {
    const lens = new SQLOrbit({ enabled: true }, silentLogger, { NODE_ENV: 'test' });
    const handler = new DashboardHandler(lens, { auth: { token: TOKEN }, assets: { get: () => undefined }, apiRateLimit: { burst: 100000, perSecond: 100000 } });
    const off = instrumentPg(client, lens);
    const ctx = lens.beginRequest('GET', '/x');
    try {
      const returned = JSON.stringify(await lens.context.run(ctx, async () => (await client.query(sql)).rows));
      lens.endRequest(ctx, 200, '/x');
      const snapshot = lens.snapshot();
      const responses = [await handler.handle(api('api-snapshot')), await handler.handle(api('api-request', ctx.id)), ...(await Promise.all(snapshot.fingerprints.map((f) => handler.handle(api('api-fingerprint', f.fingerprint)))))];
      for (const r of responses) assert.equal(r.status, 200);
      const event = lens.store.getEvents().at(-1);
      return { returned, stored: event?.info.sql, event, outputs: [JSON.stringify(lens.store.getEvents()), JSON.stringify(snapshot), JSON.stringify(lens.request(ctx.id)), JSON.stringify(snapshot.fingerprints.map((f) => lens.fingerprint(f.fingerprint))), ...responses.map((r) => r.body.toString())].join('\n') };
    } finally {
      off();
      lens.close();
    }
  }

  const WRITTEN: Array<[string, string, string]> = [
    ['xmlelement', `SELECT xmlelement(name U&"${M}") AS x`, 'SELECT xmlelement(name ?) AS x'],
    ['xmlforest', `SELECT xmlforest(1 AS U&"${M}") AS x`, 'SELECT xmlforest(? AS ?) AS x'],
    ['xmlattributes', `SELECT xmlelement(name a, xmlattributes(1 AS U&"${M}")) AS x`, 'SELECT xmlelement(name ?, xmlattributes(? AS ?)) AS x'],
    ['xmlpi', `SELECT xmlpi(name U&"${M}") AS x`, 'SELECT xmlpi(name ?) AS x'],
    ['UESCAPE', `SELECT xmlelement(name U&"${M}" UESCAPE '!') AS x`, 'SELECT xmlelement(name ?) AS x'],
    ['lower case', `select xmlelement(name u&"${M}" uescape '!') as x`, 'SELECT xmlelement(name ?) AS x'],
    ['a second attribute', `SELECT xmlelement(name a, xmlattributes(1 AS b, 2 AS U&"${M}")) AS x`, 'SELECT xmlelement(name ?, xmlattributes(? AS ?, ? AS ?)) AS x'],
    ['nested', `SELECT xmlelement(name a, xmlforest(1 AS U&"${M}")) AS x`, 'SELECT xmlelement(name ?, xmlforest(? AS ?)) AS x'],
    ['spaced', `SELECT xmlelement (\n name\n U&"${M}"\n UESCAPE\n '!'\n) AS x`, 'SELECT xmlelement (name ?) AS x'],
  ];
  for (const [title, sql, expected] of WRITTEN) {
    it(`${title}: the server writes the word into its result, and it reaches no output`, async () => {
      const r = await execute(sql);
      assert.ok(r.returned.includes(M), `the server did not write it: ${r.returned}`);
      assert.equal(r.stored, expected);
      assert.ok(!r.outputs.includes(M));
    });
  }

  it('stored in a catalog: a column default', async () => {
    const r = await execute(`CREATE TEMP TABLE x2_t (a xml DEFAULT xmlelement(name U&"${M}"))`);
    assert.equal(r.stored, 'CREATE TEMP TABLE x2_t (a xml DEFAULT xmlelement(name ?))');
    assert.ok(!r.outputs.includes(M));
    const held = await client.query(`SELECT pg_get_expr(adbin, adrelid) AS d FROM pg_attrdef WHERE adrelid = 'x2_t'::regclass`);
    assert.ok(JSON.stringify(held.rows).includes(M), 'the server holds the word');
    await client.query('DROP TABLE x2_t');
  });

  it('an escape the server decodes: the word is not in the statement, and nothing of how it was spelled stays', async () => {
    const r = await execute(`SELECT xmlelement(name U&"zq\\0041bc!") AS x`);
    assert.ok(r.returned.includes('zqAbc'));
    assert.equal(r.stored, 'SELECT xmlelement(name ?) AS x');
  });

  it('every spelling of a name has one fingerprint', async () => {
    const prints = new Set<string | undefined>();
    for (const n of [M, `"${M}"`, `U&"${M}"`, `U&"${M}" UESCAPE '!'`, 'other']) prints.add((await execute(`SELECT xmlelement(name ${n}) AS x`)).event?.info.fingerprint);
    assert.equal(prints.size, 1);
  });

  describe('negative controls', () => {
    it('a column in U&"…" is a name the server checks, and stays', async () => {
      await client.query('CREATE TEMP TABLE x2_c (colname int)');
      const r = await execute('SELECT xmlforest(U&"colname" AS a) AS x, U&"colname" AS U&"lbl" FROM x2_c');
      assert.equal(r.stored, 'SELECT xmlforest(U & "colname" AS ?) AS x, U & "colname" AS U & "lbl" FROM x2_c');
      assert.ok(!r.event?.info.structureWithheld);
      await client.query('DROP TABLE x2_c');
    });

    it('a word as a value of a setting stays redacted in this spelling', async () => {
      const r = await execute(`SET app.x2_key = U&"${M}"`);
      assert.ok(!r.outputs.includes(M));
      assert.equal((await client.query(`SELECT current_setting('app.x2_key') AS v`)).rows[0].v, M, 'the server holds the word');
      await client.query('RESET app.x2_key');
    });
  });
});
