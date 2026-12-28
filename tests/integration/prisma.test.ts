import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { PrismaMariaDb } from '@prisma/adapter-mariadb';
import { PrismaPg } from '@prisma/adapter-pg';
import { SQLOrbit, type QueryEvent, type RequestContext } from '@sqlorbit/core';
import { instrumentPg } from '@sqlorbit/pg';
import { instrumentPrisma, type PrismaAdapterFactoryLike } from '@sqlorbit/prisma';
import { PG_SKIP_REASON, SKIP_REASON, silentLogger, testDb, testPg } from '../support/db';

// Clients from tests/support/prisma-generate.mjs (run by pretest:integration; the compat runner points elsewhere).
const GENERATED = process.env.SO_PRISMA_GENERATED ?? join(__dirname, '..', '..', '..', 'tests', '.prisma-generated');
const PRISMA_VERSION = (require('@prisma/client/package.json') as { version: string }).version;
const PRISMA_MAJOR = Number(PRISMA_VERSION.split('.')[0]);
// The generated clients are untyped here: the same test runs against Prisma 6 and 7 clients.
type Client = any;
const clientClass = (name: string): new (options: object) => Client => (require(join(GENERATED, name)) as { PrismaClient: new (options: object) => Client }).PrismaClient;

const newLens = (options = {}) => new SQLOrbit({ enabled: true, ...options }, silentLogger, { NODE_ENV: 'test' });
const events = (lens: SQLOrbit): QueryEvent[] => lens.store.getEvents();
const ofRequest = (lens: SQLOrbit, ctx: RequestContext | null) => events(lens).filter((e) => (e.request ?? null) === ctx);

async function inRequest<T>(lens: SQLOrbit, path: string, fn: () => Promise<T>) {
  const ctx = lens.beginRequest('GET', path);
  const result = await lens.context.run(ctx, fn);
  lens.endRequest(ctx, 200, path);
  return { ctx, result };
}

const pgConf = testPg();
const myConf = testDb();
const pgUrl = pgConf && `postgresql://${encodeURIComponent(pgConf.user)}:${encodeURIComponent(pgConf.password)}@${pgConf.host}:${pgConf.port}/${pgConf.database}`;

interface Target {
  name: string;
  skip: string | false;
  engine: string;
  client: string;
  adapter: () => PrismaAdapterFactoryLike;
  sleep: (seconds: number) => string;
}

const TARGETS: Target[] = [
  {
    name: 'PostgreSQL (@prisma/adapter-pg)',
    skip: pgConf ? false : PG_SKIP_REASON,
    engine: 'postgresql',
    client: 'pg',
    adapter: () => new PrismaPg({ connectionString: pgUrl, max: 2 }),
    sleep: (s) => `select pg_sleep(${s})::text as slept`, // void cannot be deserialized by $queryRaw
  },
  {
    name: 'MariaDB (@prisma/adapter-mariadb)',
    skip: myConf ? false : SKIP_REASON,
    engine: 'mariadb',
    client: 'mysql',
    adapter: () => new PrismaMariaDb({ host: myConf?.host, port: myConf?.port, user: myConf?.username, password: myConf?.password, database: myConf?.database, connectionLimit: 2 }),
    sleep: (s) => `select sleep(${s})`,
  },
];

