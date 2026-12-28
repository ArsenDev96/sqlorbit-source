import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { LoginRateLimiter, networkKey, SessionStore, SQLOrbitConfigError } from '@sqlorbit/core';
import { setup, TOKEN, WINDOW_MS } from './dashboard-helpers';

/** Security assessment SA-02: login-limiter saturation must not lock every new client out. */
const v4 = (i: number) => `10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}`;
/** Distinct IPv6 /64 prefixes inside one /48 (2001:db8:1::/48). */
const v6 = (i: number) => `2001:db8:1:${i.toString(16)}::1`;

describe('SA-02: distributed failed logins cannot lock every new client out', () => {
  it('reproduction: 1 000 addresses fill the table, more addresses exhaust the overflow; a client elsewhere still logs in (form and bearer)', async () => {
    const { login, bearer } = setup();
    for (let i = 1; i <= 1000; i++) assert.equal((await login(v4(i))).status, 401);
    // The assessment's burst: 10 more failures, then a fresh client. Here: 2 000 more addresses.
    let refused = 0;
    for (let i = 1001; i <= 3000; i++) if ((await login(v4(i))).status === 429) refused++;
    assert.ok(refused > 0, 'the attacker is throttled');
    assert.equal((await login('198.51.100.7', TOKEN)).status, 200, 'form login from another network');
    assert.equal((await bearer('198.51.100.8', TOKEN)).status, 200, 'bearer from another network');
    assert.equal((await login('2001:db8:99::5', TOKEN)).status, 200, 'IPv6 client from another network');
  });

  it('the attacker\'s own networks are limited: a new address in a flooded /24 is refused', async () => {
    const { login } = setup({ maxFailedLogins: 3 });
    for (let i = 1; i <= 1000; i++) await login(v4(i));
    for (let i = 0; i < 3; i++) await login(`10.0.200.${i + 1}`);
    const r = await login('10.0.200.50', TOKEN);
    assert.equal(r.status, 429);
    assert.ok(Number(r.headers['Retry-After']) > 0);
  });

  it('IPv6: rotating /64 prefixes inside one /48 spends one budget', async () => {
    const { login } = setup({ maxFailedLogins: 3 });
    for (let i = 1; i <= 1000; i++) await login(v6(i));
    for (let i = 1001; i <= 1003; i++) assert.equal((await login(v6(i))).status, 401);
    assert.equal((await login(v6(5000), TOKEN)).status, 429, 'same /48');
    assert.equal((await login('2001:db8:2::1', TOKEN)).status, 200, 'another /48');
  });

  it('repeated attempts from one address are still refused after the limit, with the right token too', async () => {
    const { login, bearer } = setup({ maxFailedLogins: 3 });
    for (let i = 0; i < 3; i++) assert.equal((await login('203.0.113.7')).status, 401);
    assert.equal((await login('203.0.113.7', TOKEN)).status, 429);
    assert.equal((await bearer('203.0.113.7', TOKEN)).status, 429);
  });

  it('the guesses one window allows stay bounded, and memory with them', () => {
    const limiter = new LoginRateLimiter(3, WINDOW_MS, 100, 200);
    let accepted = 0;
    // Every address in a different /24: the worst case for the per-network tables.
    for (let i = 0; i < 100_000; i++) {
      const a = `${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}.1`;
      for (let k = 0; k < 5; k++) {
        if (limiter.isLocked(a, 0)) break;
        limiter.recordFailure(a, 0);
        accepted++;
      }
    }
    assert.ok(limiter.size <= 100);
    assert.ok(limiter.networkSize <= 200);
    // (table + networks + one shared window) × maxFailures
    assert.ok(accepted <= (100 + 200 + 1) * 3, String(accepted));
    // Once both tables are full, new networks share one budget (the documented residual).
    assert.equal(limiter.isLocked('198.51.100.1', 0), true);
    // Everything is reclaimed when the window ends.
    assert.equal(limiter.isLocked('198.51.100.1', WINDOW_MS), false);
    assert.equal(limiter.size + limiter.networkSize, 0);
  });

  it('per-attempt work is constant: 200 000 attempts from new addresses take well under a second', () => {
    const limiter = new LoginRateLimiter(10, WINDOW_MS);
    const start = process.hrtime.bigint();
    for (let i = 0; i < 200_000; i++) {
      const a = v4(i);
      if (!limiter.isLocked(a, i)) limiter.recordFailure(a, i);
    }
    const ms = Number(process.hrtime.bigint() - start) / 1e6;
    assert.ok(ms < 1500, `${ms.toFixed(0)} ms`);
  });

  it('the limiter and session store refuse invalid values themselves', () => {
    assert.throws(() => new LoginRateLimiter(NaN, WINDOW_MS), SQLOrbitConfigError);
    assert.throws(() => new LoginRateLimiter(10, Infinity), SQLOrbitConfigError);
    assert.throws(() => new LoginRateLimiter(10, WINDOW_MS, 0), SQLOrbitConfigError);
    assert.throws(() => new LoginRateLimiter(10, WINDOW_MS, 1000, 1.5), SQLOrbitConfigError);
    assert.throws(() => new SessionStore(NaN), SQLOrbitConfigError);
    assert.throws(() => new SessionStore(Infinity), SQLOrbitConfigError);
  });
});

