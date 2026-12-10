# @sqlorbit/drizzle

[SQLOrbit](https://github.com/ArsenDev96/sqlorbit-source#readme) integration for [Drizzle ORM](https://orm.drizzle.team/)
with node-postgres, mysql2 or better-sqlite3: records every statement a Drizzle database sends,
with its duration, outcome and request, for SQLOrbit's dashboard of slow, repeated and failed queries
and possible N+1 patterns. Drizzle's `logger` runs before a statement and reports no duration or
failure, so SQLOrbit records at the driver behind the database's public `$client` instead and changes
nothing in Drizzle.

SQLOrbit is a development-first diagnostic tool: it is on by default only when `NODE_ENV` is
`development` or `test`, and it is not an always-on production monitor.

> **Alpha.** `0.1.0-alpha.1` is published under the npm dist-tag `alpha`. APIs and defaults may change between
> alpha versions: add `@0.1.0-alpha.1` to each `@sqlorbit/*` name in the commands below, and use the same
> version for all of them.

## Install

```bash
npm install @sqlorbit/core @sqlorbit/http @sqlorbit/drizzle drizzle-orm pg
```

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
