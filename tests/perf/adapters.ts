import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import Database from 'better-sqlite3';
import { sql as dsql, type SQL } from 'drizzle-orm';
import { drizzle as drizzleBetterSqlite } from 'drizzle-orm/better-sqlite3';
import { drizzle as drizzlePg } from 'drizzle-orm/node-postgres';
import { knex, type Knex } from 'knex';
import { CompiledQuery, Kysely, PostgresDialect, SqliteDialect } from 'kysely';
import { createPool as createMysqlPool } from 'mysql2';
import pg from 'pg';
import { QueryTypes, Sequelize } from 'sequelize';
import { DataSource } from 'typeorm';
import { PrismaPg } from '@prisma/adapter-pg';
import { DefaultLogger, EntitySchema, type LoggerOptions } from '@mikro-orm/core';
import { MikroORM } from '@mikro-orm/postgresql';
import { SQLOrbit } from '@sqlorbit/core';
import { instrumentDrizzle } from '@sqlorbit/drizzle';
import { instrumentKnex } from '@sqlorbit/knex';
import { instrumentKysely } from '@sqlorbit/kysely';
import { instrumentMikroOrm } from '@sqlorbit/mikro-orm';
import { instrumentMysql2 } from '@sqlorbit/mysql2';
import { instrumentPg } from '@sqlorbit/pg';
import { instrumentPrisma } from '@sqlorbit/prisma';
import { instrumentSequelize } from '@sqlorbit/sequelize';
import { instrumentDataSource } from '@sqlorbit/typeorm';
import { silentLogger, testDb, testPg } from '../support/db';

/**
 * Per-adapter overhead: SQLOrbit disabled vs enabled (vs enabled with an overlapping driver
 * adapter, i.e. the hand-off path), on real PostgreSQL, MariaDB and SQLite.
 *
 * Each adapter runs in its own child process. Per round, each mode is set up from scratch,
 * warmed up, measured and torn down; modes are interleaved and their order rotates every round,
 * so drift (Docker networking, CPU frequency) affects all modes alike and the comparison is paired
 * per round. In enabled modes every operation runs in its own request scope (one query per
 * request: the most expensive case), with default options (no sampling, all analysis on).
 *
 *   npm run bench:adapters        (starts disposable PostgreSQL and MariaDB containers)
 *   SO_BENCH_ONLY=pg,knex SO_BENCH_ROUNDS=5 SO_BENCH_DURATION_MS=1000 npm run bench:adapters
 *
 * Measured per mode and round:
 *   - latency of sequential operations (small: one row by primary key; large: a ~2 KB statement
 *     with 51 parameters returning 50 rows): p50, p95, p99;
 *   - closed-loop throughput at concurrency 1, 8 and 32 (pool size 10), and the process CPU time
 *     per operation during it (user + system), which excludes the database's own work.
 */

const ROUNDS = Number(process.env.SO_BENCH_ROUNDS ?? 5);
const LATENCY_SMALL = Number(process.env.SO_BENCH_QUERIES ?? 300);
const LATENCY_LARGE = Math.max(30, Math.round(LATENCY_SMALL / 3));
const DURATION_MS = Number(process.env.SO_BENCH_DURATION_MS ?? 1000);
const CONCURRENCY = [1, 8, 32];
const POOL = 10;
const ROWS = 1000;

type Size = 'small' | 'large';
type Op = (i: number, size: Size) => Promise<unknown>;
interface Instance {
  op: Op;
  stop(): Promise<void>;
}
interface Bench {
  name: string;
  db: 'postgres' | 'mariadb' | 'sqlite';
  /** Adapter label of the single-adapter mode, and of the overlapping driver adapter if any. */
  adapter: string;
  overlap?: string;
  /** `withDriver`: also attach the driver adapter under the builder (the hand-off path). */
  setup(lens: SQLOrbit, withDriver: boolean): Promise<Instance>;
}

// ---------------------------------------------------------------------------------------------
// Statements
// ---------------------------------------------------------------------------------------------

