# Performance

What SQLOrbit costs a running application, measured with real databases. Measured 2026-10-31
(SQLOrbit at a development commit of that day plus the benchmark code). These are measurements on
one machine; they indicate magnitudes and relative costs, not guarantees. Production readiness is
not claimed from them.

## Summary

- **Per query**, enabled SQLOrbit adds **about 25–60 µs of CPU** in the application process on
  PostgreSQL and MariaDB (median of paired rounds, concurrency 8), and **10–15 µs** on SQLite, where
  the driver itself is much cheaper. Sequential latency rises by **35–95 µs at the median** (6–17 % of
  a 0.55–0.7 ms local round trip). This includes a request scope per query (the most expensive case),
  normalization, the keyed parameter hash, and storage, with default options.
- **Throughput.** The benchmarks deliberately saturate one Node.js process against local databases,
  so added CPU translates directly into fewer operations per second: **16–31 % fewer** queries/s at
  concurrency 8–32, **27 % fewer** HTTP requests/s (3 statements per request), and 38–42 % fewer on
  SQLite (where a query costs only 16–21 µs without SQLOrbit). An application that spends more of its
  own CPU per request, or waits on a remote database, loses proportionally less. A rule of thumb:
  SQLOrbit costs about **2.5–6 % of one core per 1 000 recorded queries/s**.
- **Disabled SQLOrbit costs nothing measurable**: `record()` 0.01 µs, and the adapters install
  nothing.
- **Memory is bounded by entry counts and an accounted byte budget**: with default limits and statements of up to 1 KB the heap grows
  by **4–9 MB** until the store is full (5 000 events) and then stays flat, also with a distinct SQL shape
  per statement (30 000 statements). Long statements cost more: 5 000 distinct 49 000-character statements
  grow it by 22.5 MB (233 MB up to 0.1.0-alpha.1, PRD-01; see "Memory"). Since M2 `maxRetainedBytes`
  (default 32 MiB) bounds the store's *accounted* bytes, an estimate, not the heap or the process's memory;
  at the other defaults it is never reached.
- **Overlapping adapters** (a builder and a driver adapter on the same connections, the hand-off
  path) cost about the same as either alone; the hand-off itself is **below 1 µs** per statement.
- **Dashboard**: an uncached snapshot of a full store takes 5–18 ms on the host's event loop
  (25 ms with 4 000 distinct shapes changing under load). Since SEC4-07 a snapshot is built at most
  once per second per dashboard handler and reused for every authenticated client, and each
  principal may call the diagnostic API 20 times at once, then 2 per second. Three dashboards
  polling every second no longer raise application p99 (7.1 ms, 24 ms before); eight clients polling
  without pause cost about as much as eight clients flooding any endpoint (−38 %, −98 % before). A
  build still runs on the event loop once per second while a dashboard is open (P1, reduced, not
  removed). See "Dashboard polling". On GitHub's shared Linux runners builds take 1.5–2× as long
  (see "Linux: dashboard load on CI runners").
- **Linux (gate G6).** In a Linux VM on the same desktop, with Node 22 and 24, SQLOrbit's added CPU per
  statement is the same (**about 25–60 µs**, 9–14 µs on SQLite), but a saturated process loses **28–55 %**
  of its queries/s and **42–46 %** of its HTTP requests/s, because the Linux baseline spends far less
  per query (pg: 28–31 µs of CPU and an 84–88 µs round trip, against 70 µs and 573 µs on Windows). The
  heap stays bounded; **resident memory plateaus 28–86 MB (Node 22) and up to about 190 MB (Node 24)
  above a disabled process**, mostly V8 and allocator reserve. A dashboard build pauses the event loop
  for 16–23 ms. See "Linux VM measurements"; this is not a native Linux host.
- **Release statement.** The release criteria, section 5, state what v0.1.0 users can expect, with the
  environment of each figure, and the Linux measurement still required before publication.
- **No regression and no defect was found that required a code change** (see "Investigated").

## Environment

| | |
|---|---|
| CPU | Intel Core i5-12400 (6 cores, 12 threads), Windows "High performance" power plan |
| Memory | 15.7 GB |
| OS | Windows 11 Pro 10.0.26300 |
| Node.js | 22.22.3 (x64) |
| Databases | PostgreSQL 17.11 and MariaDB 11.4.13 in Docker 20.10.22 (WSL2, 12 CPUs, 8 GB), on the same machine, over loopback; SQLite through better-sqlite3 12.11.1 on a local file |
| Libraries | pg 8.23.1, mysql2 3.24.6, knex 3.3.0, sequelize 6.37.8, kysely 0.29.6, Prisma 7.10.1 (`@prisma/adapter-pg`), MikroORM 7.2.5, drizzle-orm 0.45.4, TypeORM 1.1.2 |

The database containers share the CPU with the application, and Docker networking on Windows adds
occasional multi-millisecond stalls; tail latencies (p99) are therefore noisier than medians. Linux
and Node 24 were measured later in a Linux VM on the same desktop: see "Linux VM measurements".

## Methodology

Commands (each builds first; the database ones start disposable containers, or use the
`SO_TEST_*` settings of existing ones):

| Command | What |
|---|---|
| `npm run bench:adapters` | per-adapter latency, throughput and CPU (`tests/perf/adapters.ts`) |
| `npm run bench:http` | HTTP requests/s through `@sqlorbit/http` (`tests/perf/http-load.ts`) |
| `npm run bench:memory` | heap retention (`tests/perf/memory.ts`) |
| `npm run bench:micro` | normalization, `record()`, hand-off, dashboard analysis (`tests/perf/micro.ts`) |
| `npm run bench:dashboard` | host latency while dashboards poll (`tests/perf/dashboard-load.ts`, existing) |
| `npm run bench` | TypeORM round trip and micro-benchmarks (`tests/perf/overhead.ts`, existing) |

**Adapters.** Each adapter runs in its own process. Modes: *disabled* (the application's setup with
a disabled SQLOrbit: adapters attached, nothing installed), *enabled* (that adapter), and for
builders that can share a driver adapter, *enabled + driver* (both on the same connections: the
hand-off path). Per round, each mode is set up from scratch, warmed up (120 operations), measured and
torn down; modes are interleaved and their order rotates each round, so drift affects all modes alike.
Overheads are **paired per round** (enabled minus disabled in the same round) and reported as the
median and range of the 5 paired differences. Every operation is one SQL statement through the
library's raw-SQL API, so all adapters run the same statement: *small* (one row by primary key) and
*large* (about 2 KB of SQL, 51 parameters, 50 rows). In enabled modes every operation runs in its own
request scope. Per mode and round: 300 small and 100 large sequential operations (latency), then a
closed loop for 1 s at concurrency 1, 8 and 32 (pool size 10), with the process CPU time
(`process.cpuUsage()`, user + system) per operation. CPU time excludes the database's own work, so it
separates instrumentation from database latency. Default SQLOrbit options throughout; nothing is
sampled out or switched off. The enabled modes captured exactly the operations executed (MikroORM: 5
fewer, its connection setup statements; Knex on mysql2 with `@sqlorbit/mysql2`: 5 more, Knex's own
statements on new connections, which the driver adapter correctly records).

**HTTP.** A `node:http` server with `@sqlorbit/http` request scopes and an instrumented pg pool
(10 connections); each request runs three statements. Load comes from a separate process (keep-alive,
closed loop) so the server's CPU per request excludes the load generator. 5 rounds × 3 s per mode and
concurrency (16, 64), modes alternating.

**Memory.** Each scenario in its own process with `--expose-gc`; 30 000 statements through an
instrumented pg pool (concurrency 8, one request scope each); heap after two full GCs at checkpoints.

**Micro.** No database; each measurement repeated 7 times after a warm-up; median and range.

## Per-adapter overhead

Paired per round (5 rounds); CPU per query at concurrency 8; sequential median latency difference;
throughput change at concurrency 8 and 32.

