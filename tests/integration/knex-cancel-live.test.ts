import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { knex, type Knex } from 'knex';
import { SQLOrbit } from '@sqlorbit/core';
import { instrumentKnex } from '@sqlorbit/knex';
import { PG_SKIP_REASON, silentLogger, testPg } from '../support/db';

/**
 * DI-5, on a real PostgreSQL through Knex + pg: what a statement cancelled by `.timeout(ms, { cancel: true })` is recorded as when its
 * connection ends before the server's 57014 reply arrives. A local proxy holds back the replies on the statement's connection, so Knex rejects
 * the application's promise first (as it does when the reply is slow), and the test then destroys the pool or cuts the connection.
 *
 * pg then reports the ended connection with no code, and Knex writes the SQL into that error's message. SQLOrbit classifies from codes only,
 * never from a message, so the execution is `unknown`: the client never learned whether the server cancelled the statement. Pinned here:
 * recorded once, under the right request, never as a timeout it cannot know about, and with no text of the message in any output.
 */
const pgConf = testPg();
const MARK = 'zqdi5mark';

describe('DI-5: a cancelled Knex statement whose connection ends before the 57014 reply', { skip: pgConf ? false : PG_SKIP_REASON }, () => {
  let server: net.Server;
  let port = 0;
  const sockets = new Set<net.Socket>();
  let connections = 0;
  let holdFirst = false;

  before(async () => {
    server = net.createServer((client) => {
      sockets.add(client);
      client.on('close', () => sockets.delete(client));
      const first = connections++ === 0;
      const upstream = net.connect(pgConf!.port, pgConf!.host);
      client.on('data', (d) => upstream.write(d));
      upstream.on('data', (d) => {
        if (first && holdFirst) setTimeout(() => !client.destroyed && client.write(d), 600);
        else if (!client.destroyed) client.write(d);
      });
      const close = () => {
        client.destroy();
        upstream.destroy();
      };
      client.on('close', close);
      client.on('error', close);
      upstream.on('close', close);
      upstream.on('error', close);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    port = (server.address() as net.AddressInfo).port;
  });
  after(async () => {
    for (const s of sockets) s.destroy();
    await new Promise((r) => server.close(r));
  });

  async function run(ending: 'none' | 'destroy' | 'cut') {
    connections = 0;
    holdFirst = false;
    const db: Knex = knex({ client: 'pg', connection: { ...pgConf!, host: '127.0.0.1', port }, pool: { min: 0, max: 2 } });
    const lens = new SQLOrbit({ enabled: true }, silentLogger, { NODE_ENV: 'test' });
    const dispose = instrumentKnex(db, lens);
    const ctx = lens.beginRequest('GET', '/di5');
    let rejected = '';
    try {
      await db.raw('SELECT 1');
      holdFirst = true;
      await lens.context.run(ctx, async () => {
        try {
          await db.raw(`SELECT pg_sleep(2), '${MARK}' AS m`).timeout(50, { cancel: true });
        } catch (err) {
          rejected = (err as Error).name;
        }
      });
      if (ending === 'destroy') await db.destroy();
      if (ending === 'cut') for (const s of sockets) s.destroy();
      await new Promise((r) => setTimeout(r, 1500));
    } finally {
      lens.endRequest(ctx, 200, '/di5');
      dispose();
      await db.destroy().catch(() => undefined);
    }
    const events = lens.store.getEvents().filter((e) => !e.success);
    const outputs = JSON.stringify([lens.store.getEvents(), lens.snapshot(), lens.request(ctx.id), events.map((e) => lens.fingerprint(e.info.fingerprint))]);
    lens.close();
    return { rejected, events, outputs, ctx };
  }

  it('control: the connection stays up, so the 57014 arrives and it is a timeout', async () => {
    const r = await run('none');
    assert.equal(r.rejected, 'KnexTimeoutError');
    assert.equal(r.events.length, 1);
    assert.deepEqual([r.events[0]!.error?.category, r.events[0]!.error?.code], ['timeout', '57014']);
    assert.equal(r.events[0]!.request?.id, r.ctx.id);
  });

  for (const ending of ['destroy', 'cut'] as const) {
    it(`${ending === 'destroy' ? 'the pool is destroyed' : 'the connection is cut'} before the reply: recorded once, under its request, as unknown, with no message text`, async () => {
      const r = await run(ending);
      assert.equal(r.rejected, 'KnexTimeoutError');
      assert.equal(r.events.length, 1, 'recorded once');
      const e = r.events[0]!;
      assert.equal(e.request?.id, r.ctx.id, 'under its request');
      assert.equal(e.error?.category, 'unknown', 'not a timeout: the client never learned what the server did');
      assert.equal(e.error?.code, undefined);
      assert.doesNotMatch(r.outputs, new RegExp(`${MARK}|terminated|pg_sleep`), 'neither the SQL Knex put in the message nor the message itself');
    });
  }
});