const COLUMNS = Array.from({ length: 60 }, (_, i) => `name AS c${i}`).join(', ');
const IDS = 50;
/** `ph(n)` renders the n-th placeholder (1-based). */
const smallSql = (ph: (n: number) => string) => `SELECT id, name FROM bench_item WHERE id = ${ph(1)}`;
const largeSql = (ph: (n: number) => string) =>
  `SELECT id, payload, ${COLUMNS} FROM bench_item WHERE id IN (${Array.from({ length: IDS }, (_, k) => ph(k + 1)).join(', ')}) AND name LIKE ${ph(IDS + 1)} ORDER BY id LIMIT 50`;
const smallParams = (i: number) => [(i % ROWS) + 1];
const largeParams = (i: number) => [...Array.from({ length: IDS }, (_, k) => ((i + k * 17) % ROWS) + 1), 'item-%'];
const dollar = (n: number) => `$${n}`;
const question = () => '?';
const SQL_TEXT = {
  dollar: { small: smallSql(dollar), large: largeSql(dollar) },
  question: { small: smallSql(question), large: largeSql(question) },
};
const params = (i: number, size: Size) => (size === 'small' ? smallParams(i) : largeParams(i));

function drizzleStatement(i: number, size: Size): SQL {
  if (size === 'small') return dsql`SELECT id, name FROM bench_item WHERE id = ${smallParams(i)[0]}`;
  const p = largeParams(i);
  const ids = dsql.join(p.slice(0, IDS).map((v) => dsql`${v}`), dsql`, `);
  return dsql`SELECT id, payload, ${dsql.raw(COLUMNS)} FROM bench_item WHERE id IN (${ids}) AND name LIKE ${p[IDS]} ORDER BY id LIMIT 50`;
}

// ---------------------------------------------------------------------------------------------
// Adapters
// ---------------------------------------------------------------------------------------------

const pgConf = testPg();
const myConf = testDb();
const pgUrl = pgConf && `postgresql://${encodeURIComponent(pgConf.user)}:${encodeURIComponent(pgConf.password)}@${pgConf.host}:${pgConf.port}/${pgConf.database}`;
const newPgPool = () => new pg.Pool({ ...pgConf!, max: POOL });
const myOptions = () => ({ host: myConf!.host, port: myConf!.port, user: myConf!.username, password: myConf!.password, database: myConf!.database });
const GENERATED = process.env.SO_PRISMA_GENERATED ?? join(__dirname, '..', '..', '..', 'tests', '.prisma-generated');
const SQLITE_FILE = join(__dirname, '..', '..', '..', 'tests', 'perf', '.bench.sqlite');
const knexPgOptions = (lens: SQLOrbit, withDriver: boolean): Knex.Config => ({
  client: 'pg',
  connection: { ...pgConf! },
  pool: { min: 0, max: POOL, ...(withDriver ? { afterCreate: (c: pg.Client, done: (e: null, c: pg.Client) => void) => (instrumentPg(c, lens), done(null, c)) } : {}) },
});

