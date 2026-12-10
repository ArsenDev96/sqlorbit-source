import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { sql } from 'drizzle-orm';
import { drizzle as drizzleSqlite } from 'drizzle-orm/better-sqlite3';
import { SQLOrbit } from '@sqlorbit/core';
import { instrumentDrizzle } from '@sqlorbit/drizzle';

/**
 * G1 verification finding G1-09: when another library wrapped better-sqlite3's prepare() after
 * SQLOrbit, releasing and attaching SQLOrbit again made its wrapper call the other wrapper, which
 * called SQLOrbit's again: every prepare() then overflowed the stack until the process restarted.
 */
const silent = { warn: () => undefined, error: () => undefined };
const lensOf = () => new SQLOrbit({ enabled: true }, silent, { NODE_ENV: 'test' });

/** What a second instrumentation library does: wraps whatever prepare is installed now. */
function wrapPrepare(database: Database.Database, calls: { n: number }): void {
  const previous = database.prepare;
  database.prepare = function (this: Database.Database, ...args: unknown[]) {
    calls.n++;
    return (previous as (...a: unknown[]) => Database.Statement).apply(this, args);
  } as typeof database.prepare;
}

describe('G1-09: attaching again under another prepare() wrapper', () => {
  it('attach, foreign wrapper, release, attach: queries work and are recorded once', () => {
    const database = new Database(':memory:');
    const db = drizzleSqlite(database);
    const first = lensOf();
    const release = instrumentDrizzle(db, first);
    const foreign = { n: 0 };
    wrapPrepare(database, foreign);
    release();
    const second = lensOf();
    const releaseAgain = instrumentDrizzle(db, second);
    assert.deepEqual(db.all(sql`SELECT 1 AS x`), [{ x: 1 }]);
    assert.equal(second.store.eventCount, 1, 'recorded exactly once');
    assert.equal(foreign.n, 1, 'the other library still sees the call');
    releaseAgain();
    assert.deepEqual(db.all(sql`SELECT 2 AS x`), [{ x: 2 }]);
    assert.equal(second.store.eventCount, 1, 'not recorded after release');
    database.close();
  });

  it('repeated attach/release cycles with wrappers in between never recurse or double-record', () => {
    const database = new Database(':memory:');
    const db = drizzleSqlite(database);
    const foreign = { n: 0 };
    for (let cycle = 0; cycle < 6; cycle++) {
      const lens = lensOf();
      const release = instrumentDrizzle(db, lens);
      if (cycle % 2 === 0) wrapPrepare(database, foreign);
      assert.deepEqual(db.all(sql`SELECT ${cycle} AS x`), [{ x: cycle }]);
      assert.equal(lens.store.eventCount, 1, `cycle ${cycle}`);
      release();
      lens.close();
    }
    assert.deepEqual(db.all(sql`SELECT 9 AS x`), [{ x: 9 }]);
    database.close();
  });

  it('closing one SQLOrbit while another is attached keeps the other recording', () => {
    const database = new Database(':memory:');
    const db = drizzleSqlite(database);
    const a = lensOf();
    const b = lensOf();
    instrumentDrizzle(db, a);
    wrapPrepare(database, { n: 0 });
    instrumentDrizzle(db, b);
    a.close();
    db.all(sql`SELECT 1`);
    assert.equal(a.store.eventCount, 0);
    assert.equal(b.store.eventCount, 1);
    b.close();
    database.close();
  });
});