| Adapter (DB) | Mode | Δ CPU µs/query: median (range) | Δ p50 µs: median (range) | ops/s, c=8 | ops/s, c=32 |
|---|---|---|---|---|---|
| pg (PostgreSQL) | pg | +58 (+40 to +81) | +96 (−43 to +149) | −17 % | −27 % |
| mysql2 (MariaDB) | mysql2 | +27 (+25 to +38) | +54 (+47 to +63) | −18 % | −31 % |
| Knex (PostgreSQL) | knex | +28 (+22 to +31) | +34 (+21 to +102) | −22 % | −22 % |
| Knex (PostgreSQL) | knex + pg | +33 (+27 to +49) | +68 (+3 to +95) | −21 % | −22 % |
| Knex (MariaDB) | knex | +30 (+12 to +45) | +67 (+35 to +78) | −19 % | −22 % |
| Knex (MariaDB) | knex + mysql2 | +35 (+23 to +44) | +53 (+5 to +73) | −24 % | −25 % |
| Sequelize (PostgreSQL) | sequelize | +35 (+31 to +53) | +57 (+25 to +83) | −22 % | −21 % |
| Sequelize (PostgreSQL) | sequelize + pg | +40 (+26 to +48) | +38 (−19 to +129) | −20 % | −23 % |
| Kysely (PostgreSQL) | kysely | +33 (+24 to +57) | +67 (+15 to +84) | −19 % | −28 % |
| Kysely (PostgreSQL) | kysely + pg | +41 (+29 to +56) | +47 (+19 to +102) | −19 % | −28 % |
| Prisma (PostgreSQL) | prisma | +33 (−3 to +65) | +89 (+28 to +139) | −19 % | −16 % |
| Prisma (PostgreSQL) | prisma + pg | +52 (−22 to +101) | +66 (+30 to +110) | −20 % | −19 % |
| MikroORM (PostgreSQL) | mikro-orm | +26 (−4 to +39) | +42 (+19 to +62) | −19 % | −19 % |
| Drizzle (PostgreSQL) | drizzle | +51 (+29 to +61) | +77 (+33 to +94) | −23 % | −30 % |
| TypeORM (PostgreSQL) | typeorm | +42 (+28 to +53) | +61 (+21 to +103) | −16 % | −23 % |
| Drizzle (SQLite) | drizzle | +10 (+9 to +10) | +12 (+9 to +17) | −38 % | −38 % |
| Kysely (SQLite) | kysely | +15 (+14 to +17) | +14 (+12 to +23) | −42 % | −40 % |

**Reproducibility.** A second, independent run of four benchmarks (5 more rounds each):

| Adapter (DB) | Mode | Δ CPU µs/query, run 1 → run 2 | Δ p50 µs, run 1 → run 2 | ops/s c=8, run 1 → run 2 |
|---|---|---|---|---|
| pg (PostgreSQL) | pg | +58 → +59 | +96 → +80 | −17 % → −18 % |
| Prisma (PostgreSQL) | prisma | +33 → +39 | +89 → +43 | −19 % → −16 % |
| Prisma (PostgreSQL) | prisma + pg | +52 → +57 | +66 → +38 | −20 % → −21 % |
| Knex (PostgreSQL) | knex | +28 → +37 | +34 → +56 | −22 % → −19 % |
| Knex (PostgreSQL) | knex + pg | +33 → +38 | +68 → +64 | −21 % → −24 % |
| Kysely (SQLite) | kysely | +15 → +17 | +14 → +15 | −42 % → −44 % |

CPU per query and throughput reproduce within about 10 µs and 5 percentage points; latency
differences on the networked databases vary more (Docker networking), so CPU per query is the more
reliable overhead measure. Differences between adapters below about 15 µs are within this noise.

### Latency and throughput

Sequential latency in µs, pooled over 5 rounds (1 500 small and 500 large operations per mode).
p99 values rest on 15 (small) and 5 (large) observations per round and include Docker stalls. In pg's
enabled mode, one round (the first mode of the process, still warming up) had p99 3 089 µs; the other
four rounds 685–1 130 µs, like disabled (671–870).

| Adapter | Mode | small p50 | p95 | p99 | large p50 | p95 | p99 |
|---|---|---|---|---|---|---|---|
| pg | disabled | 573 | 687 | 796 | 1 477 | 1 839 | 2 075 |
| pg | pg | 652 | 844 | 1 505 | 1 675 | 2 419 | 2 971 |
| mysql2 | disabled | 547 | 680 | 795 | 1 070 | 1 553 | 2 032 |
| mysql2 | mysql2 | 605 | 687 | 776 | 1 148 | 1 705 | 2 065 |
| Knex (pg) | disabled | 592 | 726 | 812 | 1 411 | 1 957 | 2 345 |
| Knex (pg) | knex | 638 | 797 | 989 | 1 539 | 1 953 | 2 232 |
| Knex (pg) | knex + pg | 649 | 823 | 973 | 1 559 | 1 847 | 2 111 |
| Knex (mysql2) | disabled | 553 | 643 | 725 | 1 077 | 1 424 | 1 661 |
| Knex (mysql2) | knex | 610 | 793 | 998 | 1 101 | 1 395 | 1 587 |
| Knex (mysql2) | knex + mysql2 | 606 | 677 | 764 | 1 100 | 1 388 | 1 553 |
| Sequelize | disabled | 597 | 755 | 921 | 1 618 | 2 154 | 2 387 |
| Sequelize | sequelize | 666 | 805 | 970 | 1 693 | 2 048 | 2 311 |
| Sequelize | sequelize + pg | 642 | 799 | 924 | 1 666 | 2 066 | 2 526 |
| Kysely | disabled | 580 | 677 | 810 | 1 449 | 1 846 | 2 723 |
| Kysely | kysely | 624 | 759 | 980 | 1 631 | 2 216 | 2 786 |
| Kysely | kysely + pg | 630 | 756 | 962 | 1 589 | 2 012 | 2 582 |
| Prisma | disabled | 705 | 871 | 1 151 | 1 726 | 2 272 | 2 728 |
| Prisma | prisma | 780 | 1 056 | 1 330 | 1 892 | 2 321 | 2 844 |
| Prisma | prisma + pg | 767 | 891 | 1 141 | 1 844 | 2 448 | 2 977 |
| MikroORM | disabled | 592 | 756 | 935 | 1 473 | 1 970 | 2 970 |
| MikroORM | mikro-orm | 636 | 797 | 897 | 1 569 | 2 257 | 2 648 |
| Drizzle (pg) | disabled | 573 | 741 | 899 | 1 566 | 1 962 | 2 197 |
| Drizzle (pg) | drizzle | 648 | 820 | 935 | 1 718 | 2 244 | 2 610 |
| TypeORM | disabled | 559 | 690 | 830 | 1 500 | 1 979 | 3 266 |
| TypeORM | typeorm | 631 | 802 | 980 | 1 577 | 2 059 | 2 942 |
| Drizzle (SQLite) | disabled | 16 | 25 | 39 | 363 | 589 | 1 140 |
| Drizzle (SQLite) | drizzle | 28 | 44 | 65 | 429 | 651 | 1 282 |
| Kysely (SQLite) | disabled | 19 | 24 | 36 | 290 | 354 | 1 048 |
| Kysely (SQLite) | kysely | 35 | 52 | 95 | 372 | 494 | 1 237 |

Throughput (operations/s, median of 5 rounds) and CPU per operation (µs, median and range of rounds):

| Adapter | Mode | c=1 ops/s | CPU | c=8 ops/s | CPU | c=32 ops/s | CPU |
|---|---|---|---|---|---|---|---|
| pg | disabled | 1 755 | 91 (78–129) | 10 251 | 70 (66–76) | 12 070 | 78 (65–80) |
| pg | pg | 1 513 | 159 (148–249) | 8 470 | 124 (116–149) | 8 758 | 116 (113–124) |
| mysql2 | disabled | 1 843 | 83 (59–152) | 10 419 | 90 (87–113) | 12 131 | 81 (76–85) |
| mysql2 | mysql2 | 1 647 | 168 (133–247) | 8 491 | 117 (115–151) | 8 425 | 122 (116–139) |
| Knex (pg) | disabled | 1 695 | 129 (117–229) | 9 251 | 108 (101–125) | 9 383 | 104 (83–112) |
| Knex (pg) | knex | 1 574 | 198 (169–296) | 7 260 | 135 (131–153) | 7 315 | 138 (128–147) |
| Knex (pg) | knex + pg | 1 564 | 184 (98–239) | 7 320 | 147 (136–152) | 7 293 | 137 (135–150) |
| Knex (mysql2) | disabled | 1 832 | 128 (85–178) | 10 063 | 100 (91–124) | 10 652 | 91 (73–98) |
| Knex (mysql2) | knex | 1 654 | 188 (128–223) | 8 104 | 134 (123–137) | 8 351 | 122 (117–128) |
| Knex (mysql2) | knex + mysql2 | 1 619 | 194 (179–279) | 7 642 | 130 (127–147) | 7 940 | 132 (129–136) |
| Sequelize | disabled | 1 709 | 167 (135–256) | 8 036 | 127 (119–133) | 8 219 | 118 (106–129) |
| Sequelize | sequelize | 1 578 | 198 (166–259) | 6 231 | 163 (153–186) | 6 523 | 146 (140–170) |
| Sequelize | sequelize + pg | 1 548 | 212 (157–228) | 6 396 | 166 (154–173) | 6 311 | 156 (150–168) |
| Kysely | disabled | 1 711 | 149 (87–222) | 9 815 | 96 (89–131) | 10 769 | 95 (70–131) |
| Kysely | kysely | 1 564 | 184 (135–190) | 7 918 | 146 (121–155) | 7 761 | 136 (123–154) |
| Kysely | kysely + pg | 1 589 | 150 (115–181) | 7 917 | 135 (123–174) | 7 773 | 140 (117–166) |
| Prisma | disabled | 1 414 | 224 (192–273) | 5 742 | 205 (166–238) | 5 505 | 184 (146–209) |
| Prisma | prisma | 1 298 | 339 (239–375) | 4 649 | 237 (206–246) | 4 634 | 219 (178–269) |
| Prisma | prisma + pg | 1 286 | 327 (154–353) | 4 611 | 255 (216–318) | 4 457 | 251 (202–290) |
| MikroORM | disabled | 1 712 | 128 (53–247) | 9 246 | 107 (98–143) | 9 342 | 103 (99–115) |
| MikroORM | mikro-orm | 1 579 | 216 (139–356) | 7 507 | 136 (133–139) | 7 561 | 137 (124–144) |
| Drizzle (pg) | disabled | 1 757 | 99 (89–171) | 9 968 | 97 (92–115) | 11 126 | 88 (85–91) |
| Drizzle (pg) | drizzle | 1 528 | 167 (109–260) | 7 680 | 143 (130–169) | 7 737 | 133 (131–135) |
| TypeORM | disabled | 1 797 | 109 (69–124) | 10 176 | 92 (80–103) | 11 553 | 81 (79–88) |
| TypeORM | typeorm | 1 627 | 188 (105–264) | 8 538 | 131 (126–145) | 8 951 | 114 (110–118) |
| Drizzle (SQLite) | disabled | 61 218 | 16 (16–17) | 61 721 | 16 (16–17) | 61 453 | 16 (16–17) |
| Drizzle (SQLite) | drizzle | 37 444 | 27 (27–29) | 38 396 | 26 (26–27) | 37 912 | 28 (27–29) |
| Kysely (SQLite) | disabled | 49 685 | 20 (18–22) | 47 306 | 21 (17–24) | 38 850 | 26 (19–32) |
| Kysely (SQLite) | kysely | 29 050 | 34 (33–39) | 27 625 | 36 (32–41) | 23 378 | 45 (39–49) |

