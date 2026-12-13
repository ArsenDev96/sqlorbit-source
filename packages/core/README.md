# @sqlorbit/core

The collector of [SQLOrbit](https://github.com/ArsenDev96/sqlorbit-source#readme): it normalizes and
records the SQL statements your database integration reports, keeps them in bounded memory, analyses
them (slow, repeated and failed queries, possible N+1 patterns, per-endpoint timings) and implements
the protected dashboard API. It has no runtime dependencies.

SQLOrbit is a development-first diagnostic tool for Node.js: it is on by default only when
`NODE_ENV` is `development` or `test`, and it is not an always-on production monitor.

> **Alpha.** `0.1.0-alpha.1` is the only published SQLOrbit release. The `alpha` and `latest` dist-tags both
> point to it today; that will change once later versions ship. APIs and defaults may change between
> alpha versions. The install commands below pin this version with `--save-exact`; use the same
> version for every `@sqlorbit/*` package.

## Install

You always install core together with one database integration, and usually with
[`@sqlorbit/http`](https://github.com/ArsenDev96/sqlorbit-source/tree/main/packages/http#readme) for the
dashboard:

```bash
npm install --save-exact @sqlorbit/core@0.1.0-alpha.1 @sqlorbit/http@0.1.0-alpha.1 @sqlorbit/pg@0.1.0-alpha.1
```

| Requirement | Version |
|---|---|
| Node.js | 22 or 24 (`^22.0.0 \|\| ^24.0.0`) |
| Peer dependencies | none |

Database integrations: `@sqlorbit/pg`, `@sqlorbit/mysql2`, `@sqlorbit/knex`, `@sqlorbit/sequelize`,
`@sqlorbit/mikro-orm`, `@sqlorbit/prisma`, `@sqlorbit/drizzle`, `@sqlorbit/kysely` and
`@sqlorbit/typeorm`. NestJS applications can use `@sqlorbit/nestjs`.

## Example

```js
const { createSQLOrbit } = require('@sqlorbit/core');

// One instance per process, shared by the database integration and the dashboard.
const sqlOrbit = createSQLOrbit({ slowQueryThresholdMs: 100 });
console.log(`SQLOrbit enabled: ${sqlOrbit.enabled}`); // true only when NODE_ENV is development or test

// Attach a database integration here, e.g. instrumentPg(pool, sqlOrbit) from @sqlorbit/pg,
// and serve the dashboard with @sqlorbit/http or @sqlorbit/nestjs.

sqlOrbit.close(); // removes every instrumentation and dashboard server; idempotent
```

`createSQLOrbit(options)` takes, among others: `enabled`, `allowInProduction`,
`slowQueryThresholdMs` (default 200), `maxEvents` / `maxRequests` (5000 / 2000), `sampleRate`,
`ignoreQueries` and the N+1 thresholds. The full table is in the
[main README](https://github.com/ArsenDev96/sqlorbit-source#options).

## Enabling

| `NODE_ENV` | Default | `enabled: true` | `enabled: true, allowInProduction: true` |
|---|---|---|---|
| exactly `development` or `test` | on | on | on |
| anything else, including unset | off | off, with a startup warning | on, with a startup warning |

Both switches must be booleans. When SQLOrbit is off, no integration installs anything and no
dashboard route exists. Test runners such as `node --test` do not set `NODE_ENV`; set it to `test`.

## Limitations

- Everything is kept in memory, per process: each process of a cluster has its own data and dashboard.
- SQL is normalized per dialect, and only for engines with verified rules (PostgreSQL, MariaDB and
  MySQL, SQLite). Literals become `?`. The policy recognizes DML by its statement head. For forms
  covered by the clause grammar, an unlisted clause or option withholds the statement. Withheld
  statements show a fixed label. Ambiguous input cuts the rest of the statement (`rest redacted`).
  An unsupported engine label withholds every statement.
- This is not a full SQL parser. The recognized forms are a fixed list that can be incomplete or
  wrong. Table, column and alias names stay visible in kept statements, and values your
  application writes into SQL as names or bare words are not recognized as values everywhere
  ([LIMITATIONS.md](https://github.com/ArsenDev96/sqlorbit-source/blob/main/LIMITATIONS.md),
  "Text in name positions").
- Durations are measured where each integration can observe them; see its README.
- [LIMITATIONS.md](https://github.com/ArsenDev96/sqlorbit-source/blob/main/LIMITATIONS.md) lists the rest.

## Security

- Literals are removed from SQL before it is stored; parameter values and driver error messages are
  never stored or served.
- The dashboard handler requires a random token (at least 24 characters) or your own `authorize`
  function, serves only local connections unless `allowRemote: true`, answers only to allowed host
  names (loopback by default), limits failed logins and uses
  `HttpOnly; SameSite=Strict` sessions with CSRF checks.
- `allowRemote: true` lets everyone who can reach the dashboard try to log in and spend the
  failed-login budget, which can lock out new logins for up to 15 minutes. Restrict who can reach
  it: an SSH tunnel (needs no `allowRemote`), a VPN, or an authenticated reverse proxy. See
  [SECURITY.md, "Network exposure and remote access"](https://github.com/ArsenDev96/sqlorbit-source/blob/main/SECURITY.md#network-exposure-and-remote-access).
- Raw SQL passes through process memory while a statement is recorded; heap dumps can contain it.
- Details: [SECURITY.md](https://github.com/ArsenDev96/sqlorbit-source/blob/main/SECURITY.md).

## Documentation

[SQLOrbit README](https://github.com/ArsenDev96/sqlorbit-source#readme) ·
[Architecture](https://github.com/ArsenDev96/sqlorbit-source/blob/main/ARCHITECTURE.md) ·
[Security](https://github.com/ArsenDev96/sqlorbit-source/blob/main/SECURITY.md) ·
[Limitations](https://github.com/ArsenDev96/sqlorbit-source/blob/main/LIMITATIONS.md) ·
[Performance](https://github.com/ArsenDev96/sqlorbit-source/blob/main/PERFORMANCE.md)

License: MIT.