const BENCHES: Bench[] = [
  {
    name: 'pg',
    db: 'postgres',
    adapter: 'pg',
    async setup(lens) {
      const pool = newPgPool();
      instrumentPg(pool, lens);
      return { op: (i, s) => pool.query(SQL_TEXT.dollar[s], params(i, s)), stop: () => pool.end() };
    },
  },
  {
    name: 'mysql2',
    db: 'mariadb',
    adapter: 'mysql2',
    async setup(lens) {
      const pool = createMysqlPool({ ...myOptions(), connectionLimit: POOL }).promise();
      const dispose = instrumentMysql2(lens, { engine: 'mariadb' });
      return { op: (i, s) => pool.query(SQL_TEXT.question[s], params(i, s)), stop: async () => (dispose(), await pool.end()) };
    },
  },
  {
    name: 'knex',
    db: 'postgres',
    adapter: 'knex',
    overlap: 'pg',
    async setup(lens, withDriver) {
      const db = knex(knexPgOptions(lens, withDriver));
      instrumentKnex(db, lens);
      return { op: (i, s) => db.raw(SQL_TEXT.question[s], params(i, s)), stop: () => db.destroy() };
    },
  },
  {
    name: 'knex-mysql2',
    db: 'mariadb',
    adapter: 'knex',
    overlap: 'mysql2',
    async setup(lens, withDriver) {
      const db = knex({ client: 'mysql2', connection: myOptions(), pool: { min: 0, max: POOL } });
      instrumentKnex(db, lens);
      const dispose = withDriver ? instrumentMysql2(lens, { engine: 'mariadb' }) : () => undefined;
      return { op: (i, s) => db.raw(SQL_TEXT.question[s], params(i, s)), stop: async () => (dispose(), await db.destroy()) };
    },
  },
  {
    name: 'sequelize',
    db: 'postgres',
    adapter: 'sequelize',
    overlap: 'pg',
    async setup(lens, withDriver) {
      const sequelize = new Sequelize({ dialect: 'postgres', host: pgConf!.host, port: pgConf!.port, username: pgConf!.user, password: pgConf!.password, database: pgConf!.database, logging: false, pool: { min: 0, max: POOL } });
      if (withDriver) sequelize.addHook('afterConnect', (c) => void instrumentPg(c as pg.Client, lens));
      instrumentSequelize(sequelize, lens);
      return { op: (i, s) => sequelize.query(SQL_TEXT.dollar[s], { bind: params(i, s), type: QueryTypes.SELECT }), stop: () => sequelize.close() };
    },
  },
  {
    name: 'kysely',
    db: 'postgres',
    adapter: 'kysely',
    overlap: 'pg',
    async setup(lens, withDriver) {
      const pool = newPgPool();
      if (withDriver) instrumentPg(pool, lens);
      const db = new Kysely<any>({ dialect: instrumentKysely(lens).dialect(new PostgresDialect({ pool })) });
      return { op: (i, s) => db.executeQuery(CompiledQuery.raw(SQL_TEXT.dollar[s], params(i, s))), stop: () => db.destroy() };
    },
  },
  {
    name: 'prisma',
    db: 'postgres',
    adapter: 'prisma',
    overlap: 'pg',
    async setup(lens, withDriver) {
      const pool = newPgPool();
      if (withDriver) instrumentPg(pool, lens);
      const so = instrumentPrisma(lens);
      const { PrismaClient } = require(join(GENERATED, 'pg')) as { PrismaClient: new (o: object) => any };
      const base = new PrismaClient({ adapter: so.adapter(new PrismaPg(pool)) });
      // As an application would: the extension is applied in both modes (empty when disabled).
      const prisma = base.$extends(so.extension);
      return { op: (i, s) => prisma.$queryRawUnsafe(SQL_TEXT.dollar[s], ...params(i, s)), stop: async () => (await prisma.$disconnect(), await pool.end()) };
    },
  },
  {
    name: 'mikro-orm',
    db: 'postgres',
    adapter: 'mikro-orm',
    async setup(lens) {
      const so = instrumentMikroOrm(lens, { engine: 'postgresql', loggerFactory: (o: LoggerOptions) => new DefaultLogger(o) });
      const orm = await MikroORM.init({ host: pgConf!.host, port: pgConf!.port, user: pgConf!.user, password: pgConf!.password, dbName: pgConf!.database, entities: [BenchSchema], loggerFactory: so.loggerFactory, pool: { min: 0, max: POOL } } as never);
      return { op: (i, s) => orm.em.fork().execute(SQL_TEXT.question[s], params(i, s)), stop: () => orm.close() };
    },
  },
  {
    name: 'drizzle',
    db: 'postgres',
    adapter: 'drizzle',
    async setup(lens) {
      const pool = newPgPool();
      const db = drizzlePg({ client: pool });
      instrumentDrizzle(db, lens);
      return { op: (i, s) => db.execute(drizzleStatement(i, s)), stop: () => pool.end() };
    },
  },
  {
    name: 'typeorm',
    db: 'postgres',
    adapter: 'typeorm',
    async setup(lens) {
      const ds = new DataSource({ type: 'postgres', host: pgConf!.host, port: pgConf!.port, username: pgConf!.user, password: pgConf!.password, database: pgConf!.database, poolSize: POOL, logging: false });
      await ds.initialize();
      instrumentDataSource(ds, lens);
      return { op: (i, s) => ds.query(SQL_TEXT.dollar[s], params(i, s)), stop: () => ds.destroy() };
    },
  },
  {
    name: 'drizzle-sqlite',
    db: 'sqlite',
    adapter: 'drizzle',
    async setup(lens) {
      const database = new Database(SQLITE_FILE);
      const db = drizzleBetterSqlite({ client: database });
      instrumentDrizzle(db, lens);
      return { op: async (i, s) => db.all(drizzleStatement(i, s)), stop: async () => void database.close() };
    },
  },
  {
    name: 'kysely-sqlite',
    db: 'sqlite',
    adapter: 'kysely',
    async setup(lens) {
      const database = new Database(SQLITE_FILE);
      const db = new Kysely<any>({ dialect: instrumentKysely(lens).dialect(new SqliteDialect({ database })) });
      return { op: (i, s) => db.executeQuery(CompiledQuery.raw(SQL_TEXT.question[s], params(i, s))), stop: () => db.destroy() };
    },
  },
];

