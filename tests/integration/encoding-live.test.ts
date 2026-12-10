import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { DashboardHandler, SQLOrbit, SQLOrbitConfigError, type DashboardRequest, type DashboardRoute, type RequestContext } from '@sqlorbit/core';
import { instrumentMysql2, verifyMysql2ClientEncoding } from '@sqlorbit/mysql2';
import mysql from 'mysql2/promise';

/**
 * R-1 against real servers, through the real mysql2 adapter, collector and dashboard handler. Runs on whichever server SO_TEST_DB_* names, MariaDB or MySQL
 * (`npm run test:encoding` runs it on MariaDB 10.11 and 11.4 and MySQL 8.0 and 8.4). A row counts only if the server ran the statement: that is what makes the
 * text reachable, since a rejected statement is withheld whole.
 */

const { SO_TEST_DB_HOST, SO_TEST_DB_PORT, SO_TEST_DB_USER, SO_TEST_DB_PASSWORD, SO_TEST_DB_NAME } = process.env;
const skip = SO_TEST_DB_HOST ? false : 'SO_TEST_DB_HOST is not set (use tests/support/run-with-databases.mjs)';
const config = { host: SO_TEST_DB_HOST, port: Number(SO_TEST_DB_PORT), user: SO_TEST_DB_USER, password: SO_TEST_DB_PASSWORD, database: SO_TEST_DB_NAME };

const C = 'zq7canary';
const NBSP = ' ';
const TOKEN = randomBytes(32).toString('base64url');
const NOTE = '/* rest redacted: encoding not verified */';
const api = (route: DashboardRoute, param?: string): DashboardRequest => ({ route, basePath: '/__sqlorbit', secure: false, remoteAddress: '127.0.0.1', peerAddress: '127.0.0.1', raw: {}, headers: { host: 'localhost:3000', authorization: `Bearer ${TOKEN}` }, ...(param === undefined ? {} : { param }) });
const json = (v: unknown): string => JSON.stringify(v, (k, x) => (typeof x === 'bigint' ? String(x) : k === 'request' ? undefined : x));

function setup() {
  const logs: string[] = [];
  const lens = new SQLOrbit({ enabled: true }, { warn: (m) => logs.push(String(m)), error: (m) => logs.push(String(m)) }, { NODE_ENV: 'test' });
  const handler = new DashboardHandler(lens, { auth: { token: TOKEN }, assets: { get: () => undefined } as never, apiRateLimit: { burst: 1e6, perSecond: 1e6 } });
  return { lens, handler, logs, stop: instrumentMysql2(lens, { engine: 'mariadb' }) };
}

/** Everything an operator or the application can read after `ctx`. */
async function allOutputs(s: ReturnType<typeof setup>, ctx: RequestContext): Promise<string> {
  const snap = s.lens.snapshot();
  const bodies = [await s.handler.handle(api('api-snapshot')), await s.handler.handle(api('api-request', ctx.id)), ...(await Promise.all(snap.fingerprints.map((f) => s.handler.handle(api('api-fingerprint', f.fingerprint)))))];
  for (const b of bodies) assert.equal(b.status, 200);
  return [json(s.lens.store.getEvents()), json(snap), json(s.lens.request(ctx.id)), json(snap.fingerprints.map((f) => s.lens.fingerprint(f.fingerprint))), s.logs.join('\n'), ...bodies.map((b) => String(b.body))].join('\n');
}

async function run(s: ReturnType<typeof setup>, connection: mysql.Connection, sql: string, values?: unknown[]): Promise<{ ctx: RequestContext; accepted: boolean; rows: unknown; stored: string | undefined }> {
  const ctx = s.lens.beginRequest('GET', '/x');
  let accepted = true;
  let rows: unknown;
  await s.lens.context.run(ctx, async () => {
    try {
      [rows] = values ? await connection.query(sql, values) : await connection.query(sql);
    } catch {
      accepted = false;
    }
  });
  s.lens.endRequest(ctx, 200, '/x');
  return { ctx, accepted, rows, stored: s.lens.request(ctx.id)?.queries.at(-1)?.sql };
}

