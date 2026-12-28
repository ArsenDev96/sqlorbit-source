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

/**
 * `sql`, a change of the client character set, in a form mysql2 does not recognize. Since 3.26.2 mysql2 looks for such a change in the text it sends and then asks
 * the server for the character set, whatever the server reports; it allows for four comments between two words, not for five. The driver then goes on sending ASCII
 * as ASCII and "é" as UTF-8, which is what a test of the server's reading, or of a change nothing outside the server sees, needs.
 */
const unseen = (sql: string): string => sql.replace(/SET NAMES /g, `SET ${'/**/'.repeat(5)} NAMES `).replace(/character_set_client =/g, `character_set_client ${'/**/'.repeat(5)} =`);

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

  /**
   * K-1 design decision, section 5 item 4: the routes its review named, by which the client character set changes without a statement that
   * says so at the top level. Each runs twice. As connections come, the server reports the change and mysql2 encodes what follows in latin1:
   * the statements of LEAKS are then the ones a reading that assumed UTF-8 showed. With session tracking off, and the change written so that the driver does not
   * recognize it (`unseen`), the driver cannot see it either, and the server reads the two UTF-8 bytes of "é" as two characters. Each first shows that the route works. Benign statements with a synthetic marker; the owner authorized them (R2/R3, O-5).
   */
  describe('K-1: the named routes change the character set unseen, and nothing after a non-ASCII character is shown', () => {
    const ROUTES: Array<{ route: string; statements: string[]; mariadbOnly: boolean; execute?: boolean }> = [
      { route: 'a prepared statement (PREPARE and EXECUTE)', statements: ["PREPARE so_k1 FROM 'SET NAMES latin1'", 'EXECUTE so_k1', 'DEALLOCATE PREPARE so_k1'], mariadbOnly: false },
      { route: 'a prepared statement (binary protocol, execute())', statements: ['SET NAMES latin1'], mariadbOnly: false, execute: true },
      { route: 'EXECUTE IMMEDIATE', statements: ["EXECUTE IMMEDIATE 'SET NAMES latin1'"], mariadbOnly: true },
      { route: 'BEGIN NOT ATOMIC', statements: ['BEGIN NOT ATOMIC SET NAMES latin1; END'], mariadbOnly: true },
      { route: 'IF … THEN', statements: ['IF 1 = 1 THEN SET NAMES latin1; END IF'], mariadbOnly: true },
    ];
    const PLAIN: typeof LEAKS = [
      ['a literal after a non-ASCII literal', `SELECT 'café ${C}' AS a, '${C}' AS b`, true],
      ['a literal after a non-ASCII comment', `SELECT 1 AS a /* é ${C} */, '${C}' AS b`, true],
    ];
    for (const { route, statements, mariadbOnly, execute } of ROUTES) {
      for (const tracked of [true, false]) {
        it(`${route}, session tracking ${tracked ? 'as by default' : 'off'}: ${mariadbOnly ? 'works on MariaDB, refused by MySQL' : 'works'}; the marker reaches no output`, async () => {
          const s = setup();
          const c = await mysql.createConnection({ ...config, charset: 'UTF8MB4_GENERAL_CI' });
          const read = async () => ({ ...((await c.query("SELECT @@character_set_client AS cs, CHAR_LENGTH('é') AS n"))[0] as Array<{ cs: string; n: number }>)[0] });
          try {
            if (!tracked) await c.query("SET SESSION session_track_system_variables = ''");
            assert.deepEqual(await read(), { cs: 'utf8mb4', n: 1 });
            const works = !mariadbOnly || /mariadb/i.test(version);
            for (const statement of statements) {
              const sql = tracked ? statement : unseen(statement);
              const ran = await (execute ? c.execute(sql) : c.query(sql)).then(() => true, () => false);
              assert.equal(ran, works, `${version}: ${sql}`);
            }
            assert.deepEqual(await read(), works ? { cs: 'latin1', n: tracked ? 1 : 2 } : { cs: 'utf8mb4', n: 1 }, `${version}: the route must change the character set, or the test proves nothing`);
            for (const [title, sql, value] of works && tracked ? [...LEAKS, ...PLAIN] : PLAIN) {
              const r = await run(s, c, sql);
              assert.equal(r.accepted, true, `${version} must run ${title}, or the test proves nothing`);
              if (value) assert.ok(json(r.rows).includes(C), `${version} must read ${title}, or the test proves nothing`);
              assert.ok(!(await allOutputs(s, r.ctx)).toLowerCase().includes(C), r.stored);
              assert.ok(r.stored?.endsWith(NOTE), r.stored);
            }
          } finally {
            await c.end();
            s.stop();
          }
        });
      }
    }
  });

  /**
   * R-1's assumption (K-1 design decision, sections 6 and 7), against the server's own list: in every character set it accepts from a client,
   * each ASCII byte plays the same part in a statement as in utf8mb4. Read from what the server does with a statement holding that byte
   * between two letters: in a name, in a literal, after "--", in a comment and in the name of a user variable.
   */
  it('ASCII has the same lexical meaning in every client character set the server allows, but for the letters of swe7 and, in eight sets, DEL after "--"', async () => {
    const c = await mysql.createConnection({ ...config, charset: 'UTF8MB4_GENERAL_CI' });
    try {
      // mysql2 follows a change it sees and has no encoder for some of these sets: without tracking, and with `unseen`, it goes on sending ASCII as ASCII.
      await c.query("SET SESSION session_track_system_variables = ''");
      const names = ((await c.query('SELECT CHARACTER_SET_NAME AS n FROM information_schema.CHARACTER_SETS ORDER BY 1'))[0] as Array<{ n: string }>).map((r) => r.n);
      const templates = [(x: string) => `SELECT 1 AS a${x}b`, (x: string) => `SELECT LENGTH('a${x}b') > 0 AS v`, (x: string) => `SELECT 1 --${x}b\n AS v`, (x: string) => `SELECT 1 /* a${x}b */ AS v`, (x: string) => `SELECT @a${x}b`];
      const bytes = Array.from({ length: 128 }, (_, i) => String.fromCharCode(i));
      // Accepted or refused, and with how many columns; a name's own characters are not compared.
      const outcome = (sql: string) => c.query(sql).then(([rows, fields]) => `${(fields as unknown[]).length} columns, ${(rows as unknown[]).length} rows`, (e: { errno?: number }) => `error ${e.errno}`);
      const reading = async () => {
        const out: string[] = [];
        for (const t of templates) for (const x of bytes) out.push(await outcome(t(x)));
        return out;
      };
      const reference = await reading();
      const differing: Record<string, string[]> = {};
      const refused: string[] = [];
      let accepted = 0;
      for (const name of names) {
        if (!(await c.query(unseen(`SET character_set_client = ${name}`)).then(() => true, () => false))) {
          refused.push(name);
          continue;
        }
        accepted++;
        const got = await reading();
        // Per template (name, literal, after "--", comment, user variable): the bytes that change what the server makes of the statement.
        const found = templates.map((_, t) => bytes.filter((_x, i) => got[t * 128 + i] !== reference[t * 128 + i]).join(''));
        if (found.some((f) => f !== '')) differing[name] = found;
      }
      await c.query(unseen('SET character_set_client = utf8mb4'));
      assert.ok(accepted > 30, `${accepted} client character sets were checked`);
      assert.deepEqual(refused.filter((n) => !/^(ucs2|utf16|utf16le|utf32)$/.test(n)), [], 'only the wide sets, where ASCII is not one byte, are refused');
      // DEL is no control character in these, so "--" and DEL start no comment there. Reading ends at that "--" in every set (the DEL tests below).
      const del = Object.fromEntries(['cp1251', 'cp1257', 'cp852', 'cp866', 'keybcs2', 'latin2', 'macce', 'macroman'].map((n) => [n, ['', '', '\x7f', '', '']]));
      const letters = /mariadb/i.test(version) ? '[]^{}' : '[\\]^{}';
      assert.deepEqual(differing, { ...del, swe7: [`${letters}~`, '', letters, '', '@[\\]^`{|}~'] });
    } finally {
      await c.end();
    }
  });

  it('DEL after "--": a comment or a refused statement, by character set; its text reaches no output either way', async () => {
    const s = setup();
    const c = await mysql.createConnection({ ...config, charset: 'UTF8MB4_GENERAL_CI' });
    try {
      await c.query("SET SESSION session_track_system_variables = ''");
      for (const [name, accepted] of [['utf8mb4', true], ['latin1', true], ['latin2', false], ['cp1251', false]] as const) {
        await c.query(unseen(`SET character_set_client = ${name}`));
        for (const sql of [`SELECT 1 --\x7f ${C}\n AS a`, `SELECT 1 --\x7f'\n, '${C}' AS a`]) {
          const r = await run(s, c, sql);
          assert.equal(r.accepted, accepted, `${version}, ${name}: ${JSON.stringify(sql)}`);
          assert.ok(!(await allOutputs(s, r.ctx)).toLowerCase().includes(C), `${name}: ${r.stored}`);
        }
      }
    } finally {
      await c.end();
      s.stop();
    }
  });

  it('swe7: no text value reaches an output: a literal, a comment, and a bare word that is a SET value only there', async () => {
    const s = setup();
    const c = await mysql.createConnection({ ...config, charset: 'UTF8MB4_GENERAL_CI' });
    try {
      await c.query("SET SESSION session_track_system_variables = ''");
      await c.query(unseen('SET character_set_client = swe7'));
      for (const [sql, accepted, stored] of [
        [`SELECT 'a~${C}' AS a, 1 AS x~y /* ${C} */`, true, 'SELECT ? AS a, ? AS x ~ y'],
        // One word to the server, which refuses it as an unknown engine; without the rule for swe7 its last part would be read as a name.
        [`SET default_storage_engine = innodb~${C}`, false, undefined],
        [`SET @so_k1 = '${C}~'`, true, undefined],
      ] as const) {
        const r = await run(s, c, sql);
        assert.equal(r.accepted, accepted, `${version}: ${sql}`);
        if (stored) assert.equal(r.stored, stored);
        assert.ok(!(await allOutputs(s, r.ctx)).toLowerCase().includes(C), r.stored);
      }
    } finally {
      await c.end();
      s.stop();
    }
  });

  /**
   * The parts SQLOrbit's reading relies on, each shown to be played (not only accepted) by what the server returns, in every character set it accepts from a client
   * and in each listed sql_mode. A result that is not the expected one fails: an unexplained difference is never taken as agreement.
   */
  describe('the character roles the MySQL/MariaDB reading relies on, by what the server returns', () => {
    interface Role { role: string; sql: string; names: string[]; row: unknown[]; mode?: 'escapes' | 'ansi' | 'strings' | 'not-oracle'; mariadbOnly?: true }
    const ROLES: Role[] = [
      { role: "' quotes a literal, and '' is one quote in it", sql: "SELECT 'a''b' AS v, 2 AS w", names: ['v', 'w'], row: ["a'b", 2] },
      { role: 'comment openers, ; and other quotes in a literal are text', sql: `SELECT '# -- /* */ ; " \`' AS v, 2 AS w`, names: ['v', 'w'], row: ['# -- /* */ ; " `', 2] },
      { role: 'a backslash escapes a quote', sql: "SELECT 'a\\'b' AS v, 2 AS w", names: ['v', 'w'], row: ["a'b", 2], mode: 'escapes' },
      { role: 'a backslash escapes itself', sql: "SELECT 'a\\\\' AS v, 'b' AS w", names: ['v', 'w'], row: ['a\\', 'b'], mode: 'escapes' },
      { role: '" quotes a literal, and "" is one quote in it', sql: 'SELECT "a""b\'" AS v, 2 AS w', names: ['v', 'w'], row: ['a"b\'', 2], mode: 'strings' },
      { role: '" quotes a name under ANSI_QUOTES', sql: 'SELECT 1 AS "a""b\'", 2 AS w', names: ['a"b\'', 'w'], row: [1, 2], mode: 'ansi' },
      { role: 'a backtick quotes a name, and two are one in it', sql: "SELECT 1 AS `a``b'`, 2 AS w", names: ["a`b'", 'w'], row: [1, 2] },
      { role: '# starts a comment', sql: "SELECT 1 #' , 2 AS b\n AS v", names: ['v'], row: [1] },
      { role: '-- and a space start a comment', sql: "SELECT 1 -- ' , 2 AS b\n AS v", names: ['v'], row: [1] },
      { role: '-- and a tab start a comment', sql: "SELECT 1 --\t' , 2 AS b\n AS v", names: ['v'], row: [1] },
      { role: '-- and a control character start a comment', sql: "SELECT 1 --\x01' , 2 AS b\n AS v", names: ['v'], row: [1] },
      { role: '-- directly before a line end is a comment', sql: 'SELECT 1 --\n AS v', names: ['v'], row: [1] },
      { role: '-- and anything else are two minus signs', sql: 'SELECT 5--2 AS v', names: ['v'], row: [7] },
      { role: 'a line comment ends at LF, not at CR, VT or FF', sql: "SELECT 1 -- a\r, 2 AS b\v, 3 AS c\f, 4 AS d\n AS v", names: ['v'], row: [1] },
      { role: '/* */ is a comment, quotes in it included', sql: "SELECT 1 /* ' \" # -- */ AS v", names: ['v'], row: [1] },
      { role: '/*! */ is read as SQL', sql: "SELECT 1 AS v /*!, 'b' AS w */", names: ['v', 'w'], row: [1, 'b'] },
      { role: '/*M! */ is read as SQL', sql: "SELECT 1 AS v /*M!, 'b' AS w */", names: ['v', 'w'], row: [1, 'b'], mariadbOnly: true },
      { role: 'space, HT, LF, VT, FF and CR separate words', sql: 'SELECT\t1\nAS\vv\f,\r2 AS w', names: ['v', 'w'], row: [1, 2] },
      { role: 'digits, a point and an exponent make a number', sql: 'SELECT 1234567890 AS v, 2e2 AS w, .5 = 0.5 AS x', names: ['v', 'w', 'x'], row: [1234567890, 200, 1] },
      { role: '0x and 0b start a number', sql: 'SELECT 0x41 = \'A\' AS v, 0b11 + 0 AS w', names: ['v', 'w'], row: [1, 3] },
      { role: "N'', X'', B'' and a character set name are literal prefixes", sql: "SELECT N'a' AS v, X'41' = 'A' AS w, B'11' + 0 AS x, _latin1'b' AS y", names: ['v', 'w', 'x', 'y'], row: ['a', 1, 3, 'b'] },
      { role: 'letters, digits, _ and $ make a word', sql: 'SELECT 1 AS abcdefghijklmnopqrstuvwxyz_$0123456789, 2 AS ABCDEFGHIJKLMNOPQRSTUVWXYZ', names: ['abcdefghijklmnopqrstuvwxyz_$0123456789', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'], row: [1, 2] },
      { role: 'punctuation is no part of a word', sql: 'SELECT(1+2)*3-8/4 AS v,t.a=1 AS w,t.a<2 AS x,t.a>2 AS y,1&3 AS z,!0 AS n FROM(SELECT 1 AS a)t', names: ['v', 'w', 'x', 'y', 'z', 'n'], row: ['7.0000', 1, 1, 0, 1, 1] },
      // Under ORACLE the server keeps "%" for cursor attributes and refuses this; it is punctuation either way.
      { role: '% is an operator', sql: 'SELECT 7%5 AS v', names: ['v'], row: [2], mode: 'not-oracle' },
      { role: '@ starts a user variable, := assigns it', sql: 'SELECT @so_role:=5 AS v', names: ['v'], row: [5] },
    ];
    const MODES: Array<{ mode: string; ansi: boolean; escapes: boolean; mariadbOnly?: true }> = [
      { mode: '', ansi: false, escapes: true },
      { mode: 'ANSI_QUOTES', ansi: true, escapes: true },
      { mode: 'NO_BACKSLASH_ESCAPES', ansi: false, escapes: false },
      { mode: 'ORACLE', ansi: true, escapes: true, mariadbOnly: true },
      { mode: 'MSSQL', ansi: true, escapes: true, mariadbOnly: true },
    ];
    // The character set binary returns bytes. In swe7 these bytes stand for Swedish letters inside a value or a name; that they are inside one is what is checked.
    const SWE7: Record<string, string> = { '@': 'É', '[': 'Ä', '\\': 'Ö', ']': 'Å', '^': 'Ü', '`': 'é', '{': 'ä', '|': 'ö', '}': 'å', '~': 'ü' };
    const plain = (v: unknown): unknown => (typeof v === 'bigint' ? Number(v) : Buffer.isBuffer(v) ? v.toString('latin1') : v);
    const spelled = (charset: string, v: unknown): unknown => (charset === 'swe7' && typeof v === 'string' ? v.replace(/[@[\\\]^`{|}~]/g, (x) => SWE7[x] ?? x) : v);

    for (const m of MODES) {
      it(`sql_mode ${m.mode || 'as the server sets it'}${m.mariadbOnly ? ' (refused by MySQL)' : ''}: every role, in every client character set the server allows`, async () => {
        const c = await mysql.createConnection({ ...config, charset: 'UTF8MB4_GENERAL_CI', multipleStatements: true });
        try {
          await c.query("SET SESSION session_track_system_variables = ''");
          if (m.mode) {
            const set = await c.query(`SET SESSION sql_mode = '${m.mode}'`).then(() => true, () => false);
            assert.equal(set, !m.mariadbOnly || /mariadb/i.test(version), `${version}: ${m.mode}`);
            if (!set) return;
          }
          const names = ((await c.query('SELECT CHARACTER_SET_NAME AS n FROM information_schema.CHARACTER_SETS ORDER BY 1'))[0] as Array<{ n: string }>).map((r) => r.n);
          let checked = 0;
          for (const name of names) {
            if (!(await c.query(unseen(`SET character_set_client = ${name}`)).then(() => true, () => false))) {
              assert.match(name, /^(ucs2|utf16|utf16le|utf32)$/, 'only the wide sets are refused');
              continue;
            }
            checked++;
            for (const r of ROLES) {
              if ((r.mode === 'escapes' && !m.escapes) || (r.mode === 'ansi' && !m.ansi) || (r.mode === 'strings' && m.ansi) || (r.mode === 'not-oracle' && m.mode === 'ORACLE') || (r.mariadbOnly && !/mariadb/i.test(version))) continue;
              const [rows, fields] = await c.query({ sql: r.sql, rowsAsArray: true }).catch((e: { errno?: number }) => assert.fail(`${version}, ${name}: ${r.role}: error ${e.errno}`)) as unknown as [unknown[][], Array<{ name: string }>];
              assert.deepEqual([fields.map((f) => f.name), (rows[0] ?? []).map(plain), rows.length], [r.names.map((x) => spelled(name, x)), r.row.map((x) => spelled(name, x)), 1], `${version}, ${name}: ${r.role}`);
            }
            // ";" ends a statement; "?" is a parameter of a prepared one (binary protocol).
            const [both] = await c.query({ sql: "SELECT ';' AS v; SELECT 2 AS w", rowsAsArray: true });
            assert.deepEqual((both as unknown[][][]).map((x) => x.map((y) => y.map(plain))), [[[';']], [[2]]], `${version}, ${name}: ; separates statements`);
            const [bound] = await c.execute({ sql: "SELECT ? AS v, '?' AS w", rowsAsArray: true }, ['x']);
            assert.deepEqual((bound as unknown as unknown[][]).map((x) => x.map(plain)), [['x', '?']], `${version}, ${name}: ? is a parameter`);
          }
          assert.ok(checked > 30, `${checked} client character sets were checked`);
        } finally {
          await c.end();
        }
      });
    }
  });

  /**
   * DEL directly after "--" in each character set where the servers read it as no control character, and in two where they do. What SQLOrbit keeps does not depend
   * on which it is, nor on the server refusing the statement: nothing after the "--" is kept, in any statement family or way of running one.
   */
  describe('DEL after "--" is where reading ends, in every affected character set, statement family and execution mode', () => {
    const NOT_CONTROL = ['cp1251', 'cp1257', 'cp852', 'cp866', 'keybcs2', 'latin2', 'macce', 'macroman'];
    const REST = '/* rest redacted: ambiguous quoting */';
    // Three texts after "--" and DEL: a comment's; one that would open a literal; and a word that is inside a literal for a server that starts no comment.
    const TAILS = [`--\x7f ${C}\n`, `--\x7f'\n + LENGTH('${C}')`, `--\x7f' ${C}\n + LENGTH(' ${C} ')`];
    const FAMILIES: Array<[string, string]> = [
      ['SELECT', 'SELECT 1 '], ['INSERT', 'INSERT INTO so_del (n) SELECT 1 '], ['UPDATE', 'UPDATE so_del SET n = 1 '], ['DELETE', 'DELETE FROM so_del WHERE n = 1 '], ['SET', 'SET @so_del = 1 '], ['DO', 'DO 1 '],
    ];
    for (const charset of [...NOT_CONTROL, 'utf8mb4', 'latin1']) {
      it(`${charset}: the server ${NOT_CONTROL.includes(charset) ? 'refuses' : 'runs'} it, and nothing after "--" reaches an output`, async () => {
        const s = setup();
        const c = await mysql.createConnection({ ...config, charset: 'UTF8MB4_GENERAL_CI', multipleStatements: true });
        try {
          await c.query("SET SESSION session_track_system_variables = ''");
          await c.query('CREATE TEMPORARY TABLE so_del (n INT)');
          await c.query(unseen(`SET character_set_client = ${charset}`));
          const runs = !NOT_CONTROL.includes(charset);
          for (const tail of TAILS) {
            for (const [family, head] of FAMILIES) {
              for (const [how, sql, values] of [
                ['query', head + tail, undefined],
                ['batch', `SELECT 1; ${head}${tail}`, undefined],
                ['executable comment', `${head}/*! + 0 ${tail} */`, undefined],
              ] as Array<[string, string, unknown[] | undefined]>) {
                const r = await run(s, c, sql, values);
                assert.equal(r.accepted, runs, `${version}, ${charset}, ${family}, ${how}: ${JSON.stringify(sql)}`);
                assert.ok(!(await allOutputs(s, r.ctx)).toLowerCase().includes(C), `${charset}, ${family}, ${how}: ${r.stored}`);
                if (runs && how === 'query' && family === 'SELECT') assert.equal(r.stored, `SELECT ? ${REST}`);
              }
              // The binary protocol: prepared by the server from the same bytes.
              const ctx = s.lens.beginRequest('GET', '/x');
              const ran = await s.lens.context.run(ctx, () => c.execute(head + tail).then(() => true, () => false));
              s.lens.endRequest(ctx, 200, '/x');
              assert.equal(ran, runs, `${version}, ${charset}, ${family}, execute`);
              assert.ok(!(await allOutputs(s, ctx)).toLowerCase().includes(C), `${charset}, ${family}, execute`);
            }
          }
          // PREPARE from text. The text is a literal, in which DEL is a character like any other.
          for (const sql of [`PREPARE so_del FROM 'SELECT 1 --\x7f ${C}\n AS a'`]) {
            const r = await run(s, c, sql);
            assert.equal(r.accepted, runs, `${version}, ${charset}: PREPARE`);
            assert.ok(!(await allOutputs(s, r.ctx)).toLowerCase().includes(C), r.stored);
          }
          // Control: the same statement with a space keeps what follows the comment, so what is withheld above is withheld for the DEL.
          const control = await run(s, c, `SELECT 1 -- ${C}\n AS a`);
          assert.equal(control.accepted, true);
          assert.equal(control.stored, 'SELECT ? AS a');
        } finally {
          await c.end();
          s.stop();
        }
      });
    }
  });

  it('swe7, outside SET: no text value reaches an output in any statement family or execution mode, whatever its letters are taken for', async () => {
    const s = setup();
    const c = await mysql.createConnection({ ...config, charset: 'UTF8MB4_GENERAL_CI', multipleStatements: true });
    // "\" is a letter to MySQL alone, and "[" ends the reading: the names below use the letters both servers and the reading take in.
    const L = '~x{y}z^w';
    try {
      await c.query("SET SESSION session_track_system_variables = ''");
      await c.query(unseen('SET character_set_client = swe7'));
      await c.query(`CREATE TEMPORARY TABLE so_swe7 (n${L} VARCHAR(80), m INT)`);
      const statements: string[] = [
        `INSERT INTO so_swe7 (n${L}, m) VALUES ('${L}${C}', 1), ('${C}', 2)`,
        `UPDATE so_swe7 SET n${L} = '${C}${L}', m = m+1 WHERE n${L} = '${C}'`,
        `SELECT n${L}, m AS a${L} FROM so_swe7 WHERE n${L} LIKE '%${C}%' OR n${L} IN ('${L}', '${C}')`,
        `SELECT CONCAT(n${L}, '${C}', "${C}${L}") AS v FROM so_swe7 GROUP BY 1 HAVING v <> '${C}' ORDER BY v LIMIT 3`,
        `SELECT N'${C}~', _swe7'${C}{', X'7a71' AS v /* ${C}~ */ -- ~${C}`,
        `SELECT 1 AS a${L} /*!, '${C}~' AS b~ */`,
        `SELECT 1 AS ${'`'}a${L}${'`'}, '${C}' AS b # ~${C}`,
        `SELECT 1 AS a~; SELECT '${C}~' AS b{; DO LENGTH('~${C}')`,
        `SELECT * FROM (SELECT '${C}|~' AS a~ UNION ALL SELECT '~${C}') AS t~`,
        `DELETE FROM so_swe7 WHERE n${L} = '~${C}' OR m = 1`,
        `CREATE TEMPORARY TABLE so_swe7b (a~ VARCHAR(80) DEFAULT '${C}~' COMMENT '~${C}') COMMENT = '${C}{'`,
        `ALTER TABLE so_swe7b ADD COLUMN b~ VARCHAR(80) DEFAULT '~${C}', COMMENT = '~${C}'`,
        `PREPARE so_swe7p FROM 'SELECT ''${C}'' AS a'`,
        `SHOW TABLES LIKE '~${C}%'`,
        // "|" is a letter in the name of a user variable, and an operator elsewhere.
        `SELECT @a|b AS v, '${C}|' AS w`,
        `SET @a|b = '${C}|', @c = '|${C}'`,
      ];
      for (const sql of statements) {
        const r = await run(s, c, sql);
        assert.equal(r.accepted, true, `${version} must run this, or the test proves nothing: ${sql}`);
        assert.ok(!(await allOutputs(s, r.ctx)).toLowerCase().includes(C), `${sql} -> ${r.stored}`);
      }
      // Only MariaDB reads swe7's letters in the text of a PREPARE again; MySQL refuses it. The text is a literal to both.
      const nested = await run(s, c, `PREPARE so_swe7q FROM 'SELECT ''~${C}'' AS a~'`);
      assert.equal(nested.accepted, /mariadb/i.test(version), version);
      assert.ok(!(await allOutputs(s, nested.ctx)).toLowerCase().includes(C), nested.stored);
      for (const sql of statements.filter((q) => /^(SELECT|INSERT|UPDATE|DELETE)/.test(q) && !q.includes('; '))) {
        const ctx = s.lens.beginRequest('GET', '/x');
        const ran = await s.lens.context.run(ctx, () => c.execute(sql).then(() => true, () => false));
        s.lens.endRequest(ctx, 200, '/x');
        assert.equal(ran, true, `${version}: execute ${sql}`);
        assert.ok(!(await allOutputs(s, ctx)).toLowerCase().includes(C), sql);
      }
    } finally {
      await c.end();
      s.stop();
    }
  });

  it('swe7: "`" and "@" are letters in the name of a user variable, and a value after one reaches no output in any statement family or execution mode', async () => {
    const s = setup();
    const c = await mysql.createConnection({ ...config, charset: 'UTF8MB4_GENERAL_CI', multipleStatements: true });
    // A number needs no quotes, so nothing in the "quoted name" another character set reads there looks like a value.
    const N = '918273645';
    try {
      await c.query("SET SESSION session_track_system_variables = ''");
      await c.query('CREATE TEMPORARY TABLE so_var (m BIGINT)');
      await c.query(unseen('SET character_set_client = swe7'));
      for (const name of ['@a', '@a.b$1', '@1', '@.', '@~', '@|', '@a|x', '@a^{}]\\', '@a@', '@a@@b', '@@version, @a@b']) {
        for (const [sql, value] of [
          [`SELECT ${name}\`b, ${N} AS c, @d\``, true],
          [`SELECT 1 /*!, ${name}\`b, ${N} AS c, @d\` */`, true],
          [`SELECT ${name}\`b, '${C}${N}' AS c, @d\` /* ${N} */`, true],
          [`SELECT m FROM so_var WHERE m = ${N} OR m IN (${name}\`b, ${N}, @d\`)`, false],
          [`INSERT INTO so_var (m) SELECT ${N} FROM (SELECT ${name}\`b, ${N} AS c, @d\`) AS t`, false],
          [`DO ${name}\`b, ${N}, @d\``, false],
        ] as Array<[string, boolean]>) {
          const r = await run(s, c, sql);
          assert.equal(r.accepted, true, `${version} must run this, or the test proves nothing: ${sql}`);
          if (value) assert.ok(json(r.rows).includes(N), `${version} must read it as a value, or the test proves nothing: ${sql}`);
          assert.ok(!(await allOutputs(s, r.ctx)).includes(N), `${sql} -> ${r.stored}`);
          assert.match(r.stored ?? '', /^[^`]*\/\* (rest redacted: ambiguous quoting|statement withheld: not a recognized form) \*\/$/, sql);
          const ctx = s.lens.beginRequest('GET', '/x');
          const ran = await s.lens.context.run(ctx, () => c.execute(sql).then(() => true, () => false));
          s.lens.endRequest(ctx, 200, '/x');
          assert.equal(ran, true, `${version}: execute ${sql}`);
          assert.ok(!(await allOutputs(s, ctx)).includes(N), sql);
        }
      }
    } finally {
      await c.end();
      s.stop();
    }
  });

  /**
   * What mysql2 itself does once it follows a change (EBSA-001 amendment A9, rule R3 and K-D3): it encodes what follows in the new character set, refuses to send it, or
   * asks the server for the character set. SQLOrbit reads the characters the application wrote; the server reads the driver's bytes.
   */
  describe('mysql2 follows a change of the client character set', () => {
    it('in every client character set the server allows, no value or comment reaches an output, whether the driver sends, refuses or re-encodes the statement', async () => {
      const c0 = await mysql.createConnection(config);
      const names = ((await c0.query('SELECT CHARACTER_SET_NAME AS n FROM information_schema.CHARACTER_SETS ORDER BY 1'))[0] as Array<{ n: string }>).map((r) => r.n);
      await c0.end();
      let checked = 0;
      for (const name of names) {
        for (const tracked of [true, false]) {
          const s = setup();
          const c = await mysql.createConnection({ ...config, charset: 'UTF8MB4_GENERAL_CI' });
          c.on('error', () => undefined);
          try {
            if (!tracked) await c.query("SET SESSION session_track_system_variables = ''");
            if (!(await c.query(`SET NAMES ${name}`).then(() => true, () => false))) {
              assert.match(name, /^(ucs2|utf16|utf16le|utf32)$/, 'only the wide sets are refused');
              continue;
            }
            checked++;
            const statements = [...LEAKS.map(([, sql]) => sql), `SELECT '${C}' AS a /* ${C} */`, `SELECT 1 -- it's ${C}\n AS a`, `SET @so = '${C}'`, `SET default_storage_engine = innodb~${C}`, `SET default_storage_engine = innodb-${C}`, `SELECT 'é ${C}' AS a, '${C}' AS b`];
            for (const sql of statements) {
              const r = await run(s, c, sql);
              assert.ok(!(await allOutputs(s, r.ctx)).toLowerCase().includes(C), `${version}, ${name}: ${sql} -> ${r.stored}`);
              // One row per statement of the application: what the driver asks the server on its own account is not recorded as the request's.
              assert.equal(s.lens.request(r.ctx.id)?.queries.length, 1, `${version}, ${name}: ${sql}`);
            }
          } finally {
            c.destroy();
            s.stop();
          }
        }
      }
      assert.ok(checked > 60, `${checked} connections were checked`);
    });

    it('NO_BACKSLASH_ESCAPES (GHSA-f763-mv98-7rv9): a bound value stays a value for the server, and reaches no output', async () => {
      const s = setup();
      const c = await mysql.createConnection({ ...config, charset: 'UTF8MB4_GENERAL_CI' });
      try {
        await c.query("SET SESSION sql_mode = 'NO_BACKSLASH_ESCAPES'");
        for (const value of [`x\\' UNION SELECT '${C}' -- `, `x' OR '${C}' = '${C}`, `${C}\\`, `${C}"\\'`]) {
          const r = await run(s, c, 'SELECT ? AS v', [value]);
          assert.deepEqual(r.rows, [{ v: value }], `${version}: the server must read the value whole, and nothing else`);
          assert.ok(!(await allOutputs(s, r.ctx)).toLowerCase().includes(C), r.stored);
        }
      } finally {
        await c.end();
        s.stop();
      }
    });

    it('armscii8 (K-D3): "(", ")", ",", "-" and "." are sent as other bytes, which the server refuses outside a literal, a comment or a quoted name', async () => {
      const s = setup();
      const c = await mysql.createConnection({ ...config, charset: 'UTF8MB4_GENERAL_CI' });
      const plain = await mysql.createConnection({ ...config, charset: 'UTF8MB4_GENERAL_CI' });
      try {
        await c.query('SET NAMES armscii8');
        for (const x of ['(', ')', ',', '-', '.']) {
          for (const sql of [`SELECT 1 AS a${x}b`, `SELECT 1 ${x} 2`, `SELECT 1 AS ${x}b`, `SELECT @a${x}b`, `SET @x = a${x}b`]) {
            const e = await c.query(sql).then(() => undefined, (err: { errno?: number }) => err.errno);
            assert.equal(e, 1064, `${version}: ${sql}`);
          }
          const inside = await run(s, c, `SELECT 'a${x}${C}' AS v /* ${x}${C} */`);
          assert.equal(inside.accepted, true, `${version}: ${x}`);
          assert.equal(inside.stored, 'SELECT ? AS v');
        }
        // The server starts no comment at this "--", so to it the marker is in a literal. SQLOrbit reads a comment there, and the marker as a name.
        const sql = `SELECT 1 AS a -- = '\n , ${C} AS b # '`;
        const refused = await run(s, c, sql);
        assert.equal(refused.accepted, false, `${version}: ${sql}`);
        assert.equal(refused.stored, '/* failed statements: SQL withheld */');
        assert.ok(!(await allOutputs(s, refused.ctx)).toLowerCase().includes(C));
        // Control: on utf8mb4 the same text differs only in the comment, and a name is shown.
        const control = await run(s, plain, `SELECT 1 AS a -- = '\n , 2 AS ${C} # '`);
        assert.equal(control.stored, `SELECT ? AS a, ? AS ${C}`);
      } finally {
        await c.end();
        await plain.end();
        s.stop();
      }
    });
  });

  after(() => undefined);
});
