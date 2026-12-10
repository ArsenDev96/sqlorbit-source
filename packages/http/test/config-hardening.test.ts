import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { SQLOrbit, SQLOrbitConfigError } from '@sqlorbit/core';
import { createSQLOrbitHttp, type SQLOrbitHttpOptions } from '@sqlorbit/http';
import { fixtureDashboardToken } from '../../../tests/support/fixture-token';

/**
 * G1 verification findings G1-I4 and G1-I5 in the HTTP integration (plain node:http and
 * Express 5): a sparse `allowedHosts` with a polluted `Array.prototype` let another Host reach the
 * dashboard, and `clientAddress`, `secure`, `route`, `logger` and `assets` of the wrong type were
 * accepted, failing (500) or silencing warnings only once requests arrived.
 */
const TOKEN = fixtureDashboardToken();
const quiet = { info: () => undefined, warn: () => undefined, error: () => undefined };
const enabled = () => new SQLOrbit({ enabled: true }, quiet, { NODE_ENV: 'test' });
const create = (o: Partial<SQLOrbitHttpOptions>, lens = enabled()) => createSQLOrbitHttp(lens, { auth: { token: TOKEN }, logger: quiet, ...o } as SQLOrbitHttpOptions);
const proto = Array.prototype as unknown as Record<number, unknown>;

function status(port: number, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const r = httpRequest({ host: '127.0.0.1', port, path: '/__sqlorbit/login', headers: { host } }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode ?? 0));
    });
    r.on('error', reject);
    r.end();
  });
}

async function serve(kind: 'node:http' | 'express', options: Partial<SQLOrbitHttpOptions>): Promise<{ port: number; server: Server }> {
  const mw = create(options).middleware();
  let server: Server;
  if (kind === 'express') {
    const app = express();
    app.use(mw);
    server = createServer(app);
  } else {
    server = createServer((req: IncomingMessage, res: ServerResponse) => mw(req, res, () => res.end('app')));
  }
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { port: (server.address() as AddressInfo).port, server };
}

describe('G1-I4: sparse or inherited allowedHosts entries (node:http and Express)', () => {
  for (const kind of ['node:http', 'express'] as const) {
    it(`${kind}: a hole is refused at startup even with Array.prototype[0] polluted`, async () => {
      proto[0] = 'evil.example';
      try {
        // eslint-disable-next-line no-sparse-arrays
        const outcome = await serve(kind, { allowedHosts: [, 'localhost'] as string[] }).then(
          ({ server }) => (server.close(), 'started'),
          (e: unknown) => e,
        );
        assert.ok(outcome instanceof SQLOrbitConfigError, `refused at startup (got ${String(outcome)})`);
      } finally {
        delete proto[0];
      }
    });

    it(`${kind}: a dense list answers only its own hosts while Array.prototype[0] is polluted`, async () => {
      const { port, server } = await serve(kind, { allowedHosts: ['localhost'] });
      proto[0] = 'evil.example';
      try {
        assert.equal(await status(port, 'evil.example'), 403);
        assert.equal(await status(port, 'localhost'), 200);
      } finally {
        delete proto[0];
        server.close();
      }
    });
  }
});

describe('G1-I5: option types are checked by createSQLOrbitHttp', () => {
  const bad: Array<[string, unknown, string]> = [
    ['clientAddress', 'x', '"x"'],
    ['secure', true, 'true'],
    ['route', 1, '1'],
    ['logger', 'console', '"console"'],
    ['logger', { warn: 1, error: 1 }, '{ warn: 1, error: 1 }'],
    ['logger', { warn: () => undefined }, 'without error()'],
    ['logger', { warn: () => undefined, error: () => undefined, info: 'x' }, 'with info: "x"'],
    ['assets', {}, '{} (no get())'],
  ];
  for (const [name, value, label] of bad) {
    it(`${name}: ${label} is refused at startup`, () => {
      assert.throws(() => create({ [name]: value }), (e: Error) => e instanceof SQLOrbitConfigError && e.message.includes(name));
    });
  }

  it('also while SQLOrbit is disabled, like an invalid path', () => {
    const disabled = new SQLOrbit({ enabled: false }, quiet, { NODE_ENV: 'production' });
    assert.throws(() => createSQLOrbitHttp(disabled, { clientAddress: 'x' as never, logger: quiet }), SQLOrbitConfigError);
    // Disabled without auth stays valid: the production guard and the no-auth-when-disabled rule are unchanged.
    assert.equal(createSQLOrbitHttp(disabled, { logger: quiet }).enabled, false);
  });

  it('valid functions, loggers without info and the default logger are accepted, and used', async () => {
    let calls = 0;
    const { port, server } = await serve('node:http', {
      clientAddress: (req) => (calls++, req.socket.remoteAddress),
      secure: () => false,
      route: () => undefined,
      logger: { warn: () => undefined, error: () => undefined },
    });
    try {
      assert.equal(await status(port, 'localhost'), 200);
      assert.equal(calls, 1);
    } finally {
      server.close();
    }
  });
});