CPU per operation at concurrency 1 includes idle-loop overhead and varies most; concurrency 8 is
used for the overhead table.

## Concurrency

- CPU per query, with and without SQLOrbit, is stable from concurrency 8 to 32; the added cost does
  not grow with concurrency (no contention in SQLOrbit: it holds no locks and adds no I/O).
- The relative throughput loss is larger at higher concurrency only because the process is closer to
  CPU saturation there.
- Pool waits are excluded from recorded durations by design (LIMITATIONS.md); the request scopes and
  the pool-checkout context binding keep attribution correct while queries queue (phase 2 tests).

## HTTP throughput

`node:http` + `@sqlorbit/http` + `@sqlorbit/pg`, 3 statements per request, 5 rounds × 3 s:

| Concurrency | Mode | requests/s (median; range) | Δ | p50 ms | p95 ms | p99 ms | server CPU µs/request (median; range) |
|---|---|---|---|---|---|---|---|
| 16 | disabled | 3 218 (3 140–3 464) | – | 4.83 | 5.82 | 6.73 | 292 (291–315) |
| 16 | enabled | 2 337 (2 324–2 361) | −27.4 % | 6.56 | 8.57 | 9.94 | 444 (431–451) |
| 64 | disabled | 3 214 (3 138–3 316) | – | 19.63 | 22.50 | 23.87 | 300 (294–313) |
| 64 | enabled | 2 347 (2 287–2 371) | −27.0 % | 26.77 | 32.54 | 35.20 | 440 (439–456) |

The server is CPU-bound in both modes (requests/s is flat from 16 to 64 clients), so the added
≈ 150 µs CPU per request (≈ 50 µs per statement, including the request scope) shows up as lower
throughput and higher latency under saturation. No request failed.

## CPU: where the time goes

A CPU profile of the HTTP server (pg instrumentation, 3 statements per request) attributes to
SQLOrbit's own functions about **23 µs per statement**: `record()` ≈ 19 µs, of which normalization
≈ 9 µs (tokenizing, and hashing the normalized SQL into its fingerprint ≈ 5 µs) and the keyed
parameter hash (HMAC) ≈ 8 µs, plus pg's argument inspection ≈ 1.5 µs and the pool-checkout context
binding ≈ 2 µs. The rest of the measured difference is spread over the driver and Node's I/O (with
lower throughput, socket writes are coalesced less), not over SQLOrbit code. Two hypotheses were
tested and rejected: retention-driven garbage collection (the same CPU with `maxEvents` 100 as with
5 000) and `AsyncLocalStorage` itself (a bare `run()` per request, without SQLOrbit: 3–5 % fewer
requests/s and ≈ 15 µs CPU per request, a small part of the difference).

**Correction (phase 4 security audit).** The split above comes from a sampling
profile and overstates hashing. Measured in isolation on the same machine (median of 7 × 200 000
calls), the parameter HMAC over `[sql, parameters]` for a typical four-parameter SELECT takes
≈ 2.2 µs and the fingerprint (SHA-1 of the normalized SQL) ≈ 0.8 µs: hashing is ≈ 3 µs per statement,
not ≈ 13 µs. Feeding the HMAC one canonical string instead of many `update()` calls would save
≈ 0.6 µs, and the one-shot `crypto.hash()` for the fingerprint ≈ 0.35 µs; neither is worth a change
to a security control. Tokenizing and the rest of `record()` account for most of SQLOrbit's own cost.

Costs by statement size (`record()` in a request, 4 parameters; median of 7 repeats):

| SQL size | `normalizeSql` | `record()` |
|---|---|---|
| 126 chars | 4.2 µs | 7.7 µs |
| 986 chars | 22.7 µs | 26.1 µs |
| 9 986 chars | 212 µs | 218 µs |
| 100 008 chars | 1 121 µs | 1 100 µs |

Normalization is linear in the SQL length up to `maxInputLength` (default 50 000 characters); the
rest of a longer statement is not analysed (stored as truncated), which is why 100 KB costs about
five times 10 KB rather than ten. A statement of 50 KB or more (a large multi-row INSERT written with
placeholders) costs about 1 ms of CPU to record.

| Operation | Cost |
|---|---|
| `record()` with SQLOrbit disabled | 0.01 µs |
| `record()` sampled out (`sampleRate: 0`) | 0.07 µs |
| request scope: `beginRequest` + `context.run` + `endRequest` | 0.59 µs |
| hand-off: array offer + take (matched) | 0.68 µs |
| hand-off: text offer + withdraw (unmatched) | 0.53 µs |
| hand-off: `take` with nothing offered (driver adapter alone) | 0.04 µs |
| hand-off: scoped offer + take (Prisma, Kysely 0.28) | 0.18 µs |

## Memory

Heap after full GC (MB), with retained events / fingerprints in parentheses; 30 000 statements:

| Scenario | 0 | 2 500 | 5 000 | 10 000 | 20 000 | 30 000 | 5 000 → 30 000 |
|---|---|---|---|---|---|---|---|
| disabled, 20 shapes | 5.8 | 6.4 | 6.6 | 6.7 | 6.7 | 6.7 | +0.1 |
| enabled, 20 shapes | 5.9 | 8.1 (2 501 / 21) | 9.8 (5 000 / 20) | 9.9 | 9.9 | 9.9 | +0.1 |
| enabled, a distinct shape per statement | 5.9 | 8.8 (2 501 / 2 501) | 11.1 (5 000 / 5 000) | 11.5 | 11.5 | 10.6 | −0.6 |
| enabled, distinct ~1 KB statements | 5.9 | 10.8 (2 501 / 2 501) | 15.1 (5 000 / 5 000) | 14.5 | 14.5 | 14.5 | −0.6 |

With default limits the store holds at most 5 000 events, 2 000 request records and 5 000 fingerprints
(released with their last event); retention costs 4 MB (few shapes) to 9 MB (5 000 distinct 1 KB
statements) and does not grow after the store is full. No adapter keeps per-query state after
completion. Queries waiting for completion (TypeORM, Knex) are capped per runner or instance and, since
M2, at `maxPendingQueries` (default 10 000) across all adapters together.

Statements longer than `maxQueryLength` (production readiness milestone M1, Windows 11, Node 22.22.3,
heap after forced GC, median of 3 runs, spread under 0.1 MB): 5 000 distinct 49 000-character
statements at default limits grow the heap by 22.5 MB, 9.5 MB of it stored SQL text (27.8 MB once a
snapshot is built); 1 000 distinct 39 000-character statements by 4.7 MB. Up to 0.1.0-alpha.1 the
stored cut kept the whole normalized statement reachable until a snapshot read it: 233 MB and 38.2 MB
for the same workloads (PRD-01). The table above used statements shorter than `maxQueryLength` and is
unaffected.

### Accounted byte budget and pending bound (M2)

