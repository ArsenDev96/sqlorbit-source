# SQLOrbit

**SQL query diagnostics for Node.js, inside your own application.** SQLOrbit records the SQL
statements your database driver or ORM sends and shows them on a protected dashboard page served by
your app: slow queries, repeated queries, possible N+1 patterns, SQL errors and database time per
endpoint. There is no SaaS, no agent to install and no telemetry; the data stays in your process's
memory.

It works with PostgreSQL, MySQL and MariaDB (and SQLite through Drizzle and Kysely), through `pg`,
`mysql2`, Prisma, Drizzle, Kysely, Knex, Sequelize, MikroORM or TypeORM, in plain `node:http`,
Express, Fastify or NestJS applications.

**Who it is for:** Node.js developers who want to see which endpoint runs which queries, and how
long they take, while developing and testing. It also fits access-controlled staging and an
explicitly authorized, short production troubleshooting session. It is not an always-on production
monitor (APM): it adds CPU per query ([PERFORMANCE.md](PERFORMANCE.md)), keeps its data in one
process's memory, and builds dashboard snapshots on the application's event loop.

> **Status: alpha (0.1.0-alpha.2), not production-ready.** The 13 `@sqlorbit/*` packages are on npm.
> This page describes the version named here; its install commands work once npm lists that version
> (`npm view @sqlorbit/core versions`).
> APIs and defaults may change between alpha versions. SQLOrbit is tested against real PostgreSQL,
> MariaDB and MySQL databases (see [Tests](#tests)) and has known gaps ([LIMITATIONS.md](LIMITATIONS.md)).
>
> SQLOrbit undergoes automated security testing, database integration testing and AI-assisted adversarial review. Its initial release has not received an independent human security audit, and neither has any later one. ([Details](SECURITY.md#independent-review))

**Contents:** [Features](#features) · [Quick start](#quick-start) ·
[Supported libraries](#supported-frameworks-and-databases) · [Installation](#installation) ·
[Integration guides](#integration-guides) · [What the dashboard shows](#what-the-dashboard-shows) ·
[Configuration](#configuration) · [Security and privacy](#security-and-privacy) ·
[Performance and limitations](#performance-and-limitations) · [Examples](#examples) ·
[Troubleshooting](#troubleshooting) · [Contributing](#contributing-and-reporting-vulnerabilities) ·
[Documentation](#documentation)

## Features

- **Slow query detection** with a threshold you set, plus duration distributions and p95 over time.
- **N+1 query detection (heuristic):** one SELECT shape repeated with different parameters inside
  one request, with the evidence and the query that preceded the repetition.
- **Repeated identical queries** in one request, and **failed queries** grouped by error category.
- **Endpoint-level database performance:** queries per request, database time per request (average
  and p95), response time and warnings for every route, ranked by database time.
- **Request drill-down:** every query of one request in execution order.
- **Privacy by default:** SQL is shown normalized (literals become `?`) and parameter values are never
  collected. The dashboard is off unless `NODE_ENV` is `development` or `test`, requires a token or
  your own authorization check, and serves local connections only unless you opt in.
- **Explicit opt-in:** nothing is recorded until you attach an integration, and the integrations use
  the libraries' public APIs (driver adapters, query events, hooks, subscribers or
  `diagnostics_channel` tracing).

## Quick start

A complete Express application with PostgreSQL (`pg`); Node.js 22 or 24 and a PostgreSQL database
are required.

```bash
npm install --save-exact @sqlorbit/core@0.1.0-alpha.2 @sqlorbit/http@0.1.0-alpha.2 @sqlorbit/pg@0.1.0-alpha.2 pg express
```

Keep every `@sqlorbit/*` package on the same version; `--save-exact` records `0.1.0-alpha.2`
exactly, not as a `^` range that could later float to another alpha.

Save this as `app.js`:

```js
const express = require('express');
const { Pool } = require('pg');
const { createSQLOrbit } = require('@sqlorbit/core');
const { createSQLOrbitHttp } = require('@sqlorbit/http');
const { instrumentPg } = require('@sqlorbit/pg');

// On only when NODE_ENV is "development" or "test"; otherwise SQLOrbit does nothing.
const sqlOrbit = createSQLOrbit({ slowQueryThresholdMs: 100 });

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
instrumentPg(pool, sqlOrbit); // record every query of this pool

// The dashboard requires a token (a random secret of at least 24 characters) or your own auth check.
const so = createSQLOrbitHttp(sqlOrbit, { auth: { token: process.env.SQLORBIT_TOKEN } });

const app = express();
app.use(so.middleware()); // serves /__sqlorbit/ and attributes queries to Express routes

app.get('/orders/:id', async (req, res) => {
  const lines = [];
  for (const productId of [1, 2, 3, 4, 5]) {
    // One query per line item: the dashboard flags this as a possible N+1 pattern.
    const { rows } = await pool.query('SELECT $1::int AS product_id, 2 AS quantity', [productId]);
    lines.push(rows[0]);
  }
  res.json({ order: req.params.id, lines });
});

app.listen(3000, '127.0.0.1', () => {
  console.log(`SQLOrbit ${sqlOrbit.enabled ? 'on' : 'off'}: http://localhost:3000/__sqlorbit/`);
});
```

Run it with a token and `NODE_ENV=development` (bash):

```bash
export DATABASE_URL=postgres://user:password@localhost:5432/mydb
export SQLORBIT_TOKEN=$(node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))")
echo "$SQLORBIT_TOKEN"
NODE_ENV=development node app.js
```

PowerShell:

```powershell
$env:DATABASE_URL = 'postgres://user:password@localhost:5432/mydb'
$env:SQLORBIT_TOKEN = node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
$env:SQLORBIT_TOKEN
$env:NODE_ENV = 'development'; node app.js
```

Then:

1. Open `http://localhost:3000/orders/1` once or twice.
2. Open `http://localhost:3000/__sqlorbit/` and sign in with the token.
3. The dashboard lists `GET /orders/:id` with 5 queries per request and a **possible N+1** warning.

In your own application the integration is the same few lines: create one `sqlOrbit` instance,
attach your database library's integration, and mount the dashboard middleware before your routes.
If `/__sqlorbit/` answers 404, SQLOrbit is off: see [Troubleshooting](#troubleshooting).

## Supported frameworks and databases

| Package | For | Runtime dependencies | Peer dependencies |
|---|---|---|---|
| `@sqlorbit/core` | collector, analysis, dashboard API, request scopes | none | none |
| `@sqlorbit/dashboard` | the dashboard's static files | none | none |
| `@sqlorbit/http` | request scopes + protected dashboard for any Node.js HTTP server | core, dashboard | none |
| `@sqlorbit/pg` | node-postgres | core | `pg` ^8.11.0 (optional) |
| `@sqlorbit/mysql2` | mysql2 (MySQL/MariaDB) | core | `mysql2` ^3.25.0 (optional) |
| `@sqlorbit/knex` | Knex.js query builder | core | `knex` ^3.0.1 (optional) |
| `@sqlorbit/sequelize` | Sequelize 6 | core | `sequelize` ^6.37.8 (optional) |
| `@sqlorbit/mikro-orm` | MikroORM 6 and 7 (SQL drivers) | core | `@mikro-orm/core` ^6.6.14 \|\| ^7.0.14 (optional) |
| `@sqlorbit/prisma` | Prisma 6 and 7 with a SQL driver adapter | core | `@prisma/client` ^6.16.0 \|\| ^7.0.0 (optional) |
| `@sqlorbit/drizzle` | Drizzle ORM with node-postgres, mysql2 or better-sqlite3 | core, pg, mysql2 (the SQLOrbit adapters, not the drivers) | `drizzle-orm` ^0.45.2 \|\| 1.0.0-rc.5 (optional) |
| `@sqlorbit/kysely` | Kysely with its PostgreSQL, MySQL or SQLite dialect | core | `kysely` ^0.28.17 \|\| ^0.29.0 (optional) |
| `@sqlorbit/typeorm` | TypeORM (tested with mysql2/MariaDB) | core | `typeorm` ^0.3.31 \|\| ^1.1.2 |
| `@sqlorbit/nestjs` | NestJS module (optional) | core, dashboard, http | `@nestjs/*` ^10.4.17 \|\| ^11.0.0, `reflect-metadata` ^0.1.13 \|\| ^0.2.2, `rxjs` ^7.1.0 |

Install only what you use. None of the packages depends on a web framework except
`@sqlorbit/nestjs`, and none installs a database driver.

### Requirements and tested versions

- Node.js 22 or 24 (`engines`: `^22.0.0 || ^24.0.0`). SQLOrbit's own packages are tested on 22.0.0 and
  24.0.0 (the floors) and on the newest 22.x and 24.x, on Linux; 22 also on Windows. Some libraries
  need a newer minor themselves; see the last column.
- One of these libraries. "Supported" is the declared peer range; every lower bound in it is tested,
  except mysql2 3.25.0: its mandatory CI compatibility test was pending on 2026-12-24, and no version is released unless it passes.

| Library | Supported | Tested | Databases | Node.js minimum |
|---|---|---|---|---|
| `pg` | ^8.11.0 | 8.11.0, 8.23.1 | PostgreSQL 17 | 22.0 |
| `mysql2` | ^3.25.0 | 3.27.0 (locally); 3.25.0 pending in CI | MariaDB 11.4 | 22.0 |
| Knex | ^3.0.1 | 3.0.1, 3.3.0 (`pg`, `mysql2`) | PostgreSQL 17, MariaDB 11.4 | 22.0 |
| Sequelize | ^6.37.8 | 6.37.8 (`postgres`, `mysql` dialects) | PostgreSQL 17, MariaDB 11.4 | 22.0 |
| MikroORM | ^6.6.14 \|\| ^7.0.14 | 6.6.14, 7.0.14, 7.2.5 (`@mikro-orm/postgresql`, `@mikro-orm/mariadb`) | PostgreSQL 17, MariaDB 11.4 | 22.0 for 6; **22.17** for 7 |
| Prisma | ^6.16.0 \|\| ^7.0.0 | 6.16.0, 7.0.0, 7.10.1 (`@prisma/adapter-pg`, `@prisma/adapter-mariadb`) | PostgreSQL 17, MariaDB 11.4 | 22.0 for 6; **22.12** for 7 |
| Drizzle ORM | ^0.45.2 \|\| 1.0.0-rc.5 | 0.45.2, 0.45.4, 1.0.0-rc.5 (node-postgres, mysql2, better-sqlite3 12.11.1 and 13.0.3) | PostgreSQL 17, MariaDB 11.4, SQLite | 22.0 |
| Kysely | ^0.28.17 \|\| ^0.29.0 | 0.28.17, 0.29.0, 0.29.6, 0.29.7 (`PostgresDialect`, `MysqlDialect`, `SqliteDialect`) | PostgreSQL 17, MariaDB 11.4, SQLite | 22.0; **22.12** to `require()` Kysely 0.29 (an ES module) |
| TypeORM | ^0.3.31 \|\| ^1.1.2 | 0.3.31, 1.1.2 (`mariadb` driver type, mysql2) | MariaDB 11.4 only | 22.0 for 0.3; **22.13 / 24.11** for 1.1 |
| NestJS (`@sqlorbit/nestjs`) | `@nestjs/*` ^10.4.17 \|\| ^11.0.0, `reflect-metadata` ^0.1.13 \|\| ^0.2.2, `rxjs` ^7.1.0 | 10.4.17 and 11.0.0 (with reflect-metadata 0.1.13, rxjs 7.1.0) and 11.2.8 (0.2.2, 7.8.2), Express platform (Express 4 under NestJS 10, 5 under 11); 10.4.22 checked locally, not in CI | – | 22.0 |

- **Drizzle 1.0:** only `1.0.0-rc.5` is supported, exactly. Later release candidates, 1.0.0 and the
  branch builds Drizzle publishes as `1.0.0-rc.N-<hash>` are not, until they are tested.
- **Excluded for security, although they work:** mysql2 3.20.0–3.24.6 (GHSA-f763-mv98-7rv9, high; before 3.22.0 also GHSA-3f6p-5ww8-9rcr, high) and
  Sequelize 6.29.0–6.37.7 (GHSA-6457-6jrx-69cr, high; GHSA-v8fg-2rw7-q452, critical). The adapters
  still run with them (mysql2 from 3.20.0, Sequelize from 6.29.0); npm reports the peer mismatch.
- **Node.js minimums** in bold are the libraries' own (`engines`), not SQLOrbit's; SQLOrbit does not
  refuse an older minor.
- "MySQL" in this table means the MySQL protocol. The Databases column is what the compatibility
  commitment covers (the release criteria, section 4, an internal record): **MariaDB 11.4**, not
  MySQL. The same integration suites also run against **MySQL 8.0.44 and 8.4.8** (images pinned by
  digest; `npm run test:integration:mysql`, coverage profile `integration-mysql`). They passed on the
  project's self-hosted Linux runner (a self-hosted workflow, which is not published), and the
  GitHub-hosted `mysql` jobs in [ci.yml](.github/workflows/ci.yml) passed on the published
  0.1.0-alpha.1 snapshot, commit `6da6534`, on 2026-12-12
  ([CI run](https://github.com/ArsenDev96/sqlorbit-source/actions/runs/49013007860)). On MySQL,
  TypeORM ran with `type: 'mariadb'`, MikroORM with `@mikro-orm/mariadb` and Prisma with
  `@prisma/adapter-mariadb`; TypeORM `type: 'mysql'`, `@mikro-orm/mysql`, TLS, MySQL 9 and
  MySQL-compatible distributions are untested
  ([LIMITATIONS.md](LIMITATIONS.md), "Versions verified").
- TypeScript users of `@sqlorbit/nestjs` need `@types/express` 5 (its declarations use Express
  types), as NestJS projects on the Express platform normally have; with NestJS 10, `@types/express` 4
  also type-checks.
- Optional: Express 5 (tested 5.2.1), Fastify 5 (tested 5.12.7), NestJS 10 or 11 with the Express
  platform (tested 10.4.17, 10.4.22 and 11.2.8). Plain `node:http` needs nothing else.

## Installation

> **Alpha.** The `alpha` dist-tag names the newest alpha. The commands below pin this version with `--save-exact`; keep every `@sqlorbit/*` package
> on the same version. Alpha versions may change incompatibly. To build the packages yourself, see
> [Building from source](#building-from-source).

> **MariaDB or MySQL with an ORM or query builder: turn on restricted capture.** Create SQLOrbit with
> `createSQLOrbit({ capture: 'restricted' })`. This applies to TypeORM, Prisma, Drizzle, Kysely, Knex, Sequelize and MikroORM, with
> or without NestJS. SQLOrbit removes values from the SQL it shows there too, but it is **not established** that this always
> works: the security assessment for this version covers only `@sqlorbit/mysql2` used directly, on `utf8mb4` connections to four
> server versions with mysql2 3.27.0. Do the same with `@sqlorbit/mysql2` outside that scope. Restricted capture keeps no SQL
> text: rows show a label, the statement type and timings. The exact scope:
> [SECURITY.md](SECURITY.md#sql-confidentiality-protections-and-assurance).

Install the core, `@sqlorbit/http` for the dashboard (or `@sqlorbit/nestjs`), and the integration
for your database library. The libraries are peer dependencies: your application installs them, or
already has them.

| Your stack | Install | Example |
|---|---|---|
| Plain Node.js with PostgreSQL (`pg`) | `npm install --save-exact @sqlorbit/core@0.1.0-alpha.2 @sqlorbit/http@0.1.0-alpha.2 @sqlorbit/pg@0.1.0-alpha.2 pg` | [@sqlorbit/pg](packages/pg/README.md) |
| mysql2 (MySQL protocol, tested on MariaDB) | `npm install --save-exact @sqlorbit/core@0.1.0-alpha.2 @sqlorbit/http@0.1.0-alpha.2 @sqlorbit/mysql2@0.1.0-alpha.2 mysql2` | [@sqlorbit/mysql2](packages/mysql2/README.md) |
| TypeORM | `npm install --save-exact @sqlorbit/core@0.1.0-alpha.2 @sqlorbit/http@0.1.0-alpha.2 @sqlorbit/typeorm@0.1.0-alpha.2 typeorm reflect-metadata mysql2` | [@sqlorbit/typeorm](packages/typeorm/README.md) |
| Prisma (with a driver adapter) | `npm install --save-exact @sqlorbit/core@0.1.0-alpha.2 @sqlorbit/http@0.1.0-alpha.2 @sqlorbit/prisma@0.1.0-alpha.2 @prisma/client @prisma/adapter-pg` | [@sqlorbit/prisma](packages/prisma/README.md) |
| Drizzle ORM | `npm install --save-exact @sqlorbit/core@0.1.0-alpha.2 @sqlorbit/http@0.1.0-alpha.2 @sqlorbit/drizzle@0.1.0-alpha.2 drizzle-orm pg` | [@sqlorbit/drizzle](packages/drizzle/README.md) |
| Kysely | `npm install --save-exact @sqlorbit/core@0.1.0-alpha.2 @sqlorbit/http@0.1.0-alpha.2 @sqlorbit/kysely@0.1.0-alpha.2 kysely pg` | [@sqlorbit/kysely](packages/kysely/README.md) |
| Knex | `npm install --save-exact @sqlorbit/core@0.1.0-alpha.2 @sqlorbit/http@0.1.0-alpha.2 @sqlorbit/knex@0.1.0-alpha.2 knex pg` | [@sqlorbit/knex](packages/knex/README.md) |
| Sequelize | `npm install --save-exact @sqlorbit/core@0.1.0-alpha.2 @sqlorbit/http@0.1.0-alpha.2 @sqlorbit/sequelize@0.1.0-alpha.2 sequelize pg` | [@sqlorbit/sequelize](packages/sequelize/README.md) |
| MikroORM | `npm install --save-exact @sqlorbit/core@0.1.0-alpha.2 @sqlorbit/http@0.1.0-alpha.2 @sqlorbit/mikro-orm@0.1.0-alpha.2 @mikro-orm/core @mikro-orm/postgresql` | [@sqlorbit/mikro-orm](packages/mikro-orm/README.md) |
| NestJS with TypeORM (optional) | `npm install --save-exact @sqlorbit/core@0.1.0-alpha.2 @sqlorbit/nestjs@0.1.0-alpha.2 @sqlorbit/typeorm@0.1.0-alpha.2 @nestjs/typeorm typeorm mysql2`, or another integration instead of TypeORM | [@sqlorbit/nestjs](packages/nestjs/README.md) |

Replace `pg` with `mysql2` (or `better-sqlite3` for Drizzle and Kysely) for those databases. Prisma
also needs the Prisma 7 CLI for `prisma generate`: `npm install --save-dev prisma@7.10.1`. Pin it:
npm's `latest` tag for `prisma` points at a Prisma 8 release candidate, which is not supported, and
its `prisma generate` refuses Prisma 7 projects. Each package's README has a
complete example, its supported versions and its limitations; the examples are type-checked and run
from the packed packages by `npm run test:packages`.

## Integration guides

Each guide below shows the lines specific to one library. They build on the same two objects: the
`sqlOrbit` instance and, for the dashboard, `so` from `createSQLOrbitHttp()` (or the NestJS module).

### Plain Node.js (`node:http`)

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
  try {
    if (req.url?.startsWith('/users/')) {
      so.setRoute(req, '/users/:id');     // optional: group by route template
      const { rows } = await pool.query('SELECT * FROM users WHERE id = $1', [req.url.slice(7)]);
      return res.end(JSON.stringify(rows));
    }
    res.statusCode = 404;
    res.end();
  } catch {
    res.statusCode = 500;               // the failed query is recorded; keep the process running
    res.end();
  }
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
proxy and pass `clientAddress: (req) => req.ip`. The default is the TCP peer address. A complete
Express example is in the [@sqlorbit/http README](packages/http/README.md#example-express), and a
complete application is in the [Quick start](#quick-start).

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

A complete Fastify example is in the [@sqlorbit/http README](packages/http/README.md#example-fastify).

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
query logging is on; nothing in MikroORM is patched and your logger's output is unchanged. Pass
`so.loggerFactory` to `MikroORM.init()`: without it nothing is recorded.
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
compiling the query and building the result objects is in neither. Request correlation, transactions,
duplicate instrumentation and the differences of Prisma 6's default (Rust) engine are in the
[capability table of @sqlorbit/prisma](packages/prisma/README.md#capability-details).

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
Complete application: [examples/plain-node-drizzle](examples/plain-node-drizzle). What is recorded
for each driver: [capability table of @sqlorbit/drizzle](packages/drizzle/README.md#capability-details).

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
not supported. Complete application: [examples/plain-node-kysely](examples/plain-node-kysely). What is
recorded for each dialect: [capability table of @sqlorbit/kysely](packages/kysely/README.md#capability-details).

Third-party dialects built on Kysely's PostgreSQL, MySQL or SQLite adapters (postgres.js, Neon,
PlanetScale, libSQL, D1, …) are accepted and use the same interface, but are untested.

### NestJS and TypeORM

`@sqlorbit/nestjs` is one optional integration, not a requirement.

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

With a global prefix (`app.setGlobalPrefix('api')`), the dashboard is under the prefix:
`http://localhost:3000/api/__sqlorbit/`.

#### Reusing your application's authorization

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

## What the dashboard shows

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

The N+1 and repeated-query findings are heuristics: they flag patterns worth a look, and they can
miss a real N+1 or flag a legitimate loop.

## Configuration

### Options

| Option | Default | Meaning |
|---|---|---|
| `enabled` | `NODE_ENV` is exactly `development` or `test` | Master switch (`true` or `false`) |
| `allowInProduction` | `false` | Also required, with `enabled: true`, whenever `NODE_ENV` is anything else: `production`, `prod`, `staging`, unset, … (see below) |
| `profile` | `"development"` | `"production"` (experimental, M4) changes the defaults of the options you do not set; never enables SQLOrbit. See [Production profile](#production-profile-experimental) |
| `capture` | `"full"` (`"restricted"` with the production profile) | `"restricted"` retains no SQL text, no deterministic fingerprints, no request paths and only the category of a failed query. See [Production profile](#production-profile-experimental) |
| `slowQueryThresholdMs` | `200` | Slow threshold |
| `maxEvents` / `maxRequests` | `5000` / `2000` | Ring-buffer sizes |
| `maxQueryLength` / `maxInputLength` | `2000` / `50000` | Stored SQL length / tokenized input length |
| `maxRetainedBytes` | 32 MiB, or 1 KiB × (`maxEvents` + `maxRequests`) if more | Budget for the store's retained events, SQL rows and request records, in **accounted** bytes (an estimate, not process memory). Over it, the oldest are removed and counted. An integer from 1 MiB to 64 GiB, at least what one query of `maxQueryLength` can need. See [LIMITATIONS.md](LIMITATIONS.md) |
| `maxPendingQueries` | `10000` | Adapter entries for queries in flight, across all adapters, DataSources and runners. Past it the oldest entry is released and counted (`pendingEvicted`); the query itself is not affected. An integer from 1 to 1 000 000; an entry count, not a memory budget |
| `maxPendingAgeMs` | `900000` (15 min) | Age after which an adapter's entry for a query still in flight is released and counted (`pendingExpired`). The query itself is not affected; its completion is recorded without a request (TypeORM) or not recorded (Knex). Checked whenever an entry is added and, only while the overload monitor runs (`overload.enabled`, on with `profile: "production"`, off by default), once per second; no timer per query. With the monitor off, expired entries stay until the next query is tracked. An integer from 1 000 to 86 400 000 |
| `maxAnalysisBytes` | `maxRetainedBytes` | Budget for building one analysis (snapshot, details), in **estimated** bytes of what the build allocates. Over it, only the newest events that fit are analyzed and the snapshot says so (`analysis.complete: false`, counter `analysisPartial`). At the other defaults a whole analysis always fits. An integer from 1 MiB to 64 GiB; an estimate, not a memory limit. See [LIMITATIONS.md](LIMITATIONS.md) |
| `exceptionalCapture.perSecond` / `.burst` | `100` / `200` | How many slow or failed queries of unsampled requests are kept (`alwaysCaptureSlowAndFailed`), per SQLOrbit instance: a token bucket refilled at `perSecond`, holding at most `burst`. Past it they are skipped before their SQL is read and counted (`exceptionalSkipped`). Integers from 1 to 1 000 000 |
| `overload.enabled` / `.eventLoopDelayMs` / `.heapUsedRatio` / `.queriesPerSecond` | `false` (`true` with the production profile; M3 defaulted to `true`) / `1000` / `0.9` / `20000` | Suspends recording while the process is overloaded. Checked once per second: three checks in a row at or above a threshold (99th-percentile event-loop delay in ms, used heap over V8's heap limit, queries offered per second) suspend it; it resumes after at least 30 s (doubled for each suspension soon after a resume, up to 10 min) and five checks in a row below 70 % of every threshold. Dropped queries are counted (`droppedWhileSuspended`). Ranges: `true` or `false` / 10–60 000 / 0.1–0.99 / 100–10 000 000. See [LIMITATIONS.md](LIMITATIONS.md) |
| `mysqlClientEncoding` | — | **Removed** (SRC-01, K-1). Any value throws `SQLOrbitConfigError`, as do `declareMysqlClientEncoding()` and `verifyMysql2ClientEncoding()`. SQLOrbit cannot observe a MariaDB or MySQL connection's character set for the life of the connection, so the SQL text it keeps and shows for those engines always ends at the first non-ASCII character. Remove the option. See [LIMITATIONS.md](LIMITATIONS.md) |
| `sampleRate` | `1` (`0.05` with the production profile) | Fraction of requests captured (decided per request) |
| `alwaysCaptureSlowAndFailed` | `true` | Keep slow/failed queries from unsampled requests, within `exceptionalCapture`. `true` or `false` (other values throw since M3). With `false` and `sampleRate < 1`, the TypeORM and Knex integrations keep no entry at all for queries of unsampled requests |
| `ignoreQueries` | `[]` | Non-empty strings (substring match) or ordinary RegExps (any flags; copied at startup, custom matchers are refused) matched against normalized SQL, which for a withheld statement is its fixed label; an array without holes |
| `nPlusOne.minRepeats` / `.minDistinctParameterSets` / `.ignore` | `5` / `5` / `[]` | N+1 heuristic tuning; `ignore` takes what `ignoreQueries` takes, or a fingerprint |
| `repeatedIdentical.minRepeats` | `5` | Identical-repeat threshold |
| `path` (Nest module / `createSQLOrbitHttp`) | `__sqlorbit` | Mount path (Nest: relative to any global prefix; http: the full path the server receives) |
| `dashboard` (Nest module / `createSQLOrbitHttp`) | `true` (`false` with the production profile) | `false`: request tracking only; no dashboard route, server, authentication or session state (M4) |
| `auth.token` / `auth.authorize` | none | At least one is required when enabled and the dashboard is served |
| `auth.sessionTtlMs` / `auth.cookieSecure` / `auth.maxFailedLogins` | 8 h / `auto` / 10 | Session settings: an integer from 1 000 ms to 7 days / `auto`, `true` or `false` / an integer from 1 to 1 000. Other values refuse to start. Behind a TLS-terminating proxy that the framework does not know about, set `cookieSecure: true` |
| `allowRemote` (Nest module / `createSQLOrbitHttp`) | `false` | Serve the dashboard to non-local connections; see [Network access](#network-access-local-only-by-default) |
| `allowedHosts` (Nest module / `createSQLOrbitHttp`) | `localhost`, `127.0.0.1`, `[::1]` | Host names the dashboard answers to; replaces the default. See [Allowed hosts](#allowed-hosts-dns-rebinding) |

The TypeScript declarations describe these options. With `profile: "production"` several defaults differ; see
[Production profile](#production-profile-experimental).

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

### Production profile (experimental)

> **Experimental.** The production profile has been measured under sustained local load with one stack only (NestJS,
> TypeORM, MariaDB 11.4, Node.js 24.22.2, Windows, one machine), where it cost about 9 % more CPU per request than
> no SQLOrbit (see [PERFORMANCE.md](PERFORMANCE.md)). That is not a production qualification: no other stack, operating
> system or real workload was tested, and no independent security review of it has been completed. SQLOrbit remains a
> development tool; running it in production is your decision (see [SECURITY.md](SECURITY.md) and
> [LIMITATIONS.md](LIMITATIONS.md)).

`profile: "production"` changes the **defaults** of the options you do not set. It never enables SQLOrbit: outside
`NODE_ENV` `development`/`test` you still need `enabled: true` **and** `allowInProduction: true`, exactly as above.
An option you set explicitly always wins over the profile.

| Option | `development` (default) | `production` |
|---|---|---|
| `sampleRate` | `1` | `0.05` |
| `capture` | `"full"` | `"restricted"` |
| `overload.enabled` | `false` | `true` |
| `maxEvents` / `maxRequests` | `5000` / `2000` | `2000` / `1000` |
| `maxQueryLength` / `maxInputLength` | `2000` / `50000` | `500` / `10000` |
| `maxRetainedBytes` (and `maxAnalysisBytes`) | 32 MiB | 16 MiB |
| `maxPendingQueries` / `maxPendingAgeMs` | `10000` / 15 min | `2000` / 5 min |
| `exceptionalCapture` | 100/s, bursts of 200 | 10/s, bursts of 50 |
| dashboard (`@sqlorbit/http`, `@sqlorbit/nestjs`) | served | **not served** unless `dashboard: true` |

**Restricted capture** (`capture: "restricted"`) keeps timings, counts, statement types, failure categories, route
templates and the N+1 and repeated-query findings of sampled requests, but retains **no SQL text** (rows show a fixed
label), **no deterministic fingerprints** (fingerprints are keyed with a random per-process key, so they are stable only
within the process and cannot be computed from a guessed statement without the key; they still identify statements
within the process, see SECURITY.md), **no request paths** (only the route template the
framework reports) and, for failed queries, only the error category. It can also be chosen without the profile.

Without a dashboard, read the diagnostics programmatically: `sqlOrbit.snapshot()` (the same data the dashboard shows),
`sqlOrbit.resources()` (retained bytes, entries in flight, collection state, counters) and `coverage` in both, which says
whether the data is a complete record or why not (`sampling`, `events-evicted`, `suspended`, `analysis-partial`, …).
Sampled data is a sample: counts are not totals of the application's activity, and N+1 findings describe the sampled
requests only.

Standalone TypeORM (no web framework, no dashboard):

```ts
import { createSQLOrbit } from '@sqlorbit/core';
import { instrumentDataSource } from '@sqlorbit/typeorm';

const sqlOrbit = createSQLOrbit({
  profile: 'production',
  enabled: process.env.SQLORBIT_ENABLED === '1',
  allowInProduction: process.env.SQLORBIT_ALLOW_PRODUCTION === '1',
});
instrumentDataSource(dataSource, sqlOrbit);

// e.g. from a protected admin endpoint or a periodic log line of your own:
const { coverage, counters, collection } = sqlOrbit.resources();
const { summary, warnings } = sqlOrbit.snapshot();
```

NestJS with TypeORM (request scopes, no dashboard, no token needed):

```ts
import { Module } from '@nestjs/common';
import { createSQLOrbit } from '@sqlorbit/core';
import { SQLOrbitModule } from '@sqlorbit/nestjs';

export const sqlOrbit = createSQLOrbit({ profile: 'production', enabled: true, allowInProduction: true });

@Module({ imports: [SQLOrbitModule.forRoot({ sqlOrbit })] }) // dashboard off: the profile's default
export class AppModule {}
// TypeORM: subscribers: [createSQLOrbitSubscriber(sqlOrbit)] or instrumentDataSource(dataSource, sqlOrbit)
```

Express, Fastify or plain `node:http` (`@sqlorbit/http`):

```js
const { createSQLOrbitHttp } = require('@sqlorbit/http');

const so = createSQLOrbitHttp(sqlOrbit, { dashboard: false }); // explicit; also the production profile's default
app.use(so.middleware()); // request scopes only: nothing is served, no path is reserved
```

`dashboard: false` works in development too: request tracking without a dashboard, authentication or any of its
state. To serve the dashboard under the production profile, set `dashboard: true` explicitly; it then requires
authentication, answers local connections only unless `allowRemote: true`, checks hosts, CSRF and origins and limits
logins exactly as in development, and shows the same restricted data as `snapshot()` (SECURITY.md).

## Security and privacy

The defaults:

- **Off** outside `development` and `test` (see above).
- **Authentication is required** whenever the dashboard is served: a random token of at least 24 characters (`auth.token`), your own
  check (`auth.authorize`, NestJS guards), or both. With `dashboard: false` (the production profile's default) no
  dashboard exists to authenticate to. Sessions, CSRF and origin checks and a login
  limiter protect the dashboard.
- **Local connections only** unless you set `allowRemote: true`, and only for the host names in
  `allowedHosts` (DNS rebinding protection).
- **No parameter values, no failed statements' SQL, no database error messages** are stored; SQL is
  normalized. Data stays in the process's memory and is gone when it restarts.
- **MariaDB and MySQL: limited assurance.** These protections apply on every connection, but whether they hold is assessed only
  for `utf8mb4` connections to four server versions, with mysql2 3.27.0. Anywhere else it is not established: use
  `capture: "restricted"`, which keeps no SQL text
  ([details](SECURITY.md#sql-confidentiality-protections-and-assurance)).
- **No SaaS and no telemetry.**

The full model, the residual risks and the dependency advisories are in [SECURITY.md](SECURITY.md).

### Network access (local only by default)

Every dashboard integration serves **local connections only** unless you set `allowRemote: true`:
the middleware in Express, Fastify or plain Node.js, the NestJS module, and `so.listen()`.

- **What counts as local.** The connection's own peer address must be loopback (`127.0.0.0/8`,
  `::1`, `::ffff:127.0.0.1`), and the request must carry no proxy forwarding header
  (`Forwarded`, `X-Forwarded-*`, `X-Real-IP`, `Via`). Any other request gets 403
  `remote_access_disabled`; no header can make a request local.
- **Not the same as binding your app to loopback.** A mounted dashboard inherits your
  application's listener: `app.listen(port)` still binds every interface, and only the dashboard
  refuses. Use `app.listen(port, '127.0.0.1')` or a firewall to keep network clients off the port.
- **Needs `allowRemote: true`:** an app in Docker (the host's connection to a published port
  arrives from the container network); an app behind a reverse proxy, tunnel or port forwarding; an
  app on a Unix socket. The Host check, authentication, sessions, CSRF and origin checks and the
  limiters all still apply. Restrict who can reach the dashboard: an SSH tunnel needs no opt-in at
  all; otherwise use a VPN, an authenticated reverse proxy, or a port published on `127.0.0.1` only.

```js
const { createSQLOrbitHttp } = require('@sqlorbit/http');

// In a container, published with: docker run -p 127.0.0.1:3000:3000 …
createSQLOrbitHttp(sqlOrbit, { auth: { token: process.env.SQLORBIT_TOKEN }, allowRemote: true });
```

Details: [SECURITY.md, "Network exposure and remote access"](SECURITY.md#network-exposure-and-remote-access).

### Allowed hosts (DNS rebinding)

The dashboard answers only to the host names in `allowedHosts`, read from the `Host` header; by
default `localhost`, `127.0.0.1` and `[::1]`, on any port. With DNS rebinding, any web page you
visit could otherwise make your browser send requests to a server only your machine can reach and
read the answers; a loopback binding or an address-based check cannot tell those requests apart
from yours, the `Host` header can.

- Names are compared case-insensitively but otherwise exactly (no wildcards or subdomains); an
  entry with a port allows only that port. `allowedHosts` replaces the default, so include
  `localhost` if you also open the dashboard locally.
- Another host gets 403 `host_not_allowed`; a missing, repeated or malformed `Host` gets 400
  `invalid_host`. `X-Forwarded-Host` is never read. This is not authentication: the token or
  `authorize` still decides who gets in.
- **Behind a reverse proxy,** forward the browser's `Host` (nginx: `proxy_set_header Host $host;`)
  and list the public name, or let the proxy validate `Host` and list the name it sends upstream.
  Listing the proxy's upstream name while the proxy forwards any `Host` leaves the check to nobody.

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

Details: [SECURITY.md, "Host header and DNS rebinding"](SECURITY.md#host-header-and-dns-rebinding).

## Performance and limitations

- **Overhead:** SQLOrbit adds CPU per recorded query and memory bounded by `maxEvents` and
  `maxRequests`. Measurements per adapter, for HTTP throughput, memory and an open dashboard are in
  [PERFORMANCE.md](PERFORMANCE.md).
- **Limitations:** what each integration does not capture, the limits of the heuristics and the
  operational limits are in [LIMITATIONS.md](LIMITATIONS.md). In short: one process's view only,
  data in memory only, normalized SQL only, and N+1 detection is a heuristic.

## Examples

Each example is a complete application with endpoints that produce what the dashboard should show
(one query per request, a possible N+1, a repeated identical query, a slow query, a transaction):

| Example | Stack |
|---|---|
| [plain-node-knex](examples/plain-node-knex) | `node:http`, Knex, PostgreSQL |
| [plain-node-sequelize](examples/plain-node-sequelize) | `node:http`, Sequelize 6, PostgreSQL |
| [plain-node-mikro-orm](examples/plain-node-mikro-orm) | `node:http`, MikroORM 7, PostgreSQL (ES modules) |
| [plain-node-prisma](examples/plain-node-prisma) | `node:http`, Prisma 7 with `@prisma/adapter-pg`, PostgreSQL |
| [plain-node-drizzle](examples/plain-node-drizzle) | `node:http`, Drizzle ORM with node-postgres |
| [plain-node-kysely](examples/plain-node-kysely) | `node:http`, Kysely with `PostgresDialect` |
| [nestjs-typeorm-mariadb](examples/nestjs-typeorm-mariadb) | NestJS 11, TypeORM, MariaDB 11.4 |

The plain Node.js examples install the published packages: copy the folder, run `npm install`, set
the `PG*` variables, `SQLORBIT_TOKEN` and `NODE_ENV=development`, and start `node app.js` (each
README has the commands).

The NestJS example is a disposable NestJS + TypeORM + MariaDB app with routes that produce normal,
slow, N+1, repeated, failing, concurrent and sensitive-value queries. It is built from the
repository; see [examples/nestjs-typeorm-mariadb/README.md](examples/nestjs-typeorm-mariadb/README.md).

```bash
cd examples/nestjs-typeorm-mariadb && cp .env.example .env   # fill in DB_PASSWORD and SQLORBIT_TOKEN
docker compose up -d --wait mariadb
cd ../.. && npm ci && npm run build && npm run build:example
node --env-file=examples/nestjs-typeorm-mariadb/.env examples/nestjs-typeorm-mariadb/dist/main.js
```

## Troubleshooting

**`/__sqlorbit/` answers 404.** SQLOrbit is off: `NODE_ENV` is not exactly `development` or `test`.
`node app.js`, `node --test` and Playwright don't set it, and with the default settings the
middleware logs nothing in that case. Start with `NODE_ENV=development` (PowerShell:
`$env:NODE_ENV = 'development'`), and check `sqlOrbit.enabled`. When SQLOrbit is on, it logs at
startup that it is enabled. With `enabled: true` outside development and test it stays off and logs
why (see [Enabling outside development and test](#enabling-outside-development-and-test)).

**NestJS: 404 with a global prefix.** The dashboard path is relative to the global prefix: with
`app.setGlobalPrefix('api')` it is `/api/__sqlorbit/`, although the startup log says `/__sqlorbit/`.

**Startup fails with `SQLOrbitConfigError` about `auth`.** The dashboard needs `auth.token` (a random
string of 24 to 1024 characters), `auth.authorize`, or both. Generate a token with
`node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"` and pass it from
the environment, under `auth`.

**The dashboard shows no queries.**
- Attach the integration to the pool, client or ORM instance your routes actually use, and pass the
  same `sqlOrbit` instance to the integration and the dashboard.
- Check the argument order: `instrumentPg(pool, sqlOrbit)`, `instrumentKnex(db, sqlOrbit)`,
  `instrumentDrizzle(db, sqlOrbit)`, but `instrumentMysql2(sqlOrbit, …)`, `instrumentPrisma(sqlOrbit)`,
  `instrumentKysely(sqlOrbit)` and `instrumentMikroOrm(sqlOrbit, …)`. Swapped arguments can record
  nothing without an error.
- MikroORM: pass `so.loggerFactory` to `MikroORM.init()`. Prisma: use the client returned by
  `$extends(so.extension)` with `so.adapter(…)`. Kysely: pass `so.dialect(…)` to `new Kysely()`.
- Clients checked out of a `pg` pool before `instrumentPg()` are recorded from their next checkout.

**Queries appear without an endpoint.** Mount the middleware before your routes. Queries outside a
request (startup, jobs, schema synchronization) are recorded without one; with Prisma 6's default
engine all statements are.

**403 `remote_access_disabled`.** The request did not come from a local connection, or carried a
proxy header: an app in Docker, behind a proxy, a tunnel or a development proxy. See
[Network access](#network-access-local-only-by-default).

**403 `host_not_allowed` or 400 `invalid_host`.** The `Host` header is not in `allowedHosts`. See
[Allowed hosts](#allowed-hosts-dns-rebinding).

**The login page says the token is invalid.** Use the value of the token your application was
started with (for example `SQLORBIT_TOKEN`). After `auth.maxFailedLogins` failed logins (default 10)
from one address, further attempts from it are refused until its 15-minute window ends. The session cookie is per host name: signing in on
`127.0.0.1` does not sign you in on `localhost`.

**npm reports a peer dependency mismatch.** Your library version is outside the supported range;
see [Requirements and tested versions](#requirements-and-tested-versions).

## Building from source

To test changes, build the packages and install them as tarballs:

```bash
git clone https://github.com/ArsenDev96/sqlorbit-source.git && cd sqlorbit-source
npm ci
npm run build
# create installable tarballs
for p in core dashboard http pg mysql2 knex sequelize mikro-orm prisma drizzle kysely typeorm nestjs; do (cd packages/$p && npm pack --pack-destination ../../dist-tarballs); done
```

In your application, install the tarballs you need, e.g. for plain Node.js with `pg`:

```bash
npm install /path/to/sqlorbit/dist-tarballs/sqlorbit-core-0.1.0-alpha.2.tgz \
            /path/to/sqlorbit/dist-tarballs/sqlorbit-dashboard-0.1.0-alpha.2.tgz \
            /path/to/sqlorbit/dist-tarballs/sqlorbit-http-0.1.0-alpha.2.tgz \
            /path/to/sqlorbit/dist-tarballs/sqlorbit-pg-0.1.0-alpha.2.tgz pg
```

Install `@sqlorbit/dashboard` and the other `@sqlorbit/*` dependencies as tarballs too: npm
resolves a tarball's own `@sqlorbit/*` dependencies from the registry, which would mix your build
with the published packages.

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
npm run test:compat:drivers  # each adapter's suite at the floors of its peer ranges (and Kysely 0.29.7), plus the NestJS module's tests on NestJS 10.4.17 and 11.0.0 with a type-check
npm run bench             # overhead measurements (TypeORM round trip, micro-benchmarks)
npm run bench:adapters    # per-adapter latency, throughput and CPU, SQLOrbit disabled vs enabled
npm run bench:http        # HTTP requests/s with and without SQLOrbit
npm run bench:memory      # memory retention with bounded storage
npm run bench:micro       # normalization, record(), hand-off and dashboard analysis costs
npm run bench:dashboard   # cost of an open dashboard for the host process (no database)
npm run audit:gate        # dependency security gate (npm audit with one assessed exception)
```

Versions tested: [LIMITATIONS.md](LIMITATIONS.md), "Versions verified". Measured overhead: [PERFORMANCE.md](PERFORMANCE.md).

## Contributing and reporting vulnerabilities

- **Questions, bug reports and feature requests:** open an issue on
  [GitHub](https://github.com/ArsenDev96/sqlorbit-source/issues). Include the `@sqlorbit/*` version,
  your Node.js version, the integration and the database.
- **Security vulnerabilities:** never in a public issue. Report them privately as described in
  [SECURITY.md, "Reporting a vulnerability"](SECURITY.md#reporting-a-vulnerability).

## Documentation

- [ARCHITECTURE.md](ARCHITECTURE.md): packages, extension points, query-event lifecycle, why TypeORM subscriber hooks
- [SECURITY.md](SECURITY.md): defaults, access control, redaction, residual risks
- [PERFORMANCE.md](PERFORMANCE.md): measured overhead per adapter, throughput, memory, methodology
- [LIMITATIONS.md](LIMITATIONS.md): what is not captured or detected
- [PACKAGING.md](PACKAGING.md): what each npm package contains, the source-map policy and how the tarballs are verified
- Each package's README in [packages/](packages): install, example, supported versions and what it records

**Internal records.** Test results, the release criteria and procedure, draft release notes, the roadmap and the security
review records are not published. Where a document or a comment names one (for example the release criteria,
the testing guide, the EBSA-001 policy or a record in the internal documentation directory), readers of the published
source cannot consult it; the release scripts name several of them by file name, because they check them.

**Name:** SQLOrbit was developed internally as QueryLens until 2026-10-31 and renamed before its
first release, because the QueryLens name and npm scope were already in use. Audit and test records
written before the rename keep the old name.

**Changes made before the first publication** (network access SA-02, allowed hosts SEC4-09, production
guard SEC4-08, upgrading from the NestJS-only alpha) matter only for builds from source made before
0.1.0-alpha.1. They are listed in the
[README of 0.1.0-alpha.1](https://github.com/ArsenDev96/sqlorbit-source/blob/v0.1.0-alpha.1/README.md#compatibility-network-access-sa-02).

## License

MIT, see [LICENSE](LICENSE) (copied into each package). The shipped packages bundle no third-party
code or assets; their peer dependencies are MIT (NestJS, TypeORM) or Apache-2.0 (rxjs,
reflect-metadata).