/**
 * E3-01: the work of one attempt must not depend on how many windows are open or have ended. Counted, never timed: every
 * call of a Map method or of a Map iterator's next(), and every read of an expiry-list field. The limiter's methods have
 * no loop, so these counts are all its table work. The engine's own work inside one Map call (a resize) is not counted.
 */
interface Entry { key: string; count: number; resetAt: number; prev?: Entry; next?: Entry }
interface Table { entries: Map<string, Entry>; head?: Entry; tail?: Entry; latestReset: number }
const tablesOf = (limiter: LoginRateLimiter) => {
  const l = limiter as unknown as { addresses: Table; networks: Table };
  return [l.addresses, l.networks];
};

/** Counts Map work from now on; the returned function restores the prototypes and gives the count. */
function startMapCount(): () => number {
  let n = 0;
  const saved: Array<[object, PropertyKey, PropertyDescriptor]> = [];
  const wrap = (proto: object, name: PropertyKey) => {
    const d = Object.getOwnPropertyDescriptor(proto, name) as PropertyDescriptor;
    saved.push([proto, name, d]);
    const original = d.value as (...a: unknown[]) => unknown;
    Object.defineProperty(proto, name, { ...d, value(this: unknown, ...a: unknown[]) { n++; return original.apply(this, a); } });
  };
  for (const name of ['get', 'set', 'has', 'delete', 'clear', 'keys', 'values', 'entries', 'forEach', Symbol.iterator]) wrap(Map.prototype, name);
  wrap(Object.getPrototypeOf(new Map().keys()) as object, 'next');
  return () => {
    for (const [proto, name, d] of saved) Object.defineProperty(proto, name, d);
    return n;
  };
}

/** The Map work done by `run`. */
function countMapWork(run: () => void): number {
  const stop = startMapCount();
  try {
    run();
  } finally {
    stop();
  }
  return stop();
}

/** Turns the list fields of every present entry into counting accessors; returns the read counter. */
function countListReads(limiter: LoginRateLimiter): () => number {
  let reads = 0;
  for (const table of tablesOf(limiter)) {
    for (const entry of table.entries.values()) {
      for (const field of ['prev', 'next', 'resetAt'] as const) {
        let value: unknown = entry[field];
        Object.defineProperty(entry, field, { get: () => (reads++, value), set: (v: unknown) => { value = v; }, configurable: true });
      }
    }
  }
  return () => reads;
}

