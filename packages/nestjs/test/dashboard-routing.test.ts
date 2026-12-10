import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { get, guardCalls, start, TOKEN } from './g1-helpers';

/** G1 verification findings G1-06 (guard ordering) and G1-07 (after close). */
describe('G1-06: network and Host checks run before application guards, whatever the prefix', () => {
  for (const [prefix, path] of [
    ['sqlorbit-api', 'sqlorbit'],
    ['__sqlorbit-v2', '__sqlorbit'],
    [undefined, '__sqlorbit'],
    ['api', '__sqlorbit'],
  ] as const) {
    it(`prefix ${JSON.stringify(prefix)}, path "${path}": a refused request runs no guard; an allowed one does`, async () => {
      const s = await start({ path }, { prefix });
      const base = `${prefix ? `/${prefix}` : ''}/${path}`;
      try {
        for (const target of [`${base}/api/snapshot`, `${base}/login`, `${base.toUpperCase()}/API/SNAPSHOT`]) {
          guardCalls.module = guardCalls.global = 0;
          const r = await get(s.port, target, { host: 'rebind.example', authorization: `Bearer ${TOKEN}` });
          assert.equal(r.status, 403, `${target}: ${r.body}`);
          assert.deepEqual(guardCalls, { module: 0, global: 0 }, target);
          guardCalls.module = guardCalls.global = 0;
          const proxied = await get(s.port, target, { authorization: `Bearer ${TOKEN}`, 'x-forwarded-for': '203.0.113.9' });
          assert.equal(JSON.parse(proxied.body).error, 'remote_access_disabled', target);
          assert.deepEqual(guardCalls, { module: 0, global: 0 }, `${target} (forwarded)`);
        }
        guardCalls.module = guardCalls.global = 0;
        assert.equal((await get(s.port, `${base}/api/snapshot`, { authorization: `Bearer ${TOKEN}` })).status, 200);
        assert.equal(guardCalls.global, 1, 'the application guard still applies to allowed requests');
      } finally {
        await s.app.close();
      }
    });
  }

  it('application routes that merely contain the mount name stay the application\'s', async () => {
    const s = await start({});
    try {
      const docs = await get(s.port, '/docs/__sqlorbit', { host: 'app.example' });
      assert.equal(docs.status, 200, docs.body);
      assert.equal(docs.body, 'app docs');
    } finally {
      await s.app.close();
    }
    const p = await start({ path: 'sqlorbit' }, { prefix: 'sqlorbit-api' });
    try {
      const notes = await get(p.port, '/sqlorbit-api/notes/sqlorbit', { host: 'app.example' });
      assert.equal(notes.status, 200, notes.body);
    } finally {
      await p.app.close();
    }
  });
});

describe('G1-07: the dashboard stops answering after sqlOrbit.close()', () => {
  it('every dashboard route answers 404 once the instance is closed; the application keeps working', async () => {
    const s = await start({});
    try {
      assert.equal((await get(s.port, '/__sqlorbit/api/snapshot', { authorization: `Bearer ${TOKEN}` })).status, 200);
      s.lens.close();
      for (const path of ['/__sqlorbit/api/snapshot', '/__sqlorbit/', '/__sqlorbit/login', '/__sqlorbit/assets/app.js']) {
        const r = await get(s.port, path, { authorization: `Bearer ${TOKEN}` });
        assert.equal(r.status, 404, `${path}: ${r.body.slice(0, 80)}`);
        assert.equal(r.body.includes('generatedAt'), false);
      }
      assert.equal((await get(s.port, '/docs/__sqlorbit')).status, 200);
    } finally {
      await s.app.close();
    }
  });
});
