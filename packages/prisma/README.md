# @sqlorbit/prisma

[SQLOrbit](https://github.com/ArsenDev96/sqlorbit-source#readme) integration for [Prisma](https://www.prisma.io/)
6 and 7 with a SQL driver adapter: records every SQL statement Prisma sends through the adapter, with
its duration, outcome and request, for SQLOrbit's dashboard of slow, repeated and failed queries and
possible N+1 patterns. Two public Prisma APIs are used and nothing is patched: a wrapper around the
driver adapter you pass to `new PrismaClient()`, and a query extension that tells SQLOrbit which
requests started each operation.

SQLOrbit is a development-first diagnostic tool: it is on by default only when `NODE_ENV` is
`development` or `test`, and it is not an always-on production monitor.

> **Alpha.** `0.1.0-alpha.1` is published under the npm dist-tag `alpha`. APIs and defaults may change between
> alpha versions: add `@0.1.0-alpha.1` to each `@sqlorbit/*` name in the commands below, and use the same
> version for all of them.

## Install

```bash
npm install @sqlorbit/core @sqlorbit/http @sqlorbit/prisma @prisma/client @prisma/adapter-pg
npm install --save-dev prisma
```

Use `@prisma/adapter-mariadb` for MariaDB/MySQL. Pin Prisma's version: npm's `latest` tag for
`prisma` may point at a newer major, which is not supported.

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