const BenchSchema = new EntitySchema<{ id: number; name: string }>({
  name: 'BenchItem',
  tableName: 'bench_item',
  properties: { id: { type: 'number', primary: true }, name: { type: 'string' } },
});

// ---------------------------------------------------------------------------------------------
// Measurement
// ---------------------------------------------------------------------------------------------

interface ModeResult {
  latency: Record<Size, number[]>;
  /** Per round: operations per second and CPU µs per operation, per concurrency. */
  throughput: Record<number, { opsPerSec: number[]; cpuUsPerOp: number[] }>;
  /** Per round: queries the SQLOrbit instance captured / operations executed. */
  captured: number[];
  executed: number[];
}

const newLens = (enabled: boolean) =>
  enabled ? new SQLOrbit({ enabled: true }, silentLogger, { NODE_ENV: 'test' }) : new SQLOrbit({}, silentLogger, { NODE_ENV: 'production' });

/** Runs one operation, in its own request scope when SQLOrbit is enabled. */
function inRequest(lens: SQLOrbit, op: Op, i: number, size: Size): Promise<unknown> {
  if (!lens.enabled) return op(i, size);
  const ctx = lens.beginRequest('GET', '/bench');
  return lens.context.run(ctx, async () => {
    try {
      return await op(i, size);
    } finally {
      lens.endRequest(ctx, 200, '/bench');
    }
  });
}

async function measureMode(bench: Bench, mode: { enabled: boolean; withDriver: boolean }, result: ModeResult, round: number): Promise<void> {
  const lens = newLens(mode.enabled);
  const instance = await bench.setup(lens, mode.withDriver);
  let executed = 0;
  const run = (i: number, size: Size) => {
    executed++;
    return inRequest(lens, instance.op, i, size);
  };
  try {
    for (let i = 0; i < 100; i++) await run(i, 'small');
    for (let i = 0; i < 20; i++) await run(i, 'large');
    for (const [size, n] of [['small', LATENCY_SMALL], ['large', LATENCY_LARGE]] as const) {
      for (let i = 0; i < n; i++) {
        const t = performance.now();
        await run(round * 7919 + i, size);
        result.latency[size].push(performance.now() - t);
      }
    }
    for (const c of CONCURRENCY) {
      let done = 0;
      const deadline = performance.now() + DURATION_MS;
      const cpu0 = process.cpuUsage();
      const t0 = performance.now();
      await Promise.all(
        Array.from({ length: c }, async (_, w) => {
          for (let i = w; performance.now() < deadline; i += c) {
            await run(i, 'small');
            done++;
          }
        }),
      );
      const elapsed = (performance.now() - t0) / 1000;
      const cpu = process.cpuUsage(cpu0);
      const slot = (result.throughput[c] ??= { opsPerSec: [], cpuUsPerOp: [] });
      slot.opsPerSec.push(done / elapsed);
      slot.cpuUsPerOp.push((cpu.user + cpu.system) / done);
    }
    result.captured.push(lens.store.counters.captured);
    result.executed.push(executed);
  } finally {
    lens.close();
    await instance.stop();
  }
}

