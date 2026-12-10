#!/usr/bin/env node
/**
 * Summarizes a raw `bench:adapters` result file (tests/perf/.results/adapters-*.json) the way
 * PERFORMANCE.md reports it: for each enabled mode, paired per round against "disabled" (median of the
 * per-round differences, with their range):
 *   - Δ CPU µs per query at concurrency 8;
 *   - Δ p50 µs of sequential small operations;
 *   - throughput change at concurrency 8 and 32.
 *
 *   node tests/perf/summarize-adapters.mjs <adapters-….json> [...more files, summarized side by side]
 */
import { readFileSync } from 'node:fs';

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
const signed = (x, digits = 0) => `${x >= 0 ? '+' : '−'}${Math.abs(x).toFixed(digits)}`;
const range = (xs, digits = 0) => `${signed(Math.min(...xs), digits)} to ${signed(Math.max(...xs), digits)}`;
const LABELS = { postgres: 'PostgreSQL', mariadb: 'MariaDB', sqlite: 'SQLite' };

for (const file of process.argv.slice(2)) {
  const data = JSON.parse(readFileSync(file, 'utf8'));
  console.log(`\n${file}\nNode ${data.node} on ${data.platform}; ${data.rounds} rounds, ${data.durationMs} ms per concurrency level\n`);
  console.log('| Adapter (DB) | Mode | Δ CPU µs/query, c=8: median (range) | Δ p50 µs: median (range) | ops/s, c=8: median (range) | ops/s, c=32 |');
  console.log('|---|---|---|---|---|---|');
  for (const r of data.results) {
    const base = r.results.disabled;
    for (const mode of r.modes.filter((m) => m !== 'disabled')) {
      const m = r.results[mode];
      const rounds = base.throughput['8'].cpuUsPerOp.map((_, i) => i);
      const cpu = rounds.map((i) => m.throughput['8'].cpuUsPerOp[i] - base.throughput['8'].cpuUsPerOp[i]);
      const p50 = rounds.map((i) => (r.roundLatency[mode][i] - r.roundLatency.disabled[i]) * 1000);
      const ops = (c) => rounds.map((i) => (m.throughput[c].opsPerSec[i] / base.throughput[c].opsPerSec[i] - 1) * 100);
      const name = r.bench.replace(/-(mysql2|sqlite)$/, '');
      console.log(`| ${name} (${LABELS[r.db]}) | ${mode.replace('+', ' + ')} | ${signed(median(cpu))} (${range(cpu)}) | ${signed(median(p50))} (${range(p50)}) | ${signed(median(ops('8')))} % (${range(ops('8'))}) | ${signed(median(ops('32')))} % |`);
    }
  }
}
