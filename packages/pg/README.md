# @sqlorbit/pg

[SQLOrbit](https://github.com/ArsenDev96/sqlorbit-source#readme) integration for
[node-postgres](https://node-postgres.com/) (`pg`): records the SQL statements of a `pg.Pool` or
`pg.Client` with their duration, outcome and request, for SQLOrbit's dashboard of slow, repeated and
failed queries and possible N+1 patterns. Nothing is patched globally: you attach it to the pools and
clients you choose.

SQLOrbit is a development-first diagnostic tool: it is on by default only when `NODE_ENV` is
`development` or `test`, and it is not an always-on production monitor.

> **Alpha.** `0.1.0-alpha.1` is the only published SQLOrbit release. The `alpha` and `latest` dist-tags both
> point to it today; that will change once later versions ship. APIs and defaults may change between
> alpha versions. The install commands below pin this version with `--save-exact`; use the same
> version for every `@sqlorbit/*` package.

## Install

```bash
npm install --save-exact @sqlorbit/core@0.1.0-alpha.1 @sqlorbit/http@0.1.0-alpha.1 @sqlorbit/pg@0.1.0-alpha.1 pg
```

| Requirement | Version |
|---|---|
| Node.js | 22 or 24 (`^22.0.0 \|\| ^24.0.0`) |
| `pg` (optional peer: install it yourself) | `^8.11.0`; tested 8.11.0 and 8.23.1 |
| Database | tested with PostgreSQL 17 |

## Example

```js
const { Pool } = require('pg');
const { createSQLOrbit } = require('@sqlorbit/core');
const { createSQLOrbitHttp } = require('@sqlorbit/http');
const { instrumentPg } = require('@sqlorbit/pg');

async function main() {
  const sqlOrbit = createSQLOrbit({ slowQueryThresholdMs: 100 }); // on when NODE_ENV is development or test
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  instrumentPg(pool, sqlOrbit); // before clients are checked out; returns a function that removes it

  const dashboard = await createSQLOrbitHttp(sqlOrbit, { auth: { token: process.env.SQLORBIT_TOKEN } }).listen();

  await pool.query('SELECT $1::int AS answer', [42]);
  console.log(`recorded ${sqlOrbit.store.eventCount} statement(s); dashboard: ${dashboard?.url}`);

  process.once('SIGINT', () => { // keeps running so you can open the dashboard; Ctrl+C stops it
    sqlOrbit.close(); // removes the instrumentation and closes the dashboard server
    void pool.end();
  });
}
void main();
```

```bash
export SQLORBIT_TOKEN=$(node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))")
NODE_ENV=development DATABASE_URL=postgres://user:password@localhost:5432/app node app.js
```

To attribute statements to your application's endpoints, mount the dashboard in your server with
[`@sqlorbit/http`](https://github.com/ArsenDev96/sqlorbit-source/tree/main/packages/http#readme) (`node:http`,
Express, Fastify) or use `@sqlorbit/nestjs`.

## What is recorded

- `pool.query()` and `client.query()` with text or config objects, named statements, promise and
  callback forms, and transactions on checked-out clients.
- Duration: from the `query()` call to its result; pool wait is excluded. Failures keep the SQLSTATE.
- **Not recorded:** objects with `submit()` (pg-cursor, pg-query-stream, `new pg.Query()`), clients
  checked out before `instrumentPg()` (until their next checkout), and `pg-native` (untested).
- With Knex, Sequelize, Prisma, Drizzle or Kysely on the same pool and SQLOrbit instance, each
  statement is still recorded once. With TypeORM's hook on the same connections it is recorded twice:
  use one of the two.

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
