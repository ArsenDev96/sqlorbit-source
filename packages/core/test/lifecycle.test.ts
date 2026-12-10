import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createSQLOrbit, SQLOrbit } from '@sqlorbit/core';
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