Windows 11, Node.js 22.22.3 and 24.22.2, `--expose-gc`; heap growth after forced GC from before the SQLOrbit instance was created, median
of 3 runs per cell (spread at most 0.05 MB). M1 is the frozen M1-GATE build; M2 the same plus M2. Strings were
flattened before recording, as a driver delivers them. Node 22 figures:

| Workload | M1 heap MB | M2 heap MB | M2 accounted MB | M2 events kept | Heap in use after one snapshot build, above retained, MB |
|---|---|---|---|---|---|
| 5 000 short statements, 20 shapes, defaults | 2.60 | 2.80 | 2.53 | 5 000 | 7.5 |
| 5 000 distinct 2 000-char statements, defaults | 12.55 | 12.70 | 21.14 | 5 000 | 7.1 |
| 50 000 distinct short shapes, `maxEvents` 50 000 | 33.58 | 35.60 | 41.56 | 50 000 | 43.7 |
| 100 000 executions of one shape, `maxEvents` 100 000 | 31.85 | 31.86 | 36.62 | 100 000 | 16.8 |
| 20 000 distinct 4 000-char, `maxEvents` 100 000, `maxQueryLength` 4 000 | 80.72 | 56.95 | 99.61 | 13 679 | 16.9 |
| same, `maxRetainedBytes` 16 MiB | 80.71 | 11.71 | 16.00 | 2 197 | 9.6 |
| budget 4 MiB exhausted, then `reset()` | 20.39 → 0.60 | 3.16 → 0.63 | 4.00 → 0 | 549 | 3.1 |
| TypeORM, 100 runners × 1 000 starts never completed | 79.96 | 8.89 | 0 | (10 000 pending) | – |
| TypeORM, 1 runner × 100 000 never completed, `maxPendingPerRunner` 100 000 | 81.63 | 3.22 | 0 | (10 000 pending) | – |
| same, `maxPendingQueries` 100 000 | 81.63 | 18.93 | 0 | (100 000 pending) | – |

The accounted figure is not the heap: heap/accounted was 0.57–0.87 for these workloads except the first
(1.11), where fixed structures that are not accounted dominate. The analysis cache is in its own budget
(also `maxRetainedBytes`). The last column is the heap in use right after one build, without forcing a
collection: a scavenge during the build lowers it, so it understates what the build allocates and does not
compare M1 with M2. On Node 24.22.2 it read up to 80 MB for the 50 000-shape workload, and 11.9 MB (M1) against
52.5 MB (M2) for the single-shape one; a `--trace-gc` run showed a scavenge during the M1 build and none during
the M2 build, with the heap returning to 45.8 and 45.9 MB after collection. That memory is temporary and in no
budget. The retained-heap and accounted columns on Node 24.22.2 were within 1.1 MB of Node 22's.

CPU per recorded statement, M2 over M1 (paired, 9 rounds, median and range of the ratio):

| Workload | Node 22.22.3 | Node 24.22.2 |
|---|---|---|
| 20 000 short statements in requests of 10 | 1.005 (0.97–1.05) | 1.001 (0.96–1.09) |
| 2 000 distinct 2 000-char statements | 1.022 (0.96–1.06) | 1.012 (1.00–1.07) |
| 20 000 distinct short shapes | 1.044 (1.03–1.07) | 1.038 (1.01–1.07) |
| 20 000 executions of one shape | 1.025 (0.92–1.07) | 0.994 (0.95–1.06) |
| 3 000 × 4 000 chars over a 1 MiB budget (M2 evicting) | 1.012 (0.98–1.15) | 1.003 (0.91–1.03) |
| TypeORM before/after pairs, 200-char SQL | 1.134 (1.06–1.18) | 1.085 (1.04–1.13) |
| TypeORM 3 runners × 2 000 concurrent starts | 1.051 (1.02–1.10) | 1.046 (0.96–1.10) |

The TypeORM pair costs about 1.1–1.7 µs more per statement (13.7–15.6 µs in all, without a database):
M2 hashes the SQL text to pair a completion with its start instead of keeping the text.

### Sampling, exceptional budget and bounded analysis (M3)

Windows 11, Core i5-12400, Node.js 22.22.3 and 24.22.2, `--expose-gc`. M2 is the frozen M2 build, M3 the same plus M3.
CPU per offered statement, M3 over M2, paired in one process with the order alternating, 9 rounds, median and range
of the ratio (absolute medians in ns per statement, M2 → M3, Node 22):

| Workload | ns, Node 22 | Node 22.22.3 | Node 24.22.2 |
|---|---|---|---|
| 20 000 short statements in sampled requests of 10 | 7 332 → 7 245 | 0.99 (0.95–1.03) | 0.95 (0.87–1.12) |
| same, `sampleRate: 0` (fast queries, sampled out) | 227 → 151 | 0.51 (0.28–1.83) | 0.64 (0.40–1.11) |
| 2 000 distinct 2 000-char statements | 72 823 → 70 735 | 0.98 (0.91–1.03) | 1.00 (0.93–1.04) |
| 20 000 distinct short shapes | 7 245 → 7 275 | 1.00 (0.94–1.05) | 1.09 (1.07–1.17)\* |
| 20 000 executions of one shape | 5 451 → 5 292 | 0.97 (0.93–1.03) | 0.93 (0.90–0.96) |
| failure storm: 20 000 failed, `sampleRate: 0` | 7 337 → 418 | 0.061 (0.04–0.08) | 0.060 (0.04–0.07) |
| slow storm: 20 000 at 500 ms, `sampleRate: 0` | 7 572 → 373 | 0.050 (0.04–0.06) | 0.056 (0.04–0.08) |
| TypeORM before/after pairs, sampled | 16 684 → 16 081 | 0.97 (0.88–1.05) | 0.98 (0.90–1.00) |
| TypeORM pairs, `sampleRate: 0`, `alwaysCaptureSlowAndFailed: false` | 2 972 → 1 249 | 0.42 (0.34–0.61) | 0.65 (0.55–0.71) |
| TypeORM pairs, `sampleRate: 0`, defaults | 2 822 → 2 906 | 1.05 (0.96–1.11) | 0.98 (0.89–1.34) |
| TypeORM 3 runners × 2 000 concurrent starts | 25 210 → 24 998 | 0.97 (0.88–1.04) | 0.97 (0.85–1.06) |

\* Re-run alone in two further processes of 15 rounds each: 0.958 (0.87–1.09) and 0.964 (0.92–1.06). The 1.09 is
attributed to that process's state after the earlier workloads, not to M3; it was not seen on Node 22.

The storms keep the default budget of slow and failed queries from unsampled requests (200 at once, then 100 per
second) and skip the rest before reading their SQL; M2 normalized and kept every one. The TypeORM M2 cost (a hash
of the SQL text per start and completion) remains for every query SQLOrbit may record; it is skipped only for
unsampled requests with `alwaysCaptureSlowAndFailed: false`. Overload checks run once per second outside the
query path; per statement M3 adds a counter and two field reads.

One analysis build (allocation measured as heap growth with a 1 GiB young generation and no collection during the
build, confirmed with a `gc` performance observer; one run per cell, `maxAnalysisBytes` at its default):

| Workload | Node 22 M2 → M3, MB | Node 24 M2 → M3, MB | M3 events analyzed / retained |
|---|---|---|---|
| defaults, 5 000 events, 200 shapes, requests of 10 | 2.19 → 2.21 | 1.79 → 1.70 | 5 000 / 5 000 |
| defaults, 5 000 distinct shapes, requests of 10 | 7.75 → 7.80 | 11.62 → 11.73 | 5 000 / 5 000 |
| 50 000 distinct shapes, `maxEvents` 50 000 (budget 50.8 MB) | 98.96 → 38.65 | 77.40 → 34.02 | 18 064 / 50 000 |
| 100 000 executions of one shape, `maxEvents` 100 000 (budget 99.6 MB) | 59.48 → 57.08 | 15.75 → 10.52 | 90 608 / 100 000 |
| 100 000 events in 10 000 requests (budget 107.4 MB) | 37.92 → 19.43 | 10.02 → 23.19 | 79 941 / 100 000 |

Allocation of one build varies with JIT state: an earlier estimate (1.66 KB per distinct event) chose a window of
31 961 events for the 50.8 MB budget, and that build allocated between 38 and 86 MB in repeated runs. The
estimate was raised to 2.94 KB per distinct event; nine further runs of the resulting 18 065-event window over
stores of 40 000 to 80 000 events allocated 30–39 MB. The estimate is a planning figure, not a bound.

### Profiles, restricted capture and collection without a dashboard (M4)

Windows 11, Core i5-12400, Node.js 22.22.3 and 24.22.2, `--expose-gc`, synthetic SQL. One machine; not a production
qualification (M5).

**M4 against M3, same options** (`overload.enabled: false` on both, since the default changed), CPU per statement,
paired in one process, order alternating, 9 rounds, median ratio M4/M3 (range):