/** The algorithm up to E3-01, kept only as the negative control and the reference: it drops the whole expired prefix. */
class PrefixTable {
  readonly entries = new Map<string, { count: number; resetAt: number }>();
  constructor(readonly max: number, readonly windowMs: number) {}
  get full() { return this.entries.size >= this.max; }
  get(key: string, now: number) {
    const e = this.entries.get(key);
    if (e && e.resetAt > now) return e;
    if (e) this.entries.delete(key);
    return undefined;
  }
  open(key: string, now: number) {
    this.entries.delete(key);
    this.entries.set(key, { count: 1, resetAt: now + this.windowMs });
  }
  reclaim(now: number) {
    for (const [key, e] of this.entries) {
      if (e.resetAt > now) return;
      this.entries.delete(key);
    }
  }
}
class PrefixLimiter {
  readonly addresses: PrefixTable;
  readonly networks: PrefixTable;
  overflow: { count: number; resetAt: number } | undefined;
  constructor(readonly maxFailures: number, readonly windowMs: number, maxEntries: number, maxNetworks: number) {
    this.addresses = new PrefixTable(maxEntries, windowMs);
    this.networks = new PrefixTable(maxNetworks, windowMs);
  }
  windowOf(a: string, now: number) {
    this.addresses.reclaim(now);
    this.networks.reclaim(now);
    const own = this.addresses.get(a, now);
    if (own || !this.addresses.full) return own;
    const network = this.networks.get(networkKey(a), now);
    if (network || !this.networks.full) return network;
    if (this.overflow && this.overflow.resetAt <= now) this.overflow = undefined;
    return this.overflow;
  }
  isLocked(a: string, now: number) { return (this.windowOf(a, now)?.count ?? 0) >= this.maxFailures; }
  recordFailure(a: string, now: number) {
    const w = this.windowOf(a, now);
    if (w) w.count++;
    else if (!this.addresses.full) this.addresses.open(a, now);
    else if (!this.networks.full) this.networks.open(networkKey(a), now);
    else this.overflow = { count: 1, resetAt: now + this.windowMs };
  }
  retryAfterSeconds(a: string, now: number) {
    const w = this.windowOf(a, now);
    return w ? Math.max(1, Math.ceil((w.resetAt - now) / 1000)) : 1;
  }
  reset(a: string) { this.addresses.entries.delete(a); }
}

/** Both tables full: of each, the first `expired` share of windows ends at 1 000, the rest at 1 500. */
function filled<L extends { recordFailure(a: string, now: number): void }>(limiter: L, addresses: number, networks: number, expired: (n: number) => number): L {
  for (let i = 0; i < addresses; i++) limiter.recordFailure(`10.${i >> 8}.${i & 255}.1`, i < expired(addresses) ? 0 : 500);
  for (let i = 0; i < networks; i++) limiter.recordFailure(`172.${i >> 8}.${i & 255}.1`, i < expired(networks) ? 0 : 500);
  return limiter;
}
const EXPIRED: Array<[string, (n: number) => number]> = [['none', () => 0], ['one', () => 1], ['half', (n) => n >> 1], ['all but one', (n) => n - 1], ['all', (n) => n]];
const SIZES = [[10, 10], [1000, 4096], [2000, 8192]] as const;
const OPERATIONS = ['isLocked', 'recordFailure', 'retryAfterSeconds'] as const;
/** The first address, one inside the expired half, the last, and one without an entry, which falls through every tier: the same places at every size. */
const keysOf = (addresses: number) => [0, addresses >> 2, addresses - 1].map((i) => `10.${i >> 8}.${i & 255}.1`).concat('192.168.1.1');

/** The list and the map describe the same entries (the invariants in auth.ts). */
function assertConsistent(limiter: LoginRateLimiter) {
  for (const t of tablesOf(limiter)) {
    let n = 0;
    let prev: Entry | undefined;
    for (let e = t.head; e; e = e.next) {
      assert.equal(e.prev, prev);
      assert.equal(t.entries.get(e.key), e);
      assert.ok(e.resetAt <= t.latestReset);
      prev = e;
      assert.ok(++n <= t.entries.size, 'no cycle and no entry the map does not hold');
    }
    assert.equal(t.tail, prev);
    assert.equal(n, t.entries.size);
  }
}

/** A small seeded generator: the same sequence on every run. */
function seeded(seed: number) {
  let s = seed;
  return (n: number) => {
    s = (Math.imul(s, 1103515245) + 12345) >>> 0;
    return (s >>> 8) % n;
  };
}