async function prepare(bench: Bench): Promise<void> {
  const rows = Array.from({ length: ROWS }, (_, k) => [k + 1, `item-${k + 1}`, `payload-${k + 1}-${'p'.repeat(180)}`]);
  if (bench.db === 'postgres') {
    const pool = new pg.Pool({ ...pgConf!, max: 1 });
    await pool.query('drop table if exists bench_item');
    await pool.query('create table bench_item (id int primary key, name varchar(64) not null, payload varchar(255) not null)');
    await pool.query('insert into bench_item select g, \'item-\' || g, \'payload-\' || g || \'-\' || repeat(\'p\', 180) from generate_series(1, $1) g', [ROWS]);
    await pool.end();
  } else if (bench.db === 'mariadb') {
    const pool = createMysqlPool({ ...myOptions(), connectionLimit: 1 }).promise();
    await pool.query('drop table if exists bench_item');
    await pool.query('create table bench_item (id int primary key, name varchar(64) not null, payload varchar(255) not null)');
    await pool.query('insert into bench_item (id, name, payload) values ?', [rows]);
    await pool.end();
  } else {
    const database = new Database(SQLITE_FILE);
    database.exec('drop table if exists bench_item; create table bench_item (id integer primary key, name text not null, payload text not null)');
    const insert = database.prepare('insert into bench_item (id, name, payload) values (?, ?, ?)');
    database.transaction(() => rows.forEach((r) => insert.run(...r)))();
    database.close();
  }
}

async function child(name: string): Promise<void> {
  const bench = BENCHES.find((b) => b.name === name)!;
  await prepare(bench);
  const modes = [
    { name: 'disabled', enabled: false, withDriver: !!bench.overlap },
    { name: bench.adapter, enabled: true, withDriver: false },
    ...(bench.overlap ? [{ name: `${bench.adapter}+${bench.overlap}`, enabled: true, withDriver: true }] : []),
  ];
  const results: Record<string, ModeResult> = Object.fromEntries(modes.map((m) => [m.name, { latency: { small: [], large: [] }, throughput: {}, captured: [], executed: [] }]));
  const roundLatency: Record<string, number[]> = Object.fromEntries(modes.map((m) => [m.name, []]));
  for (let round = 0; round < ROUNDS; round++) {
    const order = modes.map((_, k) => modes[(k + round) % modes.length]!);
    for (const mode of order) {
      const before = results[mode.name]!.latency.small.length;
      await measureMode(bench, mode, results[mode.name]!, round);
      roundLatency[mode.name]!.push(median(results[mode.name]!.latency.small.slice(before)));
    }
  }
  process.stdout.write(`@@RESULT ${JSON.stringify({ bench: bench.name, db: bench.db, modes: modes.map((m) => m.name), results, roundLatency })}\n`);
}

// ---------------------------------------------------------------------------------------------
// Statistics and report
// ---------------------------------------------------------------------------------------------

function quantile(values: number[], q: number): number {
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil(q * s.length) - 1))] ?? NaN;
}
const median = (v: number[]) => quantile(v, 0.5);
const range = (v: number[]) => `${Math.min(...v).toFixed(0)}–${Math.max(...v).toFixed(0)}`;
const us = (ms: number) => (ms * 1000).toFixed(0);

interface ChildResult {
  bench: string;
  db: string;
  modes: string[];
  results: Record<string, ModeResult>;
  roundLatency: Record<string, number[]>;
}