| Workload | Node 22.22.3 | Node 24.22.2 |
|---|---|---|
| 20 000 short statements in sampled requests of 10 | 1.00 (0.95–1.04) | 1.02 (0.83–1.09) |
| same, `sampleRate: 0` | 0.82 (0.60–1.69) | 1.01 (0.79–1.57) |
| 2 000 distinct 2 000-char statements | 1.00 (0.98–1.03) | 1.01 (0.98–1.02) |
| 20 000 executions of one shape | 0.99 (0.94–1.08) | 1.00 (0.90–1.05) |
| TypeORM before/after pairs, sampled | 1.00 (0.93–1.01) | 1.01 (0.99–1.10) |

No change beyond measurement variation for development configurations.

**Restricted against full capture** (the same instance options otherwise), per recorded statement, 9 rounds:

| Workload | Node 22: full → restricted, ns | ratio | Node 24 ratio | accounted bytes, full → restricted |
|---|---|---|---|---|
| 20 000 short statements, 20 shapes | 6 835 → 8 423 | 1.24 | 1.35 | 1 929 620 → 1 928 760 |
| 2 000 distinct 2 000-char statements | 75 776 → 76 741 | 1.02 | 1.04 | 8 545 780 → 1 644 000 |

A recorded statement under restricted capture costs about 1.6–2.4 µs more: the keyed fingerprint (one HMAC-SHA256 per
recorded statement, about 1.6 µs on this machine). Retained bytes fall for long statements, since no text is kept.

**Configurations through the `@sqlorbit/http` middleware** (fake request and response objects, no sockets; 5 000
requests of 10 statements over 20 shapes, one slow statement in every 50th request; 7 rounds; overhead is the median
time per request minus the no-SQLOrbit run; retained heap is the heap growth after a full collection with the instance
still referenced, median of 3):

| Configuration | Node 22: µs per request | Node 24 | Retained heap, Node 22 / 24 | Recorded / offered | `coverage.gaps` |
|---|---|---|---|---|---|
| development, dashboard served | 75.6 | 82.7 | 2.42 / 2.52 MB | 50 000 / 50 000 | events-evicted, requests-evicted |
| development, `dashboard: false` | 75.4 | 82.3 | 2.40 / 2.51 MB | 50 000 / 50 000 | same |
| production profile (restricted, 5 %) | 7.5 | 9.9 | 0.92 / 1.09 MB | 2 460 / 50 000 (Node 22) | sampling, events-evicted, exceptional-skipped |
| production profile, `sampleRate: 1` | 91.5 | 106.1 | 1.05 / 1.15 MB | 50 000 / 50 000 | events-evicted, requests-evicted |

Serving the dashboard costs nothing per request measurable here; its cost is in serving dashboard requests (see below).
The production profile's saving comes from sampling: a sampled-out query costs about 0.1 µs before any SQL is read.

**Storm under the production profile** (20 000 failed, or slow, statements in requests of 10, within about one second;
7 rounds; development defaults for comparison):

| Storm | development, ns per statement (22 / 24) | production profile (22 / 24) | kept by the profile (22 / 24) |
|---|---|---|---|
| failed | 7 142 / 7 192 | 791 / 681 | 1 030 / 1 150 (5 % sample plus 50 from the exceptional budget) |
| slow | 7 360 / 7 226 | 850 / 783 | 1 220 / 1 060 |

**Overload protection under the profile** (on by default there; Node 24.22.2, `overload.queriesPerSecond` lowered to
100, about 400 statements per second offered for 12 s): suspended at 4 s, resumed at 33.3 s, 2 176 statements dropped
and counted, as measured for M3.

### Production profile in a NestJS application under load (M5)

A local application, not a production qualification: the NestJS + TypeORM + MariaDB example app (`examples/`), synthetic
data, NestJS 11.2.8, Express 5.2.1, TypeORM 1.1.2, mysql2 3.24.6, MariaDB 11.4.13 in Docker, Node.js 24.22.2, Windows 11,
Core i5-12400 (12 threads), load generator and database on the same machine. A seeded request mix (single and multi-query
reads, writes in transactions, an N+1 endpoint, a slow endpoint, a failing lookup), about 3 queries per request, offered
open-loop at 900 requests per second (60 % of the no-SQLOrbit saturation), two rounds per configuration in alternating
order, means shown.

| Configuration | Saturation, req/s | CPU per request at 900 req/s | GC ms per 1 000 requests | Event-loop delay p99 | Heap after GC | p50 / p95 latency |
|---|---|---|---|---|---|---|
| A. no SQLOrbit | 1 659 | 0.571 ms | 1.24 | 13.2 ms | 32.1 MiB | 1.19 / 163 ms¹ |
| B. installed, disabled | 1 699 | 0.559 ms | 1.95 | 10.4 ms | 31.2 MiB | 1.12 / 11.3 ms |
| C. development defaults | 1 386 | 0.765 ms | 5.02 | 10.7 ms | 32.7 MiB | 1.35 / 12.9 ms |
| D. production profile | 1 587 | 0.645 ms | 3.15 | 10.6 ms | 31.0 MiB | 1.26 / 12.1 ms |

¹ One round of A had a latency outlier (p95 315 ms); the other round's p95 was 10.8 ms.

Every response matched the expected result in every configuration (about 1.25 million requests, no transport errors).
Under the profile 4.9–5.0 % of requests were sampled, about 1.2 MB of its 16 MiB budget was used, and the N+1, slow and
failed-query findings still appeared. Separating the profile's cost (CPU per request at 900 req/s, one round each):
request tracking alone added 15–28 µs, the TypeORM adapter alone about 50 µs, both about 86 µs; turning
`alwaysCaptureSlowAndFailed` off saved about 16 µs, and the overload monitor cost nothing measurable.

A 30-minute run of the profile (2 min warm-up, 8 min at 900 req/s, 2 min closed-loop burst with 128 connections at
about 1 600 req/s and 92 % CPU, 3 min recovery, 15 min at 900 req/s with a forced collection every minute): about
1.7 million requests, all correct; heap after collection 31.3 → 31.6 MiB over the last 15 minutes; retained bytes at
most 1.19 MB; collection never suspended. The process exited on its own within 100 ms of `close()` in every run.

### TypeORM and NestJS hot path (M5.1)

An allocation profile of the run above showed that TypeORM creates a new QueryRunner for most repository calls, so the
adapter's per-runner structures (several `WeakMap` entries and `Map`s per runner) were in effect allocated per query.
M5.1 keeps one state object per runner, counts executions by the parameters object's number with the first one in plain
fields (a `Map` only while two are in flight on one runner), computes the text key and length once per completion, and
registers one listener instead of two for the end of each request in the NestJS middleware. Pairing, attribution and
the counts are unchanged. Memory allocated per request beyond no SQLOrbit (sampled allocation profile, 27 000
requests at 900 req/s, collected objects included) fell from about 12.1 KB to about 9.4 KB; two profiles of the same
uninstrumented build differed by 0.4 KB.

Same application, machine and method as above (Node.js 24.22.2, MariaDB 11.4.13, 900 req/s, two rounds in alternating
order, means); D5 is the M5 build, D the M5.1 build, run in the same session:

| Configuration | Saturation, req/s | CPU per request at 900 req/s | GC ms per 1 000 requests | Event-loop delay p99 | Heap after GC | p50 / p95 latency |
|---|---|---|---|---|---|---|
| A. no SQLOrbit | 1 702 | 0.569 ms | 1.91¹ | 10.4 ms | 32.0 MiB | 1.11 / 10.8 ms |
| D5. production profile, M5 | 1 605 | 0.644 ms | 3.04 | 10.6 ms | 31.0 MiB | 1.20 / 11.0 ms |
| D. production profile, M5.1 | 1 617 | 0.621 ms | 2.47 | 10.4 ms | 31.0 MiB | 1.18 / 11.0 ms |

¹ 1.12 and 2.71 in the two rounds.

