# @sqlorbit/knex

[SQLOrbit](https://github.com/ArsenDev96/sqlorbit-source#readme) integration for [Knex.js](https://knexjs.org/):
records the SQL statements a Knex instance sends, with their duration, outcome and request, for
SQLOrbit's dashboard of slow, repeated and failed queries and possible N+1 patterns. It listens to
Knex's own `query` events; nothing is patched.

SQLOrbit is a development-first diagnostic tool: it is on by default only when `NODE_ENV` is
`development` or `test`, and it is not an always-on production monitor.

> **Alpha.** APIs and defaults may change between alpha versions. The `alpha` dist-tag names the newest
> alpha. The install commands below pin this version with `--save-exact`; use the same
> version for every `@sqlorbit/*` package.

## Install

```bash
npm install --save-exact @sqlorbit/core@0.1.0-alpha.2 @sqlorbit/http@0.1.0-alpha.2 @sqlorbit/knex@0.1.0-alpha.2 knex pg
```

> **On MariaDB or MySQL, turn on restricted capture:** `createSQLOrbit({ capture: 'restricted' })`. SQLOrbit removes values from
> the SQL it shows, but for connections recorded through this package it is **not established** that this always works on these
> servers. The security assessment for this version covers only `@sqlorbit/mysql2` used directly, in named configurations.
> Restricted capture keeps no SQL text: rows show a label, the statement type and timings.
> [Details](https://github.com/ArsenDev96/sqlorbit-source/blob/main/SECURITY.md#sql-confidentiality-protections-and-assurance)

Use `mysql2` instead of `pg` for MySQL/MariaDB.

| Requirement | Version |
|---|---|
| Node.js | 22 or 24 (`^22.0.0 \|\| ^24.0.0`) |
| `knex` (optional peer: install it yourself) | `^3.0.1`; tested 3.0.1 and 3.3.0 |
| Drivers and databases | tested: `pg` with PostgreSQL 17, `mysql2` with MariaDB 11.4 |

## Example

```js
const { knex } = require('knex');
const { createSQLOrbit } = require('@sqlorbit/core');
const { createSQLOrbitHttp } = require('@sqlorbit/http');
const { instrumentKnex } = require('@sqlorbit/knex');

async function main() {
  const sqlOrbit = createSQLOrbit({ slowQueryThresholdMs: 100 }); // on when NODE_ENV is development or test
  const db = knex({ client: 'pg', connection: process.env.DATABASE_URL }); // or client: 'mysql2'
  instrumentKnex(db, sqlOrbit); // returns a function that removes it

  const dashboard = await createSQLOrbitHttp(sqlOrbit, { auth: { token: process.env.SQLORBIT_TOKEN } }).listen();

  await db.raw('select ? as answer', [42]);
  console.log(`recorded ${sqlOrbit.store.eventCount} statement(s); dashboard: ${dashboard?.url}`);

  process.once('SIGINT', () => { // keeps running so you can open the dashboard; Ctrl+C stops it
    sqlOrbit.close(); // removes the listener and closes the dashboard server
    void db.destroy();
  });
}
void main();
```

```bash
export SQLORBIT_TOKEN=$(node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))")
NODE_ENV=development DATABASE_URL=postgres://user:password@localhost:5432/app node app.js
```

To attribute statements to your application's endpoints, mount the dashboard in your server with
[`@sqlorbit/http`](https://github.com/ArsenDev96/sqlorbit-source/tree/main/packages/http#readme) or use
`@sqlorbit/nestjs`.

## What is recorded

- Query-builder and `raw` statements in promise and callback form, in and outside transactions
  started from the instance, including failed and cancelled ones (`timeout(ms, { cancel: true })`).
- Duration: from the moment Knex sends the statement (after it got a connection) until Knex has
  processed the result.
- **Not recorded:** Knex's own `BEGIN` / `COMMIT` / `ROLLBACK` and savepoint statements,
  schema-builder statements, `.stream()` / `.pipe()`, and statements abandoned by `timeout()`
  without `cancel`.
- With `@sqlorbit/pg` or `@sqlorbit/mysql2` attached to the same connections and SQLOrbit instance,
  each statement is still recorded once (by the driver integration).
- **Statements waiting for completion.** At most 1 000 per instrumented Knex instance, and together with
  every other adapter at most the SQLOrbit option `maxPendingQueries` (default 10 000). Past either, the
  oldest waiting statement is released and is not recorded when it completes (`abandoned`, or the
  SQLOrbit counter `pendingEvicted`). The statement itself runs unchanged. A waiting entry holds its start
  times and request, not its SQL text once the hand-off to a driver integration is decided (M2). Since M3 a
  waiting entry older than the SQLOrbit option `maxPendingAgeMs` (default 15 minutes) is released too
  (`pendingExpired`) and its statement is not recorded when it completes.
- **Unsampled requests (M3).** With `sampleRate < 1` and `alwaysCaptureSlowAndFailed: false`, a statement of
  an unsampled request keeps no waiting entry and is counted in `sampledOut` (twice when a driver
  integration is attached to the same connections, once by each).

More: [LIMITATIONS.md](https://github.com/ArsenDev96/sqlorbit-source/blob/main/LIMITATIONS.md).

## Security

- SQL is stored normalized: literals become `?`, comments are removed; parameter values and driver
  error messages are never stored.
- The dashboard requires a token or your own `authorize`, and answers only to loopback host names
  unless you list others in `allowedHosts`.
- Details: [SECURITY.md](https://github.com/ArsenDev96/sqlorbit-source/blob/main/SECURITY.md).

## Documentation

[SQLOrbit README](https://github.com/ArsenDev96/sqlorbit-source#readme) ·
[Limitations](https://github.com/ArsenDev96/sqlorbit-source/blob/main/LIMITATIONS.md) ·
[Performance](https://github.com/ArsenDev96/sqlorbit-source/blob/main/PERFORMANCE.md)

License: MIT.
