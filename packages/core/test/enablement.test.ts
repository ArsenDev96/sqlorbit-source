import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { SQLOrbit, SQLOrbitConfigError, resolveOptions, type SQLOrbitOptions } from '@sqlorbit/core';

/**
 * SEC4-08 / P3: only NODE_ENV "development" and "test" count as development. Everywhere else,
 * including unset and unknown values, collection needs `enabled: true` and `allowInProduction: true`.
 */
const ENVIRONMENTS: Array<[label: string, env: NodeJS.ProcessEnv, development: boolean]> = [
  ['development', { NODE_ENV: 'development' }, true],
  ['test', { NODE_ENV: 'test' }, true],
  ['staging', { NODE_ENV: 'staging' }, false],
  ['production', { NODE_ENV: 'production' }, false],
  ['prod', { NODE_ENV: 'prod' }, false],
  ['unset', {}, false],
  ['empty', { NODE_ENV: '' }, false],
  ['unknown (qa)', { NODE_ENV: 'qa' }, false],
  ['different case (Development)', { NODE_ENV: 'Development' }, false],
];

function lensWith(options: SQLOrbitOptions, env: NodeJS.ProcessEnv) {
  const warnings: string[] = [];
  const lens = new SQLOrbit(options, { warn: (m) => warnings.push(m), error: (m) => warnings.push(m) }, env);
  return { lens, warnings };
}

describe('enablement policy (SEC4-08)', () => {
  for (const [label, env, development] of ENVIRONMENTS) {
    it(`NODE_ENV ${label}: default ${development ? 'on' : 'off'}; enabled: true ${development ? 'on' : 'refused'}; with allowInProduction on`, () => {
      // Default: on only for development and test, silently.
      const byDefault = lensWith({}, env);
      assert.equal(byDefault.lens.enabled, development);
      assert.deepEqual(byDefault.warnings, []);
      // enabled: true alone.
      const explicit = lensWith({ enabled: true }, env);
      assert.equal(explicit.lens.enabled, development);
      assert.equal(explicit.warnings.length, development ? 0 : 1);
      if (!development) assert.match(explicit.warnings[0] as string, /^SQLOrbit stays disabled: enabled is true, but NODE_ENV is .+ requires allowInProduction: true\.$/);
      // Both flags: on everywhere, with a warning outside development/test.
      const intentional = lensWith({ enabled: true, allowInProduction: true }, env);
      assert.equal(intentional.lens.enabled, true);
      assert.equal(intentional.warnings.length, development ? 0 : 1);
      if (!development) assert.match(intentional.warnings[0] as string, /^SQLOrbit is enabled while NODE_ENV is .+ \(allowInProduction: true\)\. .*SECURITY\.md/);
      // allowInProduction alone never enables, and enabled: false always wins.
      assert.equal(lensWith({ allowInProduction: true }, env).lens.enabled, development);
      assert.equal(lensWith({ enabled: false, allowInProduction: true }, env).lens.enabled, false);
    });
  }

  it('never puts an arbitrary NODE_ENV value into a message', () => {
    const secret = 'postgres://admin:hunter2@db.internal/app';
    const { lens, warnings } = lensWith({ enabled: true }, { NODE_ENV: secret });
    assert.equal(lens.enabled, false);
    for (const text of [...warnings, lens.options.disabledReason ?? '']) {
      assert.ok(!text.includes('hunter2') && !text.includes('admin'), text);
      assert.match(text, /a nonstandard value/);
    }
    const long = lensWith({ enabled: true, allowInProduction: true }, { NODE_ENV: 'x'.repeat(40) });
    assert.ok(!long.warnings[0]?.includes('x'.repeat(40)));
  });

  it('rejects non-boolean switches instead of reading "false" as enabled', () => {
    for (const bad of [{ enabled: 'false' }, { enabled: 1 }, { allowInProduction: 'true' }, { enabled: true, allowInProduction: 'yes' }]) {
      assert.throws(() => resolveOptions(bad as unknown as SQLOrbitOptions, { NODE_ENV: 'development' }), SQLOrbitConfigError, JSON.stringify(bad));
    }
  });

  it('decides per instance: a development instance and a refused one coexist', () => {
    const dev = lensWith({ enabled: true }, { NODE_ENV: 'development' }).lens;
    const prod = lensWith({ enabled: true }, { NODE_ENV: 'production' }).lens;
    const sample = { sql: 'SELECT 1', parameters: [], durationMs: 1, startedAt: Date.now(), engine: 'postgres', source: 'test', context: null };
    assert.ok(dev.record(sample));
    assert.equal(prod.record(sample), undefined);
    assert.equal(dev.store.eventCount, 1);
    assert.equal(prod.store.eventCount, 0);
  });

  it('a refused instance starts and shuts down cleanly, and a throwing logger cannot break startup', () => {
    const lens = new SQLOrbit(
      { enabled: true },
      {
        warn: () => {
          throw new Error('logger down');
        },
        error: () => undefined,
      },
      { NODE_ENV: 'production' },
    );
    assert.equal(lens.enabled, false);
    let ran = 0;
    lens.onClose(() => void ran++);
    lens.close();
    lens.close();
    assert.equal(ran, 1);
    assert.equal(lens.closed, true);
  });
});
