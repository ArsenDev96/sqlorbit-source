import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { QueryHandoff } from '@sqlorbit/core';
import { makeLens } from './helpers';

describe('QueryHandoff', () => {
  it('hands a query to the driver call with the same parameter array, once', () => {
    const h = new QueryHandoff();
    const values = [1, 'a'];
    const offer = h.offer(values, 'SELECT ? , ?');
    assert.ok(offer);
    assert.equal(h.take([1, 'a']), undefined, 'an equal but different array is a different query');
    const taken = h.take(values);
    assert.equal(taken, offer);
    assert.equal(taken?.sql, 'SELECT ? , ?');
    assert.equal(offer.taken, true);
    assert.equal(h.take(values), undefined, 'taken only once');
  });

  it('expires offers at the next microtask; an untaken offer stays untaken', async () => {
    const h = new QueryHandoff();
    const values: unknown[] = [];
    const offer = h.offer(values, 'SELECT 1');
    await Promise.resolve();
    assert.equal(h.take(values), undefined);
    assert.equal(offer?.taken, false);
  });

  it('without a parameter array, matches only a driver call without one and with identical SQL text', async () => {
    const h = new QueryHandoff();
    const offer = h.offer(undefined, 'SELECT 1 AS one');
    assert.ok(offer);
    assert.equal(h.take(undefined), undefined, 'no text, no match');
    assert.equal(h.take(undefined, 'SELECT 1 AS one '), undefined, 'text must be identical');
    assert.equal(h.take(['x'], 'SELECT 1 AS one'), undefined, 'a driver call with a parameter array is not matched by text');
    assert.equal(h.take(null, 'SELECT 1 AS one'), offer);
    assert.equal(h.take(undefined, 'SELECT 1 AS one'), undefined, 'taken only once');
    h.offer(undefined, 'SELECT 2');
    await Promise.resolve();
    assert.equal(h.take(undefined, 'SELECT 2'), undefined, 'expired');
    assert.equal(h.offer(undefined, ''), undefined, 'nothing to key on');
  });

  it('an offer is visible to every job queued before its expiry; withdraw() closes it at once, and only that offer', async () => {
    const h = new QueryHandoff();
    // A job queued before the offer still runs before the offer's expiry: it could take the offer.
    const earlier = Promise.resolve().then(() => h.take(undefined, 'SELECT 1'));
    const open = h.offer(undefined, 'SELECT 1');
    assert.equal(await earlier, open, 'the window spans already-queued jobs');
    const queued = Promise.resolve().then(() => h.take(undefined, 'SELECT 1'));
    const withdrawn = h.offer(undefined, 'SELECT 1')!;
    h.withdraw(withdrawn);
    assert.equal(await queued, undefined, 'withdrawn: no later job can take it');
    assert.equal(withdrawn.taken, false);
    const values = [1];
    const a = h.offer(values, 'SELECT ?')!;
    const b = h.offer(values, 'SELECT ?')!; // replaces a
    h.withdraw(a);
    assert.equal(h.take(values), b, 'withdrawing a replaced offer leaves the current one');
    h.withdraw(undefined);
  });

  it('an array-keyed offer is not taken by text', () => {
    const h = new QueryHandoff();
    h.offer([1], 'SELECT ?');
    assert.equal(h.take(undefined, 'SELECT ?'), undefined);
  });

  it('is per SQLOrbit instance', () => {
    const a = makeLens();
    const b = makeLens();
    const values = [1];
    a.handoff.offer(values, 'SELECT ?');
    assert.equal(b.handoff.take(values), undefined);
    assert.ok(a.handoff.take(values));
  });

  it('scoped offer: taken across awaits inside its async context, by identical text, with any parameter array, once', async () => {
    const h = new QueryHandoff();
    const ctx = makeLens().beginRequest('GET', '/x');
    const result = await h.scope('SELECT $1', ctx, async (offer) => {
      await new Promise((r) => setTimeout(r, 5));
      assert.equal(h.take([1], 'SELECT $2'), undefined, 'different text');
      const taken = h.take([1], 'SELECT $1');
      assert.equal(taken, offer);
      assert.equal(taken?.context, ctx);
      assert.equal(h.take([1], 'SELECT $1'), undefined, 'only once');
      return 'result';
    });
    assert.equal(result, 'result');
    assert.equal(h.take(undefined, 'SELECT $1'), undefined, 'not outside its context');
  });

  it('scoped offer: not visible to concurrent work in other async contexts; nested scopes see their own', async () => {
    const h = new QueryHandoff();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const inside = h.scope('SELECT 1', null, async () => {
      await gate;
      return h.scope('SELECT 2', null, async () => [h.take(undefined, 'SELECT 1'), h.take(undefined, 'SELECT 2')?.sql]);
    });
    const outside = (async () => h.take(undefined, 'SELECT 1'))();
    assert.equal(await outside, undefined);
    release();
    assert.deepEqual(await inside, [undefined, 'SELECT 2']);
  });

  it('array and text offers keep precedence over a scoped offer', () => {
    const h = new QueryHandoff();
    const values = [1];
    h.scope('SELECT ?', null, (scoped) => {
      const own = h.offer(values, 'SELECT ?');
      assert.equal(h.take(values, 'SELECT ?'), own);
      assert.equal(scoped.taken, false);
    });
  });
});
