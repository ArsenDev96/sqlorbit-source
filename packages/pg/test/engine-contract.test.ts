import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { SQLOrbit } from '@sqlorbit/core';
import { instrumentPg } from '@sqlorbit/pg';
import { CONTRACT_LITERALS, CONTRACT_SQL, assertNoLiterals, literalScanControls, type ContractOutputs } from '../../../tests/support/engine-contract-controls';

/**
 * SRC-01, X-5: the engine contract of @sqlorbit/pg. The adapter cannot see which server answers: pg keeps no server identity on the client, and
 * SQLOrbit sends no query of its own. So the label is the application's statement about the server. The default, "postgres", selects the rules
 * verified on PostgreSQL. A server that speaks PostgreSQL's protocol with a grammar of its own must be labelled as itself, and then nothing of its
 * SQL is read. Offline: a client object with pg's query() contract, no server. Synthetic markers only.
 *
 * The literals are looked for in every output channel, in strings only (a CI run on Windows showed why): see tests/support/engine-contract-controls.ts.
 */
const UNSUPPORTED = '/* statement withheld: unsupported engine */';

async function record(options: { engine?: string } | undefined, delayMs = 0): Promise<ContractOutputs> {
  const lens = new SQLOrbit({ enabled: true }, { warn() {}, error() {} }, { NODE_ENV: 'test' });
  const client = { connect() {}, query: (_sql: string) => new Promise((r) => setTimeout(() => r({ rows: [] }), delayMs)) };
  instrumentPg(client, lens, options);
  const ctx = lens.beginRequest('GET', '/contract');
  await lens.context.run(ctx, () => client.query(CONTRACT_SQL));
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

describe('@sqlorbit/pg: engine contract (X-5)', () => {
  it('by default the label is "postgres" and the PostgreSQL rules read the SQL, literals removed', async () => {
    const out = await record(undefined);
    assert.equal(out.events[0]!.engine, 'postgres');
    assertNoLiterals(out);
  });

  it('"postgresql" selects the same rules', async () => {
    assertNoLiterals(await record({ engine: 'postgresql' }));
  });

  for (const label of ['cockroachdb', 'redshift', 'yugabytedb', 'aurora-postgres', 'greenplum', 'timescaledb-cloud', 'Postgres ', 'pg']) {
    it(`a server labelled ${JSON.stringify(label)} is not read: one constant label, no text`, async () => {
      const out = await record({ engine: label });
      assert.equal(out.events[0]!.info.statementType, 'OTHER');
      assertNoLiterals(out, UNSUPPORTED, [...CONTRACT_LITERALS, /\bt\b WHERE/, /SELECT a/]);
    });
  }

  it('the label is kept as given, at most 32 characters, and selects no rules by prefix', async () => {
    const out = await record({ engine: `postgres${'x'.repeat(40)}` });
    assert.equal(out.events[0]!.engine.length, 32);
    assert.equal(out.events[0]!.info.sql, UNSUPPORTED);
  });
});

describe('@sqlorbit/pg: engine contract, literal-scan controls', () => {
  literalScanControls((delayMs) => record(undefined, delayMs));
});