M5.1 saved about 23 µs of CPU per request (the profile now costs about 52 µs, 9 %, more than no SQLOrbit, against about
75 µs, 13 %, for the M5 build in the same session) and 19 % of the collection time (2.47 against 3.04 ms per 1 000
requests; how much of that is above no SQLOrbit is uncertain, given the baseline's own variation); throughput at
saturation is about 95 % of no SQLOrbit. Every response matched in
every configuration (about 960 000 requests), and sampling, retained bytes and the N+1, slow and failed-query findings
were the same for D5 and D. What remains is spread over request tracking (15–28 µs measured in M5), the adapter's
pairing, and TypeORM's own subscriber dispatch and the routing of the middleware layer, which are outside SQLOrbit.

One indicative round (not two, so not a measurement of record) on Node.js 22.22.3 with TypeORM 0.3.31 and mysql2 3.27.0,
otherwise the same: the profile cost the same +52 µs per request (1.07 × against Node.js 22's costlier baseline of
0.697 ms), GC 9.22 against 7.11 ms per 1 000 requests, and throughput at saturation was 92 % of no SQLOrbit (the M5
build: +84 µs and 91 %). Every response was correct.

## Dashboard collection

Uncached snapshot over a full store (`tests/perf/micro.ts`):

| Store | Time (median; range) | Response |
|---|---|---|
| 2 000 requests × 2 queries, 1 shape | 4.6 ms (4.0–14.5) | 2 kB |
| 2 000 requests × 2 queries, 200 shapes | 5.1 ms (4.4–14.1) | 87 kB |
| 2 000 requests × 2 queries, 4 000 distinct shapes | 17.7 ms (16.4–26.3) | 423 kB |
| 2 000 requests × 6 queries, N+1 in every request | 4.8 ms (4.6–14.3) | 47 kB |

N+1 detection is part of this analysis and does not add measurable time. The analysis runs only when
a dashboard requests a snapshot and is reused while the data has not changed.

Host impact while dashboards poll (`npm run bench:dashboard`, 10 s per scenario, 16 application
clients; application latency p50 / p99 and event-loop delay p99):

| Data | Dashboards | App p50 | App p99 | Loop delay p99 | Snapshot p50 |
|---|---|---|---|---|---|
| typical, static | none | 3.52 ms | 6.16 ms | 1.4 ms | – |
| typical, static | 3 every 1 s | 3.41 ms | 5.90 ms | 1.5 ms | 5.3 ms |
| worst, static | 3 every 1 s | 3.48 ms | 13.13 ms | 1.6 ms | 13.7 ms |
| typical, live | 3 every 1 s | 3.51 ms | 9.73 ms | 1.7 ms | 10.5 ms |
| worst, live | none | 3.52 ms | 6.07 ms | 1.4 ms | – |
| worst, live | 3 every 1 s | 3.57 ms | 24.16 ms | 4.5 ms | 24.9 ms |

The analysis runs on the application's event loop: while it runs, requests wait (P1 in
mitigated). Its cost is bounded by the store limits.

## Dashboard polling: snapshot reuse and rate limit (SEC4-07 / P1)

**Root cause.** The analysis behind a snapshot was reused only while the store was unchanged. Under
traffic every recorded query changes it, so every snapshot request rebuilt the full analysis
(O(n log n) over up to 5 000 events) and serialized up to 1.7 MB, synchronously on the application's
event loop. Fingerprint details ran the same analysis. Nothing limited how often an authenticated
client asked.

**Change:**

- **Snapshot reuse.** Each `DashboardHandler` (bound to exactly one SQLOrbit) keeps one
  serialized snapshot and serves it to every authenticated request for up to `snapshotMaxAgeMs`
  (default 1 000 ms).
  - A reset (`/api/reset` or `sqlOrbit.reset()`) invalidates it immediately.
  - Fingerprint details reuse the analysis behind it within the same window.
  - Building is synchronous, so simultaneous requests are served one after another and all but the
    first find the fresh entry; no in-flight table is needed.
  - The cache is dropped on `sqlOrbit.close()`, and nothing is cached after it.
- **Rate limit per principal** for the diagnostic API (snapshot, fingerprint and request details):
  - a token bucket of 20 requests at once, then 2 per second, applied after authentication;
  - the principal is the login session, or the client address for bearer tokens and
    `authorize`-only access;
  - over the limit: `429 {"error":"too_many_requests"}` with `Retry-After` and the usual security
    headers.

  The dashboard UI polls every 5 s and makes one details request per click, far below the limit.

**Method.** `npm run bench:dashboard-polling` (`tests/perf/dashboard-polling.ts`):
- The real `DashboardHandler` serves an application route that records one query per request (the
  store changes continuously), with 5 000 retained events.
- 16 application clients and the dashboard clients run in a worker thread. Each dashboard client is
  its own principal.
- 5 s per scenario, run twice per configuration; ranges are the two runs.
- "Before" is `SO_SNAPSHOT_MAX_AGE_MS=0 SO_API_RATE_LIMIT=off`, which performs exactly the earlier
  work: a new snapshot and serialization per request, and details reuse the analysis only while the
  store is unchanged.
- "Build time" is the synchronous time spent in `snapshot()`, as a share of wall time.
- Same machine as above (Core i5-12400, Windows 11, Node 22.22.3).

Worst-case data (5 000 distinct ≈ 2 000-character statements), live traffic:

| Dashboard clients | Before: app req/s; p99 | Before: builds/s; build time | After: app req/s; p99 | After: builds/s; build time |
|---|---|---|---|---|
| none | 4 145–4 156; 6.2–6.5 ms | – | 4 042–4 066; 6.7–6.8 ms | – |
| 3, every 5 s (the UI) | 4 143–4 277; 6.0–6.8 ms | 0.6; 0.7–0.8 % | 4 028–4 213; 6.0–6.7 ms | 0.6; 0.8–0.9 % |
| 3, every 1 s | 3 795–3 967; 24.1–24.4 ms | 3.0; 4.7–4.8 % | 3 998–4 072; 7.1 ms | 1.0; 2.0 % |
| 1, back to back | 585–608; 41–60 ms | 35–36; 49 % | 3 839–3 845; 8.0–8.3 ms | 0.8; 1.2–1.7 % |
| 8, back to back | 98–102; 182 ms | 84–87; 32 % | 2 510–2 540; 24.0–24.3 ms | 1.0; 1.2–1.3 % |
| 4, flooding fingerprint details | 700–701; 50–54 ms | (analysis per request) | 3 334–3 371; 7.6–8.4 ms | (analysis ≤ 1/s) |
| 4, flooding request details | 3 047–3 333; 7.5–8.1 ms | – | 3 305–3 417; 7.6 ms | – |
| *8 unauthenticated clients, back to back (401): the cost of the HTTP requests alone* | 2 638–2 739; 9.3–9.9 ms | – | 2 783–2 802; 8.8–9.0 ms | – |

Typical data (200 short shapes), 8 clients back to back: before 310–326 req/s (p99 60–64 ms,
267–284 builds/s); after 2 736–2 774 req/s (p99 12.9–13.1 ms, 1 build/s).

Each mechanism alone (same runs):

| Configuration | 1 client back to back | 8 clients back to back |
|---|---|---|
| Reuse only | 2 593–2 868 req/s, p99 10.0–10.7 ms | 917–1 033 req/s, p99 33–38 ms |
| Rate limit only | 3 359–3 619 req/s, p99 28–29 ms | 1 017–1 179 req/s, p99 165–172 ms |
| Both | 3 839–3 845 req/s, p99 8.0–8.3 ms | 2 510–2 540 req/s, p99 24.0–24.3 ms |

- With reuse alone, a client polling back to back still costs the application: every response
  copies the 1.7 MB body into the socket.
- With the limit alone, the requests it allows still rebuild.

**Findings.**
- **Normal polling:** three dashboards polling every second no longer raise application p99
  (7.1 ms against 6.7–6.8 ms without a dashboard; 24 ms before).
- **Builds:** at most one snapshot build per second per handler, however many clients poll. The
  building share of wall time fell from up to 49 % to at most 2 %.
- **Aggressive clients:** an authenticated client that polls without pause now costs about as much
  as any client flooding any HTTP endpoint. Eight such clients reduce application throughput by
  ≈ 38 %, against ≈ 31 % for eight unauthenticated clients receiving 401s, and against 98 % before.
  The remaining difference is the one build per second, plus 2 allowed responses per second per
  client.
- **Memory:** one serialized snapshot per handler (1.70 MB at the worst case, 0.39 MB typical),
  plus at most 1 000 rate-limit buckets (about 0.1 MB). The analysis was already retained before.
- **Still open (P1):** a build still runs on the application's event loop. Once per second while a
  dashboard is open under traffic, requests wait for one analysis: 13–20 ms of build time here, and
  up to ≈ 25 ms at the worst case measured above.

## Linux VM measurements, Node 22 and 24 (gate G6)

Measured 2026-11-01. SQLOrbit's code is the same development commit in every
run; the runs measured three later commits (Node 22; Node 24, and the Node 22 micro-benchmark
after its fix; the long memory run on Node 22 and the repeat runs), which differ only in
benchmark code. **This is a Linux virtual machine on the same desktop
as the Windows figures above, not a native Linux host and not a different machine.** It answers how
SQLOrbit behaves on a Linux kernel and userland with Node 22 and 24; it says nothing about other CPUs,
servers or cloud instances.

