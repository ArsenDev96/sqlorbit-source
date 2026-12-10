#!/usr/bin/env node
/**
 * Generates the Prisma clients used by tests/integration/prisma.test.ts with the Prisma CLI
 * installed in <project dir> (default: the repository), into <out dir> (default: tests/.prisma-generated):
 *
 *   pg/          provider postgresql (Prisma 6: engineType = "client")
 *   mysql/       provider mysql      (Prisma 6: engineType = "client")
 *   pg-library/  Prisma 6 only: provider postgresql with Prisma 6's default (Rust) engine
 *
 *   node tests/support/prisma-generate.mjs [<out dir>] [<project dir>]
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const out = resolve(process.argv[2] ?? join(repo, 'tests', '.prisma-generated'));
const project = resolve(process.argv[3] ?? repo);
const version = JSON.parse(readFileSync(join(project, 'node_modules', 'prisma', 'package.json'), 'utf8')).version;
const major = Number(version.split('.')[0]);
const win = process.platform === 'win32';

const MODELS = `
model Item {
  id     Int     @id
  name   String  @unique
  secret String?
  tags   Tag[]
  @@map("pl_item")
}

model Tag {
  id     Int    @id
  itemId Int    @map("item_id")
  label  String
  item   Item   @relation(fields: [itemId], references: [id])
  @@map("pl_tag")
}
`;

const variants = [
  { name: 'pg', provider: 'postgresql', engine: major === 6 ? 'client' : undefined },
  { name: 'mysql', provider: 'mysql', engine: major === 6 ? 'client' : undefined },
  ...(major === 6 ? [{ name: 'pg-library', provider: 'postgresql', engine: undefined }] : []),
];

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
for (const v of variants) {
  const output = join(out, v.name).replace(/\\/g, '/');
  // Prisma 7 takes the connection URL from prisma.config.ts or the adapter, never from the schema.
  const url = major === 6 ? `\n  url      = "${v.provider}://unused@localhost/unused"` : '';
  const schema = `generator client {
  provider = "prisma-client-js"
  output   = "${output}"${v.engine ? `\n  engineType = "${v.engine}"` : ''}
}

datasource db {
  provider = "${v.provider}"${url}
}
${MODELS}`;
  const file = join(out, `schema-${v.name}.prisma`);
  writeFileSync(file, schema);
  const cli = join(project, 'node_modules', '.bin', win ? 'prisma.cmd' : 'prisma');
  // Windows needs a shell for .cmd files, and quotes for paths with spaces.
  const q = (s) => (win ? `"${s}"` : s);
  // No update check / usage telemetry from the Prisma CLI.
  const env = { ...process.env, CHECKPOINT_DISABLE: '1', PRISMA_HIDE_UPDATE_MESSAGE: '1' };
  execFileSync(q(cli), ['generate', '--schema', q(file)], { cwd: project, env, stdio: ['ignore', 'ignore', 'inherit'], shell: win });
  console.log(`[prisma-generate] prisma ${version}: ${v.name} -> ${output}`);
}
