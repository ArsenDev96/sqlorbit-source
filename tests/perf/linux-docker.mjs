#!/usr/bin/env node
/**
 * Runs benchmark commands on Linux: Node.js in a container next to PostgreSQL 17 and MariaDB 11.4
 * containers on one private Docker network (no published ports), from a clean `git archive` of HEAD
 * installed with `npm ci` inside the container. Records the environment, the logs and the raw result
 * files, then removes every container. Commit benchmark changes first: only HEAD is measured.
 *
 *   node tests/perf/linux-docker.mjs [--node 22.22.3] [--env NAME=value ...] [npm-script ...]
 *   default scripts: bench:adapters bench:http bench:memory bench:dashboard-polling
 *   e.g. node tests/perf/linux-docker.mjs --node 24 --env SO_BENCH_MEMORY_QUERIES=320000 bench:memory
 *
 * Results: tests/perf/.results/linux/node-<version>-<timestamp>/ (environment.txt, <n>-<script>.log and
 * the raw JSON a benchmark writes). Docker's host decides what "Linux" means: with Docker Desktop on
 * Windows or macOS it is a Linux VM on the desktop, not a native Linux host; environment.txt records
 * the kernel, CPU and limits seen inside the container.
 */
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createWriteStream, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, platform, release, totalmem } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const args = process.argv.slice(2);
let nodeVersion = '22.22.3';
const extraEnv = [];
const scripts = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--node') nodeVersion = args[++i];
  else if (args[i] === '--env') extraEnv.push(args[++i]);
  else scripts.push(args[i]);
}
if (!scripts.length) scripts.push('bench:adapters', 'bench:http', 'bench:memory', 'bench:dashboard-polling');