function report(all: ChildResult[]): void {
  console.log(`\nNode ${process.version}, ${process.platform}/${process.arch}; ${ROUNDS} rounds; ${LATENCY_SMALL} small + ${LATENCY_LARGE} large sequential operations and ${DURATION_MS} ms per concurrency level, per mode and round.\n`);
  console.log('Latency (µs, sequential, pooled over rounds) and paired Δp50 vs disabled (median of per-round differences, range):\n');
  console.log('| Adapter | DB | Mode | small p50 | p95 | p99 | Δp50 (range) | large p50 | p95 | p99 | captured / executed |');
  console.log('|---|---|---|---|---|---|---|---|---|---|---|');
  for (const r of all) {
    for (const m of r.modes) {
      const L = r.results[m]!.latency;
      const diffs = r.roundLatency[m]!.map((v, k) => (v - r.roundLatency['disabled']![k]!) * 1000);
      const delta = m === 'disabled' ? '–' : `${median(diffs) >= 0 ? '+' : ''}${median(diffs).toFixed(0)} (${range(diffs)})`;
      const cap = r.results[m]!.captured.reduce((a, b) => a + b, 0);
      const exe = r.results[m]!.executed.reduce((a, b) => a + b, 0);
      console.log(`| ${r.bench} | ${r.db} | ${m} | ${us(median(L.small))} | ${us(quantile(L.small, 0.95))} | ${us(quantile(L.small, 0.99))} | ${delta} | ${us(median(L.large))} | ${us(quantile(L.large, 0.95))} | ${us(quantile(L.large, 0.99))} | ${m === 'disabled' ? `– / ${exe}` : `${cap} / ${exe}`} |`);
    }
  }
  console.log('\nThroughput (operations/s, median of rounds) and process CPU per operation (µs, median of rounds; range):\n');
  console.log(`| Adapter | Mode | ${CONCURRENCY.map((c) => `c=${c} ops/s | c=${c} CPU µs/op`).join(' | ')} |`);
  console.log(`|---|---|${CONCURRENCY.map(() => '---|---').join('|')}|`);
  for (const r of all) {
    for (const m of r.modes) {
      const t = r.results[m]!.throughput;
      const cells = CONCURRENCY.map((c) => `${median(t[c]!.opsPerSec).toFixed(0)} | ${median(t[c]!.cpuUsPerOp).toFixed(0)} (${range(t[c]!.cpuUsPerOp)})`);
      console.log(`| ${r.bench} | ${m} | ${cells.join(' | ')} |`);
    }
  }
}

async function main(): Promise<void> {
  const only = process.env.SO_BENCH_CHILD;
  if (only) return child(only);
  const wanted = (process.env.SO_BENCH_ONLY ?? BENCHES.map((b) => b.name).join(',')).split(',').map((s) => s.trim());
  const all: ChildResult[] = [];
  for (const name of wanted) {
    const bench = BENCHES.find((b) => b.name === name);
    if (!bench) throw new Error(`unknown benchmark ${name}; one of ${BENCHES.map((b) => b.name).join(', ')}`);
    if ((bench.db === 'postgres' && !pgConf) || (bench.db === 'mariadb' && !myConf)) {
      console.log(`skipped ${name}: no ${bench.db} settings`);
      continue;
    }
    const t0 = performance.now();
    const out = spawnSync(process.execPath, [__filename], { env: { ...process.env, SO_BENCH_CHILD: name }, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
    const line = out.stdout.split('\n').find((l) => l.startsWith('@@RESULT '));
    if (out.status !== 0 || !line) {
      console.error(`benchmark ${name} failed (exit ${out.status}):\n${out.stderr}\n${out.stdout.slice(-2000)}`);
      process.exitCode = 1;
      continue;
    }
    all.push(JSON.parse(line.slice('@@RESULT '.length)) as ChildResult);
    console.log(`${name}: done in ${((performance.now() - t0) / 1000).toFixed(0)} s`);
  }
  const dir = join(__dirname, '..', '..', '..', 'tests', 'perf', '.results');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `adapters-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  writeFileSync(file, JSON.stringify({ node: process.version, platform: process.platform, rounds: ROUNDS, durationMs: DURATION_MS, results: all }));
  console.log(`raw results: ${file}`);
  report(all);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
