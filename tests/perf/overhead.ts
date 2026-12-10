import 'reflect-metadata';
import { performance } from 'node:perf_hooks';
import { SQLOrbit, normalizeSql } from '@sqlorbit/core';
import { createSQLOrbitSubscriber } from '@sqlorbit/typeorm';
import { Column, DataSource, Entity, PrimaryGeneratedColumn, type EntitySubscriberInterface } from 'typeorm';
import { silentLogger, testDb } from '../support/db';

/**
 * Overhead measurements. Numbers depend on hardware and load; treat them as
 * order-of-magnitude indications for this machine, not guarantees.
 *
 *   npm run bench   (starts a disposable MariaDB container)
 */

@Entity('perf_item')
class Item {
  @PrimaryGeneratedColumn()
  id!: number;

  @Column({ type: 'varchar', length: 100 })
  name!: string;
}

const TYPICAL_SELECT =
  'SELECT `Item`.`id` AS `Item_id`, `Item`.`name` AS `Item_name`, `Item`.`createdAt` AS `Item_createdAt`, `Item__Item_owner`.`id` AS `Item__Item_owner_id`, ' +
  '`Item__Item_owner`.`email` AS `Item__Item_owner_email` FROM `item` `Item` LEFT JOIN `user` `Item__Item_owner` ON `Item__Item_owner`.`id`=`Item`.`ownerId` ' +
  'WHERE ((`Item`.`id` = ?)) AND ((`Item`.`status` IN (?, ?, ?))) ORDER BY `Item`.`createdAt` DESC LIMIT 1';

function micro(label: string, iterations: number, fn: (i: number) => void): void {
  for (let i = 0; i < Math.min(2000, iterations); i++) fn(i); // warm-up
  const t0 = performance.now();
  for (let i = 0; i < iterations; i++) fn(i);
  const us = ((performance.now() - t0) * 1000) / iterations;
  console.log(`  ${label.padEnd(58)} ${us.toFixed(2).padStart(8)} µs/op`);
}

function stats(samples: number[]) {
  const s = [...samples].sort((a, b) => a - b);
  const p = (q: number) => s[Math.min(s.length - 1, Math.ceil(q * s.length) - 1)] as number;
  return { mean: s.reduce((a, b) => a + b, 0) / s.length, p50: p(0.5), p95: p(0.95) };
}

