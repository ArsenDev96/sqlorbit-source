# SQLOrbit

A protected SQL-performance dashboard that runs **inside your existing Node.js application**.
It works with plain `node:http`, Express, Fastify or NestJS, and records queries from `pg`,
`mysql2`, Knex, Sequelize, MikroORM, Prisma, Drizzle, Kysely or TypeORM. Inspect slow queries, repeated queries, possible N+1 patterns, SQL errors and
per-endpoint query timings from a local page. There is no SaaS and no telemetry. NestJS is one
optional integration, not a requirement.

> **Status: 0.1.0-alpha, not published, not production-ready.** It works and is tested against
> real MariaDB and PostgreSQL databases (see [Tests](#tests)), but it has not had an independent security review
> and has known gaps ([LIMITATIONS.md](LIMITATIONS.md)).
>
> SQLOrbit undergoes automated security testing, database integration testing and AI-assisted adversarial review. Its initial release has not received an independent human security audit. ([Details](SECURITY.md#independent-review))
>
> **Name:** SQLOrbit was developed internally as QueryLens until 2026-10-31 and renamed before its
> first release, because the QueryLens name and npm scope were already in use.
> Audit and test records written before the rename keep the old name.
>
> **What it is for:** a development-first diagnostic tool for local development, automated tests,
> access-controlled staging and explicitly authorized, short production troubleshooting. It is not
> always-on production monitoring: it adds CPU per query ([PERFORMANCE.md](PERFORMANCE.md)), keeps
> its data in one process's memory, and builds dashboard snapshots on the application's event loop.
> The v0.1.0 release contract and its open gates are in the release criteria, an internal record
> that is not published.

## What it shows

- Total, slow (≥ configurable threshold) and failed query counts; possible N+1 patterns.
- Duration distribution and p95-over-time charts (with table views).
- Per-fingerprint statistics: count, total, average, p50, **p95**, min/max, errors, endpoints.
- Failed queries with their error category and code, endpoint, request and timing, but **without
  their SQL**: a statement the database rejected can hold a value where a name belongs, so its text
  is withheld. Failures are grouped into **failure groups** by dialect, statement type and error
  category only, not per statement, so one group can hold failures of different statements; a group's
  fingerprint (`x` + 32 hex digits) is valid until the process restarts (SECURITY.md, "What is
  stored"; LIMITATIONS.md, "Failed statements").
- Top problem endpoints (most severe first, with N+1 / Repeated / Slow / Error badges) and a
  findings list with one line of exact evidence per warning.
- Endpoint ranking by database time: queries per request, DB time per request (avg/p95), response
  time, slow/failed queries, warnings.
- Warnings with an explanation, evidence (request ids, repeat counts, distinct parameter sets, the
  query that preceded the repetition, error codes) and caveats.
  - **Possible N+1 (heuristic)**: one SELECT shape repeated ≥ 5× with ≥ 5 different parameter sets
    inside one request.
  - **Repeated identical query (heuristic, info)**: the same SELECT with the same parameters ≥ 5×
    in one request.
  - **Slow executions**: at or above your threshold. Slow is not treated as wrong.
  - **Query failed**: classified (syntax, missing-object, constraint, data, lock, timeout,
    permission, connection) with a fixed description; the database's own message is not stored.
- "Why this is flagged": each heuristic criterion with its measured value and threshold.
- Normalized SQL formatted one clause per line, with a Copy button.
- Request drill-down: every query of a request in execution order.

SQL is always shown **normalized**: literals become `?`, comments are removed, `IN (…)` lists are
collapsed. A statement whose form SQLOrbit does not recognize shows only a fixed label, such as `CREATE ROLE /* statement withheld: not a recognized form */`
([LIMITATIONS.md](LIMITATIONS.md)). **Parameter values are never collected.**

## Packages

| Package | For | Runtime dependencies | Peer dependencies |
|---|---|---|---|
| `@sqlorbit/core` | collector, analysis, dashboard API, request scopes | none | none |
| `@sqlorbit/dashboard` | the dashboard's static files | none | none |
| `@sqlorbit/http` | request scopes + protected dashboard for any Node.js HTTP server | core, dashboard | none |
| `@sqlorbit/pg` | node-postgres | core | `pg` ^8.11.0 (optional) |
| `@sqlorbit/mysql2` | mysql2 (MySQL/MariaDB) | core | `mysql2` ^3.22.0 (optional) |
| `@sqlorbit/knex` | Knex.js query builder | core | `knex` ^3.0.1 (optional) |
| `@sqlorbit/sequelize` | Sequelize 6 | core | `sequelize` ^6.37.8 (optional) |
| `@sqlorbit/mikro-orm` | MikroORM 6 and 7 (SQL drivers) | core | `@mikro-orm/core` ^6.6.14 \|\| ^7.0.14 (optional) |
| `@sqlorbit/prisma` | Prisma 6 and 7 with a SQL driver adapter | core | `@prisma/client` ^6.16.0 \|\| ^7.0.0 (optional) |
| `@sqlorbit/drizzle` | Drizzle ORM with node-postgres, mysql2 or better-sqlite3 | core, pg, mysql2 (the SQLOrbit adapters, not the drivers) | `drizzle-orm` ^0.45.2 \|\| 1.0.0-rc.5 (optional) |
| `@sqlorbit/kysely` | Kysely with its PostgreSQL, MySQL or SQLite dialect | core | `kysely` ^0.28.17 \|\| ^0.29.0 (optional) |
| `@sqlorbit/typeorm` | TypeORM (tested with mysql2/MariaDB) | core | `typeorm` ^0.3.31 \|\| ^1.1.2 |
| `@sqlorbit/nestjs` | NestJS module (optional) | core, dashboard, http | `@nestjs/*` ^11.0.0, `reflect-metadata` ^0.1.13 \|\| ^0.2.2, `rxjs` ^7.1.0 |

Install only what you use. None of the packages depends on a web framework except
`@sqlorbit/nestjs`, and none installs a database driver.

## Requirements

- Node.js 22 or 24 (`engines`: `^22.0.0 || ^24.0.0`). SQLOrbit's own packages are tested on 22.0.0 and
  24.0.0 (the floors) and on the newest 22.x and 24.x, on Linux; 22 also on Windows. Some libraries
  need a newer minor themselves; see the last column.
- One of these libraries. "Supported" is the declared peer range; every lower bound in it is tested.

| Library | Supported | Tested | Databases | Node.js minimum |
|---|---|---|---|---|
| `pg` | ^8.11.0 | 8.11.0, 8.23.1 | PostgreSQL 17 | 22.0 |
| `mysql2` | ^3.22.0 | 3.22.0, 3.24.6 | MariaDB 11.4 | 22.0 |
| Knex | ^3.0.1 | 3.0.1, 3.3.0 (`pg`, `mysql2`) | PostgreSQL 17, MariaDB 11.4 | 22.0 |
| Sequelize | ^6.37.8 | 6.37.8 (`postgres`, `mysql` dialects) | PostgreSQL 17, MariaDB 11.4 | 22.0 |
| MikroORM | ^6.6.14 \|\| ^7.0.14 | 6.6.14, 7.0.14, 7.2.5 (`@mikro-orm/postgresql`, `@mikro-orm/mariadb`) | PostgreSQL 17, MariaDB 11.4 | 22.0 for 6; **22.17** for 7 |
| Prisma | ^6.16.0 \|\| ^7.0.0 | 6.16.0, 7.0.0, 7.10.1 (`@prisma/adapter-pg`, `@prisma/adapter-mariadb`) | PostgreSQL 17, MariaDB 11.4 | 22.0 for 6; **22.12** for 7 |
| Drizzle ORM | ^0.45.2 \|\| 1.0.0-rc.5 | 0.45.2, 0.45.4, 1.0.0-rc.5 (node-postgres, mysql2, better-sqlite3 12.11.1 and 13.0.3) | PostgreSQL 17, MariaDB 11.4, SQLite | 22.0 |
| Kysely | ^0.28.17 \|\| ^0.29.0 | 0.28.17, 0.29.0, 0.29.6, 0.29.7 (`PostgresDialect`, `MysqlDialect`, `SqliteDialect`) | PostgreSQL 17, MariaDB 11.4, SQLite | 22.0; **22.12** to `require()` Kysely 0.29 (an ES module) |
| TypeORM | ^0.3.31 \|\| ^1.1.2 | 0.3.31, 1.1.2 (`mariadb` driver type, mysql2) | MariaDB 11.4 only | 22.0 for 0.3; **22.13 / 24.11** for 1.1 |
| NestJS (`@sqlorbit/nestjs`) | `@nestjs/*` ^11.0.0, `reflect-metadata` ^0.1.13 \|\| ^0.2.2, `rxjs` ^7.1.0 | 11.0.0 (with reflect-metadata 0.1.13, rxjs 7.1.0) and 11.2.8 (0.2.2, 7.8.2), Express platform | – | 22.0 |

- **Drizzle 1.0:** only `1.0.0-rc.5` is supported, exactly. Later release candidates, 1.0.0 and the
  branch builds Drizzle publishes as `1.0.0-rc.N-<hash>` are not, until they are tested.
- **Excluded for security, although they work:** mysql2 3.20.0–3.21.x (GHSA-3f6p-5ww8-9rcr, high) and
  Sequelize 6.29.0–6.37.7 (GHSA-6457-6jrx-69cr, high; GHSA-v8fg-2rw7-q452, critical). The adapters
  still run with them (mysql2 from 3.20.0, Sequelize from 6.29.0); npm reports the peer mismatch.
- **Node.js minimums** in bold are the libraries' own (`engines`), not SQLOrbit's; SQLOrbit does not
  refuse an older minor.
- "MySQL" in this table means the MySQL protocol. The Databases column is what the compatibility
  commitment covers (the release criteria, section 4, an internal record): **MariaDB 11.4**, not
  MySQL. *(Updated 2026-11-16)* The same integration suites also run against **MySQL 8.0.44 and
  8.4.8** (images pinned by digest; `npm run test:integration:mysql`, coverage profile
  `integration-mysql`), on the project's self-hosted Linux runner for pushes to its development
  branches (a self-hosted workflow, which is not published). The GitHub-hosted CI
  job for that suite (`mysql` in [ci.yml](.github/workflows/ci.yml)) is defined but has never run; no
  GitHub-hosted job has run since 2026-11-13. On MySQL,
  TypeORM ran with `type: 'mariadb'`, MikroORM with `@mikro-orm/mariadb` and Prisma with
  `@prisma/adapter-mariadb`; TypeORM `type: 'mysql'`, `@mikro-orm/mysql`, TLS, MySQL 9 and
  MySQL-compatible distributions are untested
  ([LIMITATIONS.md](LIMITATIONS.md), "Versions verified").
- TypeScript users of `@sqlorbit/nestjs` need `@types/express` 5 (its declarations use Express
  types), as NestJS projects on the Express platform normally have.
- Optional: Express 5 (tested 5.2.1), Fastify 5 (tested 5.12.7), NestJS 11 with the Express
  platform (tested 11.2.8). Plain `node:http` needs nothing else.

## Installation

> **Alpha.** `0.1.0-alpha.1` is published under the npm dist-tag `alpha`. Pin the exact version: add `@0.1.0-alpha.1` to
> each `@sqlorbit/*` name in the commands below, and use the same version for all of them. Alpha versions may
> change incompatibly. To build the packages yourself, see [Building from source](#building-from-source).

Install the core, `@sqlorbit/http` for the dashboard (or `@sqlorbit/nestjs`), and the integration
for your database library. The libraries are peer dependencies: your application installs them, or
already has them.

| Your stack | Install | Example |
|---|---|---|
| Plain Node.js with PostgreSQL (`pg`) | `npm install @sqlorbit/core @sqlorbit/http @sqlorbit/pg pg` | [@sqlorbit/pg](packages/pg/README.md) |
| mysql2 (MySQL protocol, tested on MariaDB) | `npm install @sqlorbit/core @sqlorbit/http @sqlorbit/mysql2 mysql2` | [@sqlorbit/mysql2](packages/mysql2/README.md) |
| TypeORM | `npm install @sqlorbit/core @sqlorbit/http @sqlorbit/typeorm typeorm reflect-metadata mysql2` | [@sqlorbit/typeorm](packages/typeorm/README.md) |
| Prisma (with a driver adapter) | `npm install @sqlorbit/core @sqlorbit/http @sqlorbit/prisma @prisma/client @prisma/adapter-pg` | [@sqlorbit/prisma](packages/prisma/README.md) |
| Drizzle ORM | `npm install @sqlorbit/core @sqlorbit/http @sqlorbit/drizzle drizzle-orm pg` | [@sqlorbit/drizzle](packages/drizzle/README.md) |
| Kysely | `npm install @sqlorbit/core @sqlorbit/http @sqlorbit/kysely kysely pg` | [@sqlorbit/kysely](packages/kysely/README.md) |
| Knex | `npm install @sqlorbit/core @sqlorbit/http @sqlorbit/knex knex pg` | [@sqlorbit/knex](packages/knex/README.md) |
| Sequelize | `npm install @sqlorbit/core @sqlorbit/http @sqlorbit/sequelize sequelize pg` | [@sqlorbit/sequelize](packages/sequelize/README.md) |
| MikroORM | `npm install @sqlorbit/core @sqlorbit/http @sqlorbit/mikro-orm @mikro-orm/core @mikro-orm/postgresql` | [@sqlorbit/mikro-orm](packages/mikro-orm/README.md) |
| NestJS (optional) | `npm install @sqlorbit/core @sqlorbit/nestjs @sqlorbit/typeorm`, or another integration instead of TypeORM | [@sqlorbit/nestjs](packages/nestjs/README.md) |

Replace `pg` with `mysql2` (or `better-sqlite3` for Drizzle and Kysely) for those databases. Prisma
also needs `npm install --save-dev prisma` for `prisma generate`. Each package's README has a
complete example, its supported versions and its limitations; the examples are type-checked and run
from the packed packages by `npm run test:packages`.

## Building from source

Before publication, and to test changes, build the packages and install them as tarballs:

```bash
git clone https://github.com/ArsenDev96/sqlorbit-source.git && cd sqlorbit-source
npm ci
npm run build
# create installable tarballs
for p in core dashboard http pg mysql2 knex sequelize mikro-orm prisma drizzle kysely typeorm nestjs; do (cd packages/$p && npm pack --pack-destination ../../dist-tarballs); done
```

In your application, install the tarballs you need, e.g. for plain Node.js with `pg`:

```bash
npm install /path/to/sqlorbit/dist-tarballs/sqlorbit-core-0.1.0-alpha.1.tgz \
            /path/to/sqlorbit/dist-tarballs/sqlorbit-dashboard-0.1.0-alpha.1.tgz \
            /path/to/sqlorbit/dist-tarballs/sqlorbit-http-0.1.0-alpha.1.tgz \
            /path/to/sqlorbit/dist-tarballs/sqlorbit-pg-0.1.0-alpha.1.tgz pg
```

Install `@sqlorbit/dashboard` explicitly here: npm resolves a tarball's own `@sqlorbit/*`
dependencies from the registry, where they do not exist yet.

## Setup without a framework (plain Node.js)

```js
const http = require('node:http');
const { Pool } = require('pg');
const { createSQLOrbit } = require('@sqlorbit/core');
const { createSQLOrbitHttp } = require('@sqlorbit/http');
const { instrumentPg } = require('@sqlorbit/pg');

// Enabled automatically only when NODE_ENV is "development" or "test". Creating it changes nothing.
const sqlOrbit = createSQLOrbit({ slowQueryThresholdMs: 100 });

const pool = new Pool();              // PG* environment variables
instrumentPg(pool, sqlOrbit);          // explicit opt-in; returns a function that removes it

// Required: a random secret (>= 24 chars) from your environment, and/or auth.authorize.
const so = createSQLOrbitHttp(sqlOrbit, { auth: { token: process.env.SQLORBIT_TOKEN } });
const sqlOrbitMiddleware = so.middleware(); // serves /__sqlorbit/ and scopes every other request

http.createServer((req, res) => sqlOrbitMiddleware(req, res, async () => {
  if (req.url?.startsWith('/users/')) {
    so.setRoute(req, '/users/:id');     // optional: group by route template
    const { rows } = await pool.query('SELECT * FROM users WHERE id = $1', [req.url.slice(7)]);
    return res.end(JSON.stringify(rows));
  }
  res.statusCode = 404;
  res.end();
})).listen(3000);
```

Open `http://localhost:3000/__sqlorbit/` and sign in with the token. Queries issued while a request
is handled are attributed to it, including after `await`; queries outside requests (jobs, startup)
are recorded without one.

### Express

```js
app.use(so.middleware());               // before your routes; Express route templates are detected
```

To limit failed logins per client behind a reverse proxy, set Express's `trust proxy` to your
proxy and pass `clientAddress: (req) => req.ip`. The default is the TCP peer address.

### Fastify

```js
app.addHook('onRequest', (request, reply, done) => {
  if (so.isDashboardRequest(request.raw)) {
    reply.hijack();
    void so.handleDashboard(request.raw, reply.raw);
    return;
  }
  so.trackRequest(request.raw, reply.raw, done);
});
app.addHook('preHandler', (request, reply, done) => {
  if (request.routeOptions.url) so.setRoute(request.raw, request.routeOptions.url);
  done();
});
```

### mysql2

```js
const { instrumentMysql2 } = require('@sqlorbit/mysql2');
instrumentMysql2(sqlOrbit, { engine: 'mariadb' }); // or 'mysql' (default)
```

This uses mysql2's own `diagnostics_channel` tracing (mysql2 >= 3.20.0), so nothing is patched. It
records every mysql2 connection and pool in the process; `filter: ({ database }) => ...` narrows it.

### Knex

```js
const { knex } = require('knex');
const { instrumentKnex } = require('@sqlorbit/knex');

const db = knex({ client: 'pg', connection: { /* … */ } }); // or client: 'mysql2'
instrumentKnex(db, sqlOrbit);          // listens to Knex's own query events; returns a removal function
```

Install `@sqlorbit/knex` (with core, dashboard and http as above) instead of `@sqlorbit/pg`.
Transactions started from `db` are covered. Query time is measured from the moment Knex sends the
query (after it got a connection from the pool) until Knex has processed the result. A complete
plain Node.js application: [examples/plain-node-knex](examples/plain-node-knex).

If you also attach `@sqlorbit/pg` or `@sqlorbit/mysql2` to the same connections with the same
`sqlOrbit`, each query is still recorded once: the driver adapter records it and the Knex adapter
steps back.

### Sequelize

```js
const { Sequelize } = require('sequelize');
const { instrumentSequelize } = require('@sqlorbit/sequelize');

const sequelize = new Sequelize(/* … */);
instrumentSequelize(sequelize, sqlOrbit); // adds one beforeQuery hook; returns a removal function
```

Sequelize 6 only (`@sequelize/core` 7 is still alpha and is refused). Model operations, raw queries
and the transaction statements Sequelize issues are all recorded, including failures. Your
`logging` and `benchmark` settings are not used or changed. Complete application:
[examples/plain-node-sequelize](examples/plain-node-sequelize). Combined with `@sqlorbit/pg` or
`@sqlorbit/mysql2` on the same `sqlOrbit`, each query is still recorded once.

### MikroORM

```js
import { DefaultLogger } from '@mikro-orm/core';
import { MikroORM } from '@mikro-orm/postgresql';
import { instrumentMikroOrm } from '@sqlorbit/mikro-orm';

const so = instrumentMikroOrm(sqlOrbit, {
  engine: 'postgresql',                                // or 'mysql' / 'mariadb'; MikroORM does not tell its logger
  loggerFactory: (options) => new DefaultLogger(options), // the factory you would otherwise use
});
const orm = await MikroORM.init({ /* … */ loggerFactory: so.loggerFactory });
```

MikroORM 6 (from 6.6.14) and 7 (from 7.0.14). SQLOrbit wraps the logger MikroORM creates from your
factory and reads the `logQuery` calls MikroORM makes for every statement it runs, whether or not
query logging is on; nothing in MikroORM is patched and your logger's output is unchanged.
EntityManager operations on any fork, flushes, `em.execute()`, query builders and schema statements
are recorded, including failures. Durations are MikroORM's own whole-millisecond `took` values, and
**failed queries are recorded without a reason** (MikroORM gives its logger none). Transaction
`begin` / `commit` / `rollback` are logged without a duration and are not recorded. Complete
application: [examples/plain-node-mikro-orm](examples/plain-node-mikro-orm). With the `mysql` or
`mariadb` engine, `@sqlorbit/mysql2` cannot be attached to the same `sqlOrbit` (MikroORM 7 sends
those queries through mysql2, so they would be recorded twice); `@sqlorbit/pg` on your own pools
is fine.

Earlier MikroORM versions are not supported: they have published advisories of their own (critical
SQL injection and prototype pollution in `@mikro-orm/core` < 6.6.10 / < 7.0.6, SQL injection in
`@mikro-orm/knex` <= 6.6.13 / `@mikro-orm/sql` <= 7.0.13). On MikroORM 6, `@mikro-orm/postgresql` is
clean, but every 6.x release of `@mikro-orm/mariadb` and `@mikro-orm/mysql` pins a driver with
high-severity advisories (`mariadb` 3.4.5, `mysql2` 3.20.0); prefer MikroORM 7 for MySQL/MariaDB.
See [LIMITATIONS.md](LIMITATIONS.md).

### Prisma

```js
const { PrismaClient } = require('@prisma/client');
const { PrismaPg } = require('@prisma/adapter-pg');
const { instrumentPrisma } = require('@sqlorbit/prisma');

const so = instrumentPrisma(sqlOrbit);
const prisma = new PrismaClient({ adapter: so.adapter(new PrismaPg({ connectionString })) }) // or PrismaMariaDb, …
  .$extends(so.extension);
```

Prisma 6 (from 6.16.0, with `engineType = "client"` in the generator) and Prisma 7, with a SQL
driver adapter. Two public Prisma APIs are used, nothing is patched: `so.adapter()` wraps the driver
adapter you pass to `new PrismaClient()` and records every SQL statement Prisma sends through it;
`so.extension` (a query extension) tells SQLOrbit which requests started operations in each of
Prisma's batching windows. Use the client returned by `$extends()`. Your client options (`log`,
`$on('query')`, …) are not used or changed, and `sqlOrbit.close()` disconnects nothing. Complete
application: [examples/plain-node-prisma](examples/plain-node-prisma). Pin Prisma's version: npm's
`latest` tag for `prisma` currently points at a Prisma 8 release candidate, which is not supported.

SQLOrbit measures **SQL statements**, not Prisma operations. One `findMany` with `include`, or a
nested `create`, runs several statements, each recorded with its own duration; the time Prisma spends
compiling the query and building the result objects is in neither.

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

Every `@prisma/adapter-mariadb` before 7.10.1 (all of Prisma 6, 7.0.0–7.10.0) pins the `mariadb`
connector 3.4.5, which has high-severity advisories; use 7.10.1 or later for MySQL/MariaDB. See
[LIMITATIONS.md](LIMITATIONS.md).

### Drizzle ORM

```js
const { Pool } = require('pg');
const { drizzle } = require('drizzle-orm/node-postgres'); // or drizzle-orm/mysql2, drizzle-orm/better-sqlite3
const { instrumentDrizzle } = require('@sqlorbit/drizzle');

const db = drizzle({ client: new Pool({ connectionString }) });
instrumentDrizzle(db, sqlOrbit); // right after drizzle(), before queries run
```

Drizzle's only hook, the `logger` option, is called *before* a statement runs and reports neither
its completion, its duration nor its failure, so SQLOrbit does not use it. `instrumentDrizzle()`
records at the driver behind the database's public `$client` instead, and changes nothing in
Drizzle (logger, casing, cache and other options stay as they are): node-postgres through
`@sqlorbit/pg`, mysql2 through `@sqlorbit/mysql2` (both are dependencies of
`@sqlorbit/drizzle`), better-sqlite3 by timing the statements of that one `Database` instance.
Durations are those of SQL statements at the driver, not of Drizzle calls. Other Drizzle drivers are
refused with an error that names them. `drizzle-orm` 0.45.0 and 0.45.1 (and 1.0 betas before
beta.20) have a high-severity SQL injection advisory (GHSA-gpj5-g38j-94v9) and are not supported.
Complete application: [examples/plain-node-drizzle](examples/plain-node-drizzle).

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

Drizzle's queries are lazy: a query object runs where it is awaited (or `.execute()`d), and is
attributed to the request active there.

### Kysely

```js
const { Kysely, PostgresDialect } = require('kysely'); // or MysqlDialect, SqliteDialect
const { instrumentKysely } = require('@sqlorbit/kysely');

const so = instrumentKysely(sqlOrbit); // { engine: 'mariadb' } for MariaDB
const db = new Kysely({ dialect: so.dialect(new PostgresDialect({ pool })) });
```

`so.dialect()` wraps the dialect you pass to `new Kysely()` and times each statement where Kysely's
own drivers send it: `DatabaseConnection.executeQuery()` (and `streamQuery()` for `.stream()`), on a
connection that is already acquired, which is the interval Kysely's `log` option reports. Kysely
plugins are not used for timing (`transformQuery` runs while the query is compiled, before it is
sent); your plugins, your `log` option, the dialect, the driver and the pool are not changed, and
`sqlOrbit.close()` destroys nothing. Kysely 0.28.0–0.28.16 have high-severity SQL injection
advisories (GHSA-wmrf-hv6w-mr66, GHSA-8cpq-38p9-67gx, GHSA-fr9j-6mvq-frcv, GHSA-pv5w-4p9q-p3v2) and are
not supported. Complete application: [examples/plain-node-kysely](examples/plain-node-kysely).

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

Third-party dialects built on Kysely's PostgreSQL, MySQL or SQLite adapters (postgres.js, Neon,
PlanetScale, libSQL, D1, …) are accepted and use the same interface, but are untested.

### Separate dashboard server

Instead of mounting the dashboard in your application, serve it on its own loopback port:

```js
const dashboard = await so.listen();    // 127.0.0.1, ephemeral port; undefined when disabled
console.log(dashboard?.url);           // e.g. http://127.0.0.1:41231/__sqlorbit/
```

Binding to anything other than loopback requires `allowRemote: true` in the `createSQLOrbitHttp()`
options (see [Network access](#network-access-local-only-by-default)). Such a server still answers
only to the names in `allowedHosts` (default: loopback), so list the name or address clients use
to reach it; see [Allowed hosts](#allowed-hosts-dns-rebinding).

### Shutdown

```js
sqlOrbit.close(); // removes every instrumentation and closes servers started with so.listen()
```

`close()` is idempotent and never throws. Each instrumentation function also returns its own
removal function. Close your own HTTP server and database pool as usual.

### What is recorded

| Adapter | Recorded | Not recorded |
|---|---|---|
| `pg` | `client.query` / `pool.query` with text or config objects (including named statements), promise and callback forms, transactions on checked-out clients | objects with `submit()` (pg-query-stream, pg-cursor, `new pg.Query()`), clients checked out before instrumentation (until their next checkout), `pg-native` (untested) |
| `mysql2` | `query` / `execute` on connections and pools, promise wrappers, `.stream()` | `prepare()` + `statement.execute()`, non-query commands, mysql2 < 3.20 |
| `knex` | query-builder and `raw` queries (select, insert, update, delete, …) in promise and callback form, in and outside transactions, including failed and cancelled (`timeout(ms, { cancel: true })`) queries | Knex's own `BEGIN` / `COMMIT` / `ROLLBACK` / savepoint statements, schema-builder statements, `.stream()` / `.pipe()`, queries abandoned by `timeout()` without `cancel` |
| `sequelize` | everything through `sequelize.query()`: model operations, raw queries (replacements and bind), query interface and `sync()`, `START TRANSACTION` / `COMMIT` / `ROLLBACK`, failed queries; also with `logging: false` or `hooks: false` | statements Sequelize sends directly when it opens a connection (session settings, type lookups); Sequelize 7 |
| `mikro-orm` | every statement MikroORM runs through its connection and logs with a duration: EntityManager operations, flushes, `em.execute()`, query builders, schema statements, failed queries (reason "unknown") | `begin` / `commit` / `rollback` / savepoints, `em.stream()`, Kysely (`em.getKysely()`) or Knex (`em.getKnex()`) used directly, statements drivers send on a new connection |
| `prisma` | every SQL statement through the driver adapter: model operations (each of their statements), raw queries, transactions' statements and `COMMIT` / `ROLLBACK`, failed statements (classified) | `BEGIN`, isolation-level and savepoint statements, Prisma without a driver adapter, request attribution with Prisma 6's default engine |
| `drizzle` | every statement Drizzle sends through node-postgres, mysql2 or better-sqlite3 (recorded by the driver adapter, see above): query builders, relational queries, raw `sql`, prepared queries, transaction statements, failed statements | better-sqlite3's `BEGIN` / `COMMIT` / `ROLLBACK`, `iterate()`, statements prepared before instrumentation; other Drizzle drivers |
| `kysely` | every statement through the instrumented dialect's `executeQuery` / `streamQuery`: query builders, `sql` templates, transaction control and savepoints, streams, failed statements | statements a driver sends outside `executeQuery` (cancellation helpers), MSSQL and other adapters, `new Kysely({ executor })` |
| `typeorm` | everything through `QueryRunner.query()` | `QueryRunner.stream()` |

Use one adapter per connection path: `instrumentPg` on the pool TypeORM uses *and* the TypeORM hook
would record each query twice. (Knex or Sequelize together with the pg or mysql2 adapter is the
exception, see above, and so is Prisma with pg; Drizzle uses the pg and mysql2 adapters itself and shares
one you attached; Kysely hands its statements to a pg, mysql2 or better-sqlite3 recorder on the same SQLOrbit; MikroORM with mysql2 is refused at setup.) Details and caveats: [LIMITATIONS.md](LIMITATIONS.md).

## Setup in an existing NestJS app (optional integration)

```ts
// app.module.ts
import { Module } from '@nestjs/common';
import { createSQLOrbit } from '@sqlorbit/core';
import { SQLOrbitModule } from '@sqlorbit/nestjs';

// One instance shared by the dashboard and the ORM hook.
// Enabled automatically only when NODE_ENV is "development" or "test".
export const sqlOrbit = createSQLOrbit({ slowQueryThresholdMs: 200 });

@Module({
  imports: [
    SQLOrbitModule.forRoot({
      sqlOrbit,
      // Required. A random secret (>= 24 chars) from your environment, and/or your own check.
      auth: { token: process.env.SQLORBIT_TOKEN },
    }),
    // ...your existing modules
  ],
})
export class AppModule {}
```

Hook into TypeORM in one of two ways (using both on the same DataSource is harmless: each query is
still recorded once):

```ts
import { DataSource } from 'typeorm';
import { createSQLOrbitSubscriber, instrumentDataSource } from '@sqlorbit/typeorm';

// a) DataSource option (tested with `new DataSource(...)`; passing it through
//    @nestjs/typeorm's options should work the same way but is untested)
new DataSource({ type: 'mariadb', /* ... */ subscribers: [createSQLOrbitSubscriber(sqlOrbit)] });

// b) at runtime, after initialize(), e.g. in an onModuleInit hook
instrumentDataSource(dataSource, sqlOrbit); // returns a function that detaches it
```

Generate a token and start your app in development mode:

```bash
export SQLORBIT_TOKEN=$(node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))")
NODE_ENV=development npm run start
# open http://localhost:3000/__sqlorbit/ and sign in with the token
```

### Reusing your application's authorization

```ts
import { SQLOrbitModule } from '@sqlorbit/nestjs';

SQLOrbitModule.forRoot({
  sqlOrbit,
  auth: {
    // Called for every dashboard route (page, assets, API). Return true to allow.
    authorize: (req) => (req as any).user?.roles?.includes('admin') === true,
  },
  guards: [AdminGuard],          // optional: your Nest guards, applied to every dashboard route
  decorators: [Public()],        // optional: e.g. to exempt it from a global JWT guard
  imports: [AuthModule],         // modules your guards depend on
});
```

Base `authorize` and guards on who the user is (session, role), never on the client address:
an address check alone is what DNS rebinding defeats. `allowedHosts` blocks rebinding, but an
identity check does not depend on it.

### Options

| Option | Default | Meaning |
|---|---|---|
| `enabled` | `NODE_ENV` is exactly `development` or `test` | Master switch (`true` or `false`) |
| `allowInProduction` | `false` | Also required, with `enabled: true`, whenever `NODE_ENV` is anything else: `production`, `prod`, `staging`, unset, … (see below) |
| `slowQueryThresholdMs` | `200` | Slow threshold |
| `maxEvents` / `maxRequests` | `5000` / `2000` | Ring-buffer sizes |
| `maxQueryLength` / `maxInputLength` | `2000` / `50000` | Stored SQL length / tokenized input length |
| `mysqlClientEncoding` | — | **Removed** (SRC-01, K-1). Any value throws `SQLOrbitConfigError`, as do `declareMysqlClientEncoding()` and `verifyMysql2ClientEncoding()`. SQLOrbit cannot observe a MariaDB or MySQL connection's character set for the life of the connection, so those statements are always read up to their first non-ASCII character. Remove the option. See [LIMITATIONS.md](LIMITATIONS.md) |
| `sampleRate` | `1` | Fraction of requests captured (decided per request) |
| `alwaysCaptureSlowAndFailed` | `true` | Keep slow/failed queries from unsampled requests |
| `ignoreQueries` | `[]` | Non-empty strings (substring match) or RegExps matched against normalized SQL, which for a withheld statement is its fixed label; an array without holes |
| `nPlusOne.minRepeats` / `.minDistinctParameterSets` / `.ignore` | `5` / `5` / `[]` | N+1 heuristic tuning |
| `repeatedIdentical.minRepeats` | `5` | Identical-repeat threshold |
| `path` (Nest module / `createSQLOrbitHttp`) | `__sqlorbit` | Mount path (Nest: relative to any global prefix; http: the full path the server receives) |
| `auth.token` / `auth.authorize` | none | At least one is required when enabled |
| `auth.sessionTtlMs` / `auth.cookieSecure` / `auth.maxFailedLogins` | 8 h / `auto` / 10 | Session settings: an integer from 1 000 ms to 7 days / `auto`, `true` or `false` / an integer from 1 to 1 000. Other values refuse to start. Behind a TLS-terminating proxy that the framework does not know about, set `cookieSecure: true` |
| `allowedHosts` (Nest module / `createSQLOrbitHttp`) | `localhost`, `127.0.0.1`, `[::1]` | Host names the dashboard answers to; replaces the default. See [Allowed hosts](#allowed-hosts-dns-rebinding) |

### Enabling outside development and test

SQLOrbit decides once, when the instance is created, from `NODE_ENV` and two switches:

| `NODE_ENV` | Default | `enabled: true` | `enabled: true, allowInProduction: true` |
|---|---|---|---|
| exactly `development` or `test` | on | on | on |
| anything else: `production`, `prod`, `staging`, `qa`, `Development`, empty or **unset** | off | **off**, with a startup warning | on, with a startup warning |

- **Unknown or missing values count as production.** SQLOrbit doesn't guess what an environment
  name means.
- **`allowInProduction: true` alone never enables anything,** and `enabled: false` always wins.
- **Both switches must be booleans.** A string such as `"false"` from an environment variable is
  rejected at startup rather than read as true.

Running SQLOrbit in production, staging or any shared environment is an intentional decision.
- It keeps normalized SQL, routes and timings of the process in memory and serves them to
  authenticated dashboard users.
- It adds CPU per query (PERFORMANCE.md).

Read SECURITY.md first. Then enable it explicitly, for example:

```ts
import { createSQLOrbit } from '@sqlorbit/core';

const sqlOrbit = createSQLOrbit({
  enabled: process.env.SQLORBIT_ENABLED === '1',
  allowInProduction: process.env.SQLORBIT_ALLOW_PRODUCTION === '1',
});
```

Test runners such as `node --test` and Playwright don't set `NODE_ENV`. Run them with
`NODE_ENV=test` (Jest sets it automatically), or SQLOrbit stays off.

### Network access (local only by default)

Every dashboard integration serves **local connections only** unless you set `allowRemote: true`:
the middleware in Express, Fastify or plain Node.js, the NestJS module, and `so.listen()`.

- **What counts as local.** The connection's own peer address must be loopback (`127.0.0.0/8`,
  `::1`, `::ffff:127.0.0.1`), and the request must carry no proxy forwarding header
  (`Forwarded`, `X-Forwarded-*`, `X-Real-IP`, `Via`).
- **What is refused.** Any other request gets 403 `remote_access_disabled` before the Host check,
  guards, authentication or the login limiter. `Host: localhost` or `X-Forwarded-For: 127.0.0.1`
  from another machine does not help: no header can make a request local.
- **Not the same as binding your app to loopback.** A mounted dashboard inherits your
  application's listener. `app.listen(port)` still binds every interface, and your application
  keeps answering there; only the dashboard refuses. To keep network clients off the port as
  well, use `app.listen(port, '127.0.0.1')` or a firewall.
- **Needs `allowRemote: true`:**
  - an app in Docker: the host's connection to a published port arrives from the container
    network;
  - an app behind a reverse proxy, tunnel or port forwarding;
  - an app on a Unix socket.

  With `allowRemote: true`, the Host check, authentication, sessions, CSRF and origin checks and
  the limiters all still apply. Restrict who can reach the dashboard: an SSH tunnel needs no
  opt-in at all; otherwise use a VPN, an authenticated reverse proxy, or a port published on
  `127.0.0.1` only. See [SECURITY.md](SECURITY.md#network-exposure-and-remote-access).

```js
const { createSQLOrbitHttp } = require('@sqlorbit/http');

// In a container, published with: docker run -p 127.0.0.1:3000:3000 …
createSQLOrbitHttp(sqlOrbit, { auth: { token: process.env.SQLORBIT_TOKEN }, allowRemote: true });
```

### Allowed hosts (DNS rebinding)

The dashboard answers only to the host names in `allowedHosts`, read from the `Host` header.
By default that is loopback: `localhost`, `127.0.0.1` and `[::1]`, on any port. This applies to
the mounted dashboard (Express, Fastify, plain Node.js, NestJS) and to `so.listen()` alike.

Why: with DNS rebinding, any web page you visit can make your browser send requests to a
server only your machine or network can reach, under the page's own host name, and read the
answers. A loopback binding, an `authorize` that trusts the client address, or an IP-based
guard cannot tell those requests apart from yours; the `Host` header can.

- **Exact matching.** Names are compared case-insensitively but otherwise exactly: no
  wildcards, no subdomains, no suffixes. An entry with a port (`"internal.example:8443"`) allows
  only that port; an entry without one allows any port.
- **Your application's public name is not assumed safe.** A dashboard mounted in an
  application served as `app.example.com` answers 403 until that name is listed.
- **Refused first.** A missing, repeated or malformed `Host`, or an absolute-form request
  target, gets 400 `invalid_host`; another host gets 403 `host_not_allowed`. Both happen before
  `authorize`, application guards, the login limiter or any data. The first 403 is logged once.
- **`X-Forwarded-Host` is never read,** whatever `trust proxy` says.
- **Not authentication.** A client that is not a browser can send any `Host`; the token or
  `authorize` still decides who gets in.

```js
const { createSQLOrbitHttp } = require('@sqlorbit/http');
const { SQLOrbitModule } = require('@sqlorbit/nestjs');

// Mounted in an application reached remotely as https://app.example.com (remote, so allowRemote)
createSQLOrbitHttp(sqlOrbit, {
  auth: { token: process.env.SQLORBIT_TOKEN },
  allowRemote: true,
  allowedHosts: ['app.example.com', 'localhost'],
});

// NestJS
SQLOrbitModule.forRoot({ sqlOrbit, auth: { token: process.env.SQLORBIT_TOKEN }, allowRemote: true, allowedHosts: ['app.example.com'] });

// Standalone server on an internal address, reached as http://10.0.0.5:9100
const so = createSQLOrbitHttp(sqlOrbit, { auth: { token: process.env.SQLORBIT_TOKEN }, allowRemote: true, allowedHosts: ['10.0.0.5:9100'] });
await so.listen({ host: '10.0.0.5', port: 9100 });
```

**Behind a reverse proxy,** the application sees whatever `Host` the proxy sends. Either:

- forward the browser's `Host` and list the public name. With nginx, use
  `proxy_set_header Host $host;` and an explicit `server_name`. Without that directive nginx sends
  the upstream address, which is not listed, so the dashboard answers 403. Or:
- let the proxy validate `Host`. Answer only for the dashboard's `server_name`, and have a
  default server that refuses everything else. Then list the name the proxy sends upstream.

Setting `allowedHosts` to the proxy's upstream name while the proxy forwards any `Host` leaves the
check to nobody.

## Compatibility: network access (SA-02)

- **Mounted dashboards now serve local connections only by default,** as `so.listen()` already
  did. That covers Express, Fastify, plain Node.js and NestJS. A dashboard you open from another
  machine, from a container's published port, through a reverse proxy, a tunnel or port
  forwarding, or through a development proxy that adds `X-Forwarded-For`, answers 403
  `remote_access_disabled` until you set `allowRemote: true` on the integration. Opening it on
  the same machine needs no change.
- **`allowRemote` moved from `listen()` to the integration options.** It now covers the
  middleware and every server alike, so `createSQLOrbitHttp(sqlOrbit, { allowRemote: true })`
  replaces `listen({ allowRemote: true })`. Passing it to `listen()` throws at startup, so a
  remote setup cannot silently stop working or silently stay open.

## Compatibility: allowed hosts (SEC4-09)

- **The dashboard now answers only to loopback names by default.** A dashboard reached under
  any other name answers 403 until `allowedHosts` lists that name. This includes a staging host,
  a LAN address, a Docker service name or the host name a proxy sends. Purely local use
  (`localhost`, `127.0.0.1`, `[::1]`) needs no change.
- **`allowedHosts` replaces the default.** Include `localhost` if you also open the dashboard
  locally.
- **Requests without exactly one valid `Host`** now get 400. This includes HTTP/1.0 clients that
  send none, duplicated headers and HTTP/2 requests that carry only `:authority`.
- **Invalid entries fail at startup** (`SQLOrbitConfigError`): wildcards, schemes, paths, an
  empty list.
- New in core: `allowedHosts` and `onHostRejected` on `DashboardHandlerOptions`,
  `handler.rejectHost()`, optional `hosts` and `target` on `DashboardRequest`, and the helpers
  `parseHost`, `HostAllowList`, `hostHeaderValues`, `checkHost` and `DEFAULT_ALLOWED_HOSTS`.
  Custom integrations that call `handler.handle()` directly should pass
  `hosts: hostHeaderValues(req.rawHeaders)` and `target: req.url`. Without them, `headers.host`
  is used and duplicates collapsed by the framework cannot be detected.

## Compatibility: production guard (SEC4-08)

- **`enabled: true` outside `development`/`test` now needs `allowInProduction: true`.** Before,
  only `NODE_ENV=production` was guarded, so `enabled: true` ran with `NODE_ENV` unset, `prod`,
  `staging` or any other value. Such setups now start with SQLOrbit off and log why.
- **`enabled` and `allowInProduction` must be booleans;** other values throw a
  `SQLOrbitConfigError`.
- **The defaults are unchanged:** SQLOrbit is on by default only in `development` and `test`.
- **NestJS:** `SQLOrbitModule.forRoot({ options })` logs the startup warning through Nest's logger.

## Upgrading from the NestJS-only alpha

No public API was removed, and NestJS applications need no code change.

- `@sqlorbit/nestjs` now depends on `@sqlorbit/http`, which npm installs with it.
- `matchedRoute` moved to `@sqlorbit/http`; `@sqlorbit/nestjs` still re-exports it.
- New in core: `sqlOrbit.close()`, `sqlOrbit.onClose(fn)` and `sqlOrbit.closed`. After `close()`,
  `sqlOrbit.enabled` is `false`.
- A NestJS login body larger than 4 KiB is still treated as a wrong token; the rest of the body is
  now discarded instead of the request stream being destroyed.

## Run the example app

The example is a disposable NestJS + TypeORM + MariaDB app with routes that produce normal, slow,
N+1, repeated, failing, concurrent and sensitive-value queries. See
[examples/nestjs-typeorm-mariadb/README.md](examples/nestjs-typeorm-mariadb/README.md).

```bash
cd examples/nestjs-typeorm-mariadb && cp .env.example .env   # fill in DB_PASSWORD and SQLORBIT_TOKEN
docker compose up -d --wait mariadb
cd ../.. && npm ci && npm run build && npm run build:example
node --env-file=examples/nestjs-typeorm-mariadb/.env examples/nestjs-typeorm-mariadb/dist/main.js
```

## Tests

```bash
npm test                  # unit + HTTP tests: node:http, Express, Fastify, NestJS (no database)
npm run test:integration  # pg, mysql2, Knex, Sequelize, MikroORM, Prisma, Drizzle and Kysely (also SQLite), TypeORM and frameworks against disposable MariaDB + PostgreSQL containers
npm run test:integration:mysql  # the same suites with MySQL instead of MariaDB (SO_TEST_DB_IMAGE, default mysql:8.4; coverage profile integration-mysql)
npm run test:e2e          # Playwright against the example app (npx playwright install chromium once)
npm run test:install      # pack + install into a fresh NestJS app
npm run test:standalone   # pack + install into a plain Node.js app with pg only (no framework)
npm run test:standalone:knex  # pack + install, then run examples/plain-node-knex (Knex + pg)
npm run test:standalone:sequelize  # the same for examples/plain-node-sequelize (Sequelize + pg)
npm run test:standalone:mikro-orm  # the same for examples/plain-node-mikro-orm (MikroORM 7 + PostgreSQL, ESM)
npm run test:standalone:prisma  # the same for examples/plain-node-prisma (Prisma 7 + pg driver adapter)
npm run test:standalone:drizzle  # the same for examples/plain-node-drizzle (Drizzle 0.45 + node-postgres)
npm run test:standalone:kysely  # the same for examples/plain-node-kysely (Kysely 0.29 + pg)
npm run test:packages     # pack all 13, inspect the tarballs, type-check and run every README example from them
npm run test:compat       # TypeORM 0.3.31 compatibility
npm run test:compat:drivers  # each adapter's suite at the floors of its peer ranges (and Kysely 0.29.7), plus the NestJS module on NestJS 11.0.0 with a type-check
npm run bench             # overhead measurements (TypeORM round trip, micro-benchmarks)
npm run bench:adapters    # per-adapter latency, throughput and CPU, SQLOrbit disabled vs enabled
npm run bench:http        # HTTP requests/s with and without SQLOrbit
npm run bench:memory      # memory retention with bounded storage
npm run bench:micro       # normalization, record(), hand-off and dashboard analysis costs
npm run bench:dashboard   # cost of an open dashboard for the host process (no database)
npm run audit:gate        # dependency security gate (npm audit with one assessed exception)
```

Versions tested: [LIMITATIONS.md](LIMITATIONS.md), "Versions verified". Measured overhead: [PERFORMANCE.md](PERFORMANCE.md).

## Documentation

- [ARCHITECTURE.md](ARCHITECTURE.md): packages, extension points, query-event lifecycle, why TypeORM subscriber hooks
- [SECURITY.md](SECURITY.md): defaults, access control, redaction, residual risks
- [PERFORMANCE.md](PERFORMANCE.md): measured overhead per adapter, throughput, memory, methodology
- [LIMITATIONS.md](LIMITATIONS.md): what is not captured or detected
- [PACKAGING.md](PACKAGING.md): what each npm package contains, the source-map policy and how the tarballs are verified

**Internal records.** Test results, the release criteria and procedure, draft release notes, the roadmap and the security
review records are not published. Where a document or a comment names one (for example the release criteria,
the testing guide, the EBSA-001 policy or a record in the internal documentation directory), readers of the published
source cannot consult it; the release scripts name several of them by file name, because they check them.

## License

MIT, see [LICENSE](LICENSE) (copied into each package). The shipped packages bundle no third-party
code or assets; their peer dependencies are MIT (NestJS, TypeORM) or Apache-2.0 (rxjs,
reflect-metadata). All packages stay `"private": true` until publication is approved.