| | |
|---|---|
| Hardware | the reference desktop: Intel Core i5-12400 (6 cores, 12 threads), 15.7 GB, Windows 11 Pro 10.0.26300 |
| Linux | Docker Desktop's WSL2 virtual machine: kernel 6.6.87.2-microsoft-standard-WSL2, 12 vCPUs, 7.6 GiB; containers on Debian 12 (bookworm); no cgroup CPU or memory limit (`cpu.max` and `memory.max` = `max`) |
| Node.js | 22.22.3 and 24.22.2, official `node:<version>-bookworm` images (digests in the raw results) |
| Databases | PostgreSQL 17.11 and MariaDB 11.4.13 (tmpfs storage) in their own containers on the same Docker bridge network as the Node container: no published ports and no Windows↔WSL forwarding. SQLite through better-sqlite3 12.11.1 in the Node container |
| Libraries | as in "Environment" above (the workspace lockfile, installed with `npm ci` in the container) |
| Command | `node tests/perf/linux-docker.mjs --node <version> --env SO_BENCH_MEMORY_QUERIES=320000 bench:adapters bench:http bench:dashboard-polling bench:dashboard-polling bench:memory bench:micro bench:dashboard`; then `SO_BENCH_MEMORY_QUERIES=1280000 … bench:memory` and a second `bench:adapters` run of pg, Knex, Prisma and Kysely (SQLite) |
| Durations | the benchmarks' defaults: adapters 5 paired rounds (300 + 100 sequential operations and 1 s per concurrency level, per mode and round, after warm-up); HTTP 5 rounds × 3 s per mode and concurrency; dashboard polling 5 s per scenario, run twice; memory 320 000 and 1 280 000 statements per scenario |

`tests/perf/linux-docker.mjs` installs a clean `git archive` of HEAD in the container and writes
`environment.txt`, every log and the raw JSON to `tests/perf/.results/linux/` (not committed);
`node tests/perf/summarize-adapters.mjs <raw file>` turns a raw adapters file into the table below.
On a native Linux machine with Docker the same command measures that machine.

### Per-adapter overhead

Paired per round as in "Per-adapter overhead" above: Δ CPU per query at concurrency 8, Δ median
latency of sequential small queries, throughput change at concurrency 8. Windows figures repeated for
reference (same hardware, Windows host, databases across the WSL2 boundary).

| Adapter (DB) | Mode | Δ CPU µs: Node 22 / Node 24 / Windows | Δ p50 µs: Node 22 / Node 24 / Windows | ops/s c=8: Node 22 / Node 24 / Windows |
|---|---|---|---|---|
| pg (PostgreSQL) | pg | +39 / +41 / +58 | +52 / +40 / +96 | −50 % / −55 % / −17 % |
| mysql2 (MariaDB) | mysql2 | +32 / +30 / +27 | +40 / +35 / +54 | −46 % / −50 % / −18 % |
| Knex (PostgreSQL) | knex | +31 / +31 / +28 | +34 / +31 / +34 | −33 % / −42 % / −22 % |
| Knex (PostgreSQL) | knex + pg | +50 / +49 / +33 | +42 / +37 / +68 | −41 % / −50 % / −21 % |
| Knex (MariaDB) | knex | +29 / +28 / +30 | +35 / +23 / +67 | −34 % / −45 % / −19 % |
| Knex (MariaDB) | knex + mysql2 | +38 / +33 / +35 | +49 / +29 / +53 | −41 % / −49 % / −24 % |
| Sequelize (PostgreSQL) | sequelize | +39 / +38 / +35 | +27 / +32 / +57 | −36 % / −41 % / −22 % |
| Sequelize (PostgreSQL) | sequelize + pg | +53 / +50 / +40 | +34 / +36 / +38 | −41 % / −47 % / −20 % |
| Kysely (PostgreSQL) | kysely | +31 / +30 / +33 | +33 / +29 / +67 | −39 % / −46 % / −19 % |
| Kysely (PostgreSQL) | kysely + pg | +38 / +32 / +41 | +54 / +29 / +47 | −41 % / −48 % / −19 % |
| Prisma (PostgreSQL) | prisma | +60 / +44 / +33 | +51 / +41 / +89 | −30 % / −37 % / −19 % |
| Prisma (PostgreSQL) | prisma + pg | +85 / +67 / +52 | +80 / +52 / +66 | −35 % / −44 % / −20 % |
| MikroORM (PostgreSQL) | mikro-orm | +25 / +27 / +26 | +34 / +32 / +42 | −31 % / −39 % / −19 % |
| Drizzle (PostgreSQL) | drizzle | +44 / +47 / +51 | +61 / +38 / +77 | −47 % / −52 % / −23 % |
| TypeORM (PostgreSQL) | typeorm | +25 / +27 / +42 | +41 / +29 / +61 | −39 % / −42 % / −16 % |
| Drizzle (SQLite) | drizzle | +9 / +9 / +10 | +10 / +7 / +12 | −49 % / −51 % / −38 % |
| Kysely (SQLite) | kysely | +14 / +11 / +15 | +11 / +8 / +14 | −44 % / −53 % / −42 % |

Ranges per round are in the raw results (Node 22, pg: +35 to +40 µs CPU, −53 to −50 % ops/s). **A
second, independent run** of pg, Knex, Prisma and Kysely (SQLite) reproduced Δ CPU within 4 µs and the
throughput change within 2 percentage points on both Node versions (pg: +39 → +40 µs and −50 % → −50 %
on Node 22, +41 → +42 µs and −55 % → −55 % on Node 24); Δ p50 varied more (Prisma on Node 22: +51 →
+67 µs), as on Windows.

**Why the same CPU cost is a larger throughput loss on Linux.** SQLOrbit's added CPU per query is
about the same in all three environments (+25 to +60 µs on PostgreSQL and MariaDB for a single
adapter, +9 to +15 µs on SQLite). What differs is everything else the process spends per query:

| Without SQLOrbit, concurrency 8 | Windows | Linux VM, Node 22 | Linux VM, Node 24 |
|---|---|---|---|
| pg: process CPU per query; queries/s | 70 µs; 10 251 | 31 µs; 32 224 | 28 µs; 35 686 |
| mysql2: process CPU per query; queries/s | 90 µs; 10 419 | 38 µs; 28 665 | 31 µs; 35 450 |
| pg: sequential query latency p50 | 573 µs | 88 µs | 84 µs |

On Windows the driver's own work and the networking across the WSL2 boundary cost 70–90 µs per query,
so +40 µs is about a third more; in the Linux VM the database is 90 µs away and the driver costs about
30 µs, so the same +40 µs doubles the process's CPU per query and halves the throughput of a process
that does nothing else. These benchmarks are worst cases by design: every query is its own request,
the application does no work of its own, and the database is local.

### HTTP throughput

`bench:http`: a `node:http` server with `@sqlorbit/http` request scopes and an instrumented pg pool,
three statements per request, load from a separate process, 5 rounds × 3 s.

| Environment | Concurrency | requests/s disabled → enabled (median of rounds) | Δ | p50 ms | p99 ms | server CPU µs/request |
|---|---|---|---|---|---|---|
| Linux VM, Node 22 | 16 | 6 998 → 3 948 | −43.6 % | 2.16 → 3.69 | 3.64 → 6.86 | 144 → 278 |
| Linux VM, Node 22 | 64 | 6 702 → 3 875 | −42.2 % | 9.29 → 15.95 | 12.77 → 21.83 | 150 → 283 |
| Linux VM, Node 24 | 16 | 8 527 → 4 571 | −46.4 % | 1.83 → 3.27 | 3.09 → 8.73 | 118 → 241 |
| Linux VM, Node 24 | 64 | 8 201 → 4 487 | −45.3 % | 7.57 → 13.57 | 11.19 → 22.80 | 122 → 246 |
| Windows, Node 22 | 16 | 3 218 → 2 337 | −27.4 % | 4.83 → 6.56 | 6.73 → 9.94 | 292 → 444 |
| Windows, Node 22 | 64 | 3 214 → 2 347 | −27.0 % | 19.63 → 26.77 | 23.87 → 35.20 | 300 → 440 |

SQLOrbit adds **120–155 µs of server CPU per request** with three statements in every environment
(request scope, three recorded statements, endpoint statistics). The server is CPU-saturated in this
benchmark, so its throughput falls by the share that adds: 27 % on Windows, 42–46 % in the Linux VM,
where a request otherwise costs only 120–150 µs. Latency at these concurrencies is queueing for that
CPU. An application whose requests do more of their own work, or wait on a database across a
network, loses proportionally less: a request that costs 1 ms of CPU loses about 12 %, and a request
that is not CPU-bound mostly sees the +40–50 µs per statement in its latency. The ranges over rounds
were narrow (Node 22, concurrency 16: 3 929–4 258 enabled, 6 838–8 017 disabled).

### Dashboard (P1)

`bench:dashboard-polling`, worst-case store (5 000 distinct ≈ 2 000-character statements, changing
under load), 16 application clients; two runs per Node version.

