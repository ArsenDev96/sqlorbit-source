import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import type { Snapshot } from '@sqlorbit/core';
import { createExampleApp, type ExampleApp } from 'sqlorbit-example-nestjs-typeorm-mariadb';

/**
 * Browser end-to-end tests: real example app (NestJS + TypeORM + MariaDB),
 * real traffic, real dashboard in Chromium. Screenshots go to a local directory that is not published.
 */

// The example app builds its SQLOrbit from process.env: this suite runs as a test environment.
// (Outside "development" and "test", enabled: true alone is refused.)
process.env.NODE_ENV = 'test';
const e = process.env;
const db = e.SO_TEST_DB_HOST
  ? { host: e.SO_TEST_DB_HOST, port: Number(e.SO_TEST_DB_PORT), username: e.SO_TEST_DB_USER!, password: e.SO_TEST_DB_PASSWORD!, database: e.SO_TEST_DB_NAME! }
  : undefined;
const TOKEN = randomBytes(32).toString('base64url');
const SECRETS = ['Correct-Horse-Battery-Staple-42', 'bob@example.test', 'carol.secret@example.test', 'sk_test_INLINE_SECRET_123', 'alice@example.test'];
const SHOTS = join(__dirname, '..', '..', 'docs', 'screenshots');

let ex: ExampleApp;
let base: string;