const docker = (...a) => execFileSync('docker', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const id = randomBytes(3).toString('hex');
const net = `sqlorbit-bench-${id}`;
const pgName = `sqlorbit-bench-pg-${id}`;
const mariaName = `sqlorbit-bench-maria-${id}`;
const nodeName = `sqlorbit-bench-node-${id}`;
const image = `node:${nodeVersion}-bookworm`;
const password = randomBytes(18).toString('base64url');
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const out = join(repo, 'tests', 'perf', '.results', 'linux', `node-${nodeVersion}-${stamp}`);
const tar = join(repo, 'tests', 'perf', '.results', `src-${id}.tar`);
const created = [];

function cleanup() {
  for (const name of created.reverse()) {
    try {
      if (name === net) docker('network', 'rm', net);
      else docker('rm', '-f', name);
    } catch {
      // already gone
    }
  }
  rmSync(tar, { force: true });
}
process.on('SIGINT', () => {
  cleanup();
  process.exit(130);
});

async function waitHealthy(name) {
  for (const deadline = Date.now() + 180_000; Date.now() < deadline; await new Promise((r) => setTimeout(r, 1000))) {
    if (docker('inspect', '--format', '{{.State.Health.Status}}', name) === 'healthy') return;
  }
  throw new Error(`${name} did not become healthy`);
}

/** Runs a shell command in the Node container; output goes to the console and, if given, a log file. */
function exec(command, { env = [], log } = {}) {
  return new Promise((resolveExit, reject) => {
    const child = spawn('docker', ['exec', ...env.flatMap((e) => ['-e', e]), nodeName, 'sh', '-c', command], { stdio: ['ignore', 'pipe', 'pipe'] });
    const file = log ? createWriteStream(log) : undefined;
    for (const stream of [child.stdout, child.stderr]) {
      stream.on('data', (d) => {
        process.stdout.write(d);
        file?.write(d);
      });
    }
    child.on('error', reject);
    child.on('close', (code) => {
      file?.end();
      resolveExit(code);
    });
  });
}

async function main() {
  mkdirSync(out, { recursive: true });
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
  const dirty = execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], { cwd: repo, encoding: 'utf8' }).trim();
  execFileSync('git', ['archive', '--format=tar', '-o', tar, 'HEAD'], { cwd: repo });

  docker('network', 'create', net);
  created.push(net);
  docker('run', '-d', '--rm', '--name', pgName, '--network', net,
    '-e', 'POSTGRES_DB=sqlorbit_it', '-e', 'POSTGRES_USER=sqlorbit_it', '-e', `POSTGRES_PASSWORD=${password}`,
    '--tmpfs', '/var/lib/postgresql/data',
    '--health-cmd', 'pg_isready -h 127.0.0.1 -U sqlorbit_it -d sqlorbit_it', '--health-interval', '1s', '--health-retries', '120',
    'postgres:17');
  created.push(pgName);
  docker('run', '-d', '--rm', '--name', mariaName, '--network', net,
    '-e', 'MARIADB_DATABASE=sqlorbit_it', '-e', 'MARIADB_USER=sqlorbit_it', '-e', `MARIADB_PASSWORD=${password}`, '-e', 'MARIADB_RANDOM_ROOT_PASSWORD=1',
    '--tmpfs', '/var/lib/mysql',
    '--health-cmd', 'healthcheck.sh --connect --innodb_initialized', '--health-interval', '1s', '--health-retries', '120',
    'mariadb:11.4');
  created.push(mariaName);
  docker('run', '-d', '--rm', '--name', nodeName, '--network', net, '-e', 'CHECKPOINT_DISABLE=1', image, 'sleep', 'infinity');
  created.push(nodeName);
  await Promise.all([waitHealthy(pgName), waitHealthy(mariaName)]);

  docker('cp', tar, `${nodeName}:/tmp/src.tar`);
  const installed = await exec('mkdir -p /app && tar -xf /tmp/src.tar -C /app && cd /app && npm ci --no-audit --no-fund --loglevel=error', { log: join(out, 'install.log') });
  if (installed !== 0) throw new Error('npm ci failed in the container');

  const inside = docker('exec', nodeName, 'sh', '-c', [
    'echo "kernel: $(uname -srm)"',
    'echo "distribution: $(. /etc/os-release && echo $PRETTY_NAME)"',
    'echo "cpu: $(grep -m1 "model name" /proc/cpuinfo | cut -d: -f2 | sed "s/^ //")"',
    'echo "cpus visible: $(nproc)"',
    'echo "cgroup cpu.max: $(cat /sys/fs/cgroup/cpu.max 2>/dev/null || echo n/a)"',
    'echo "cgroup memory.max: $(cat /sys/fs/cgroup/memory.max 2>/dev/null || echo n/a)"',
    'echo "memory: $(free -m | awk \'/Mem:/ {print $2 " MB total, " $7 " MB available"}\')"',
    'echo "node: $(node -v), npm $(npm -v)"',
  ].join('; '));
  const env = [
    `image: ${image} (${docker('image', 'inspect', '--format', '{{index .RepoDigests 0}}', image)})`,
    `postgres: ${docker('exec', pgName, 'postgres', '--version')} (postgres:17, ${docker('image', 'inspect', '--format', '{{index .RepoDigests 0}}', 'postgres:17')})`,
    `mariadb: ${docker('exec', mariaName, 'mariadbd', '--version')} (mariadb:11.4, ${docker('image', 'inspect', '--format', '{{index .RepoDigests 0}}', 'mariadb:11.4')})`,
    `database placement: separate containers on the same Docker network (${net}, bridge), same host`,
    `docker: ${docker('info', '--format', '{{.OperatingSystem}}, kernel {{.KernelVersion}}, {{.NCPU}} CPUs, {{.MemTotal}} bytes, server {{.ServerVersion}}')}`,
    `docker host OS: ${platform()} ${release()}, ${cpus()[0]?.model} (${cpus().length} logical CPUs), ${(totalmem() / 1024 ** 3).toFixed(1)} GiB`,
    `commit: ${head}${dirty ? ' (working tree had uncommitted changes; only HEAD was measured)' : ''}`,
    `scripts: ${scripts.join(' ')}`,
    `extra environment: ${extraEnv.join(' ') || 'none'}`,
    `started: ${new Date().toISOString()}`,
  ];
  writeFileSync(join(out, 'environment.txt'), `${inside}\n${env.join('\n')}\n`);
  console.log(`\n${inside}\n${env.join('\n')}\n`);

  const dbEnv = [
    `SO_TEST_PG_HOST=${pgName}`, 'SO_TEST_PG_PORT=5432', 'SO_TEST_PG_USER=sqlorbit_it', `SO_TEST_PG_PASSWORD=${password}`, 'SO_TEST_PG_NAME=sqlorbit_it',
    `SO_TEST_DB_HOST=${mariaName}`, 'SO_TEST_DB_PORT=3306', 'SO_TEST_DB_USER=sqlorbit_it', `SO_TEST_DB_PASSWORD=${password}`, 'SO_TEST_DB_NAME=sqlorbit_it',
  ];
  let failed = 0;
  for (const [index, script] of scripts.entries()) {
    console.log(`\n=== npm run ${script} (Node ${nodeVersion}, Linux container)`);
    const t0 = Date.now();
    const code = await exec(`cd /app && npm run ${script}`, { env: [...dbEnv, ...extraEnv], log: join(out, `${index + 1}-${script.replace(':', '-')}.log`) });
    console.log(`=== ${script}: exit ${code} after ${((Date.now() - t0) / 1000).toFixed(0)} s`);
    if (code !== 0) failed++;
  }
  try {
    docker('cp', `${nodeName}:/app/tests/perf/.results/.`, join(out, 'raw'));
  } catch {
    // the scripts run wrote no raw files
  }
  writeFileSync(join(out, 'environment.txt'), `${inside}\n${env.join('\n')}\nfinished: ${new Date().toISOString()}\n`);
  console.log(`\nresults: ${out}`);
  return failed;
}

main()
  .then((failed) => {
    cleanup();
    process.exit(failed ? 1 : 0);
  })
  .catch((err) => {
    console.error(err);
    cleanup();
    process.exit(1);
  });
