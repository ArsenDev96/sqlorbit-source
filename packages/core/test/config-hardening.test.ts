import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DashboardHandler, HostAllowList, SQLOrbit, SQLOrbitConfigError, type DashboardAssetSource, type DashboardHandlerOptions } from '@sqlorbit/core';
import { fixtureDashboardToken } from '../../../tests/support/fixture-token';

/**
 * G1 verification findings G1-I4 and G1-I5. A hole in `allowedHosts` was read through the array's
 * prototype, so a polluted `Array.prototype` (or an array with its own prototype) could add a
 * host nobody configured; function options were only found invalid when a request called them.
 * Every collection option is now read as its own, dense elements, and every function option is
 * checked when the instance is created.
 */
const TOKEN = fixtureDashboardToken();
const quiet = { warn: () => undefined, error: () => undefined };
const assets: DashboardAssetSource = { get: () => undefined };
const lens = () => new SQLOrbit({ enabled: true }, quiet, { NODE_ENV: 'test' });
const handler = (o: Partial<DashboardHandlerOptions>) => new DashboardHandler(lens(), { auth: { token: TOKEN }, assets, ...o } as DashboardHandlerOptions);
const allowed = (h: DashboardHandler, host: string) => h.rejectHost({ headers: { host }, hosts: [host], target: '/' }) === undefined;
const proto = Array.prototype as unknown as Record<number, unknown>;

/** Sets Array.prototype[0] for the duration of `fn`. */
function withPollutedIndex<T>(value: unknown, fn: () => T): T {
  proto[0] = value;
  try {
    return fn();
  } finally {
    delete proto[0];
  }
}

describe('G1-I4: allowedHosts is read as its own, dense entries', () => {
  it('a hole is refused at startup, with and without a polluted Array.prototype', () => {
    // eslint-disable-next-line no-sparse-arrays
    assert.throws(() => handler({ allowedHosts: [, 'localhost'] as string[] }), SQLOrbitConfigError);
    assert.throws(() => handler({ allowedHosts: new Array<string>(2) }), SQLOrbitConfigError);
    // eslint-disable-next-line no-sparse-arrays
    withPollutedIndex('evil.example', () => assert.throws(() => handler({ allowedHosts: [, 'localhost'] as string[] }), /index 0/));
    withPollutedIndex('evil.example', () => assert.throws(() => new HostAllowList(new Array<string>(1)), SQLOrbitConfigError));
  });

  it('an entry inherited from an array\'s own prototype is refused', () => {
    const inheriting = Object.create(Array.prototype) as Record<number, unknown>;
    inheriting[0] = 'evil.example';
    const list = new Array<string>(2);
    list[1] = 'localhost';
    Object.setPrototypeOf(list, inheriting);
    assert.throws(() => handler({ allowedHosts: list }), SQLOrbitConfigError);
  });

  it('a polluted Array.prototype adds nothing to a dense list', () => {
    const h = withPollutedIndex('evil.example', () => handler({ allowedHosts: ['localhost', 'dashboard.example.com:8443'] }));
    withPollutedIndex('evil.example', () => {
      assert.equal(allowed(h, 'evil.example'), false);
      assert.equal(allowed(h, 'dashboard.example.com:8443'), true);
    });
  });

  it('invalid entries and non-arrays are still refused; valid lists and the default still work', () => {
    for (const bad of [[''], [null], [1], ['*.example.com'], ['localhost.'], ['http://x'], 'localhost', [], null, {}]) {
      assert.throws(() => handler({ allowedHosts: bad as string[] }), SQLOrbitConfigError, JSON.stringify(bad));
    }
    const def = handler({});
    for (const host of ['localhost', '127.0.0.1:3000', '[::1]:8080']) assert.equal(allowed(def, host), true, host);
    assert.equal(allowed(def, 'evil.example'), false);
    const list = ['dashboard.example.com', '10.0.0.5:8080', '[2001:db8::1]'];
    const h = handler({ allowedHosts: list });
    list.push('evil.example');
    assert.equal(allowed(h, 'evil.example'), false, 'later changes to the caller\'s array do not apply');
    assert.equal(allowed(h, '10.0.0.5:8080'), true);
    assert.equal(allowed(h, '[2001:db8::1]'), true);
  });
});

describe('G1-I5: DashboardHandler options are checked at construction', () => {
  it('function options must be functions', () => {
    for (const [name, value] of [
      ['now', 'x'],
      ['onHostRejected', 'x'],
      ['onAuthorizeError', 1],
      ['onRemoteRejected', {}],
    ] as const) {
      assert.throws(() => handler({ [name]: value }), (e: Error) => e instanceof SQLOrbitConfigError && e.message.includes(name), name);
    }
  });

  it('assets must provide get(), and apiRateLimit must be an object', () => {
    assert.throws(() => handler({ assets: {} as DashboardAssetSource }), /assets/);
    assert.throws(() => handler({ assets: undefined as unknown as DashboardAssetSource }), /assets/);
    assert.throws(() => handler({ apiRateLimit: 5 as unknown as { burst: number } }), /apiRateLimit/);
  });

  it('valid configurations are unchanged', () => {
    handler({ now: () => 0, onHostRejected: () => undefined, onAuthorizeError: () => undefined, onRemoteRejected: () => undefined, apiRateLimit: { burst: 5, perSecond: 1 }, snapshotMaxAgeMs: 0 });
    handler({ apiRateLimit: { burst: 1_000_000_000, perSecond: 1_000_000_000 } });
  });
});

describe('audit: ignoreQueries and nPlusOne.ignore are checked like allowedHosts', () => {
  const make = (o: object) => new SQLOrbit({ enabled: true, ...o }, quiet, { NODE_ENV: 'test' });

  it('non-arrays, holes, empty patterns and other types are refused', () => {
    for (const bad of [{ ignoreQueries: 'SELECT' }, { ignoreQueries: [1] }, { ignoreQueries: [''] }, { ignoreQueries: [null] }, { nPlusOne: { ignore: [null] } }, { nPlusOne: { ignore: 'x' } }]) {
      assert.throws(() => make(bad), SQLOrbitConfigError, JSON.stringify(bad));
    }
    // eslint-disable-next-line no-sparse-arrays
    assert.throws(() => make({ ignoreQueries: [, 'x'] }), SQLOrbitConfigError);
  });

  it('a polluted Array.prototype cannot make a list ignore every statement', () => {
    // eslint-disable-next-line no-sparse-arrays
    withPollutedIndex('', () => assert.throws(() => make({ ignoreQueries: [, 'x'] }), SQLOrbitConfigError));
    const l = withPollutedIndex('', () => make({ ignoreQueries: ['information_schema'] }));
    const ev = withPollutedIndex('', () => l.record({ sql: 'SELECT 1', durationMs: 1, startedAt: Date.now(), engine: 'postgres', source: 'test' }));
    assert.ok(ev, 'SELECT 1 is recorded');
  });

  it('strings and RegExps are kept, as a copy', () => {
    const list: Array<string | RegExp> = ['SELECT VERSION()', /information_schema/i];
    const l = make({ ignoreQueries: list, nPlusOne: { ignore: [/FROM post WHERE/] } });
    list.push('SELECT');
    assert.equal(l.options.ignoreQueries.length, 2);
    assert.equal(l.options.nPlusOne.ignore.length, 1);
    assert.ok(l.record({ sql: 'SELECT 1', durationMs: 1, startedAt: Date.now(), engine: 'postgres', source: 'test' }));
  });
});