async function traffic(url: string): Promise<void> {
  const hit = (p: string, init?: RequestInit) => fetch(`${url}${p}`, init).then((r) => r.arrayBuffer());
  await hit('/users');
  for (const id of [1, 2, 3, 4]) await hit(`/users/${id}`);
  await hit('/posts/n-plus-one');
  await hit('/posts/n-plus-one');
  await hit('/posts/joined');
  await hit('/slow');
  await hit('/slow');
  await hit('/repeated/few');
  await hit('/repeated/paginated');
  await hit('/repeated/bulk-insert', { method: 'POST' });
  await hit('/repeated/identical');
  await hit('/errors/missing-table');
  await hit('/errors/duplicate', { method: 'POST' });
  await hit('/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'bob@example.test', password: SECRETS[0] }) });
  await hit('/sensitive/inline');
  await hit('/edge/markup-identifier');
  await Promise.all(Array.from({ length: 20 }, (_, i) => hit(`/concurrency/${i}`)));
  await new Promise((r) => setTimeout(r, 50));
}

async function apiSnapshot(): Promise<Snapshot> {
  return (await (await fetch(`${base}/__sqlorbit/api/snapshot`, { headers: { authorization: `Bearer ${TOKEN}` } })).json()) as Snapshot;
}

async function login(page: Page): Promise<void> {
  await page.goto(`${base}/__sqlorbit/`);
  await expect(page).toHaveURL(/\/__sqlorbit\/login$/);
  await page.getByLabel('Access token').fill(TOKEN);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(/\/__sqlorbit\/$/);
  await expect(page.getByTestId('kpi-all')).not.toHaveText('–');
}

test.describe('SQLOrbit dashboard', () => {
  test.skip(!db, 'no database: run via "npm run test:e2e"');

  test.beforeAll(async () => {
    mkdirSync(SHOTS, { recursive: true });
    ex = await createExampleApp({ db: db!, sqlOrbitToken: TOKEN, sqlOrbit: { enabled: true, slowQueryThresholdMs: 200 }, resetSchema: true, logger: false });
    await ex.app.listen(0, '127.0.0.1');
    base = (await ex.app.getUrl()).replace('[::1]', '127.0.0.1');
    await traffic(base);
  });

  test.afterAll(async () => {
    await ex?.app.close();
  });

  test('requires login; a wrong token is rejected without echoing input', async ({ page }) => {
    await page.goto(`${base}/__sqlorbit/`);
    await expect(page).toHaveURL(/\/login$/);
    await page.getByLabel('Access token').fill('definitely-not-the-token-<b>x</b>');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page.getByRole('alert')).toHaveText('Invalid token.');
    expect(await page.content()).not.toContain('definitely-not-the-token');
    await page.screenshot({ path: join(SHOTS, 'login.png') });
  });

  test('shows metrics that match the API and the generated traffic', async ({ page }) => {
    const consoleErrors: string[] = [];
    page.on('console', (m) => m.type() === 'error' && consoleErrors.push(m.text()));
    page.on('dialog', () => consoleErrors.push('unexpected dialog (possible XSS)'));
    await login(page);

    const snap = await apiSnapshot();
    await expect(page.getByTestId('kpi-all')).toHaveText(snap.summary.totalQueries.toLocaleString('en-US'));
    await expect(page.getByTestId('kpi-slow')).toHaveText(String(snap.summary.slowQueries));
    await expect(page.getByTestId('kpi-n1')).toHaveText(String(snap.summary.possibleNPlusOne));
    await expect(page.getByTestId('kpi-errors')).toHaveText(String(snap.summary.errorQueries));
    // M4: the coverage notice appears exactly when the API says the data is incomplete (full capture here).
    expect(snap.config.capture).toBe('full');
    if (snap.coverage.complete) await expect(page.getByTestId('coverage')).toBeHidden();
    else await expect(page.getByTestId('coverage')).toContainText('Incomplete data');
    // Exact expectations from the traffic above.
    // Slow queries: a duration is wall-clock time, so on a loaded machine any statement can cross the threshold.
    // The two SLEEP(0.3) statements of /slow must be slow, and every slow count must agree with the measured
    // durations and add up to the total, instead of assuming that no other statement ever takes 200 ms.
    const threshold = snap.config.slowQueryThresholdMs;
    expect(threshold).toBe(200);
    const sleeps = snap.fingerprints.filter((f) => /\bSLEEP\(/i.test(f.sql));
    expect(sleeps).toHaveLength(1);
    expect(sleeps[0]).toMatchObject({ count: 2, slowCount: 2, endpoints: [{ endpoint: 'GET /slow', count: 2 }] });
    expect(sleeps[0]!.minMs).toBeGreaterThan(threshold);
    expect(snap.endpoints.find((x) => x.endpoint === 'GET /slow')).toMatchObject({ queries: 2, slowQueries: 2 });
    expect(snap.omitted.fingerprints).toBe(0);
    expect(snap.fingerprints.reduce((n, f) => n + f.count, 0)).toBe(snap.summary.totalQueries);
    for (const f of snap.fingerprints) {
      // minMs and maxMs are rounded to 0.01 ms: only a strict comparison decides the classification.
      if (f.maxMs < threshold) expect(f.slowCount, `${f.sql}: max ${f.maxMs} ms`).toBe(0);
      if (f.minMs > threshold) expect(f.slowCount, `${f.sql}: min ${f.minMs} ms`).toBe(f.count);
      expect(f.slowCount).toBeLessThanOrEqual(f.count);
    }
    expect(snap.summary.slowQueries).toBe(snap.fingerprints.reduce((n, f) => n + f.slowCount, 0));
    expect(snap.summary.slowQueries).toBeGreaterThanOrEqual(2);
    expect(snap.summary.possibleNPlusOne).toBe(1);
    expect(snap.summary.errorQueries).toBe(2);
    expect(snap.summary.repeatedIdentical).toBe(1);

    // Charts rendered.
    await expect(page.getByTestId('duration-histogram').locator('svg path.bar').first()).toBeVisible();
    // All traffic may fall into one interval: then the series is a single marker rather than a line.
    await expect(page.getByTestId('duration-timeline').locator('svg')).toBeVisible();
    expect(await page.getByTestId('duration-timeline').locator('svg circle.marker, svg path.line').count()).toBeGreaterThan(0);

    // Top problem endpoints: most severe first, with issue badges.
    const firstProblem = page.getByTestId('problem-endpoints').locator('tbody tr').first();
    await expect(firstProblem).toContainText('GET /posts/n-plus-one');
    await expect(firstProblem).toContainText('Possible N+1');

    // Compact finding row with exact one-line evidence.
    const n1 = page.getByTestId('findings').locator('li[data-kind="possible-n-plus-one"]');
    await expect(n1).toContainText('Possible N+1 query pattern (heuristic)');
    await expect(n1).toContainText('GET /posts/n-plus-one');
    await expect(n1).toContainText('10× in one request · 10 distinct parameter sets · 2 requests');

    // Endpoint ranking with issue badges next to the numbers.
    const ranking = page.getByTestId('endpoints-table');
    await expect(ranking).toContainText('GET /posts/n-plus-one');
    await expect(ranking.locator('tr', { hasText: 'GET /slow' })).toContainText('Slow');
    await expect(ranking.locator('tr', { hasText: 'GET /errors/missing-table' })).toContainText('Error');
    await expect(ranking.locator('tr', { hasText: 'GET /repeated/identical' })).toContainText('Repeated');
    await expect(ranking.locator('tr', { hasText: 'GET /posts/joined' }).locator('.chip')).toHaveCount(0);

    // "Why this is flagged": each criterion with its measured value and threshold.
    await n1.getByRole('button', { name: /^Details/ }).click();
    const drawer = page.getByTestId('drawer');
    const criteria = drawer.getByTestId('criteria');
    await expect(criteria).toContainText('ran 10 times within a single request (threshold ≥ 5)');
    await expect(criteria).toContainText('10 different parameter sets (threshold ≥ 5)');
    await expect(criteria).toContainText('likely the parent query');
    await expect(drawer).toContainText('Why this is flagged (heuristic)');
    await expect(drawer).toContainText('Suggested investigation');
    await expect(drawer).toContainText('Heuristic: SQLOrbit only sees SQL shape');
    await page.keyboard.press('Escape');
    await expect(drawer).toHaveCount(0);

    // Focus returned to "Details" after Escape (correct); drop the ring for the docs image.
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    // A sticky header is captured mid-page in full-page screenshots; unstick it for the docs image only.
    await page.evaluate(() => ((document.querySelector('.topbar') as HTMLElement).style.position = 'static'));
    await page.screenshot({ path: join(SHOTS, 'dashboard-light.png'), fullPage: true });
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: join(SHOTS, 'dashboard-overview.png') });

    // No secrets anywhere in the rendered page; markup in SQL rendered as text, never executed.
    const html = await page.content();
    for (const s of SECRETS) expect(html).not.toContain(s);
    await expect(page.getByTestId('queries-table')).toContainText('<img src=x onerror=alert(document.domain)>');
    expect(await page.locator('img[src="x"]').count()).toBe(0);
    expect(consoleErrors).toEqual([]);
  });

  test('query list filters, sorting and details drawer', async ({ page }) => {
    await login(page);
    const snap = await apiSnapshot();
    const table = page.getByTestId('queries-table');

    await page.getByTestId('flag-filter').selectOption('errors');
    await expect(table.locator('tbody tr')).toHaveCount(snap.fingerprints.filter((f) => f.errorCount > 0).length);
    await page.getByTestId('flag-filter').selectOption('n1');
    await expect(table.locator('tbody tr')).toHaveCount(1);
    await page.getByTestId('flag-filter').selectOption('all');

    await page.getByTestId('query-search').fill('SLEEP');
    await expect(table.locator('tbody tr')).toHaveCount(1);
    await page.getByTestId('query-search').fill('');

    await table.getByRole('button', { name: 'Count' }).click();
    const maxCount = Math.max(...snap.fingerprints.map((f) => f.count));
    await expect(table.locator('tbody tr').first().locator('td').nth(3)).toHaveText(maxCount.toLocaleString('en-US'));

    // Open the N+1 query details from the KPI tile filter.
    await page.getByTestId('kpi-n1').click();
    await table.locator('tbody tr').first().click();
    const drawer = page.getByTestId('drawer');
    await expect(drawer).toBeVisible();
    await expect(page.getByTestId('drawer-sql')).toContainText('FROM `post`');
    await expect(drawer).toContainText('values not collected');
    await expect(drawer).toContainText('Possible N+1 query pattern (heuristic)');
    await page.screenshot({ path: join(SHOTS, 'query-details.png') });

    // SQL is shown one clause per line; evidence is open by default. Navigate to the request.
    await expect(page.getByTestId('drawer-sql')).toContainText('\nFROM `post`');
    await drawer.getByRole('button', { name: /^request / }).first().click();
    await expect(drawer).toContainText('Queries in execution order');
    await expect(drawer.locator('tbody tr')).toHaveCount(11);
    await page.screenshot({ path: join(SHOTS, 'request-details.png') });
    await page.keyboard.press('Escape');
    await expect(drawer).toHaveCount(0);
  });

  test('accessibility: drawer focus trap and inert background, persistent notice, copy SQL', async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, permissions: ['clipboard-read', 'clipboard-write'] });
    const page = await context.newPage();
    await login(page);

    // The reading notice is open on first visit; collapsing it is remembered.
    const notice = page.getByTestId('notice');
    await expect(notice).toHaveAttribute('open', '');
    await notice.locator('summary').click();
    // The preference is saved from the 'toggle' event, which the browser fires a task after the
    // click; reloading before it runs would lose it (seen once in CI).
    await expect.poll(() => page.evaluate(() => localStorage.getItem('sqlorbit.noticeCollapsed'))).toBe('1');
    await page.reload();
    await expect(page.getByTestId('kpi-all')).not.toHaveText('–');
    await expect(page.getByTestId('notice')).not.toHaveAttribute('open', '');

    // Modal drawer: background inert, Tab and Shift+Tab never leave it.
    const opener = page.getByTestId('queries-table').locator('tbody tr').first();
    await opener.focus();
    await page.keyboard.press('Enter');
    const drawer = page.getByTestId('drawer');
    await expect(drawer).toBeVisible();
    await expect(page.locator('main.shell')).toHaveAttribute('inert', '');
    const insideDrawer = () => page.evaluate(() => Boolean(document.activeElement?.closest('[data-testid="drawer"]')));
    for (let i = 0; i < 30; i++) {
      await page.keyboard.press('Tab');
      expect(await insideDrawer()).toBe(true);
    }
    for (let i = 0; i < 10; i++) {
      await page.keyboard.press('Shift+Tab');
      expect(await insideDrawer()).toBe(true);
    }

    // Copy puts exactly the displayed (formatted) SQL on the clipboard.
    await drawer.getByTestId('copy-sql').click();
    await expect(drawer.getByRole('status')).toHaveText('Copied');
    // The Windows clipboard converts \n to \r\n; compare line content.
    const clipboard = (await page.evaluate(() => navigator.clipboard.readText())).replace(/\r\n/g, '\n');
    expect(clipboard).toBe(await page.getByTestId('drawer-sql').textContent());

    // Escape closes, restores focus to the opener and re-enables the background.
    await page.keyboard.press('Escape');
    await expect(drawer).toHaveCount(0);
    await expect(page.locator('main.shell')).not.toHaveAttribute('inert', '');
    expect(await page.evaluate(() => document.activeElement?.getAttribute('data-fingerprint'))).toBeTruthy();
    await context.close();
  });

  test('focus returns to the opener when a refresh completes while the drawer is open', async ({ page }) => {
    await login(page);
    await expect(page.getByTestId('kpi-all')).not.toHaveText('–');

    // Hold the next snapshot response until the drawer is open (an auto-refresh that started just
    // before the user opened it).
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    await page.route('**/api/snapshot', async (route) => {
      await held;
      await route.continue();
    });
    await page.getByRole('button', { name: 'Refresh', exact: true }).click();

    const opener = page.getByTestId('queries-table').locator('tbody tr').first();
    const fingerprint = await opener.getAttribute('data-fingerprint');
    await opener.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('drawer')).toBeVisible();

    const finished = page.waitForEvent('requestfinished', (r) => r.url().endsWith('/api/snapshot'));
    release();
    await finished;
    await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 100))); // let the page handle it

    await page.keyboard.press('Escape');
    await expect(page.getByTestId('drawer')).toHaveCount(0);
    expect(await page.evaluate(() => document.activeElement?.getAttribute('data-fingerprint'))).toBe(fingerprint);
  });

  test('keyboard focus survives auto-refresh and sorting', async ({ page }) => {
    await login(page);
    await expect(page.getByTestId('kpi-all')).not.toHaveText('–');
    const focusedFingerprint = () => page.evaluate(() => document.activeElement?.getAttribute('data-fingerprint'));

    // A focused row stays focused when the auto-refresh (every 5 s) rebuilds the table.
    const row = page.getByTestId('queries-table').locator('tbody tr').nth(1);
    const fingerprint = await row.getAttribute('data-fingerprint');
    await row.focus();
    await page.waitForEvent('requestfinished', { predicate: (r) => r.url().endsWith('/api/snapshot'), timeout: 10_000 });
    await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 100))); // let the page render it
    expect(await focusedFingerprint()).toBe(fingerprint);

    // Sorting from the keyboard keeps focus on the same column header.
    await page.getByTestId('queries-table').getByRole('button', { name: 'Count', exact: true }).focus();
    const focusedSortKey = () => page.evaluate(() => (document.activeElement?.closest('[data-testid="queries-table"]') ? document.activeElement.getAttribute('data-key') : null));
    await page.keyboard.press('Enter');
    expect(await focusedSortKey()).toBe('sort count');
    await page.keyboard.press('Enter');
    expect(await focusedSortKey()).toBe('sort count');
  });

  test('hover tooltip on the duration chart', async ({ page }) => {
    await login(page);
    const hit = page.getByTestId('duration-histogram').locator('rect.hit').nth(1);
    await hit.hover();
    await expect(page.getByTestId('duration-histogram').locator('.tooltip')).toBeVisible();
  });

  test('responsive at phone width and readable in dark mode', async ({ browser }) => {
    const mobile = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, colorScheme: 'light' });
    const page = await mobile.newPage();
    await login(page);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow).toBeLessThanOrEqual(0);
    await page.screenshot({ path: join(SHOTS, 'dashboard-mobile.png'), fullPage: false });
    await mobile.close();

    const dark = await browser.newContext({ viewport: { width: 1440, height: 1000 }, colorScheme: 'dark' });
    const darkPage = await dark.newPage();
    await login(darkPage);
    const bg = await darkPage.evaluate(() => getComputedStyle(document.body).backgroundColor);
    expect(bg).toBe('rgb(18, 18, 17)');
    await darkPage.screenshot({ path: join(SHOTS, 'dashboard-dark.png'), fullPage: false });
    await dark.close();
  });

  test('sign out ends the session for UI and API', async ({ page }) => {
    await login(page);
    await page.getByRole('button', { name: 'Sign out' }).click();
    await expect(page).toHaveURL(/\/login$/);
    // Same cookie jar as the page (the login page's CSP blocks fetch() from the page itself).
    const res = await page.request.get(`${base}/__sqlorbit/api/snapshot`);
    expect(res.status()).toBe(401);
    await page.goto(`${base}/__sqlorbit/`);
    await expect(page).toHaveURL(/\/login(\?error=expired)?$/);
  });

  test('a row says why its text stops, and only a stored copy is called shortened to maxQueryLength', async ({ page }) => {
    const mark = 'zqlimitmark';
    const at = { parameters: [], durationMs: 1, startedAt: Date.now(), engine: 'mariadb', source: 'e2e', context: null };
    const stored = ex.sqlOrbit.record({ ...at, sql: `SELECT ${'stored_only, '.repeat(400)}y FROM t` });
    const input = ex.sqlOrbit.record({ ...at, sql: `SELECT ${'input_cut, '.repeat(6000)}y FROM t` });
    const quoting = ex.sqlOrbit.record({ ...at, sql: `SELECT 'C:\\' AND ${mark} = 1` });
    const encoding = ex.sqlOrbit.record({ ...at, sql: `SELECT 'caf\u00e9' AS ${mark}` });
    await expect.poll(async () => (await apiSnapshot()).fingerprints.some((f) => f.fingerprint === encoding.info.fingerprint), { timeout: 15_000 }).toBe(true);
    await login(page);
    const note = page.getByTestId('text-limit-note');
    for (const [event, text] of [[stored, 'SQLOrbit read the whole statement'], [input, 'maxInputLength'], [quoting, 'quoting'], [encoding, 'Bound parameters keep such text out of the SQL']] as const) {
      await page.locator(`tr[data-fingerprint="${event.info.fingerprint}"]`).click();
      await expect(note).toContainText(text);
      await page.keyboard.press('Escape');
    }
    expect(await page.content()).not.toContain(mark);
  });

  test('a withheld statement is told apart from a normalized one, in the list and the drawer, and shows nothing of itself', async ({ page }) => {
    const mark = 'zqwithheldmark';
    const kept = ex.sqlOrbit.record({ sql: 'SELECT withheld_control FROM t', parameters: [], durationMs: 1, startedAt: Date.now(), engine: 'mariadb', source: 'e2e', context: null })!;
    const withheld = ex.sqlOrbit.record({ sql: `CREATE ROLE ${mark}`, parameters: [], durationMs: 1, startedAt: Date.now(), engine: 'mariadb', source: 'e2e', context: null })!;
    const unsupported = ex.sqlOrbit.record({ sql: `INSERT INTO st EXEC rp ${mark}`, parameters: [], durationMs: 1, startedAt: Date.now(), engine: 'mssql', source: 'e2e', context: null })!;
    // The API serves a snapshot for a moment after building it: wait until it holds these rows before the page reads it.
    await expect.poll(async () => (await apiSnapshot()).fingerprints.some((f) => f.fingerprint === unsupported.info.fingerprint), { timeout: 15_000 }).toBe(true);
    await login(page);
    const row = (fp: string) => page.locator(`tr[data-fingerprint="${fp}"]`);
    await expect(row(withheld.info.fingerprint).getByTestId('chip-withheld')).toBeVisible();
    await expect(row(unsupported.info.fingerprint).getByTestId('chip-withheld')).toBeVisible();
    await expect(row(kept.info.fingerprint)).toBeVisible();
    await expect(row(kept.info.fingerprint).getByTestId('chip-withheld')).toHaveCount(0);
    await row(withheld.info.fingerprint).click();
    await expect(page.getByTestId('withheld-note')).toBeVisible();
    await expect(page.getByTestId('drawer-sql')).toContainText('statement withheld');
    expect(await page.content()).not.toContain(mark);
    await page.keyboard.press('Escape');
    expect(JSON.stringify(await apiSnapshot())).not.toContain(mark);
  });
});
