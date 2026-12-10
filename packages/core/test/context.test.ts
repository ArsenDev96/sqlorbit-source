import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { normalizePath } from '@sqlorbit/core';
import { makeLens } from './helpers';

describe('AsyncLocalStorage request correlation', () => {
  it('attributes queries from 100 interleaved concurrent requests to the right request', async () => {
    const lens = makeLens();
    const contexts = await Promise.all(
      Array.from({ length: 100 }, async (_, i) => {
        const ctx = lens.beginRequest('GET', `/items/${i}`);
        await lens.context.run(ctx, async () => {
          for (let q = 0; q < 3; q++) {
            await delay(Math.random() * 5);
            // No explicit context: the collector must find it via AsyncLocalStorage.
            lens.record({ sql: `SELECT * FROM item WHERE id = ? /* q${q} */`, parameters: [i], durationMs: 1, startedAt: Date.now(), engine: 'mariadb', source: 'test' });
          }
        });
        lens.endRequest(ctx, 200, '/items/:id');
        return { ctx, i };
      }),
    );
    const events = lens.store.getEvents();
    assert.equal(events.length, 300);
    for (const { ctx } of contexts) {
      const mine = events.filter((e) => e.request === ctx);
      assert.equal(mine.length, 3, `request ${ctx.id} got ${mine.length} events`);
      assert.equal(ctx.queryCount, 3);
    }
    assert.equal(lens.snapshot().summary.possibleNPlusOne, 0);
  });

  it('leaves queries outside any request uncorrelated', async () => {
    const lens = makeLens();
    await delay(1);
    const ev = lens.record({ sql: 'SELECT 1', durationMs: 1, startedAt: Date.now(), engine: 'mariadb', source: 'test' });
    assert.equal(ev?.request, undefined);
  });

  it('an explicit context captured at query start wins over the current async context', () => {
    const lens = makeLens();
    const a = lens.beginRequest('GET', '/a');
    const b = lens.beginRequest('GET', '/b');
    lens.context.run(b, () => {
      const ev = lens.record({ sql: 'SELECT 1', durationMs: 1, startedAt: Date.now(), engine: 'mariadb', source: 'test', context: a });
      assert.equal(ev?.request, a);
    });
  });
});

describe('normalizePath', () => {
  it('strips query strings and keeps only a known route-word first segment', () => {
    const words = new Set(['users', 'u', 'reset', 'api', 'health']);
    assert.equal(normalizePath('/users/12345?token=abc', words), '/users/…');
    assert.equal(normalizePath('/u/550e8400-e29b-41d4-a716-446655440000/x', words), '/u/…');
    assert.equal(normalizePath('/reset/alice%40example.com', words), '/reset/…');
    assert.equal(normalizePath('/api/v1/users', words), '/api/…');
    assert.equal(normalizePath('/health', words), '/health');
    assert.equal(normalizePath('/health/', words), '/health');
    assert.equal(normalizePath('/health?x=1#y', words), '/health');
    assert.equal(normalizePath('/'), '/');
    assert.equal(normalizePath(''), '/');
  });

  it('never keeps token-like segments of unmatched paths (audit SEC-06)', () => {
    // Segments after the first are never kept.
    const tokens = ['kXqTzwPLmNvRbYsDfGhJ', 'ab12cd', 'abcdefghijklmnopqrstuvwxyz', '12345', 'alice@example.com', 'a%20b', 'ABC', '%E0%A4%A'];
    for (const t of tokens) {
      const out = normalizePath(`/reset-password/${t}/x`, new Set(['reset-password']));
      assert.equal(out, '/reset-password/…', t);
    }
    // A first segment is kept only if a route template declared it (SA-09 closed the "/ab12cd" residual).
    for (const t of tokens) {
      for (const path of [`/${t}`, `/${t}/more`]) {
        const out = normalizePath(path, new Set(['reset-password']));
        assert.ok(!out.includes(t) && !out.includes(decodeURIComponentSafe(t)), `${path} -> ${out}`);
      }
    }
  });
});

function decodeURIComponentSafe(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

describe('normalizePath: unknown first segments are never kept (SA-09)', () => {
  it('reproduction: a path-root token is not kept when no route template is known', () => {
    for (const path of ['/deadbeefcafe', '/a1b2c3d4e5f6a7b8', '/deadbeefcafe/x', '/health', '/s3cr3t-token']) {
      const out = normalizePath(path);
      assert.ok(out === '/:param' || out === '/:param/…', `${path} -> ${out}`);
    }
  });

  it('keeps a first segment only when the application declared it in a route template', () => {
    const known = new Set(['users', 'health']);
    assert.equal(normalizePath('/users/12345', known), '/users/…');
    assert.equal(normalizePath('/health', known), '/health');
    assert.equal(normalizePath('/deadbeefcafe', known), '/:param');
    assert.equal(normalizePath('/Users/1', known), '/:param/…', 'compared exactly');
  });

  it('learns route words only from reported templates, bounded, and never from request paths', () => {
    const lens = makeLens();
    const done = (method: string, raw: string, route?: string) => {
      const ctx = lens.beginRequest(method, raw);
      lens.endRequest(ctx, 200, route);
      return ctx;
    };
    assert.equal(done('GET', '/users/1').path, '/:param/…');
    done('GET', '/users/2', '/users/:id');
    done('GET', '/x', '/{*path}'); // NestJS 404 handler: not a word
    done('GET', '/y', '/:tenant/items'); // a parameter: not a word
    assert.equal(done('GET', '/users/3/zzz').path, '/users/…');
    assert.equal(done('GET', '/deadbeefcafe').path, '/:param');
    for (let i = 0; i < 1000; i++) done('GET', `/r${i}`, `/r${i}/:id`);
    assert.equal(done('GET', '/r999/x').path, '/:param/…', 'at most 256 words are learned');
  });
});
