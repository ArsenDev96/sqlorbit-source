import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { SQLOrbit, SQLOrbitConfigError } from '@sqlorbit/core';
import { SQLOrbitModule, type SQLOrbitModuleOptions } from '@sqlorbit/nestjs';
import { get, start, TOKEN } from './g1-helpers';

/**
 * G1 verification findings G1-I4 and G1-I5 in the NestJS integration: a sparse `allowedHosts`
 * with a polluted `Array.prototype` let another Host reach the dashboard, and `path` and `imports`
 * of the wrong type were accepted. `guards`, `decorators` and `imports` are now read as own,
 * dense elements of the expected kind.
 */
const silent = { warn: () => undefined, error: () => undefined };
const forRoot = (o: Partial<SQLOrbitModuleOptions>) =>
  SQLOrbitModule.forRoot({ sqlOrbit: new SQLOrbit({ enabled: true }, silent, { NODE_ENV: 'test' }), auth: { token: TOKEN }, ...o } as SQLOrbitModuleOptions);
const proto = Array.prototype as unknown as Record<number, unknown>;

describe('G1-I4: NestJS allowedHosts', () => {
  it('a hole is refused by forRoot even with Array.prototype[0] polluted', () => {
    proto[0] = 'evil.example';
    try {
      // eslint-disable-next-line no-sparse-arrays
      assert.throws(() => forRoot({ allowedHosts: [, 'localhost'] as string[] }), SQLOrbitConfigError);
    } finally {
      delete proto[0];
    }
  });

  it('a dense list answers only its own hosts while Array.prototype[0] is polluted', async () => {
    const s = await start({ allowedHosts: ['localhost'] });
    proto[0] = 'evil.example';
    try {
      assert.equal((await get(s.port, '/__sqlorbit/login', { host: 'evil.example' })).status, 403);
      assert.equal((await get(s.port, '/__sqlorbit/login', { host: 'localhost' })).status, 200);
    } finally {
      delete proto[0];
      await s.app.close();
    }
  });
});

describe('G1-I5: SQLOrbitModule.forRoot option types', () => {
  const bad: Array<[string, unknown]> = [
    ['path', 123],
    ['imports', 'x'],
    ['imports', [null]],
    ['guards', 'x'],
    ['guards', new Array(1)],
    ['guards', ['x']],
    ['decorators', [1]],
    ['assets', {}],
  ];
  for (const [name, value] of bad) {
    it(`${name}: ${Array.isArray(value) && value.length && !(0 in value) ? '[ <hole> ]' : JSON.stringify(value)} is refused with a configuration error`, () => {
      assert.throws(() => forRoot({ [name]: value }), (e: Error) => e instanceof SQLOrbitConfigError && e.message.includes(name));
    });
  }

  it('a guard inherited through a hole is refused, whatever it is', () => {
    proto[0] = { canActivate: () => true };
    try {
      assert.throws(() => forRoot({ guards: new Array(1) }), SQLOrbitConfigError);
    } finally {
      delete proto[0];
    }
  });

  it('valid guards (class or instance), decorators and imports are accepted', async () => {
    class ClassGuard {
      canActivate() {
        return true;
      }
    }
    forRoot({ guards: [ClassGuard, { canActivate: () => true }], decorators: [() => undefined], imports: [] });
    const s = await start({});
    try {
      assert.equal((await get(s.port, '/__sqlorbit/login')).status, 200);
    } finally {
      await s.app.close();
    }
  });
});
