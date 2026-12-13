# Example: plain Node.js + Kysely + PostgreSQL

A `node:http` server using Kysely (`PostgresDialect` with a `pg.Pool`), with SQLOrbit attached through
`@sqlorbit/kysely`: the dialect passed to `new Kysely()` is wrapped with `instrumentKysely(sqlOrbit).dialect(…)`,
and every statement Kysely sends through its connections is timed there. No web framework, no NestJS;
Kysely, its plugins and its `log` option are not changed. It has endpoints that produce what the
dashboard should show:

| Endpoint | What SQLOrbit shows |
|---|---|
| `GET /items/:id` | one query per request, attributed to the route |
| `GET /orders` | a possible N+1 (one query per line) |
| `GET /settings` | an identical query repeated within one request |
| `GET /slow` | a slow query (threshold 100 ms) |
| `GET /transfer` | a transaction: `BEGIN`, its statements and `COMMIT` |

This application installs the published `0.1.0-alpha.1` packages, so it runs outside this
repository: copy the folder, run `npm install` and start it against PostgreSQL. The
project's own test, `npm run test:standalone:kysely`, installs it from packed tarballs instead. In bash
(in PowerShell, set each variable with `$env:NAME = '…'` instead of `export`):

```sh
npm install
export PGHOST=127.0.0.1 PGPORT=5432 PGUSER=… PGPASSWORD=… PGDATABASE=…
export SQLORBIT_TOKEN=$(node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))")
NODE_ENV=development node app.js
```

The app prints `LISTENING <port>` (set `PORT` to choose the port). Open
`http://127.0.0.1:<port>/__sqlorbit/` and sign in with the token. With any other
`NODE_ENV`, SQLOrbit stays disabled and the dashboard URL is the application's own 404.
Ctrl+C shuts down cleanly: `sqlOrbit.close()` stops recording, then the server closes and
`db.destroy()` ends the pool (SQLOrbit never destroys Kysely or closes the pool).
