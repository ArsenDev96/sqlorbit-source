# @sqlorbit/kysely

[SQLOrbit](https://github.com/ArsenDev96/sqlorbit-source#readme) integration for [Kysely](https://kysely.dev/)
with its PostgreSQL, MySQL or SQLite dialect: records every statement Kysely sends, with its
duration, outcome and request, for SQLOrbit's dashboard of slow, repeated and failed queries and
possible N+1 patterns. It wraps the dialect you pass to `new Kysely()` and times each statement where
Kysely's driver runs it; your plugins, `log` option, driver and pool are not changed.

SQLOrbit is a development-first diagnostic tool: it is on by default only when `NODE_ENV` is
`development` or `test`, and it is not an always-on production monitor.

> **Alpha.** APIs and defaults may change between alpha versions. The `alpha` dist-tag names the newest
> alpha. The install commands below pin this version with `--save-exact`; use the same
> version for every `@sqlorbit/*` package.

## Install

```bash
npm install --save-exact @sqlorbit/core@0.1.0-alpha.2 @sqlorbit/http@0.1.0-alpha.2 @sqlorbit/kysely@0.1.0-alpha.2 kysely pg
```

> **On MariaDB or MySQL, turn on restricted capture:** `createSQLOrbit({ capture: 'restricted' })`. SQLOrbit removes values from
> the SQL it shows, but for connections recorded through this package it is **not established** that this always works on these
> servers. The security assessment for this version covers only `@sqlorbit/mysql2` used directly, in named configurations.
> Restricted capture keeps no SQL text: rows show a label, the statement type and timings.
> [Details](https://github.com/ArsenDev96/sqlorbit-source/blob/main/SECURITY.md#sql-confidentiality-protections-and-assurance)

Use `mysql2` or `better-sqlite3` instead of `pg` for those dialects.

| Requirement | Version |
|---|---|
| Node.js | 22 or 24; **Kysely 0.29 is an ES module, which `require()` loads from Node.js 22.12** |
| `kysely` (optional peer: install it yourself) | `^0.28.17 \|\| ^0.29.0`; tested 0.28.17, 0.29.0, 0.29.6 and 0.29.7 |
| Dialects and databases | tested: `PostgresDialect` (pg) with PostgreSQL 17, `MysqlDialect` (mysql2) with MariaDB 11.4, `SqliteDialect` (better-sqlite3) |

Kysely 0.28.0–0.28.16 have high-severity SQL injection advisories and are not supported.

## Example

```js
const { Pool } = require('pg');
const { Kysely, PostgresDialect, sql } = require('kysely'); // or MysqlDialect, SqliteDialect
const { createSQLOrbit } = require('@sqlorbit/core');
const { createSQLOrbitHttp } = require('@sqlorbit/http');
const { instrumentKysely } = require('@sqlorbit/kysely');

async function main() {
  const sqlOrbit = createSQLOrbit({ slowQueryThresholdMs: 100 }); // on when NODE_ENV is development or test
  const so = instrumentKysely(sqlOrbit); // { engine: 'mariadb' } for MariaDB
  const db = new Kysely({ dialect: so.dialect(new PostgresDialect({ pool: new Pool({ connectionString: process.env.DATABASE_URL }) })) });

  const dashboard = await createSQLOrbitHttp(sqlOrbit, { auth: { token: process.env.SQLORBIT_TOKEN } }).listen();

  await sql`select 42 as answer`.execute(db);
  console.log(`recorded ${sqlOrbit.store.eventCount} statement(s); dashboard: ${dashboard?.url}`);

  process.once('SIGINT', () => { // keeps running so you can open the dashboard; Ctrl+C stops it
    sqlOrbit.close(); // stops recording and closes the dashboard server; destroys nothing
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

- Query builders, `sql` templates, writes, transaction control and savepoints, streams and failed
  statements, through the instrumented dialect's `executeQuery` / `streamQuery`.
- Duration: on an acquired connection (pool wait excluded), the interval Kysely's `log` option
  reports. A `.stream()` is recorded once, from the first read until it ends, fails or the consumer
  stops it with `return()`, also when the iterator answers `return()` with `done: false`. A `throw()` that
  the iterator handles, answering `done: false`, does not end it. A statement or stream that ends after
  `dispose()` is not recorded.
- Cancellation with an abort signal (Kysely 0.29, PostgreSQL, `'cancel query'`): recorded with the
  database's code. Before Kysely 0.29.4 Kysely's cancel connection omits the pool's password, so on a
  password-protected server the statement runs to the end and is recorded as completed.
- **Not supported:** `MssqlDialect`, dialects not built on Kysely's PostgreSQL, MySQL or SQLite
  adapter (refused), `new Kysely({ executor })`, and statements a driver sends outside
  `executeQuery` (cancellation helpers).
- With `@sqlorbit/pg`, `@sqlorbit/mysql2` or `@sqlorbit/drizzle` on the same connections and SQLOrbit
  instance, each statement is recorded once.

### Capability details

Full = recorded and tested; Partial = recorded with the limitation stated; Unsupported = not recorded.

| Capability | `PostgresDialect` (pg) | `MysqlDialect` (mysql2) | `SqliteDialect` (better-sqlite3) |
|---|---|---|---|
| Query builders, `sql` templates, joins, writes, `executeTakeFirst`, plugins applied | Full | Full | Full |
| Duration | Full: per statement on its connection (pg round trip and Kysely's result shaping); pool wait excluded | Full: same | Full: same (Kysely's single-connection queue excluded) |
| Streams (`.stream()`) | Partial: recorded once, from the first read until the stream ends, fails or the consumer stops, so the time the application spends between chunks is included (needs `cursor` in the dialect config, as Kysely requires) | Partial: same | Partial: same |
| Errors (same error object, no driver message stored) | Full: SQLSTATE | Full: errno / code | Partial: SQLite result code; `SQLITE_ERROR` (syntax error and missing table alike) stays "unknown" |
| Transactions | Full: `begin` / `commit` / `rollback` and savepoints of `transaction()` and `startTransaction()` | Full: same | Full: same |
| Cancellation (Kysely 0.29 `signal`) | Partial: the statement is recorded when the driver settles: cancelled with `'cancel query'` it fails with the database's code (`57014`, "timeout"); Kysely's control query on its own connection is not recorded | untested | untested |
| Request correlation | Full (async context of the `execute()` call) | Full | Full |
| N+1 / repeated statements | Full | Full | Full |
| With other SQLOrbit adapters | `@sqlorbit/pg` on the same pool: recorded once, by `@sqlorbit/pg` (a cursor stream stays Kysely's) | `@sqlorbit/mysql2`: recorded once, by `@sqlorbit/mysql2`, with Kysely's placeholder SQL | `@sqlorbit/drizzle` on the same `Database`: recorded once (`iterate()` streams stay Kysely's) |
| Unsupported | `MssqlDialect`, dialects whose adapter is not Kysely's PostgreSQL, MySQL or SQLite adapter (refused with an error); `new Kysely({ executor })`; queries Kysely's drivers send outside `executeQuery` (pg `select pg_backend_pid()` and MySQL `select connection_id()` for cancellation, MSSQL transaction control) | | |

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
