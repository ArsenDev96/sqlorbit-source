# Example: NestJS + TypeORM + MariaDB

A disposable app used by the integration and browser tests. Each route deliberately produces one
query pattern.

| Route | Pattern | What SQLOrbit should report |
|---|---|---|
| `GET /health` | no queries | nothing |
| `GET /users` | one SELECT | 1 query, no warning |
| `GET /users/:id` | parameterized lookup | grouped under `GET /users/:id` |
| `GET /posts/n-plus-one` | users, then posts per user (10×) | **possible N+1** with evidence |
| `GET /posts/joined` | same data via a join | 1 query, no warning |
| `GET /slow` | `SELECT SLEEP(0.3)` | slow query (≥ 200 ms) |
| `GET /repeated/few` | 3 lookups | no warning (below threshold) |
| `GET /repeated/paginated` | 6 pages, moving OFFSET | no N+1 |
| `POST /repeated/bulk-insert` | 10 inserts in a transaction | no warning |
| `GET /repeated/identical` | same SELECT, same params, 6× | repeated identical (info) |
| `GET /errors/missing-table` | missing table | error: missing-object |
| `POST /errors/duplicate` | duplicate e-mail | error: constraint; value redacted |
| `POST /auth/login` | credentials as parameters | values never shown |
| `GET /sensitive/inline` | secrets as inline literals | literals never shown |
| `GET /edge/markup-identifier` | HTML in an identifier | rendered as text |
| `GET /concurrency/:id` | 2 queries with a random pause | correct per-request attribution |

Startup seeding runs outside any request and shows up as "outside a request".

## Run it

```bash
cp .env.example .env
# edit .env: set DB_PASSWORD and SQLORBIT_TOKEN (commands to generate them are in the file)

docker compose up -d --wait mariadb          # MariaDB 11.4 on 127.0.0.1:3307 (tmpfs, disposable)

cd ../..                                     # repository root
npm ci
npm run build && npm run build:example
node --env-file=examples/nestjs-typeorm-mariadb/.env examples/nestjs-typeorm-mariadb/dist/main.js
```

Open <http://127.0.0.1:3000/__sqlorbit/>, sign in with `SQLORBIT_TOKEN`, then generate traffic:

```bash
for p in users users/1 users/2 posts/n-plus-one posts/joined slow repeated/few repeated/paginated repeated/identical errors/missing-table; do curl -s localhost:3000/$p >/dev/null; done
curl -s -X POST localhost:3000/errors/duplicate >/dev/null
curl -s -X POST -H 'content-type: application/json' -d '{"email":"bob@example.test","password":"secret"}' localhost:3000/auth/login
```

Everything in containers instead (builds the monorepo inside the image):

```bash
docker compose --profile app up --build
```

Clean up: `docker compose down -v`.
