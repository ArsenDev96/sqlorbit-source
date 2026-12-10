/**
 * Node test-runner reporter for the database-coverage gate (CI-1): one JSON line per finished test or suite, with its file, kind and skip or
 * todo reason. A suite skipped at describe level is reported here once, with its reason; Node's own summary does not count it as skipped.
 * Used by tests/support/db-coverage.mjs; not meant to be read by people.
 */
export default async function* dbCoverageReporter(source) {
  for await (const event of source) {
    if (event.type !== 'test:pass' && event.type !== 'test:fail') continue;
    const d = event.data;
    yield `${JSON.stringify({
      outcome: event.type === 'test:pass' ? 'pass' : 'fail',
      kind: d.details?.type === 'suite' ? 'suite' : 'test',
      file: d.file ?? null,
      name: d.name,
      nesting: d.nesting,
      skip: d.skip === undefined || d.skip === false ? null : String(d.skip === true ? '' : d.skip),
      todo: d.todo === undefined || d.todo === false ? null : String(d.todo === true ? '' : d.todo),
    })}\n`;
  }
}