async function main(): Promise<void> {
  console.log(`Node ${process.version} on ${process.platform}/${process.arch}`);
  console.log('\n1) Hot path micro-benchmarks (no database)');
  micro('normalizeSql(typical TypeORM SELECT, 480 chars)', 50_000, () => normalizeSql(TYPICAL_SELECT, { dialect: 'mysql' }));
  const enabled = new SQLOrbit({ enabled: true, maxEvents: 5000 }, silentLogger, { NODE_ENV: 'test' });
  const ctx = enabled.beginRequest('GET', '/items/1');
  micro('record() enabled, inside a request (normalize+hash+store)', 50_000, (i) =>
    enabled.record({ sql: TYPICAL_SELECT, parameters: [i, 'a', 'b', 'c'], durationMs: 1, startedAt: Date.now(), engine: 'mariadb', source: 'bench', context: ctx }),
  );
  const sampled = new SQLOrbit({ enabled: true, sampleRate: 0 }, silentLogger, { NODE_ENV: 'test' });
  micro('record() enabled, sampled out (sampleRate 0)', 200_000, (i) =>
    sampled.record({ sql: TYPICAL_SELECT, parameters: [i], durationMs: 1, startedAt: Date.now(), engine: 'mariadb', source: 'bench', context: null }),
  );
  const disabled = new SQLOrbit({}, silentLogger, { NODE_ENV: 'production' });
  micro('record() disabled', 1_000_000, (i) =>
    disabled.record({ sql: TYPICAL_SELECT, parameters: [i], durationMs: 1, startedAt: 0, engine: 'mariadb', source: 'bench' }),
  );
  const t0 = performance.now();
  enabled.snapshot();
  console.log(`  ${'snapshot() over 5000 retained events'.padEnd(58)} ${(performance.now() - t0).toFixed(1).padStart(8)} ms`);

  const gc = (globalThis as { gc?: () => void }).gc;
  if (gc) {
    const lens = new SQLOrbit({ enabled: true, maxEvents: 5000 }, silentLogger, { NODE_ENV: 'test' });
    gc();
    const before = process.memoryUsage().heapUsed;
    for (let r = 0; r < 5000; r++) {
      const c = lens.beginRequest('GET', `/items/${r}`);
      lens.record({ sql: `${TYPICAL_SELECT} /* shape ${r % 200} */`, parameters: [r], durationMs: 1, startedAt: Date.now(), engine: 'mariadb', source: 'bench', context: c });
      lens.endRequest(c, 200, '/items/:id');
    }
    gc();
    const mb = (process.memoryUsage().heapUsed - before) / 1024 / 1024;
    console.log(`  ${'heap for 5000 events + 2000 requests (200 shapes)'.padEnd(58)} ${mb.toFixed(2).padStart(8)} MB`);
  }

  const db = testDb();
  if (!db) {
    console.log('\n2) Database round trip: skipped (no SO_TEST_DB_* settings; use "npm run bench")');
    return;
  }
  console.log('\n2) Real MariaDB round trips: repository.findOneBy({ id }) sequentially, interleaved rounds');
  const lens = new SQLOrbit({ enabled: true }, silentLogger, { NODE_ENV: 'test' });
  const off = new SQLOrbit({}, silentLogger, { NODE_ENV: 'production' });
  const modes: Array<[string, Array<new () => EntitySubscriberInterface>, SQLOrbit | undefined]> = [
    ['no SQLOrbit subscriber', [], undefined],
    ['SQLOrbit disabled (hookless subscriber)', [createSQLOrbitSubscriber(off)], undefined],
    ['SQLOrbit enabled, inside a request', [createSQLOrbitSubscriber(lens)], lens],
  ];
  const sources: DataSource[] = [];
  for (const [, subscribers] of modes) {
    const ds = new DataSource({ type: 'mariadb', ...db, entities: [Item], synchronize: sources.length === 0, dropSchema: sources.length === 0, subscribers, logging: false, poolSize: 1 });
    await ds.initialize();
    sources.push(ds);
  }
  await sources[0]!.getRepository(Item).save(Array.from({ length: 100 }, (_, i) => ({ name: `item ${i}` })));
  const samples: number[][] = modes.map(() => []);
  const ROUNDS = 10;
  const PER_ROUND = 300;
  for (let round = 0; round < ROUNDS; round++) {
    for (let m = 0; m < modes.length; m++) {
      const ds = sources[m]!;
      const runner = async () => {
        for (let i = 0; i < PER_ROUND; i++) {
          const t = performance.now();
          await ds.getRepository(Item).findOneBy({ id: (i % 100) + 1 });
          if (round > 0) samples[m]!.push(performance.now() - t); // round 0 = warm-up
        }
      };
      const l = modes[m]![2];
      if (l) {
        const c = l.beginRequest('GET', '/bench');
        await l.context.run(c, runner);
        l.endRequest(c, 200, '/bench');
      } else {
        await runner();
      }
    }
  }
  const base = stats(samples[0]!);
  for (let m = 0; m < modes.length; m++) {
    const st = stats(samples[m]!);
    const delta = st.mean - base.mean;
    console.log(
      `  ${modes[m]![0].padEnd(42)} mean ${(st.mean * 1000).toFixed(0).padStart(5)} µs  p50 ${(st.p50 * 1000).toFixed(0).padStart(5)} µs  ` +
        `p95 ${(st.p95 * 1000).toFixed(0).padStart(5)} µs  Δmean ${delta >= 0 ? '+' : ''}${(delta * 1000).toFixed(0)} µs (${((delta / base.mean) * 100).toFixed(1)}%)`,
    );
  }
  console.log(`  (${(ROUNDS - 1) * PER_ROUND} measured queries per mode; captured by SQLOrbit: ${lens.store.counters.captured})`);
  for (const ds of sources) await ds.destroy();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
