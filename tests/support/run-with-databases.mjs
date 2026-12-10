#!/usr/bin/env node
/**
 * Starts disposable MariaDB and PostgreSQL containers in parallel (random
 * passwords, random loopback ports, tmpfs storage), runs the given command with
 * SO_TEST_DB_* (MariaDB) and SO_TEST_PG_* (PostgreSQL) variables set, then
 * removes both containers. Nothing is persisted.
 *
 *   node tests/support/run-with-databases.mjs <command> [args...]
 *
 * Existing databases: set SO_TEST_DB_HOST (and the other SO_TEST_DB_* variables)
 * and/or SO_TEST_PG_HOST, SO_TEST_PG_PORT, SO_TEST_PG_USER, SO_TEST_PG_PASSWORD,
 * SO_TEST_PG_NAME; no container is started for a database that is configured.
 * SO_TEST_DATABASES=postgres (or mariadb) starts only that one.
 *
 *   node tests/support/run-with-databases.mjs --mysql <command> [args...]
 *
 * starts MySQL instead of MariaDB (SO_TEST_DB_IMAGE, default mysql:8.4; mysql:8.0 or an image pinned by digest), for the integration
 * suite's MySQL profile (`npm run test:integration:mysql`). Without --mysql a MySQL image is refused, and with it a MariaDB one, so that the
 * coverage profile the command names always matches the server that is started.
 */
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';

const argv = process.argv.slice(2);
const MYSQL = argv[0] === '--mysql';
if (MYSQL) argv.shift();
const MARIADB_IMAGE = process.env.SO_TEST_DB_IMAGE ?? (MYSQL ? 'mysql:8.4' : 'mariadb:11.4');
const POSTGRES_IMAGE = process.env.SO_TEST_PG_IMAGE ?? 'postgres:17';
const [cmd, ...args] = argv;
if (!cmd) {
  console.error('usage: run-with-databases.mjs [--mysql] <command> [args...]');
  process.exit(2);
}
const isMysqlImage = /^mysql[:@]/.test(MARIADB_IMAGE);
if (MYSQL !== isMysqlImage) {
  console.error(`[run-with-databases] ${MARIADB_IMAGE}: ${MYSQL ? 'not a MySQL image (--mysql runs the MySQL profile)' : 'a MySQL image; run it with --mysql (npm run test:integration:mysql)'}`);
  process.exit(2);
}

function docker(...a) {
  return execFileSync('docker', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/** Like docker(), with extra environment: a value passed as `-e NAME` (no "=") is read from it, so it is on no command line. */
function dockerWithEnv(env, ...a) {
  return execFileSync('docker', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env } }).trim();
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const containers = [];
const wanted = (process.env.SO_TEST_DATABASES ?? 'mariadb,postgres').split(',').map((s) => s.trim());

async function waitHealthy(name, label, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const status = docker('inspect', '--format', '{{.State.Health.Status}}', name);
    if (status === 'healthy') return;
    if (Date.now() > deadline) throw new Error(`${label} container ${name} did not become healthy (status: ${status})`);
    await sleep(1000);
  }
}

async function startMariaDb() {
  const name = `sqlorbit-it-${randomBytes(4).toString('hex')}`;
  const password = randomBytes(18).toString('base64url');
  docker(
    'run', '-d', '--rm', '--name', name,
    '-e', 'MARIADB_DATABASE=sqlorbit_it', '-e', 'MARIADB_USER=sqlorbit_it',
    '-e', `MARIADB_PASSWORD=${password}`, '-e', 'MARIADB_RANDOM_ROOT_PASSWORD=1',
    '-p', '127.0.0.1::3306', '--tmpfs', '/var/lib/mysql',
    '--health-cmd', 'healthcheck.sh --connect --innodb_initialized',
    '--health-interval', '1s', '--health-retries', '120',
    MARIADB_IMAGE,
  );
  containers.push(name);
  await waitHealthy(name, 'MariaDB');
  const port = docker('port', name, '3306/tcp').split('\n')[0].split(':').pop();
  return { SO_TEST_DB_HOST: '127.0.0.1', SO_TEST_DB_PORT: port, SO_TEST_DB_USER: 'sqlorbit_it', SO_TEST_DB_PASSWORD: password, SO_TEST_DB_NAME: 'sqlorbit_it' };
}