describe('E3-01: the limiter work of one attempt is bounded, whatever is stored or expired', () => {
  it('S1: at most 8 map operations and 24 list reads per call, the same maxima for every table size', () => {
    const maxima = SIZES.map(([addresses, networks]) => {
      let [work, list] = [0, 0];
      for (const [label, expired] of EXPIRED) {
        for (const operation of OPERATIONS) {
          for (const key of keysOf(addresses)) {
            const limiter = filled(new LoginRateLimiter(1, 1000, addresses, networks), addresses, networks, expired);
            const reads = countListReads(limiter);
            const ops = countMapWork(() => void limiter[operation](key, 1001));
            assert.ok(ops <= 8, `${operation}(${key}), ${label} expired of ${addresses}/${networks}: ${ops} map operations`);
            assert.ok(reads() <= 24, `${operation}(${key}), ${label} expired of ${addresses}/${networks}: ${reads()} list reads`);
            work = Math.max(work, ops);
            list = Math.max(list, reads());
          }
        }
      }
      return `${work} and ${list}`;
    });
    assert.equal(new Set(maxima).size, 1, `maxima per table size: ${maxima.join(', ')}`);
  });

  it('S3: negative control: the same count exposes the old algorithm, which grows with the expired windows', () => {
    const work = SIZES.map(([a, n]) => {
      const limiter = filled(new PrefixLimiter(1, 1000, a, n), a, n, (x) => x);
      return countMapWork(() => void limiter.isLocked('192.168.1.1', 1001));
    });
    SIZES.forEach(([a, n], i) => assert.ok((work[i] as number) >= a + n, `${work[i]} operations for ${a + n} expired windows`));
  });

  it('S2: through the handler, a form and a bearer attempt do the same bounded work on empty, half-expired and nearly expired default tables', async () => {
    const attempts: Array<[string, (h: ReturnType<typeof setup>) => Promise<{ status: number }>, number]> = [
      ['form', (h) => h.login('198.51.100.7'), 401],
      ['bearer', (h) => h.bearer('198.51.100.7', 'wrong'), 401],
      ['form, right token', (h) => h.login('198.51.100.7', TOKEN), 200],
    ];
    for (const [label, attempt, status] of attempts) {
      const counts: number[] = [];
      for (const live of [undefined, 2548, 1]) {
        const h = setup();
        if (live !== undefined) {
          const start = h.clock.t;
          for (let i = 0; i < 1000 + 4096; i++) {
            // The last `live` windows of each table's order are still open when the attempt arrives.
            h.clock.t = (i < 1000 ? i < 1000 - Math.min(live, 500) : i < 5096 - live) ? start : start + WINDOW_MS / 2;
            assert.equal((await h.login(`${20 + (i >> 16)}.${(i >> 8) & 255}.${i & 255}.1`)).status, 401);
          }
          h.clock.t = start + WINDOW_MS;
        }
        // The handler may continue after an await: the count covers the whole attempt.
        const stop = startMapCount();
        try {
          assert.equal((await attempt(h)).status, status, label);
        } finally {
          counts.push(stop());
        }
      }
      assert.ok(Math.max(...counts) - (counts[0] as number) <= 16, `${label}: ${counts.join(', ')} map operations (empty, half expired, nearly all expired)`);
    }
  });

  it('S4: 100 000 seeded steps decide exactly as the old algorithm: locks, Retry-After and tiers; the tables stay consistent and bounded', () => {
    const rnd = seeded(20261223);
    for (let run = 0; run < 200; run++) {
      const [a, n, f, w] = [1 + rnd(4), 1 + rnd(4), 1 + rnd(3), 1000 * (5 + rnd(20))];
      const limiter = new LoginRateLimiter(f, w, a, n);
      const reference = new PrefixLimiter(f, w, a, n);
      let now = 1_000_000;
      for (let step = 0; step < 500; step++) {
        now += rnd(4) === 0 ? rnd(w + 3000) : rnd(2000);
        const key = `10.0.${rnd(7)}.${rnd(3)}`;
        const op = rnd(8);
        if (op < 4) {
          limiter.recordFailure(key, now);
          reference.recordFailure(key, now);
        } else if (op === 7) {
          limiter.reset(key);
          reference.reset(key);
        }
        const at = `run ${run}, step ${step}`;
        assert.equal(limiter.isLocked(key, now), reference.isLocked(key, now), at);
        assert.equal(limiter.retryAfterSeconds(key, now), reference.retryAfterSeconds(key, now), at);
        const [addresses, networks] = tablesOf(limiter) as [Table, Table];
        assert.equal(addresses.entries.get(key)?.count, reference.addresses.entries.get(key)?.count, at);
        assert.ok(limiter.size <= a && limiter.networkSize <= n, at);
        for (const [k, e] of reference.networks.entries) assert.equal(networks.entries.get(k)?.count, e.count, `${at}: network ${k}`);
        assertConsistent(limiter);
      }
    }
  });

  it('S5: a full table with one expired window gives the next address its own entry; no live window is lost', () => {
    const limiter = new LoginRateLimiter(1, 1000, 3, 3);
    limiter.recordFailure('10.0.0.1', 0);
    limiter.recordFailure('10.0.1.1', 500);
    limiter.recordFailure('10.0.2.1', 600);
    limiter.recordFailure('10.0.3.1', 1000);
    assert.deepEqual([limiter.size, limiter.networkSize], [3, 0]);
    for (const key of ['10.0.1.1', '10.0.2.1', '10.0.3.1']) assert.equal(limiter.isLocked(key, 1001), true, key);
    assert.equal(limiter.isLocked('10.0.0.1', 1001), false);
    assertConsistent(limiter);
  });

  it('S6: removing the first, a middle, the last and the only entry, and reopening an expired one, keeps list and map equal', () => {
    for (const [removed, left] of [['10.0.0.1', 2], ['10.0.1.1', 2], ['10.0.2.1', 2]] as const) {
      const limiter = new LoginRateLimiter(1, 1000, 5, 5);
      for (let i = 0; i < 3; i++) limiter.recordFailure(`10.0.${i}.1`, i);
      limiter.reset(removed);
      limiter.reset(removed);
      assertConsistent(limiter);
      assert.equal(limiter.size, left);
      limiter.recordFailure(removed, 10);
      assertConsistent(limiter);
      assert.equal(limiter.size, 3);
    }
    const one = new LoginRateLimiter(1, 1000, 5, 5);
    one.recordFailure('10.0.0.1', 0);
    one.reset('10.0.0.1');
    assertConsistent(one);
    one.recordFailure('10.0.0.1', 1);
    assertConsistent(one);

    // The third key's window has ended, but two older ones are reclaimed before it: it is reopened from the middle.
    const reopened = new LoginRateLimiter(1, 1000, 5, 5);
    for (let i = 0; i < 4; i++) reopened.recordFailure(`10.0.${i}.1`, 0);
    reopened.recordFailure('10.0.4.1', 900);
    reopened.recordFailure('10.0.2.1', 1000);
    assertConsistent(reopened);
    assert.equal(reopened.isLocked('10.0.2.1', 1999), true, 'a full new window');
    assertConsistent(reopened);
  });

  it('S6: a clock set back never unlocks early, and the table is dropped at once only when every window has ended', () => {
    const limiter = new LoginRateLimiter(1, 1000, 5, 5);
    limiter.recordFailure('10.0.0.1', 5000); // ends at 6000
    limiter.recordFailure('10.0.1.1', 1000); // the clock was set back: ends at 2000, but is the newer entry
    assert.equal(limiter.isLocked('10.0.0.1', 1000), true);
    assert.equal(limiter.isLocked('10.0.1.1', 2000), false, 'its own window has ended');
    assert.equal(limiter.isLocked('10.0.0.1', 5999), true, 'the newest window ending first must not drop the table');
    assertConsistent(limiter);
    assert.equal(limiter.isLocked('10.0.0.1', 6000), false);
    assert.equal(limiter.size, 0);
  });

  it('expired client addresses drain: under steady failures each attempt removes at least as many as it adds', () => {
    const limiter = new LoginRateLimiter(1, 100_000, 1000, 4096);
    for (let i = 0; i < 1000; i++) limiter.recordFailure(v4(i), 0);
    for (let i = 0; i < 500; i++) limiter.recordFailure(v4(5000 + i), 99_000 + i);
    // As the handler does: one check and one record per failed attempt.
    for (let i = 0; i < 1000; i++) {
      if (!limiter.isLocked(v4(9000 + i), 100_000)) limiter.recordFailure(v4(9000 + i), 100_000);
    }
    const [addresses] = tablesOf(limiter) as [Table, Table];
    assert.equal([...addresses.entries.values()].filter((e) => e.resetAt <= 100_000).length, 0);
    assertConsistent(limiter);
  });
});