| Scenario | Node 22, runs 1 / 2 | Node 24, runs 1 / 2 |
|---|---|---|
| no dashboard: app p99 ms; loop delay max ms | 2.69 / 2.67; 19.2 / 21.0 | 4.47 / 4.41; 16.1 / 4.8 |
| 3 clients every 1 s: app p99 ms; loop delay max ms | 2.72 / 2.66; 39.0 / 38.2 | 3.69 / 3.70; 35.3 / 34.7 |
| 3 clients every 1 s: builds/s; build time per build | 1.0; 16–17 ms (1.6–1.7 % of wall time) | 1.0; 20–21 ms (2.0–2.1 %) |
| 3 clients every 5 s (UI): app p99 ms | 2.74 / 2.57 | 3.75 / 3.59 |
| 8 authenticated clients back to back: app req/s; 429s | 9 801 / 9 851; 26 237 / 26 097 | 8 254 / 8 283; 25 538 / 25 501 |
| 8 unauthenticated clients back to back (HTTP floor): app req/s | 9 906 / 9 897 | 8 351 / 8 615 |
| cached snapshot body | 1.70 MB | 1.70 MB |

`bench:dashboard` (the CI step, worst-case live data): uncached snapshot p95 21.3–21.7 ms on Node 22
and 22.8 ms on Node 24. `bench:micro` (a full store, nothing else running): 4.5–10.0 ms (Node 22) and
4.1–7.3 ms (Node 24) per uncached snapshot.

Every P1 criterion of the release criteria holds in the Linux VM: at most one build per second for any
number of clients; application p99 with three dashboards polling every second within the
no-dashboard runs (Node 22: 2.66–2.72 ms against 2.67–2.69 ms, at most 0.03 ms above and well inside
the ±0.1 ms that separates the other scenarios; Node 24: 3.69–3.70 ms, below 4.41–4.47 ms); the authenticated flood costs about what an unauthenticated
flood costs (8 254–9 851 against 8 351–9 906 requests/s); one cached snapshot of at most 1.70 MB;
`429` beyond the rate limit. **A build pauses the event loop for 16–23 ms here**, and the largest loop
delay with dashboards open was 35–39 ms against 5–21 ms without: "tens of milliseconds", as
documented, between the reference desktop (13–25 ms per build) and GitHub's shared runners (up to
52 ms).

### Memory under sustained volume

`bench:memory`: pg pool, concurrency 8, one request scope per statement, default limits (5 000
events); heap after a full GC and the resident set size (RSS) at the same moment. 1 280 000 statements
per scenario.

| Scenario | Heap after GC (5 000 → 1 280 000) | RSS, MB: 40 000 → 320 000 → 1 280 000 | V8 reserved heap at the end |
|---|---|---|---|
| Node 22, disabled | 6.7 → 6.7 MB | 69.6 → 90.9 → 96.2 | 40 MB |
| Node 22, enabled, 20 shapes | 9.8 → 9.1 MB | 123.7 → 124.7 → 124.7 | 43 MB |
| Node 22, enabled, a distinct shape per statement | 11.3 → 10.7 MB | 132.9 → 133.2 → 133.0 | 45 MB |
| Node 22, enabled, distinct ~1 KB statements | 15.3 → 14.8 MB | 180.6 → 181.7 → 181.7 | 49 MB |
| Node 24, disabled | 7.3 → 7.3 MB | 77.9 → 101.0 → 184.9 | 137 MB |
| Node 24, enabled, 20 shapes | 10.4 → 9.4 MB | 220.1 → 221.9 → 224.2 | 140 MB |
| Node 24, enabled, a distinct shape per statement | 11.9 → 11.1 MB | 227.6 → 240.7 → 251.5 | 141 MB |
| Node 24, enabled, distinct ~1 KB statements | 15.8 → 15.1 MB | 286.7 → 288.7 → 289.1 | 145 MB |

- **The retained data is bounded and flat:** the heap after GC rises by 3–9 MB until the store is full
  (as on Windows: 4–9 MB) and stays flat, slightly lower, for 1.28 million statements.
- **RSS is the larger, operator-visible cost and was not measured before.** With SQLOrbit enabled RSS
  plateaus at 125–182 MB on Node 22 (96 MB disabled) and 224–289 MB on Node 24, against a disabled
  process that grows from 101 to 185 MB over the same run. Most of the difference is V8's reserved heap
  and memory the allocator keeps after the allocation churn of normalizing every statement, not
  retained data: the reserve reaches its plateau after about 10 000 statements with SQLOrbit and keeps
  growing slowly without it.
- **No sustained growth:** every enabled scenario is flat within about 4 MB from 40 000 statements on,
  except Node 24 with a distinct shape per statement, which rose 228 → 251 MB up to 640 000 statements
  and then by 0.1 MB in the last 640 000.

### Comparison with the Windows figures

| What | Windows (desktop, Node 22) | Linux VM (same desktop), Node 22 and 24 | Range covering both |
|---|---|---|---|
| CPU per recorded statement, PostgreSQL and MariaDB, one adapter | +26 to +58 µs | +25 to +60 µs | **about 25–60 µs** |
| CPU per statement, overlapping adapters (builder + driver) | +33 to +52 µs | +32 to +85 µs (Prisma + pg) | 30–85 µs |
| CPU per statement, SQLite | +10 to +15 µs | +9 to +14 µs | 9–15 µs |
| Sequential latency, median | +34 to +96 µs | +23 to +80 µs | about 25–95 µs |
| Throughput of a saturated process, concurrency 8 and 32 | −16 to −31 % | −28 to −55 % | **−16 to −55 %**: depends on what else the process spends per query |
| Throughput of a saturated process, SQLite | −38 to −42 % | −38 to −53 % | −38 to −53 % |
| HTTP requests/s, 3 statements per request, saturated | −27 % (+140–152 µs CPU per request) | −42 to −46 % (+123–134 µs) | −27 to −46 % |
| Heap after GC | +4 to +9 MB, flat | +3 to +9 MB, flat | +3 to +9 MB |
| Resident memory | not measured | Node 22: +28 to +86 MB; Node 24: +120 to +188 MB after 320 000 statements, +39 to +104 MB after 1.28 million (its disabled baseline keeps growing) | Linux only |
| Uncached snapshot, worst-case live data | 13–25 ms | 16–23 ms | 13–25 ms on this hardware; up to 52 ms on shared CI runners |
| `normalizeSql`, 1 KB | ≈ 26 µs | 22–24 µs | 22–26 µs |

The rule of thumb **"2.5–6 % of one core per 1 000 recorded statements per second"** holds in every
environment measured (up to 8.5 % for Prisma with pg on the same pool). Node 24 runs the baseline
faster than Node 22 and SQLOrbit at about the same cost, so the relative loss is a few points larger.

## Linux: dashboard load on CI runners (informational)

The CI workflow runs `npm run bench:dashboard` (5 s per scenario) on GitHub's shared Linux runners.
One run (a development commit,
production hardening steps 1–4), 16 application clients, 5 000 retained events:

| Data | Dashboards | Node 22: app p99; snapshot p50 / p95 | Node 24: app p99; snapshot p50 / p95 |
|---|---|---|---|
| worst, live | none | 12.6 ms; – | 12.7 ms; – |
| worst, live | 1 every 5 s | 11.1 ms; 33.1 ms (1 build) | 12.4 ms; 23.6 ms (1 build) |
| worst, live | 3 every 1 s | 14.3 ms; 16.6 / 51.7 ms | 14.7 ms; 12.8 / 131.3 ms |
| typical, live | 3 every 1 s | 13.0 ms; 6.2 / 26.2 ms | 12.5 ms; 7.8 / 24.9 ms |

Shared runners are noisy (baseline p99 is about twice the desktop's) and each scenario has only 15
polls, so these are indications, not measurements of record. They show that snapshot builds take
1.5–2× longer than on the reference desktop, with rare outliers, which is why the P1 figures in
the release criteria name their machine. Per-query overhead on Linux with Node 22 and 24 is in "Linux VM
measurements" above (release gate G6); shared runners were not used for it.

## Investigated

| Observation | Finding | Change |
|---|---|---|
| HTTP requests/s −27 % | CPU-bound server; ≈ 50 µs CPU per statement added, consistent with the adapter benchmark | none (documented) |
| pg adds more CPU per query than most builders (+58 vs +26–42 µs) | SQLOrbit's own code ≈ 23 µs per statement (profile); `AsyncResource.bind` per checkout ≈ 2 µs and needed for correct attribution (pg-pool serves queued checkouts in another request's context); retention-driven GC rejected | none |
| pg enabled p99 1 505 µs | one warming-up round (3 089 µs); other rounds like disabled | none |
| Hashing ≈ 13 µs per statement (fingerprint + parameter HMAC) | the largest single cost; the HMAC is the security control that keeps parameter values out of memory | not changed in this phase; for the independent security review to weigh. **Corrected in phase 4:** ≈ 3 µs measured in isolation (see above); no change recommended |