async function startMysql() {
  const name = `sqlorbit-it-${randomBytes(4).toString('hex')}`;
  const password = randomBytes(18).toString('base64url');
  // The password reaches Docker and the health check through the environment only, never a command line.
  dockerWithEnv(
    { MYSQL_PASSWORD: password },
    'run', '-d', '--rm', '--name', name,
    '-e', 'MYSQL_DATABASE=sqlorbit_it', '-e', 'MYSQL_USER=sqlorbit_it', '-e', 'MYSQL_PASSWORD', '-e', 'MYSQL_RANDOM_ROOT_PASSWORD=1',
    '-p', '127.0.0.1::3306', '--tmpfs', '/var/lib/mysql',
    '--health-cmd', 'MYSQL_PWD="$MYSQL_PASSWORD" mysql -h127.0.0.1 -usqlorbit_it -e "SELECT 1" sqlorbit_it',
    '--health-interval', '1s', '--health-retries', '240',
    MARIADB_IMAGE,
  );
  containers.push(name);
  await waitHealthy(name, 'MySQL', 240_000);
  const port = docker('port', name, '3306/tcp').split('\n')[0].split(':').pop();
  return { SO_TEST_DB_HOST: '127.0.0.1', SO_TEST_DB_PORT: port, SO_TEST_DB_USER: 'sqlorbit_it', SO_TEST_DB_PASSWORD: password, SO_TEST_DB_NAME: 'sqlorbit_it' };
}

async function startPostgres() {
  const name = `sqlorbit-pg-${randomBytes(4).toString('hex')}`;
  const password = randomBytes(18).toString('base64url');
  docker(
    'run', '-d', '--rm', '--name', name,
    '-e', 'POSTGRES_DB=sqlorbit_it', '-e', 'POSTGRES_USER=sqlorbit_it', '-e', `POSTGRES_PASSWORD=${password}`,
    '-p', '127.0.0.1::5432', '--tmpfs', '/var/lib/postgresql/data',
    // TCP check: the image's initialization server listens only on a Unix socket.
    '--health-cmd', 'pg_isready -h 127.0.0.1 -U sqlorbit_it -d sqlorbit_it',
    '--health-interval', '1s', '--health-retries', '120',
    POSTGRES_IMAGE,
  );
  containers.push(name);
  await waitHealthy(name, 'PostgreSQL');
  const port = docker('port', name, '5432/tcp').split('\n')[0].split(':').pop();
  return { SO_TEST_PG_HOST: '127.0.0.1', SO_TEST_PG_PORT: port, SO_TEST_PG_USER: 'sqlorbit_it', SO_TEST_PG_PASSWORD: password, SO_TEST_PG_NAME: 'sqlorbit_it' };
}

const cleanup = () => {
  for (const name of containers.splice(0)) {
    try {
      docker('rm', '-f', name);
    } catch {
      /* already gone */
    }
  }
};
process.on('SIGINT', () => (cleanup(), process.exit(130)));
process.on('SIGTERM', () => (cleanup(), process.exit(143)));

let env = { ...process.env };
try {
  const t0 = Date.now();
  const started = await Promise.all([
    process.env.SO_TEST_DB_HOST || !wanted.includes('mariadb') ? {} : MYSQL ? startMysql() : startMariaDb(),
    process.env.SO_TEST_PG_HOST || !wanted.includes('postgres') ? {} : startPostgres(),
  ]);
  for (const e of started) env = { ...env, ...e };
  if (containers.length) console.log(`[run-with-databases] ${containers.length} container(s) ready in ${((Date.now() - t0) / 1000).toFixed(1)} s (${MYSQL ? 'MySQL' : 'MariaDB'} :${env.SO_TEST_DB_PORT}, PostgreSQL :${env.SO_TEST_PG_PORT})`);
} catch (err) {
  cleanup();
  console.error(`[run-with-databases] ${err.message}`);
  process.exit(1);
}

const win = process.platform === 'win32';
const quote = (a) => (win && /[\s&()]/.test(a) && !/^".*"$/.test(a) ? `"${a}"` : a);
const child = spawn(quote(cmd), args.map(quote), { stdio: 'inherit', env, shell: win });
child.on('exit', (code, signal) => {
  cleanup();
  process.exit(code ?? (signal ? 1 : 0));
});
