import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createSQLOrbit, SQLOrbit } from '@sqlorbit/core';
import { SQLOrbit as SourceSQLOrbit } from '../src';
import { onReset } from '../src/collector';
import { makeLens, record } from './helpers';

describe('SQLOrbit lifecycle', () => {
  it('has no side effects on creation and is disabled outside development/test by default', () => {
    assert.equal(new SQLOrbit({}, undefined, { NODE_ENV: 'production' }).enabled, false);
    assert.equal(new SQLOrbit({}, undefined, {}).enabled, false);
    assert.equal(new SQLOrbit({}, undefined, { NODE_ENV: 'development' }).enabled, true);
    assert.equal(typeof createSQLOrbit, 'function');
  });

  it('close() stops recording, runs teardowns in reverse order once, and is idempotent', () => {
    const lens = makeLens();
    const calls: string[] = [];
    lens.onClose(() => calls.push('first'));
    const unregister = lens.onClose(() => calls.push('removed'));
    lens.onClose(() => calls.push('last'));
    unregister();
    assert.ok(record(lens, 'SELECT 1'));
    lens.close();
    lens.close();
    assert.deepEqual(calls, ['last', 'first']);
    assert.equal(lens.enabled, false);
    assert.equal(lens.closed, true);
    assert.equal(record(lens, 'SELECT 2'), undefined);
    assert.equal(lens.store.getEvents().length, 1, 'retained data stays readable');
  });

  it('isolates a failing teardown and runs the others', () => {
    const errors: string[] = [];
    const lens = new SQLOrbit({ enabled: true }, { warn: () => undefined, error: (m) => errors.push(m) }, { NODE_ENV: 'test' });
    const calls: string[] = [];
    lens.onClose(() => calls.push('a'));
    lens.onClose(() => {
      throw new Error('boom');
    });
    lens.onClose(() => calls.push('c'));
    assert.doesNotThrow(() => lens.close());
    assert.deepEqual(calls, ['c', 'a']);
    assert.equal(errors[0], 'teardown failed (Error)');
    assert.doesNotMatch(errors[0] ?? '', /boom/, 'F-4: the exception message is never logged');
  });

  it('a throwing logger cannot make record() or close() throw, nor stop the remaining teardowns', () => {
    const down = () => {
      throw new Error('logger down');
    };
    const lens = new SQLOrbit({ enabled: true }, { warn: down, error: down }, { NODE_ENV: 'test' });
    lens.store.addEvent = () => {
      throw new Error('store down');
    };
    assert.doesNotThrow(() => record(lens, 'SELECT 1'));
    assert.doesNotThrow(() => record(lens, 'SELECT 2'));
    assert.equal(lens.store.counters.internalErrors, 2);
    const calls: string[] = [];
    lens.onClose(() => calls.push('a'));
    lens.onClose(() => {
      throw new Error('boom');
    });
    lens.onClose(() => calls.push('c'));
    assert.doesNotThrow(() => lens.close());
    assert.deepEqual(calls, ['c', 'a'], 'every teardown ran');
    let late = false;
    assert.doesNotThrow(() => lens.onClose(() => {
      late = true;
      throw new Error('late boom');
    }));
    assert.equal(late, true);
  });

  it('runs a teardown registered after close() immediately', () => {
    const lens = makeLens();
    lens.close();
    let ran = false;
    lens.onClose(() => (ran = true));
    assert.equal(ran, true);
  });

  it('keeps independent instances independent', () => {
    const a = makeLens();
    const b = makeLens();
    const ctx = a.beginRequest('GET', '/x');
    a.context.run(ctx, () => {
      record(a, 'SELECT 1');
      record(b, 'SELECT 1');
    });
    assert.equal(a.store.getEvents()[0]?.request, ctx);
    assert.equal(b.store.getEvents()[0]?.request, undefined, "b does not see a's request scope");
    a.close();
    assert.ok(record(b, 'SELECT 2'), 'closing one instance does not affect another');
  });
});

/**
 * PRD-17 (production readiness audit, milestone M1): reset() cleared the store but left the analysis the dashboard reuses, and every
 * dashboard handler's cached snapshot body, holding the discarded data until the next snapshot or close() (heap evidence in
 * retention.test.ts). Reset semantics are otherwise unchanged.
 */
describe('PRD-17: reset()', () => {
  it('works on an empty store, repeatedly, and after close()', () => {
    const lens = makeLens();
    lens.reset();
    lens.reset();
    assert.equal(lens.store.eventCount, 0);
    record(lens, 'SELECT 1');
    lens.close();
    assert.doesNotThrow(() => lens.reset());
    assert.equal(lens.store.eventCount, 0);
  });

  it('discards events, requests, fingerprints and counters; recording, learned route words and open requests continue', () => {
    const lens = makeLens();
    lens.context.learnRoute('/notifications/:id');
    const done = lens.beginRequest('GET', '/notifications/1');
    lens.context.run(done, () => record(lens, 'SELECT * FROM notification WHERE id = ?', { params: [1] }));
    lens.endRequest(done, 200, '/notifications/:id');
    assert.equal(lens.snapshot().fingerprints.length, 1, 'analysis built and cached');
    const open = lens.beginRequest('GET', '/notifications/2');
    lens.reset();
    lens.reset();
    assert.deepEqual([lens.store.eventCount, lens.store.requestCount, lens.store.fingerprintCount, lens.store.counters.captured], [0, 0, 0, 0]);
    const empty = lens.snapshot();
    assert.deepEqual([empty.fingerprints.length, empty.endpoints.length, empty.window.retainedEvents], [0, 0, 0]);
    lens.context.run(open, () => record(lens, 'SELECT * FROM notification WHERE id = ?', { params: [2] }));
    lens.endRequest(open, 200, undefined);
    assert.equal(lens.store.eventCount, 1);
    assert.equal(lens.store.getRequests()[0]?.path, '/notifications/…', 'the learned route word is kept');
    assert.equal(lens.snapshot().fingerprints[0]?.count, 1);
  });

  it('a reset hook that throws is logged with fixed text; the reset and the other hooks still run', () => {
    const errors: string[] = [];
    const lens = new SourceSQLOrbit({ enabled: true }, { warn: () => undefined, error: (m: string) => errors.push(m) }, { NODE_ENV: 'test' });
    let ran = 0;
    onReset(lens, () => {
      throw new Error('fixture-secret-text');
    });
    const off = onReset(lens, () => void ran++);
    lens.record({ sql: 'SELECT 1', parameters: [], durationMs: 1, startedAt: Date.now(), engine: 'postgres', source: 'test' });
    assert.doesNotThrow(() => lens.reset());
    assert.equal(lens.store.eventCount, 0);
    assert.equal(ran, 1);
    assert.deepEqual(errors, ['reset hook failed (Error)']);
    off();
    lens.reset();
    assert.equal(ran, 1, 'an unregistered hook no longer runs');
  });
});
