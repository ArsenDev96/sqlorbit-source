import { randomBytes } from 'node:crypto';
import { DashboardHandler, type DashboardHandlerOptions, type DashboardRequest, type DashboardRoute } from '@sqlorbit/core';
import { makeLens } from './helpers';

/** Shared setup of the security assessment's dashboard handler tests (SA-02, SA-03, SA-04, SA-08). Requests come from a loopback peer unless they say otherwise. */
export const TOKEN = randomBytes(32).toString('base64url');
export const WINDOW_MS = 15 * 60 * 1000;
export const assets = { get: () => ({ contentType: 'text/html; charset=utf-8', body: Buffer.from('<html></html>') }) };

export function req(route: DashboardRoute, extra: Partial<DashboardRequest> = {}): DashboardRequest {
  return { route, basePath: '/__sqlorbit', secure: false, remoteAddress: '127.0.0.1', peerAddress: '127.0.0.1', raw: {}, ...extra, headers: { host: 'localhost:3000', ...extra.headers } };
}

/** A handler on a controllable clock, with helpers for login, bearer requests and a fresh session cookie. */
export function setup(auth: Record<string, unknown> = {}, options: Partial<DashboardHandlerOptions> = {}) {
  const clock = { t: 1_700_000_000_000 };
  const handler = new DashboardHandler(makeLens(), {
    auth: { token: TOKEN, ...auth },
    assets,
    now: () => clock.t,
    apiRateLimit: { burst: 100_000, perSecond: 100_000 },
    ...options,
  });
  const login = (remoteAddress: string, token: unknown = 'wrong') =>
    handler.handle(req('login-submit', { body: { token }, remoteAddress, headers: { accept: 'application/json' } }));
  const bearer = (remoteAddress: string, token: string) => handler.handle(req('api-snapshot', { remoteAddress, headers: { authorization: `Bearer ${token}` } }));
  const session = async () => ((await login('127.0.0.1', TOKEN)).cookies?.[0] ?? '').split(';')[0] as string;
  return { clock, handler, login, bearer, session };
}
