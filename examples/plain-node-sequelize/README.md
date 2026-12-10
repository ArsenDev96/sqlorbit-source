# Example: plain Node.js + Sequelize + PostgreSQL

A `node:http` server using Sequelize 6, with SQLOrbit attached through `@sqlorbit/sequelize`. No web
framework, no NestJS. It has endpoints that produce what the dashboard should show:

| Endpoint | What SQLOrbit shows |
|---|---|
| `GET /items/:id` | one query per request, attributed to the route |
| `GET /orders` | a possible N+1 (one query per line) |
| `GET /settings` | an identical query repeated within one request |
| `GET /slow` | a slow query (threshold 100 ms) |
| `GET /transfer` | queries inside a transaction |

The SQLOrbit packages are not published yet. This application is installed from packed
tarballs and run against PostgreSQL by `npm run test:standalone:sequelize`, which is the way to run it
today. Once published:

```sh
npm install
export PGHOST=127.0.0.1 PGPORT=5432 PGUSER=… PGPASSWORD=… PGDATABASE=…
export SQLORBIT_TOKEN=$(node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))")
NODE_ENV=development node app.js
```

Open `http://127.0.0.1:<port>/__sqlorbit/` and sign in with the token. With any other
`NODE_ENV`, SQLOrbit stays disabled and the dashboard URL is the application's own 404.
Ctrl+C shuts down cleanly: `sqlOrbit.close()` removes the Sequelize hook, then the server and
Sequelize close.
