# @sqlorbit/drizzle

[SQLOrbit](https://github.com/ArsenDev96/sqlorbit-source#readme) integration for [Drizzle ORM](https://orm.drizzle.team/)
with node-postgres, mysql2 or better-sqlite3: records every statement a Drizzle database sends,
with its duration, outcome and request, for SQLOrbit's dashboard of slow, repeated and failed queries
and possible N+1 patterns. Drizzle's `logger` runs before a statement and reports no duration or
failure, so SQLOrbit records at the driver behind the database's public `$client` instead and changes
nothing in Drizzle.

SQLOrbit is a development-first diagnostic tool: it is on by default only when `NODE_ENV` is
`development` or `test`, and it is not an always-on production monitor.

> **Alpha.** APIs and defaults may change between alpha versions. The `alpha` dist-tag names the newest
> alpha. The install commands below pin this version with `--save-exact`; use the same
> version for every `@sqlorbit/*` package.

## Install

```bash
npm install --save-exact @sqlorbit/core@0.1.0-alpha.2 @sqlorbit/http@0.1.0-alpha.2 @sqlorbit/drizzle@0.1.0-alpha.2 drizzle-orm pg
```

> **On MariaDB or MySQL, turn on restricted capture:** `createSQLOrbit({ capture: 'restricted' })`. SQLOrbit removes values from
> the SQL it shows, but for connections recorded through this package it is **not established** that this always works on these
> servers. The security assessment for this version covers only `@sqlorbit/mysql2` used directly, in named configurations.
> Restricted capture keeps no SQL text: rows show a label, the statement type and timings.
> [Details](https://github.com/ArsenDev96/sqlorbit-source/blob/main/SECURITY.md#sql-confidentiality-protections-and-assurance)

Use `mysql2` or `better-sqlite3` instead of `pg` for those drivers. `@sqlorbit/pg` and
`@sqlorbit/mysql2` are installed with `@sqlorbit/drizzle`; the database drivers are not.

| Requirement | Version |
|---|---|
| Node.js | 22 or 24 (`^22.0.0 \|\| ^24.0.0`) |
| `drizzle-orm` (optional peer: install it yourself) | `^0.45.2 \|\| 1.0.0-rc.5`; tested 0.45.2, 0.45.4 and 1.0.0-rc.5 |
| Drivers and databases | tested: `drizzle-orm/node-postgres` with PostgreSQL 17, `drizzle-orm/mysql2` with MariaDB 11.4, `drizzle-orm/better-sqlite3` (better-sqlite3 12 and 13) |

Drizzle 1.0 is supported only as `1.0.0-rc.5` exactly: later release candidates, 1.0.0 and the
`1.0.0-rc.N-<hash>` builds are not supported until they are tested. `drizzle-orm` 0.45.0 and 0.45.1
have a high-severity SQL injection advisory (GHSA-gpj5-g38j-94v9) and are not supported.

## Example

```js
const { Pool } = require('pg');
const { sql } = require('drizzle-orm');
const { drizzle } = require('drizzle-orm/node-postgres'); // or drizzle-orm/mysql2, drizzle-orm/better-sqlite3
const { createSQLOrbit } = require('@sqlorbit/core');
const { createSQLOrbitHttp } = require('@sqlorbit/http');
const { instrumentDrizzle } = require('@sqlorbit/drizzle');

async function main() {
  const sqlOrbit = createSQLOrbit({ slowQueryThresholdMs: 100 }); // on when NODE_ENV is development or test
  const db = drizzle({ client: new Pool({ connectionString: process.env.DATABASE_URL }) });
  instrumentDrizzle(db, sqlOrbit); // right after drizzle(), before queries run

  const dashboard = await createSQLOrbitHttp(sqlOrbit, { auth: { token: process.env.SQLORBIT_TOKEN } }).listen();

  await db.execute(sql`select 42 as answer`);
  console.log(`recorded ${sqlOrbit.store.eventCount} statement(s); dashboard: ${dashboard?.url}`);

  process.once('SIGINT', () => { // keeps running so you can open the dashboard; Ctrl+C stops it
    sqlOrbit.close(); // removes the instrumentation and closes the dashboard server
    void db.$client.end();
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
`@sqlorbit/nestjs`. Drizzle's queries are lazy: a query runs, and is attributed, where it is awaited.

## What is recorded

- Query builders, relational queries, `db.execute()` / `sql`, `.prepare()`, transactions and failed
  statements, per SQL statement at the driver (not per Drizzle call).
- node-postgres and mysql2: recorded by `@sqlorbit/pg` / `@sqlorbit/mysql2`; pool wait excluded.
  mysql2 tracing is process-wide, so every mysql2 connection is recorded (`filter` option).
- better-sqlite3: the synchronous `run` / `get` / `all` call of that one `Database`; not its
  `BEGIN` / `COMMIT` / `ROLLBACK`, `iterate()`, `exec()` or `pragma()`, nor statements prepared
  before `instrumentDrizzle()`.
- **Refused:** other Drizzle drivers (postgres.js, Neon, libSQL, D1, PlanetScale, …), with an error
  that names them. Use `$primary` and each replica for `withReplicas()`.

### Capability details

Full = recorded and tested; Partial = recorded with the limitation stated; Unsupported = not recorded.

| Capability | node-postgres (`pg`) | mysql2 | better-sqlite3 |
|---|---|---|---|
| Query builders, relational queries, `db.execute()` / `sql`, `.prepare()` | Full | Full (relational queries on MariaDB need Drizzle's `mode: 'planetscale'` in 0.45; 1.0 untested there) | Full |
| Duration | Full: per statement, from `client.query` to its result (pg's row parsing included; pool wait and Drizzle's result mapping excluded) | Full: per statement, mysql2's tracing events (pool wait and Drizzle's mapping excluded) | Full: per statement, the synchronous `run` / `get` / `all` call (SQLite execution and row conversion); statement compilation excluded, a compile failure recorded with its compile time |
| Error classification (no driver message stored) | Full: SQLSTATE | Full: errno / code | Partial: SQLite result code; `SQLITE_ERROR` (syntax error and missing table alike) stays "unknown" |
| Request correlation | Full (async context; pool checkouts keep the caller's request) | Full (same) | Full (synchronous: always the caller's) |
| Transactions | Full: `BEGIN`, statements, savepoints, `COMMIT` / `ROLLBACK` | Full: same | Partial: statements and savepoints; not `BEGIN` / `COMMIT` / `ROLLBACK` (run inside better-sqlite3) |
| N+1 / repeated statements | Full | Full | Full |
| Scope | Full: only the pool or client in `db.$client` | Partial: mysql2 tracing is process-wide, every mysql2 connection is recorded (`filter` option) | Full: that `Database`; statements prepared before `instrumentDrizzle()` are not recorded |
| With other SQLOrbit adapters | `@sqlorbit/pg` on the same pool: shared, each statement once | `@sqlorbit/mysql2`: shared, once; refused next to `@sqlorbit/mikro-orm` (MySQL) or a mysql2-based Prisma adapter | — |
| Unsupported | other Drizzle drivers (postgres.js, Neon, Vercel Postgres, PGlite, libSQL / Turso, D1, Bun, Expo / op-sqlite, sql.js, `node:sqlite`, PlanetScale and TiDB serverless, AWS Data API, Gel, SingleStore, MSSQL, CockroachDB, the proxy drivers), `withReplicas()` (instrument `$primary` and each replica), Drizzle cache hits (nothing is sent) | streaming (`.iterator()`) untested | `iterate()`, `exec()`, `pragma()` |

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
