#!/usr/bin/env node
/**
 * Starts a disposable MariaDB container (random password, random loopback
 * port, tmpfs storage), runs the given command with SO_TEST_DB_* variables
 * set, then removes the container. Nothing is persisted.
 *
 *   node tests/support/run-with-mariadb.mjs <command> [args...]
 *
 * To use an existing database instead, set SO_TEST_DB_HOST, SO_TEST_DB_PORT,
 * SO_TEST_DB_USER, SO_TEST_DB_PASSWORD and SO_TEST_DB_NAME; no container is started.
 */
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';

const IMAGE = process.env.SO_TEST_DB_IMAGE ?? 'mariadb:11.4';
const [cmd, ...args] = process.argv.slice(2);
if (!cmd) {
  console.error('usage: run-with-mariadb.mjs <command> [args...]');
  process.exit(2);
}

function docker(...a) {
  return execFileSync('docker', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function startContainer() {
  const name = `sqlorbit-it-${randomBytes(4).toString('hex')}`;
  const password = randomBytes(18).toString('base64url');
  docker(
    'run', '-d', '--rm', '--name', name,
    '-e', 'MARIADB_DATABASE=sqlorbit_it',
    '-e', 'MARIADB_USER=sqlorbit_it',
    '-e', `MARIADB_PASSWORD=${password}`,
    '-e', 'MARIADB_RANDOM_ROOT_PASSWORD=1',
    '-p', '127.0.0.1::3306',
    '--tmpfs', '/var/lib/mysql',
    '--health-cmd', 'healthcheck.sh --connect --innodb_initialized',
    '--health-interval', '1s', '--health-retries', '120',
    IMAGE,
  );
  const deadline = Date.now() + 120_000;
  for (;;) {
    const status = docker('inspect', '--format', '{{.State.Health.Status}}', name);
    if (status === 'healthy') break;
    if (Date.now() > deadline) throw new Error(`MariaDB container ${name} did not become healthy (status: ${status})`);
    await sleep(1000);
  }
  const port = docker('port', name, '3306/tcp').split('\n')[0].split(':').pop();
  return { name, env: { SO_TEST_DB_HOST: '127.0.0.1', SO_TEST_DB_PORT: port, SO_TEST_DB_USER: 'sqlorbit_it', SO_TEST_DB_PASSWORD: password, SO_TEST_DB_NAME: 'sqlorbit_it' } };
}

let container;
const cleanup = () => {
  if (!container) return;
  try {
    docker('rm', '-f', container.name);
  } catch {
    /* already gone */
  }
  container = undefined;
};
process.on('SIGINT', () => (cleanup(), process.exit(130)));
process.on('SIGTERM', () => (cleanup(), process.exit(143)));

let env = { ...process.env };
if (!process.env.SO_TEST_DB_HOST) {
  const t0 = Date.now();
  container = await startContainer();
  env = { ...env, ...container.env };
  console.log(`[run-with-mariadb] ${IMAGE} ready on 127.0.0.1:${container.env.SO_TEST_DB_PORT} in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
}

// On Windows a shell is needed to run npm.cmd; quote arguments so paths with spaces survive.
const win = process.platform === 'win32';
const quote = (a) => (win && /[\s&()]/.test(a) && !/^".*"$/.test(a) ? `"${a}"` : a);
const child = spawn(quote(cmd), args.map(quote), { stdio: 'inherit', env, shell: win });
child.on('exit', (code, signal) => {
  cleanup();
  process.exit(code ?? (signal ? 1 : 0));
});
