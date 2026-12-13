# Example: plain Node.js + Prisma + PostgreSQL

A `node:http` server using Prisma 7 with the `@prisma/adapter-pg` driver adapter, with SQLOrbit
attached through `@sqlorbit/prisma`. No web framework, no NestJS. It has endpoints that produce what
the dashboard should show:

| Endpoint | What SQLOrbit shows |
|---|---|
| `GET /items/:id` | one SQL statement per request, attributed to the route |
| `GET /orders` | a possible N+1 (one statement per line) |
| `GET /settings` | an identical statement repeated within one request |
| `GET /slow` | a slow statement (threshold 100 ms) |
| `GET /transfer` | the `UPDATE`, `SELECT` and `COMMIT` of an interactive transaction (`BEGIN` runs inside the driver adapter and is not recorded) |

SQLOrbit is attached in two places, both public Prisma APIs:

```js
const so = instrumentPrisma(sqlOrbit);
const prisma = new PrismaClient({ adapter: so.adapter(new PrismaPg({ … })) }).$extends(so.extension);
```

`so.adapter()` wraps the driver adapter and records every SQL statement Prisma sends through it, with
its own duration (a statement, not a whole Prisma operation). `so.extension` lets SQLOrbit see which
requests started operations in each of Prisma's batching windows, so that statements Prisma batches
across concurrent requests are recorded without a request instead of under the wrong one. Use the
client returned by `$extends()` everywhere.

This application installs the published `0.1.0-alpha.1` packages, so it runs outside this
repository: copy the folder, run `npm install` and `npx prisma generate` and start it against PostgreSQL. The
project's own test, `npm run test:standalone:prisma`, installs it from packed tarballs instead. In bash
(in PowerShell, set each variable with `$env:NAME = '…'` instead of `export`):

```sh
npm install
npx prisma generate
export PGHOST=127.0.0.1 PGPORT=5432 PGUSER=… PGPASSWORD=… PGDATABASE=…
export SQLORBIT_TOKEN=$(node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))")
NODE_ENV=development node app.js
```

Pin Prisma explicitly: npm's `latest` tag for `prisma` currently points at a Prisma 8 release
candidate, which SQLOrbit does not support. Prisma 7 needs Node.js 22.12 or later.

The app prints `LISTENING <port>` (set `PORT` to choose the port). Open
`http://127.0.0.1:<port>/__sqlorbit/` and sign in with the token. With any other
`NODE_ENV`, SQLOrbit stays disabled, `so.adapter()` returns your adapter unchanged and the
dashboard URL is the application's own 404. Ctrl+C shuts down cleanly: `sqlOrbit.close()` stops
recording (it does not disconnect Prisma), then the server closes and `prisma.$disconnect()` ends
the pool.