// `value`: the server reads the canary as a string literal. Otherwise it is comment text.
const LEAKS: Array<[string, string, boolean]> = [
  ['comment text, with no quote', `SELECT 1 --${NBSP}the api key is ${C}\n AS a`, false],
  ['a literal after a comment holding a quote', `SELECT 1 --${NBSP}'\n, 'sk_live_${C}' AS v`, true],
  ['two inline literals', `SELECT 1 --${NBSP}don't remove this\n, '${C}-a' AS a, '${C}-b' AS b`, true],
];

describe('R-1, on a real server through the real mysql2 adapter', { skip }, () => {
  let version = '';
  before(async () => {
    const c = await mysql.createConnection(config);
    const [rows] = await c.query('SELECT VERSION() AS v');
    version = String((rows as Array<{ v: string }>)[0]?.v);
    await c.end();
  });

  for (const charset of ['LATIN1_SWEDISH_CI', 'LATIN2_GENERAL_CI', 'CP1250_GENERAL_CI', 'CP850_GENERAL_CI']) {
    describe(`a connection whose client character set is ${charset}`, () => {
      for (const [title, sql, value] of LEAKS) {
        it(`${title}: the server runs it, and it reaches no output`, async () => {
          const s = setup();
          const c = await mysql.createConnection({ ...config, charset });
          try {
            const r = await run(s, c, sql);
            assert.equal(r.accepted, true, `${version} must run this, or the test proves nothing`);
            if (value) assert.ok(json(r.rows).includes(C), `${version} must read it as a literal, or the test proves nothing`);
            assert.ok(!(await allOutputs(s, r.ctx)).toLowerCase().includes(C), r.stored);
            assert.ok(r.stored?.endsWith(NOTE), r.stored);
            assert.equal(s.lens.request(r.ctx.id)?.queries.at(-1)?.structureWithheld, true);
          } finally {
            await c.end();
            s.stop();
          }
        });
      }
    });
  }

  it('a non-ASCII literal on a UTF-8 connection, with nothing declared, is cut the same', async () => {
    const s = setup();
    const c = await mysql.createConnection(config);
    try {
      const r = await run(s, c, `SELECT 'café ${C}' AS a, 2 AS b`);
      assert.equal(r.accepted, true);
      assert.equal(r.stored, `SELECT ? ${NOTE}`.replace('SELECT ? ', 'SELECT ? '));
      assert.ok(!(await allOutputs(s, r.ctx)).toLowerCase().includes(C));
    } finally {
      await c.end();
      s.stop();
    }
  });

  it('ASCII on any connection keeps its whole structure', async () => {
    for (const charset of ['LATIN1_SWEDISH_CI', 'UTF8MB4_GENERAL_CI']) {
      const s = setup();
      const c = await mysql.createConnection({ ...config, charset });
      try {
        const r = await run(s, c, `SELECT 1 AS a, '${C}' AS b -- ${C}\n`);
        assert.equal(r.accepted, true);
        assert.equal(r.stored, 'SELECT ? AS a, ? AS b');
        assert.equal(s.lens.request(r.ctx.id)?.queries.at(-1)?.structureWithheld, undefined);
      } finally {
        await c.end();
        s.stop();
      }
    }
  });

  it('counts, timing, slow detection and attribution survive', async () => {
    const s = setup();
    const c = await mysql.createConnection({ ...config, charset: 'LATIN1_SWEDISH_CI' });
    try {
      s.lens.reset();
      const ctx = s.lens.beginRequest('GET', '/x');
      await s.lens.context.run(ctx, async () => {
        for (let i = 0; i < 3; i++) await c.query(`SELECT 1 --${NBSP}${C}\n`);
      });
      s.lens.endRequest(ctx, 200, '/x');
      const row = s.lens.snapshot().fingerprints[0];
      assert.equal(row?.count, 3);
      assert.equal(row?.textLimit, 'encoding');
      assert.equal(ctx.queryCount, 3);
      assert.ok(ctx.dbTimeMs >= 0);
      assert.equal(s.lens.request(ctx.id)?.queries.length, 3);
      assert.deepEqual(s.lens.snapshot().warnings.filter((w) => w.kind !== 'slow-query'), []);
    } finally {
      await c.end();
      s.stop();
    }
  });

  describe('UTF-8 cannot be established (SRC-01, K-1)', () => {
    it('the removed option is refused before anything is installed', () => {
      assert.throws(() => new SQLOrbit({ enabled: true, mysqlClientEncoding: 'utf8' as never }, { warn: () => undefined, error: () => undefined }, { NODE_ENV: 'test' }), (e: unknown) => e instanceof SQLOrbitConfigError && /no longer supported/.test(e.message));
    });

    it('verifyMysql2ClientEncoding rejects and sends nothing, declareMysqlClientEncoding throws, and a non-ASCII statement on a UTF-8 connection is still cut', async () => {
      const s = setup();
      const c = await mysql.createConnection(config);
      let sent = 0;
      const counted = { query: (sql: string) => (sent++, c.query(sql)), promise: () => ({ query: (sql: string) => (sent++, c.query(sql)) }) };
      try {
        await assert.rejects(verifyMysql2ClientEncoding(s.lens, counted), SQLOrbitConfigError);
        await assert.rejects(verifyMysql2ClientEncoding(s.lens, c), SQLOrbitConfigError);
        assert.equal(sent, 0, 'the removed check sends no query');
        assert.throws(() => s.lens.declareMysqlClientEncoding('utf8'), SQLOrbitConfigError);
        assert.equal(s.lens.mysqlClientEncodingEstablished, false);
        const r = await run(s, c, `SELECT 'café' AS a, 2 AS ${C}`);
        assert.equal(r.accepted, true);
        assert.equal(r.stored, `SELECT ? ${NOTE}`);
        assert.ok(!(await allOutputs(s, r.ctx)).toLowerCase().includes(C));
      } finally {
        await c.end();
        s.stop();
      }
    });

    it('none of it changes anything on the connection', async () => {
      const s = setup();
      const c = await mysql.createConnection({ ...config, charset: 'LATIN1_SWEDISH_CI' });
      try {
        const read = async () => json((await c.query('SELECT @@character_set_client, @@character_set_connection, @@character_set_results, @@collation_connection, @@sql_mode'))[0]);
        const before_ = await read();
        await verifyMysql2ClientEncoding(s.lens, c).catch(() => undefined);
        assert.throws(() => s.lens.declareMysqlClientEncoding('utf8'), SQLOrbitConfigError);
        assert.equal(await read(), before_);
      } finally {
        await c.end();
        s.stop();
      }
    });

    for (const names of ['latin1', 'latin2', 'cp850', 'gbk', 'big5', 'gb2312', 'sjis']) {
      it(`after SET NAMES ${names}, what follows reaches no output`, async () => {
        const s = setup();
        const c = await mysql.createConnection(config);
        try {
          await run(s, c, `SET NAMES ${names}`);
          for (const sql of [`SELECT 1 AS a --${NBSP}'\n, '${C}' AS v`, `SELECT 1 AS a --${NBSP} ${C}\n`, `SELECT '運\\' ${C} '`]) {
            const r = await run(s, c, sql);
            assert.ok(!(await allOutputs(s, r.ctx)).toLowerCase().includes(C), `${names} ${r.accepted} ${r.stored}`);
          }
        } finally {
          await c.end();
          s.stop();
        }
      });
    }
  });

  it('a bound value on a latin1 connection never reaches an output through query() or execute()', async () => {
    const s = setup();
    const c = await mysql.createConnection({ ...config, charset: 'LATIN1_SWEDISH_CI' });
    try {
      const ctx = s.lens.beginRequest('GET', '/x');
      await s.lens.context.run(ctx, async () => {
        await c.query('SELECT ? AS a', [`café ${C}`]);
        await c.execute('SELECT ? AS a', [`café ${C}`]);
      });
      s.lens.endRequest(ctx, 200, '/x');
      assert.ok(!(await allOutputs(s, ctx)).toLowerCase().includes(C));
    } finally {
      await c.end();
      s.stop();
    }
  });

  after(() => undefined);
});
