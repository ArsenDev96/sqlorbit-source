#!/usr/bin/env node
/**
 * Runs tests/integration/encoding-live.test.ts and sql-mode-live.test.ts on every MariaDB and MySQL version SQLOrbit's encoding and quoting rules are verified on, one
 * disposable container at a time (random password, random loopback port, tmpfs storage, removed afterwards). A failure on one image does not stop the others. Exit code 1 if any failed.
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { runCoveredTests } from './db-coverage.mjs';

const IMAGES = (process.env.SO_TEST_ENCODING_IMAGES ?? 'mariadb:10.11,mariadb:11.4,mysql:8.0,mysql:8.4').split(',').map((s) => s.trim());
const TESTS = ['.test-build/tests/integration/encoding-live.test.js', '.test-build/tests/integration/sql-mode-live.test.js'];

const docker = (...a) => execFileSync('docker', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function start(image) {
  const name = `sqlorbit-it-${randomBytes(4).toString('hex')}`;
  const password = randomBytes(18).toString('base64url');
  const mariadb = image.startsWith('mariadb');
  const prefix = mariadb ? 'MARIADB' : 'MYSQL';
  docker(
    'run', '-d', '--rm', '--name', name,
    '-e', `${prefix}_DATABASE=sqlorbit_it`, '-e', `${prefix}_USER=sqlorbit_it`, '-e', `${prefix}_PASSWORD=${password}`, '-e', `${prefix}_RANDOM_ROOT_PASSWORD=1`,
    '-p', '127.0.0.1::3306', '--tmpfs', '/var/lib/mysql',
    '--health-cmd', mariadb ? 'healthcheck.sh --connect --innodb_initialized' : `mysql -h127.0.0.1 -usqlorbit_it -p${password} -e "SELECT 1" sqlorbit_it`,
    '--health-interval', '1s', '--health-retries', '240',
    image,
  );
  const deadline = Date.now() + 240_000;
  for (;;) {
    const status = docker('inspect', '--format', '{{.State.Health.Status}}', name);
    if (status === 'healthy') break;
    if (Date.now() > deadline) {
      docker('rm', '-f', name);
      throw new Error(`${image} did not become healthy (status: ${status})`);
    }
    await sleep(1000);
  }
  const port = docker('port', name, '3306/tcp').split('\n')[0].split(':').pop();
  return { name, env: { SO_TEST_DB_HOST: '127.0.0.1', SO_TEST_DB_PORT: port, SO_TEST_DB_USER: 'sqlorbit_it', SO_TEST_DB_PASSWORD: password, SO_TEST_DB_NAME: 'sqlorbit_it' } };
}

let failed = 0;
for (const image of IMAGES) {
  console.log(`\n[encoding] ${image}`);
  let container;
  try {
    container = await start(image);
    // CI-1: each image must execute its registered tests; MySQL may skip only the MariaDB-only checks (tests/ci/db-coverage.json).
    const profileName = image.startsWith('mariadb') ? 'encoding-mariadb' : 'encoding-mysql';
    if (runCoveredTests({ profileName, files: TESTS, env: { ...process.env, ...container.env } }) !== 0) {
      failed++;
      console.error(`[encoding] ${image}: failed`);
    }
  } catch (e) {
    failed++;
    console.error(`[encoding] ${image}: ${e.message}`);
  } finally {
    if (container) {
      try {
        docker('rm', '-f', container.name);
      } catch {
        // already gone
      }
    }
  }
}
console.log(`\n[encoding] ${IMAGES.length - failed} of ${IMAGES.length} images passed`);
process.exit(failed ? 1 : 0);
