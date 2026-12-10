import { readdirSync, rmSync } from 'node:fs';
// Every workspace package's build output, so a package added later is cleaned too.
const packages = readdirSync('packages', { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => `packages/${d.name}`);
const work = readdirSync('tests/install', { withFileTypes: true }).filter((d) => d.isDirectory() && d.name.startsWith('.work')).map((d) => `tests/install/${d.name}`);
const paths = [
  '.test-build',
  ...packages.flatMap((p) => [`${p}/dist`, `${p}/tsconfig.tsbuildinfo`]),
  ...work,
  'examples/nestjs-typeorm-mariadb/dist', 'tests/compat/.work', 'tests/e2e/test-results', 'tests/.prisma-generated',
];
for (const p of paths) rmSync(p, { recursive: true, force: true });
console.log('cleaned');
