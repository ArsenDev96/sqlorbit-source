import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import diagnosticsChannel from 'node:diagnostics_channel';
import { SQLOrbit } from '@sqlorbit/core';
import { instrumentMysql2 } from '@sqlorbit/mysql2';
import { CONTRACT_LITERALS, CONTRACT_SQL, assertNoLiterals, literalScanControls, type ContractOutputs } from '../../../tests/support/engine-contract-controls';

/**
 * SRC-01, X-5: the engine contract of @sqlorbit/mysql2. mysql2's tracing events carry no connection, so the adapter cannot see which server
 * answered, and SQLOrbit sends no query of its own. The label is the application's statement about the server. The default, "mysql", and
 * "mariadb" select the rules verified on MySQL and MariaDB. A server that speaks their protocol with a grammar of its own must be labelled as
 * itself, and then nothing of its SQL is read. Offline: Node's own TracingChannel, as mysql2 publishes. Synthetic markers only.
 *
 * The literals are looked for in every output channel, in strings only (a CI run on Windows showed why): see tests/support/engine-contract-controls.ts.
 */
const UNSUPPORTED = '/* statement withheld: unsupported engine */';
const tc = (diagnosticsChannel as unknown as {
  tracingChannel(name: string): { tracePromise<T>(fn: () => Promise<T>, ctx: object): Promise<T> };
}).tracingChannel('mysql2:query');

async function record(options: { engine?: string } | undefined, delayMs = 0): Promise<ContractOutputs> {
  const lens = new SQLOrbit({ enabled: true }, { warn() {}, error() {} }, { NODE_ENV: 'test' });
  const dispose = instrumentMysql2(lens, options);
  const ctx = lens.beginRequest('GET', '/contract');
  try {
    await lens.context.run(ctx, () =>
      tc.tracePromise(() => new Promise((r) => setTimeout(() => r([[], []]), delayMs)), {
        query: CONTRACT_SQL,
        values: [],
        database: 'd',
        serverAddress: 'h',
        serverPort: 3306,
      }),
    );
    await new Promise((r) => setImmediate(r));
  } finally {
    dispose();
  }
  lens.endRequest(ctx, 200, '/contract');
  const events = lens.store.getEvents();
  assert.equal(events.length, 1);
  const fingerprint = lens.fingerprint(events[0]!.info.fingerprint);
  const request = lens.request(ctx.id);
  assert.ok(fingerprint && request);
  const out = JSON.parse(JSON.stringify({ events, snapshot: lens.snapshot(), fingerprint, request })) as ContractOutputs;
  lens.close();
  return out;
}

describe('@sqlorbit/mysql2: engine contract (X-5)', () => {
  it('by default the label is "mysql" and the MySQL rules read the SQL, literals removed', async () => {
    const out = await record(undefined);
    assert.equal(out.events[0]!.engine, 'mysql');
    assertNoLiterals(out);
  });

  it('"mariadb" selects the same rules', async () => {
    assertNoLiterals(await record({ engine: 'mariadb' }));
  });

  for (const label of ['tidb', 'vitess', 'planetscale', 'singlestore', 'aurora-mysql', 'percona-xtradb-cluster', 'mysql ', 'mysql2']) {
    it(`a server labelled ${JSON.stringify(label)} is not read: one constant label, no text`, async () => {
      const out = await record({ engine: label });
      assert.equal(out.events[0]!.info.statementType, 'OTHER');
      assertNoLiterals(out, UNSUPPORTED, [...CONTRACT_LITERALS, /\bt\b WHERE/, /SELECT a/]);
    });
  }

  it('the label is kept as given, at most 32 characters, and selects no rules by prefix', async () => {
    const out = await record({ engine: `mysql${'x'.repeat(40)}` });
    assert.equal(out.events[0]!.engine.length, 32);
    assert.equal(out.events[0]!.info.sql, UNSUPPORTED);
  });
});

describe('@sqlorbit/mysql2: engine contract, literal-scan controls', () => {
  literalScanControls((delayMs) => record(undefined, delayMs));
});