for (const t of TARGETS) {
  describe(`@sqlorbit/prisma (Prisma ${PRISMA_VERSION}) against ${t.name}`, { skip: t.skip }, () => {
    const PrismaClient = t.skip ? undefined : clientClass(t.client);
    /** A client with SQLOrbit (both parts) or without; `extra` are the application's own options. */
    const open = (lens?: SQLOrbit, extra: object = {}) => {
      const so = lens ? instrumentPrisma(lens) : undefined;
      const base = new PrismaClient!({ adapter: so ? so.adapter(t.adapter()) : t.adapter(), ...extra });
      return { prisma: so ? base.$extends(so.extension) : base, base, so };
    };
    let plain: Client;
    before(async () => {
      plain = open().prisma;
      await plain.$executeRawUnsafe('drop table if exists pl_tag');
      await plain.$executeRawUnsafe('drop table if exists pl_item');
      await plain.$executeRawUnsafe('create table pl_item (id int primary key, name varchar(50) not null unique, secret varchar(50))');
      await plain.$executeRawUnsafe('create table pl_tag (id int primary key, item_id int not null references pl_item(id), label varchar(50) not null)');
      await plain.item.createMany({ data: Array.from({ length: 8 }, (_, i) => ({ id: i + 1, name: `item-${i + 1}`, secret: `hunter2-${i + 1}` })) });
    });
    after(async () => {
      await plain.$executeRawUnsafe('drop table pl_tag');
      await plain.$executeRawUnsafe('drop table pl_item');
      await plain.$disconnect();
    });

    it('records nothing when SQLOrbit is disabled (adapter returned unchanged, extension empty)', async () => {
      const off = new SQLOrbit({ enabled: false }, silentLogger, { NODE_ENV: 'test' });
      const so = instrumentPrisma(off);
      const factory = t.adapter();
      assert.equal(so.adapter(factory), factory);
      const prisma = new PrismaClient!({ adapter: factory }).$extends(so.extension);
      try {
        assert.equal((await prisma.item.findMany()).length, 8);
        assert.equal(events(off).length, 0);
      } finally {
        await prisma.$disconnect();
      }
    });

    it('records model operations, relations and raw queries statement by statement, with results identical to uninstrumented Prisma', async () => {
      const work = async (prisma: Client, id: number) => {
        const out: unknown[] = [];
        out.push(await prisma.item.findMany({ where: { id: { lte: 3 } }, orderBy: { id: 'asc' } }));
        out.push(await prisma.item.findUnique({ where: { name: 'item-4' } }));
        out.push(await prisma.item.count({ where: { secret: { startsWith: 'hunter2' } } }));
        out.push(await prisma.$queryRaw`select name from pl_item where secret = ${'hunter2-5'}`);
        out.push(await prisma.item.create({ data: { id, name: `new-${id}`, secret: 'hunter2-new', tags: { create: [{ id, label: 'hunter2-tag' }] } } }));
        out.push(await prisma.item.findMany({ where: { id }, include: { tags: true } }));
        out.push(await prisma.item.update({ where: { id }, data: { secret: 'hunter2-upd' } }));
        out.push(await prisma.$executeRaw`update pl_item set secret = ${'hunter2-raw'} where id = ${id}`);
        out.push(await prisma.tag.deleteMany({ where: { itemId: id } }));
        out.push(await prisma.item.delete({ where: { id } }));
        return JSON.stringify(out, (_k, v: unknown) => (typeof v === 'bigint' ? Number(v) : v));
      };
      const expected = await work(plain, 100);
      const lens = newLens();
      const { prisma, so } = open(lens);
      try {
        const { ctx, result } = await inRequest(lens, '/items', () => work(prisma, 100));
        assert.equal(result, expected);
        const recorded = ofRequest(lens, ctx);
        assert.equal(recorded.length, events(lens).length, 'every statement attributed to the request');
        const types = new Set(recorded.map((e) => e.info.statementType));
        for (const type of ['SELECT', 'INSERT', 'UPDATE', 'DELETE'] as const) assert.ok(types.has(type), `${type} recorded: ${[...types].join(',')}`);
        assert.ok(recorded.length >= 10, `${recorded.length} statements for 10 operations (nested create and include run several)`);
        assert.ok(recorded.every((e) => e.success && e.source === 'prisma' && e.engine === t.engine && e.durationMs > 0));
        assert.ok(recorded.some((e) => e.info.sql.includes('pl_tag') && e.info.statementType === 'INSERT'), 'the nested create\'s second statement');
        const text = JSON.stringify(events(lens).map((e) => e.info.sql)) + JSON.stringify(lens.snapshot());
        assert.ok(!text.includes('hunter2') && !text.includes('new-100') && !text.includes('item-4'), 'no values stored');
        assert.equal(so!.stats().failed, 0);
        assert.equal(so!.stats().unattributed, 0);
      } finally {
        lens.close();
        await prisma.$disconnect();
      }
    });

    it('records failures classified from the database code; the application gets the same Prisma error; no values or driver text stored', async () => {
      const fail = async (prisma: Client) => {
        const errors: string[] = [];
        for (const op of [() => prisma.item.create({ data: { id: 200, name: 'item-1', secret: 'hunter2-dup' } }), () => prisma.$queryRawUnsafe('selec name from pl_item')]) {
          await op().then(
            () => errors.push('no error'),
            (e: Error & { code?: string }) => errors.push(`${e.constructor.name} ${e.code}: ${e.message.replace(/\s+/g, ' ').slice(-120)}`),
          );
        }
        return errors;
      };
      const expected = await fail(plain);
      assert.match(expected[0] ?? '', /^PrismaClientKnownRequestError P2002/);
      assert.match(expected[1] ?? '', /^PrismaClientKnownRequestError P2010/);
      const lens = newLens();
      const { prisma, so } = open(lens);
      try {
        assert.deepEqual(await fail(prisma), expected);
        const failed = events(lens).filter((e) => !e.success);
        assert.deepEqual(failed.map((e) => [e.info.statementType, e.error?.category]), [['INSERT', 'constraint'], ['OTHER', 'syntax']]);
        if (t.engine === 'postgresql') assert.deepEqual(failed.map((e) => e.error?.code), ['23505', '42601']);
        else assert.deepEqual(failed.map((e) => e.error?.errno), [1062, 1064]);
        assert.equal(so!.stats().failed, 2);
        const text = JSON.stringify(lens.snapshot()) + JSON.stringify(events(lens));
        // The drivers' own messages ("duplicate key value" / "Duplicate entry 'value'", "at or near" / "right syntax to use"),
        // not SQLOrbit's fixed descriptions.
        assert.ok(!text.includes('hunter2') && !/duplicate key value|duplicate entry '|at or near|right syntax/i.test(text), 'neither values nor driver messages stored');
      } finally {
        lens.close();
        await prisma.$disconnect();
      }
    });

    it('transactions keep their outcome; their statements and COMMIT/ROLLBACK are attributed to the request; BEGIN is not recorded', async () => {
      const lens = newLens();
      const { prisma, so } = open(lens);
      try {
        const { ctx } = await inRequest(lens, '/tx', async () => {
          await prisma.$transaction(async (tx: Client) => {
            await tx.item.create({ data: { id: 300, name: 'tx-commit' } });
            await tx.item.findMany({ where: { id: 300 } });
          });
          await prisma
            .$transaction(async (tx: Client) => {
              await tx.item.create({ data: { id: 301, name: 'tx-throw' } });
              throw new Error('abort');
            })
            .catch(() => undefined);
          await prisma.$transaction([prisma.item.findMany({ where: { id: 1 } }), prisma.item.count(), prisma.item.updateMany({ where: { id: 2 }, data: { secret: 'hunter2-2' } })]);
        });
        const ids = (await plain.item.findMany({ where: { id: { gte: 300 } } })).map((i: { id: number }) => i.id);
        assert.deepEqual(ids, [300], 'commit kept, rollback undone');
        const mine = ofRequest(lens, ctx).map((e) => e.info.sql);
        assert.equal(mine.length, events(lens).length);
        assert.equal(mine.filter((s) => s === 'COMMIT').length, 2, mine.join(' | '));
        assert.equal(mine.filter((s) => s === 'ROLLBACK').length, 1);
        assert.ok(!mine.some((s) => /^(BEGIN|START TRANSACTION)/i.test(s)), 'BEGIN runs inside the adapter');
        assert.equal(so!.stats().transactions, 3);
        await plain.item.delete({ where: { id: 300 } });
      } finally {
        lens.close();
        await prisma.$disconnect();
      }
    });

    it('attributes every statement to its own request: 20 concurrent requests on a 2-connection pool', async () => {
      const lens = newLens();
      const { prisma, so } = open(lens);
      try {
        const contexts = await Promise.all(
          Array.from({ length: 20 }, async (_, i) => {
            const { ctx } = await inRequest(lens, `/r/${i}`, async () => {
              await delay(Math.random() * 10);
              await prisma.item.findMany({ where: { id: (i % 8) + 1 } });
              await prisma.$queryRawUnsafe(`select $1 as r${i}`.replace('$1', t.engine === 'postgresql' ? '$1::int' : '?'), i);
              await prisma.$transaction(async (tx: Client) => tx.$queryRawUnsafe(`select ${i} as t${i}`));
            });
            return ctx;
          }),
        );
        for (const [i, ctx] of contexts.entries()) {
          const mine = ofRequest(lens, ctx).map((e) => e.info.sql);
          assert.equal(mine.length, 4, `request ${i}: ${mine.join(' | ')}`);
          assert.ok(mine[1]?.endsWith(`AS r${i}`) && mine[2]?.endsWith(`AS t${i}`) && mine[3] === 'COMMIT', `request ${i}: ${mine.join(' | ')}`);
        }
        assert.equal(ofRequest(lens, null).length, 0);
        assert.equal(so!.stats().unattributed, 0);
      } finally {
        lens.close();
        await prisma.$disconnect();
      }
    });

    it('Prisma batches findUnique of several requests in one turn: recorded without a request, never under the wrong one', async () => {
      const lens = newLens();
      const { prisma, so } = open(lens);
      try {
        // Prisma promises are lazy: they start where they are awaited, so each request awaits its own.
        const merged = await Promise.all([1, 2, 3, 4].map((id) => inRequest(lens, `/m/${id}`, async () => await prisma.item.findUnique({ where: { id } }))));
        assert.deepEqual(merged.map((m) => m.result?.id), [1, 2, 3, 4]);
        const own = await inRequest(lens, '/own', () => Promise.all([1, 2, 3, 4].map((id) => prisma.item.findUnique({ where: { id } }))));
        const cross = await Promise.all([
          inRequest(lens, '/x', async () => await prisma.item.findUnique({ where: { id: 1 } })),
          inRequest(lens, '/y', async () => await prisma.item.findUnique({ where: { name: 'item-2' } })),
        ]);
        assert.ok(merged.every((m) => ofRequest(lens, m.ctx).length === 0));
        assert.ok(cross.every((m) => ofRequest(lens, m.ctx).length === 0));
        assert.deepEqual(ofRequest(lens, own.ctx).map((e) => /IN \(\.\.\.\)/.test(e.info.sql)), [true], 'one merged statement, its own');
        assert.equal(ofRequest(lens, null).length, 3, 'one merged statement and the two cross-dispatched ones');
        assert.equal(so!.stats().unattributed, 3);
      } finally {
        lens.close();
        await prisma.$disconnect();
      }
    });

    it('identifies N+1 and slow statements per endpoint', async () => {
      const lens = newLens({ slowQueryThresholdMs: 100 });
      const { prisma } = open(lens);
      try {
        const { ctx } = await inRequest(lens, '/orders', async () => {
          const items = await prisma.item.findMany({ select: { id: true }, orderBy: { id: 'asc' } });
          for (const item of items) await prisma.item.findUnique({ where: { id: item.id }, select: { secret: true } });
          await prisma.$queryRawUnsafe(t.sleep(0.15));
        });
        const snap = lens.snapshot();
        assert.ok(snap.warnings.some((w) => w.kind === 'possible-n-plus-one' && w.endpoint === 'GET /orders'));
        // A duration is wall-clock time, so no statement has an upper bound on a loaded machine: the slow statements
        // are checked one by one against their own measured durations, not counted against an assumed total.
        const recorded = events(lens);
        const sleeps = recorded.filter((e) => /sleep/i.test(e.info.sql));
        assert.equal(sleeps.length, 1, 'the one designated slow statement');
        const slow = sleeps[0]!;
        assert.ok(slow.slow && slow.durationMs >= 145 && slow.durationMs < 1000, `slow statement ${slow.durationMs}`);
        assert.equal(slow.request, ctx, 'attributed to its request');
        for (const e of recorded) assert.equal(e.slow, e.durationMs >= 100, `${e.info.sql}: ${e.durationMs} ms`);
        assert.equal(snap.summary.slowQueries, recorded.filter((e) => e.slow).length);
        assert.equal(snap.endpoints.find((x) => x.endpoint === 'GET /orders')?.slowQueries, recorded.filter((e) => e.slow && e.request === ctx).length);
        assert.ok(!JSON.stringify(snap).includes('hunter2'));
      } finally {
        lens.close();
        await prisma.$disconnect();
      }
    });

    it('outside a transaction, a statement\'s duration includes waiting for a pooled connection', async () => {
      const lens = newLens();
      const { prisma } = open(lens);
      try {
        await Promise.all([prisma.$queryRawUnsafe(t.sleep(0.05)), prisma.$queryRawUnsafe(t.sleep(0.05))]); // open both connections
        // Prisma promises are lazy: then() starts them.
        const busy = [prisma.$queryRawUnsafe(t.sleep(0.3)), prisma.$queryRawUnsafe(t.sleep(0.3))].map((p: Promise<unknown>) => p.then((r) => r));
        await delay(50);
        await prisma.$queryRawUnsafe('select 1 as waited');
        await Promise.all(busy);
        const waited = events(lens).find((e) => e.info.sql.endsWith('AS waited'));
        assert.ok(waited && waited.durationMs >= 200, `recorded ${waited?.durationMs} ms for a statement that itself takes ~1 ms`);
      } finally {
        lens.close();
        await prisma.$disconnect();
      }
    });

    it('leaves the application\'s own Prisma logging unchanged; close() stops recording and disconnects nothing', async () => {
      const run = async (instrument: boolean) => {
        const lens = newLens();
        const { prisma, base } = open(instrument ? lens : undefined, { log: [{ emit: 'event', level: 'query' }] });
        const logged: string[] = [];
        base.$on('query', (e: { query: string }) => logged.push(e.query));
        try {
          await prisma.item.findMany({ where: { name: 'item-2' } });
          lens.close();
          const after = await prisma.item.count();
          return { logged, after, recorded: events(lens).length };
        } finally {
          await prisma.$disconnect();
        }
      };
      const plainRun = await run(false);
      const instrumented = await run(true);
      assert.deepEqual(instrumented.logged, plainRun.logged);
      assert.equal(instrumented.after, 8, 'the client keeps working after close()');
      assert.equal(instrumented.recorded, 1, 'the statement after close() is not recorded');
    });

    it('several clients on one SQLOrbit; results and errors unchanged when SQLOrbit fails internally', async () => {
      const lens = newLens();
      const a = open(lens);
      const b = open(lens);
      try {
        const { ctx } = await inRequest(lens, '/two', () => Promise.all([a.prisma.item.count(), b.prisma.item.findMany({ where: { id: 1 } })]));
        assert.equal(ofRequest(lens, ctx).length, 2);
        lens.record = () => {
          throw new Error('injected');
        };
        assert.equal((await a.prisma.item.findMany()).length, 8);
        await assert.rejects(b.prisma.$queryRawUnsafe('selec 1'), (e: Error & { code?: string }) => e.code === 'P2010');
      } finally {
        lens.close();
        await a.prisma.$disconnect();
        await b.prisma.$disconnect();
      }
    });
  });
}

describe('@sqlorbit/prisma with @sqlorbit/pg', { skip: pgConf ? false : PG_SKIP_REASON }, () => {
  const PrismaClient = pgConf ? clientClass('pg') : undefined;
  const pool = () => new pg.Pool({ host: pgConf?.host, port: pgConf?.port, user: pgConf?.user, password: pgConf?.password, database: pgConf?.database, max: 2 });
  const setup = pool();
  before(async () => {
    await setup.query('drop table if exists pl_tag; drop table if exists pl_item');
    await setup.query('create table pl_item (id int primary key, name varchar(50) not null unique, secret varchar(50))');
    await setup.query('create table pl_tag (id int primary key, item_id int not null references pl_item(id), label varchar(50) not null)');
    await setup.query("insert into pl_item select g, 'item-' || g, 'hunter2-' || g from generate_series(1, 8) g");
  });
  after(async () => {
    await setup.query('drop table pl_tag; drop table pl_item');
    await setup.end();
  });

  it('an independent observer on the pool sees exactly the recorded statements, plus BEGIN', async () => {
    const lens = newLens();
    const observer = newLens();
    const p = pool();
    instrumentPg(p, observer);
    const so = instrumentPrisma(lens);
    const prisma = new PrismaClient!({ adapter: so.adapter(new PrismaPg(p)) }).$extends(so.extension);
    try {
      await inRequest(lens, '/all', async () => {
        await prisma.item.findMany({ where: { id: { lte: 2 } }, include: { tags: true } });
        await prisma.$transaction(async (tx: Client) => {
          await tx.item.update({ where: { id: 1 }, data: { secret: 'hunter2-1' } });
        }, { isolationLevel: 'Serializable' });
        await prisma.$queryRaw`select ${'hunter2'}::text as v`;
      });
      const seen = events(observer).map((e) => e.info.sql);
      const recorded = events(lens).map((e) => e.info.sql);
      assert.deepEqual(seen.filter((s) => !/^(BEGIN|SET TRANSACTION)/.test(s)), recorded);
      assert.ok(seen.includes('BEGIN'));
    } finally {
      lens.close();
      observer.close();
      await prisma.$disconnect();
      await p.end();
    }
  });

  it('on the same SQLOrbit, each statement is recorded once (by @sqlorbit/pg) with Prisma\'s attribution; other pool queries are unaffected', async () => {
    const lens = newLens();
    const p = pool();
    instrumentPg(p, lens);
    const so = instrumentPrisma(lens);
    const prisma = new PrismaClient!({ adapter: so.adapter(new PrismaPg(p)) }).$extends(so.extension);
    try {
      const { ctx } = await inRequest(lens, '/both', async () => {
        await prisma.item.findMany({ where: { id: 1 } });
        await prisma.$queryRaw`select 1 as same`;
        await p.query('select 1 as same'); // identical text, unrelated: recorded by @sqlorbit/pg as usual
      });
      const merged = await Promise.all([1, 2].map((id) => inRequest(lens, `/m/${id}`, async () => await prisma.item.findUnique({ where: { id } }))));
      const mine = ofRequest(lens, ctx);
      assert.deepEqual(mine.map((e) => [e.source, e.info.statementType]), [['pg', 'SELECT'], ['pg', 'SELECT'], ['pg', 'SELECT']]);
      assert.ok(merged.every((m) => ofRequest(lens, m.ctx).length === 0), 'the merged statement keeps Prisma\'s "no request"');
      assert.equal(events(lens).filter((e) => e.source === 'prisma').length, 0);
      assert.equal(so.stats().handedOff, 3);
    } finally {
      lens.close();
      await prisma.$disconnect();
      await p.end();
    }
  });
});

describe('@sqlorbit/prisma with Prisma 6\'s default (Rust) engine', { skip: PRISMA_MAJOR === 6 && pgConf && existsSync(join(GENERATED, 'pg-library')) ? false : 'Prisma 6 compatibility run only' }, () => {
  it('records statements, but without a request: the engine calls the adapter without the caller\'s async context', async () => {
    const lens = newLens();
    const so = instrumentPrisma(lens);
    const PrismaClient = clientClass('pg-library');
    const prisma = new PrismaClient({ adapter: so.adapter(new PrismaPg({ connectionString: pgUrl, max: 2 })) }).$extends(so.extension);
    try {
      await prisma.$executeRawUnsafe('create table if not exists pl_lib (id int primary key)');
      const { ctx } = await inRequest(lens, '/lib', async () => {
        await prisma.$queryRawUnsafe('select count(*) from pl_lib');
        await prisma.$queryRawUnsafe('select 1 as two');
      });
      assert.ok(events(lens).length >= 3);
      assert.equal(ofRequest(lens, ctx).length, 0);
      await prisma.$executeRawUnsafe('drop table pl_lib');
    } finally {
      lens.close();
      await prisma.$disconnect();
    }
  });
});
