import { randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, test, type BrowserContext } from '@playwright/test';
import express from 'express';
import { SQLOrbit } from '@sqlorbit/core';
import { createSQLOrbitHttp } from '@sqlorbit/http';

/**
 * Security assessment SA-03 and SA-08, and G1 verification finding G1-01, in Chromium, on loopback only:
 *  - an application that sends permissive, credentialed CORS headers (cors({ origin: true, credentials: true }))
 *    before SQLOrbit's middleware must not let a page on another localhost port read dashboard data;
 *  - a session cookie planted by another localhost port must not lock the user out;
 *  - bearer attempts from another localhost port must not spend the user's login budget (G1-01).
 * Ports do not separate sites: http://localhost:A and http://localhost:B are same-site, so the
 * SameSite=Strict session cookie is sent on requests from either.
 */

const TOKEN = randomBytes(32).toString('base64url');
const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };

let dashboard: Server;
let evil: Server;
let lens: SQLOrbit;
let D: string; // dashboard origin
let EVIL: string; // another port on the same host: same site
let evilHtml = '';

async function listen(server: Server): Promise<number> {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return (server.address() as AddressInfo).port;
}

test.beforeAll(async () => {
  lens = new SQLOrbit({ enabled: true }, silent, { NODE_ENV: 'test' });
  lens.record({ sql: "SELECT * FROM users WHERE email = 'victim@example.test'", parameters: [], durationMs: 3, startedAt: Date.now(), engine: 'postgres', source: 'e2e' });
  const orbit = createSQLOrbitHttp(lens, { auth: { token: TOKEN }, logger: silent });
  const app = express();
  app.use((req, res, next) => {
    // The application's own permissive CORS, registered before SQLOrbit.
    if (req.headers.origin) {
      res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Access-Control-Allow-Headers', 'x-sqlorbit-csrf, content-type, authorization');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST');
    }
    if (req.method === 'OPTIONS') return void res.status(204).end();
    next();
  });
  app.use(orbit.middleware());
  app.get('/', (_req, res) => void res.send('app'));
  dashboard = createServer(app);
  D = `http://localhost:${await listen(dashboard)}`;
  evil = createServer((_req, res) => {
    res.setHeader('Content-Type', 'text/html');
    res.end(evilHtml);
  });
  EVIL = `http://localhost:${await listen(evil)}`;
});

test.afterAll(async () => {
  dashboard.closeAllConnections();
  evil.closeAllConnections();
  await Promise.all([new Promise((r) => dashboard.close(r)), new Promise((r) => evil.close(r))]);
  lens.close();
});

async function signIn(context: BrowserContext) {
  const page = await context.newPage();
  await page.goto(`${D}/__sqlorbit/login`);
  await page.getByLabel('Access token').fill(TOKEN);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(/\/__sqlorbit\/$/);
  return page;
}

/** Status of the dashboard's own API call from the dashboard page (same origin). */
async function dashboardWorks(context: BrowserContext): Promise<number | string> {
  const page = await context.newPage();
  await page.goto(`${D}/__sqlorbit/`);
  if (!page.url().endsWith('/__sqlorbit/')) return `redirected to ${page.url().replace(D, '')}`;
  const status = await page.evaluate(async () => (await fetch('api/snapshot', { credentials: 'same-origin' })).status);
  await page.close();
  return status;
}

/** Runs `script` on a page served from another localhost port and returns what it wrote to document.title. */
async function fromOtherPort(context: BrowserContext, script: string): Promise<string> {
  evilHtml = `<script>${script}</script>`;
  const page = await context.newPage();
  await page.goto(`${EVIL}/`);
  await page.waitForFunction(() => document.title !== '', undefined, { timeout: 5000 });
  const title = await page.title();
  await page.close();
  return title;
}

test('the dashboard works same-origin, also with the application\'s permissive CORS', async ({ context }) => {
  const page = await context.newPage();
  await page.goto(`${D}/__sqlorbit/`);
  await expect(page).toHaveURL(/\/__sqlorbit\/login$/);
  await signIn(context);
  expect(await dashboardWorks(context)).toBe(200);
});

test('SA-03: a page on another localhost port cannot read the snapshot with the user\'s cookie', async ({ context }) => {
  await signIn(context);
  const read = (path: string) =>
    fromOtherPort(
      context,
      `fetch(${JSON.stringify(D + path)}, { credentials: 'include' })` +
        `.then((r) => r.text()).then((t) => { document.title = 'READ:' + t.slice(0, 60) }).catch((e) => { document.title = 'BLOCKED:' + e.name })`,
    );
  for (const path of ['/__sqlorbit/api/snapshot', '/__sqlorbit/api/fingerprints/0123456789abcdef', '/__sqlorbit/assets/app.js', '/__sqlorbit/']) {
    const title = await read(path);
    expect(title, path).toMatch(/^BLOCKED:/);
    expect(title).not.toContain('victim');
  }
  // A cross-origin reset through a CORS preflight is refused as well.
  const reset = await fromOtherPort(
    context,
    `fetch(${JSON.stringify(D + '/__sqlorbit/api/reset')}, { method: 'POST', credentials: 'include', headers: { 'x-sqlorbit-csrf': '1' } })` +
      `.then((r) => r.text()).then((t) => { document.title = 'RES:' + t }).catch((e) => { document.title = 'BLOCKED:' + e.name })`,
  );
  expect(reset).not.toContain('"ok":true');
  expect(lens.store.eventCount).toBe(1);
  // The user's own dashboard is unaffected.
  expect(await dashboardWorks(context)).toBe(200);
});

test('SA-08: a session cookie planted by another localhost port does not lock the user out', async ({ context }) => {
  await signIn(context);
  const planted = await fromOtherPort(context, `document.cookie = 'sqlorbit_session=planted; Path=/__sqlorbit/; Max-Age=600'; document.title = 'set'`);
  expect(planted).toBe('set');
  const names = (await context.cookies(`${D}/__sqlorbit/api/snapshot`)).filter((c) => c.name === 'sqlorbit_session');
  expect(names.length).toBe(2);
  expect(await dashboardWorks(context)).toBe(200);
  // Logging in again also works while the planted cookie is present.
  await signIn(context);
  expect(await dashboardWorks(context)).toBe(200);
});

// Last: on vulnerable code it locks the shared login budget for the rest of the run.
test('G1-01: bearer attempts from another localhost port do not lock the user out of logging in', async ({ context }) => {
  const result = await fromOtherPort(
    context,
    `(async () => { const statuses = []; for (let i = 0; i < 15; i++) { for (const path of ['/__sqlorbit/api/reset', '/__sqlorbit/logout']) {` +
      `try { const r = await fetch(${JSON.stringify(D)} + path, { method: 'POST', headers: { authorization: 'Bearer wrong-token-wrong-token-xx', 'x-sqlorbit-csrf': '1' } }); statuses.push(r.status); } catch (e) { statuses.push(e.name); } } }` +
      `document.title = 'DONE:' + [...new Set(statuses)].join(','); })()`,
  );
  expect(result).toMatch(/^DONE:/);
  expect(result).not.toContain('401');
  expect(result).not.toContain('429');
  // The developer opens the login page and signs in with the token.
  await signIn(context);
  expect(await dashboardWorks(context)).toBe(200);
});
