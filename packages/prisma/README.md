# @sqlorbit/prisma

[SQLOrbit](https://github.com/ArsenDev96/sqlorbit-source#readme) integration for [Prisma](https://www.prisma.io/)
6 and 7 with a SQL driver adapter: records every SQL statement Prisma sends through the adapter, with
its duration, outcome and request, for SQLOrbit's dashboard of slow, repeated and failed queries and
possible N+1 patterns. Two public Prisma APIs are used and nothing is patched: a wrapper around the
driver adapter you pass to `new PrismaClient()`, and a query extension that tells SQLOrbit which
requests started each operation.

SQLOrbit is a development-first diagnostic tool: it is on by default only when `NODE_ENV` is
`development` or `test`, and it is not an always-on production monitor.

> **Alpha.** APIs and defaults may change between alpha versions. The `alpha` dist-tag names the newest
> alpha. The install commands below pin this version with `--save-exact`; use the same
> version for every `@sqlorbit/*` package.

## Install

```bash
npm install --save-exact @sqlorbit/core@0.1.0-alpha.2 @sqlorbit/http@0.1.0-alpha.2 @sqlorbit/prisma@0.1.0-alpha.2 @prisma/client @prisma/adapter-pg
npm install --save-dev prisma@7.10.1
```

> **On MariaDB or MySQL, turn on restricted capture:** `createSQLOrbit({ capture: 'restricted' })`. SQLOrbit removes values from
> the SQL it shows, but for connections recorded through this package it is **not established** that this always works on these
> servers. The security assessment for this version covers only `@sqlorbit/mysql2` used directly, in named configurations.
> Restricted capture keeps no SQL text: rows show a label, the statement type and timings.
> [Details](https://github.com/ArsenDev96/sqlorbit-source/blob/main/SECURITY.md#sql-confidentiality-protections-and-assurance)

Use `@prisma/adapter-mariadb` for MariaDB/MySQL. Pin Prisma's version: npm's `latest` tag for
`prisma` may point at a newer major, which is not supported (at the time of writing it is a Prisma 8
release candidate, whose `prisma generate` refuses Prisma 7 projects). The schema needs the
`prisma-client-js` generator; a complete schema is in
[examples/plain-node-prisma](https://github.com/ArsenDev96/sqlorbit-source/tree/main/examples/plain-node-prisma).

| Requirement | Version |
|---|---|
| Node.js | 22 or 24; **Prisma 7 itself needs Node.js 22.12 or later** |
| `@prisma/client` (optional peer: install it yourself) | `^6.16.0 \|\| ^7.0.0`; tested 6.16.0, 7.0.0 and 7.10.1 |
| Driver adapter | required; tested `@prisma/adapter-pg` with PostgreSQL 17 and `@prisma/adapter-mariadb` with MariaDB 11.4 |
| Generator | `prisma-client-js`; Prisma 6 also needs `engineType = "client"` for request attribution |

Every `@prisma/adapter-mariadb` before 7.10.1 pins the `mariadb` connector 3.4.5, which has
high-severity advisories: use 7.10.1 or later for MariaDB/MySQL.

## Example

After `npx prisma generate` with your schema:

```js
const { PrismaClient } = require('@prisma/client');
const { PrismaPg } = require('@prisma/adapter-pg');
const { createSQLOrbit } = require('@sqlorbit/core');
const { createSQLOrbitHttp } = require('@sqlorbit/http');
const { instrumentPrisma } = require('@sqlorbit/prisma');

async function main() {
  const sqlOrbit = createSQLOrbit({ slowQueryThresholdMs: 100 }); // on when NODE_ENV is development or test
  const so = instrumentPrisma(sqlOrbit);
  const prisma = new PrismaClient({ adapter: so.adapter(new PrismaPg({ connectionString: process.env.DATABASE_URL })) })
    .$extends(so.extension); // use the extended client everywhere

  const dashboard = await createSQLOrbitHttp(sqlOrbit, { auth: { token: process.env.SQLORBIT_TOKEN } }).listen();

  await prisma.$queryRaw`SELECT 42 AS answer`;
  console.log(`recorded ${sqlOrbit.store.eventCount} statement(s); dashboard: ${dashboard?.url}`);

  process.once('SIGINT', () => { // keeps running so you can open the dashboard; Ctrl+C stops it
    sqlOrbit.close(); // stops recording and closes the dashboard server; disconnects nothing
    void prisma.$disconnect();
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

SQLOrbit measures **SQL statements**, not Prisma operations: a `findMany` with `include` or a nested
`create` runs several statements, each recorded with its own duration.

- Model operations, relation loads, nested writes, `$queryRaw` / `$executeRaw`, the statements of
  interactive and batch transactions and their `COMMIT` / `ROLLBACK`, failed statements (classified
  from the database code).
- Duration: around the adapter call, **including pool wait** for statements outside a transaction.
- Statements Prisma batches across several requests in one turn are recorded without a request.
- **Not recorded or not supported:** `BEGIN`, isolation-level and savepoint statements; Prisma
  without a driver adapter; MongoDB; Prisma Accelerate; request attribution with Prisma 6's default
  (Rust) engine.
- `@sqlorbit/pg` on the pool you give `PrismaPg`, with the same SQLOrbit instance: each statement is
  recorded once.

### Capability details

| Capability | Prisma 7, Prisma 6 with `engineType = "client"` | Prisma 6 default (Rust) engine with a driver adapter |
|---|---|---|
| SQL capture | every statement sent through the adapter's `queryRaw` / `executeRaw`: model operations, relation loads, nested writes, `$queryRaw` / `$executeRaw` (and `Unsafe`), `createMany`, upserts; SQL with placeholders | same (tested) |
| Duration | per statement, `performance.now()` around the adapter call: database round trip, plus the adapter's argument and result conversion, plus **pool wait** for statements outside a transaction | same mechanism (untested) |
| Error classification | from the database code in Prisma's `DriverAdapterError` (PostgreSQL SQLSTATE, MySQL/MariaDB errno); no driver message stored | same mechanism (untested) |
| Request correlation | yes, from the async context; statements Prisma batches across requests in one turn are recorded **without a request** rather than guessed (one narrow residual case: LIMITATIONS.md) | **none**: the engine calls the adapter without the caller's async context |
| Transactions | interactive and batch: their statements and `COMMIT` / `ROLLBACK`, attributed to the request that started the transaction; **not** `BEGIN`, `SET TRANSACTION ISOLATION LEVEL` or savepoint statements | statements without a request (untested in detail) |
| N+1 / repeated statements | yes (per request) | no (needs a request) |
| Duplicate instrumentation | `@sqlorbit/pg` on the pool you pass to `PrismaPg`, same SQLOrbit: each statement recorded once, by `@sqlorbit/pg`, with Prisma's attribution; `@sqlorbit/mysql2` cannot see `@prisma/adapter-mariadb` (it uses the `mariadb` driver) | same mechanism (untested) |
| Not supported | Prisma without a driver adapter (the Rust engine's own connections), MongoDB, Prisma Accelerate / Data Proxy, `$on('query')`-only setups, Prisma 8 | — |

More: [LIMITATIONS.md](https://github.com/ArsenDev96/sqlorbit-source/blob/main/LIMITATIONS.md).

## Security

- SQL is stored normalized: literals become `?`, comments are removed; parameter values and driver
  error messages are never stored.
- The dashboard requires a token or your own `authorize`, and answers only to loopback host names
  unless you list others in `allowedHosts`.
- Prisma's CLI checks for updates and sends usage data unless `CHECKPOINT_DISABLE=1` is set; SQLOrbit
  never runs it. Details: [SECURITY.md](https://github.com/ArsenDev96/sqlorbit-source/blob/main/SECURITY.md).

## Documentation

[SQLOrbit README](https://github.com/ArsenDev96/sqlorbit-source#readme) ·
[Limitations](https://github.com/ArsenDev96/sqlorbit-source/blob/main/LIMITATIONS.md) ·
[Performance](https://github.com/ArsenDev96/sqlorbit-source/blob/main/PERFORMANCE.md)

License: MIT.
