import type { EndpointStats, FingerprintDetails, FingerprintStats, RequestDetails, Snapshot, Warning, WarningKind } from '@sqlorbit/core';
import { barChart, lineChart } from './charts';
import { append, clear, fmtDateTime, fmtInt, fmtMs, fmtTime, h } from './dom';
import { formatSql } from './sqlformat';

type Flag = 'all' | 'slow' | 'errors' | 'n1' | 'repeated';
type SortDir = 'asc' | 'desc';

const KIND: Record<WarningKind, { status: string; icon: string; label: string; short: string; flag: Flag }> = {
  'possible-n-plus-one': { status: 'warning', icon: '⚠', label: 'Possible N+1 (heuristic)', short: 'Possible N+1', flag: 'n1' },
  'query-error': { status: 'critical', icon: '✕', label: 'Error', short: 'Error', flag: 'errors' },
  'slow-query': { status: 'serious', icon: '◔', label: 'Slow', short: 'Slow', flag: 'slow' },
  'repeated-identical-query': { status: 'info', icon: '↻', label: 'Repeated (heuristic)', short: 'Repeated', flag: 'repeated' },
};
const KIND_ORDER: WarningKind[] = ['possible-n-plus-one', 'query-error', 'slow-query', 'repeated-identical-query'];

const state = {
  snapshot: undefined as Snapshot | undefined,
  auto: true,
  filter: { text: '', type: 'ALL', flag: 'all' as Flag, endpoint: 'ALL' },
  sort: { key: 'totalMs' as keyof FingerprintStats, dir: 'desc' as SortDir },
  epSort: { key: 'dbTimeMs' as keyof EndpointStats, dir: 'desc' as SortDir },
  showAllFindings: false,
};

const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
function scrollToId(id: string): void {
  document.getElementById(id)?.scrollIntoView({ behavior: reducedMotion.matches ? 'auto' : 'smooth', block: 'start' });
}

/** Per-browser UI preferences. Storage can be unavailable (private mode, blocked site data). */
const prefs = {
  get(key: string): string | null {
    try {
      return window.localStorage.getItem(`sqlorbit.${key}`);
    } catch {
      return null;
    }
  },
  set(key: string, value: string): void {
    try {
      window.localStorage.setItem(`sqlorbit.${key}`, value);
    } catch {
      /* ignore */
    }
  },
};

// ---------------------------------------------------------------- API

class AuthError extends Error {}

async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(path, {
    credentials: 'same-origin',
    cache: 'no-store',
    ...init,
    headers: { Accept: 'application/json', ...(init.method === 'POST' ? { 'x-sqlorbit-csrf': '1' } : {}), ...(init.headers ?? {}) },
  });
  if (res.status === 401) throw new AuthError('unauthorized');
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  return (await res.json()) as T;
}

function handleError(err: unknown): void {
  if (err instanceof AuthError) {
    window.location.href = 'login?error=expired';
    return;
  }
  ui.status.textContent = `Could not load data: ${err instanceof Error ? err.message : String(err)}`;
  ui.status.className = 'notice error-banner';
  ui.status.hidden = false;
}

// ---------------------------------------------------------------- building blocks

function chip(kind: WarningKind, short = false): HTMLElement {
  const k = KIND[kind];
  return h('span', { class: `chip ${k.status}`, title: k.label }, h('span', { class: 'icon', 'aria-hidden': 'true' }, k.icon), short ? k.short : k.label);
}

/** Says why a row's SQL stops where it does. Each reason means something different for what the row can be trusted for (D-4). */
function textLimitNote(st: { sqlTruncated: boolean; textLimit?: string }): string | null {
  switch (st.textLimit) {
    case 'query-length':
      return 'Only the copy shown here is shortened, to the configured maxQueryLength. SQLOrbit read the whole statement.';
    case 'input-length':
      return 'SQLOrbit read this statement only up to the configured maxInputLength. Statements that differ after that point share this row, so the N+1 and repeated-query checks do not read it.';
    case 'redacted':
      return 'The rest of this statement is redacted: what its quoting means depends on server settings SQLOrbit cannot see.';
    case 'encoding':
      return 'The rest of this statement is redacted: it reached a non-ASCII character. SQLOrbit cannot see a MariaDB or MySQL connection\'s character set, so what follows could not be read safely. Bound parameters keep such text out of the SQL.';
    default:
      return st.sqlTruncated ? 'This SQL is shortened.' : null;
  }
}

/** Marks a row whose SQL is fixed text, not a normalized statement. */
function withheldChip(): HTMLElement {
  return h('span', { class: 'chip info', 'data-testid': 'chip-withheld', title: 'SQLOrbit could not read this statement safely, so its text is withheld. This row is not one statement.' }, 'text withheld');
}

function kpi(id: Flag, label: string, dotClass: string): { el: HTMLButtonElement; value: HTMLElement; sub: HTMLElement } {
  const value = h('span', { class: 'kpi-value', 'data-testid': `kpi-${id}` }, '–');
  const sub = h('span', { class: 'kpi-sub' });
  const el = h(
    'button',
    { class: 'card kpi', type: 'button', 'aria-pressed': 'false', onclick: () => setFlag(state.filter.flag === id ? 'all' : id, true) },
    h('span', { class: 'kpi-label' }, h('span', { class: `dot ${dotClass}`, 'aria-hidden': 'true' }), label),
    value,
    sub,
  );
  return { el, value, sub };
}

function sortableHeader<K extends string>(label: string, key: K, current: () => { key: string; dir: SortDir }, onSort: (key: K) => void, numeric = true): HTMLTableCellElement {
  const th = h('th', { class: numeric ? 'num' : '', scope: 'col' }, h('button', { class: 'sort', type: 'button', 'data-key': `sort ${key}`, onclick: () => onSort(key) }, label));
  const cur = current();
  if (cur.key === key) th.setAttribute('aria-sort', cur.dir === 'asc' ? 'ascending' : 'descending');
  return th;
}

function caption(text: string): HTMLTableCaptionElement {
  return h('caption', { class: 'sr-only' }, text);
}

function chartCard(title: string, sub: string, ...content: Node[]): HTMLElement {
  return h('div', { class: 'card chart-card' }, h('h3', { class: 'chart-title' }, title), h('div', { class: 'chart-sub' }, sub), ...content);
}

// ---------------------------------------------------------------- skeleton

const ui = (() => {
  const app = document.getElementById('app')!;
  clear(app);
  const windowMeta = h('span', { class: 'meta window' });
  const updated = h('span', { class: 'meta', 'data-testid': 'updated' });
  const autoBox = h('input', { type: 'checkbox', checked: true, onchange: (e: Event) => (state.auto = (e.target as HTMLInputElement).checked) });
  const topbar = h(
    'header',
    { class: 'topbar' },
    h(
      'div',
      { class: 'topbar-inner' },
      h('div', { class: 'brand' }, h('span', { class: 'brand-mark', 'aria-hidden': 'true' }, 'SO'), 'SQLOrbit', h('span', { class: 'badge' }, 'development diagnostics')),
      windowMeta,
      h(
        'div',
        { class: 'toolbar' },
        updated,
        h('label', { class: 'toggle' }, autoBox, 'Auto-refresh'),
        h('button', { class: 'btn', type: 'button', onclick: () => void refresh() }, 'Refresh'),
        h('button', { class: 'btn ghost', type: 'button', onclick: () => void resetData() }, 'Clear data'),
        h('button', { class: 'btn ghost', type: 'button', onclick: () => void logout() }, 'Sign out'),
      ),
    ),
  );

  const status = h('div', { class: 'notice', hidden: true, role: 'alert' });
  // M4: says when the data is a sample or otherwise incomplete, and when SQL text is not retained (restricted capture).
  const coverage = h('div', { class: 'notice', hidden: true, 'data-testid': 'coverage' });
  // Open on first visit; the choice is remembered per browser.
  const notice = h(
    'details',
    { class: 'notice', open: prefs.get('noticeCollapsed') !== '1', 'data-testid': 'notice' },
    h('summary', {}, h('strong', {}, 'How to read these numbers')),
    h(
      'p',
      {},
      'Figures cover the retained window only (bounded in memory). Slow means "at or above the configured threshold", not "wrong". ',
      'N+1 and repeated-query warnings are heuristics based on SQL shape, counts and timing, never proof of a defect. ',
      'SQL is shown normalized: literal values and parameters are never collected.',
    ),
  );
  notice.addEventListener('toggle', () => prefs.set('noticeCollapsed', notice.open ? '0' : '1'));

  const kTotal = kpi('all', 'Total queries', 'series');
  const kSlow = kpi('slow', 'Slow queries', 'serious');
  const kN1 = kpi('n1', 'Possible N+1 (heuristic)', 'warning');
  const kErr = kpi('errors', 'Errors', 'critical');
  const kpis = h('div', { class: 'kpis' }, kTotal.el, kSlow.el, kN1.el, kErr.el);
  const secondary = h('div', { class: 'secondary-stats' });

  // Row 1: p95 over time + top problem endpoints.
  const timelineP95 = h('div', { class: 'chart', 'data-testid': 'duration-timeline' });
  const timelineTable = h('div', { class: 'table-wrap' });
  const problems = h('div', { class: 'table-wrap', 'data-testid': 'problem-endpoints' });
  const overview = h(
    'section',
    { class: 'overview-row', 'aria-label': 'Overview' },
    chartCard('p95 query duration over time', '95th percentile per interval, retained window', timelineP95, h('details', { class: 'table-view' }, h('summary', {}, 'Show as table'), timelineTable)),
    h(
      'div',
      { class: 'card panel' },
      h('div', { class: 'panel-head' }, h('h3', { class: 'chart-title' }, 'Top problem endpoints'), h('button', { class: 'link', type: 'button', onclick: () => scrollToId('endpoints') }, 'Full ranking')),
      h('div', { class: 'chart-sub' }, 'Endpoints with warnings, slow or failed queries'),
      problems,
    ),
  );

  // Findings: one compact row per warning; full evidence in the details drawer.
  const findingsMeta = h('span', { class: 'meta' });
  const findings = h('div', { class: 'card', 'data-testid': 'findings' });
  const findingsSection = h(
    'section',
    { 'aria-labelledby': 'findings-h', id: 'findings' },
    h('div', { class: 'section-head' }, h('h2', { id: 'findings-h' }, 'Findings'), findingsMeta),
    findings,
  );

  // Row 2: distribution + volume.
  const histo = h('div', { class: 'chart', 'data-testid': 'duration-histogram' });
  const histoTable = h('div', { class: 'table-wrap' });
  const timelineCount = h('div', { class: 'chart' });
  const durations = h(
    'section',
    { 'aria-labelledby': 'charts-h' },
    h('div', { class: 'section-head' }, h('h2', { id: 'charts-h' }, 'Query durations and volume')),
    h(
      'div',
      { class: 'charts' },
      chartCard('Duration distribution', 'Queries per duration range (ms; bucket upper bounds)', histo, h('details', { class: 'table-view' }, h('summary', {}, 'Show as table'), histoTable)),
      chartCard('Queries per interval', 'Number of captured queries per interval', timelineCount),
    ),
  );

  const endpointsTable = h('div', { class: 'table-wrap' });
  const endpointsSection = h(
    'section',
    { 'aria-labelledby': 'endpoints-h', id: 'endpoints' },
    h('div', { class: 'section-head' }, h('h2', { id: 'endpoints-h' }, 'Endpoint ranking'), h('span', { class: 'meta' }, 'Click an endpoint to filter the query list')),
    h('div', { class: 'card' }, endpointsTable),
  );

  const search = h('input', { type: 'search', placeholder: 'Filter SQL text…', 'aria-label': 'Filter SQL text', 'data-testid': 'query-search' });
  search.addEventListener('input', () => {
    state.filter.text = search.value;
    renderQueries();
  });
  const typeSelect = h('select', { 'aria-label': 'Statement type' });
  for (const t of ['ALL', 'SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRANSACTION', 'DDL', 'OTHER']) typeSelect.appendChild(h('option', { value: t }, t === 'ALL' ? 'All statement types' : t));
  typeSelect.addEventListener('change', () => {
    state.filter.type = typeSelect.value;
    renderQueries();
  });
  const flagSelect = h('select', { 'aria-label': 'Warning filter', 'data-testid': 'flag-filter' });
  for (const [v, label] of [
    ['all', 'All queries'],
    ['slow', 'Slow only'],
    ['errors', 'Errors only'],
    ['n1', 'Possible N+1 only'],
    ['repeated', 'Repeated only'],
  ] as const)
    flagSelect.appendChild(h('option', { value: v }, label));
  flagSelect.addEventListener('change', () => setFlag(flagSelect.value as Flag, false));
  const endpointSelect = h('select', { 'aria-label': 'Endpoint filter' });
  endpointSelect.addEventListener('change', () => {
    state.filter.endpoint = endpointSelect.value;
    renderQueries();
  });
  const filterCount = h('span', { class: 'filter-count', 'data-testid': 'query-count' });
  const queriesTable = h('div', { class: 'table-wrap' });
  const queriesSection = h(
    'section',
    { 'aria-labelledby': 'queries-h', id: 'queries' },
    h('div', { class: 'section-head' }, h('h2', { id: 'queries-h' }, 'Queries by fingerprint'), h('span', { class: 'meta' }, 'Click a row for details')),
    h('div', { class: 'card' }, h('div', { class: 'filters' }, search, typeSelect, flagSelect, endpointSelect, filterCount), queriesTable),
  );

  const shell = h('main', { class: 'shell' }, status, coverage, notice, kpis, secondary, overview, findingsSection, durations, endpointsSection, queriesSection);
  append(app, [topbar, shell]);
  return {
    topbar, shell, windowMeta, updated, status, coverage, kTotal, kSlow, kN1, kErr, secondary, histo, histoTable, timelineCount, timelineP95, timelineTable,
    problems, findings, findingsMeta, endpointsTable, queriesTable, filterCount, flagSelect, endpointSelect, kpis: [kTotal, kSlow, kN1, kErr],
  };
})();

// ---------------------------------------------------------------- rendering

function setFlag(flag: Flag, scroll: boolean): void {
  state.filter.flag = flag;
  ui.flagSelect.value = flag;
  renderKpis();
  renderQueries();
  if (scroll) scrollToId('queries');
}

/** Fixed text for each coverage gap (M4); the snapshot only ever carries these labels. */
const GAP_TEXT: Record<string, string> = {
  sampling: 'only a sample of requests is recorded',
  'events-evicted': 'older queries were removed to stay within the retention limits',
  'requests-evicted': 'older request records were removed to stay within the retention limits',
  oversized: 'some queries were too large to retain',
  'pending-evicted': 'some queries in flight lost their request (pending-query limit)',
  'pending-expired': 'some queries in flight lost their request (pending-query age limit)',
  'exceptional-skipped': 'some slow or failed queries of unsampled requests were not kept (capture budget)',
  suspended: 'collection is suspended by overload protection now',
  'dropped-while-suspended': 'queries were not recorded while collection was suspended',
  'internal-errors': 'some queries could not be recorded (internal error)',
  'analysis-partial': 'only the newest part of the retained data is analyzed',
};

function renderCoverage(snap: Snapshot): void {
  const c = snap.coverage;
  const restricted = snap.config.capture === 'restricted';
  clear(ui.coverage);
  if (!c || (c.complete && !restricted)) {
    ui.coverage.hidden = true;
    return;
  }
  ui.coverage.hidden = false;
  if (!c.complete) {
    const sample = c.sampleRate < 1 ? ` Sample rate: ${Math.round(c.sampleRate * 10000) / 100} %.` : '';
    append(ui.coverage, [h('strong', {}, 'Incomplete data: '), `${c.gaps.map((g) => GAP_TEXT[g] ?? g).join('; ')}.${sample} Counts are not totals of the application's activity.`]);
  }
  if (restricted) {
    append(ui.coverage, [
      h('p', {}, h('strong', {}, 'Restricted capture: '), 'SQL text and request paths are not retained. Fingerprints are valid only within this process.'),
    ]);
  }
}

function renderKpis(): void {
  const snap = state.snapshot;
  if (!snap) return;
  renderCoverage(snap);
  const sm = snap.summary;
  ui.kTotal.value.textContent = fmtInt(sm.totalQueries);
  ui.kTotal.sub.textContent = `${fmtInt(snap.window.retainedFingerprints)} distinct fingerprints`;
  ui.kSlow.value.textContent = fmtInt(sm.slowQueries);
  ui.kSlow.sub.textContent = `≥ ${snap.config.slowQueryThresholdMs} ms`;
  ui.kN1.value.textContent = fmtInt(sm.possibleNPlusOne);
  ui.kN1.sub.textContent = `patterns (endpoint × query); ${fmtInt(sm.repeatedIdentical)} repeated-identical`;
  ui.kErr.value.textContent = fmtInt(sm.errorQueries);
  ui.kErr.sub.textContent = 'failed executions';
  const flags: Flag[] = ['all', 'slow', 'n1', 'errors'];
  ui.kpis.forEach((k, i) => k.el.setAttribute('aria-pressed', String(state.filter.flag === flags[i] && flags[i] !== 'all')));

  clear(ui.secondary);
  const c = snap.counters;
  const stats: Array<[string, string]> = [
    ['Average duration', fmtMs(sm.avgMs)],
    ['p95 duration', fmtMs(sm.p95Ms)],
    ['Total DB time', fmtMs(sm.totalDbTimeMs)],
    ['Requests', fmtInt(sm.requests)],
    ['Outside a request', fmtInt(sm.outsideRequestQueries)],
    ['Evicted / sampled out', `${fmtInt(c.evicted)} / ${fmtInt(c.sampledOut)}`],
  ];
  for (const [k, v] of stats) ui.secondary.appendChild(h('div', { class: 'card stat' }, h('div', { class: 'stat-label' }, k), h('div', { class: 'stat-value' }, v)));

  ui.windowMeta.textContent = snap.window.from
    ? `Window: ${fmtDateTime(snap.window.from)} – ${fmtTime(snap.window.to)} · ${fmtInt(snap.window.retainedEvents)}/${fmtInt(snap.config.maxEvents)} events`
    : `0/${fmtInt(snap.config.maxEvents)} events retained`;
  ui.updated.textContent = `Updated ${fmtTime(snap.generatedAt)}`;
}

function simpleTable(headers: string[], rows: Array<Array<string | Node>>, numericFrom = 1, captionText?: string): HTMLTableElement {
  return h(
    'table',
    {},
    captionText ? caption(captionText) : null,
    h('thead', {}, h('tr', {}, headers.map((x, i) => h('th', { class: i >= numericFrom ? 'num' : '', scope: 'col' }, x)))),
    h('tbody', {}, rows.map((r) => h('tr', {}, r.map((cell, i) => h('td', { class: i >= numericFrom ? 'num' : '' }, cell))))),
  );
}

/** Compact axis label ("<25", "<1s", "≥2.5s"); the full range goes in the tooltip. */
function histogramDatum(b: Snapshot['histogram'][number]) {
  const short = (ms: number) => (ms >= 1000 ? `${ms / 1000}s` : String(ms));
  return { label: b.maxMs === null ? `≥${short(b.minMs)}` : `<${short(b.maxMs)}`, value: b.count, tooltip: b.label };
}

function renderCharts(): void {
  const snap = state.snapshot;
  if (!snap) return;
  const threshold = snap.config.slowQueryThresholdMs;
  const markerIndex = snap.histogram.findIndex((b) => b.minMs >= threshold);
  barChart(ui.histo, snap.histogram.map(histogramDatum), {
    valueLabel: 'Queries',
    marker: markerIndex > 0 ? { index: markerIndex, label: `slow ≥ ${threshold} ms` } : undefined,
  });
  clear(ui.histoTable);
  ui.histoTable.appendChild(simpleTable(['Duration', 'Queries'], snap.histogram.map((b) => [b.label, fmtInt(b.count)]), 1, 'Query duration distribution'));

  const tl = snap.timeline;
  lineChart(ui.timelineP95, tl.buckets.map((b) => ({ t: b.start, value: b.p95Ms, count: b.count })), { valueLabel: 'p95', bucketMs: tl.bucketMs });
  barChart(
    ui.timelineCount,
    tl.buckets.map((b) => ({ label: fmtTime(b.start), value: b.count, tooltip: `${fmtTime(b.start)} (+${Math.round(tl.bucketMs / 1000)} s)` })),
    { valueLabel: 'Queries' },
  );
  clear(ui.timelineTable);
  ui.timelineTable.appendChild(
    simpleTable(
      ['Interval start', 'Queries', 'p95', 'Max', 'Slow', 'Errors'],
      tl.buckets.filter((b) => b.count > 0).map((b) => [fmtTime(b.start), fmtInt(b.count), fmtMs(b.p95Ms), fmtMs(b.maxMs), fmtInt(b.slow), fmtInt(b.errors)]),
      1,
      'Query duration and volume per interval',
    ),
  );
}

/** Issue kinds per endpoint: pattern warnings carry the endpoint; slow/error come from the endpoint's own counts. */
function endpointIssues(snap: Snapshot, e: EndpointStats): WarningKind[] {
  const kinds = new Set<WarningKind>();
  for (const w of snap.warnings) if (w.endpoint === e.endpoint) kinds.add(w.kind);
  if (e.errorQueries > 0) kinds.add('query-error');
  if (e.slowQueries > 0) kinds.add('slow-query');
  return KIND_ORDER.filter((k) => kinds.has(k));
}

function badges(kinds: WarningKind[]): HTMLElement {
  return h('div', { class: 'flags' }, kinds.map((k) => chip(k, true)));
}

function renderProblemEndpoints(): void {
  const snap = state.snapshot;
  if (!snap) return;
  clear(ui.problems);
  const rows = snap.endpoints
    .map((e) => ({ e, issues: endpointIssues(snap, e) }))
    .filter((x) => x.issues.length > 0)
    // Most severe first (N+1 > error > slow > repeated), then by database time.
    .sort((a, b) => KIND_ORDER.indexOf(a.issues[0]!) - KIND_ORDER.indexOf(b.issues[0]!) || b.issues.length - a.issues.length || b.e.dbTimeMs - a.e.dbTimeMs)
    .slice(0, 5);
  if (!rows.length) {
    ui.problems.appendChild(h('div', { class: 'empty' }, 'No endpoint has warnings, slow or failed queries in the retained window.'));
    return;
  }
  ui.problems.appendChild(
    h(
      'table',
      { class: 'compact' },
      caption('Top problem endpoints'),
      h('thead', {}, h('tr', {}, h('th', { scope: 'col' }, 'Endpoint'), h('th', { scope: 'col' }, 'Issues'), h('th', { class: 'num', scope: 'col' }, 'DB time / req'), h('th', { class: 'num', scope: 'col' }, 'Requests'))),
      h(
        'tbody',
        {},
        rows.map(({ e, issues }) =>
          h(
            'tr',
            { class: 'clickable', tabindex: 0, 'data-key': e.endpoint, onclick: () => filterEndpoint(e.endpoint), onkeydown: (ev: Event) => (ev as KeyboardEvent).key === 'Enter' && filterEndpoint(e.endpoint) },
            h('td', { class: 'mono' }, e.endpoint),
            h('td', {}, badges(issues)),
            h('td', { class: 'num' }, fmtMs(e.avgDbTimeMs)),
            h('td', { class: 'num' }, fmtInt(e.requests)),
          ),
        ),
      ),
    ),
  );
}

/** One-line, exact evidence for a finding row. */
function evidenceLine(w: Warning): string {
  const m = w.evidence.metrics;
  const req = (n: number) => `${fmtInt(n)} ${n === 1 ? 'request' : 'requests'}`;
  switch (w.kind) {
    case 'possible-n-plus-one':
      return `${m.maxRepeats}× in one request · ${m.maxDistinctParameterSets} distinct parameter sets · ${req(m.requests ?? 0)}`;
    case 'repeated-identical-query':
      return `${m.maxIdenticalRepeats}× with identical parameters in one request · ${req(m.requests ?? 0)}`;
    case 'slow-query':
      return `${m.slowCount} of ${m.count} executions ≥ ${m.thresholdMs} ms · max ${fmtMs(m.maxMs)}`;
    case 'query-error':
      return `${m.errorCount} of ${m.count} executions failed · ${w.evidence.samples[0]?.errorCode ?? 'no code'}`;
  }
}

function renderFindings(): void {
  const snap = state.snapshot;
  if (!snap) return;
  clear(ui.findings);
  const list = snap.warnings;
  const warningsNotListed = snap.omitted?.warnings ?? 0;
  ui.findingsMeta.textContent = warningsNotListed
    ? `${list.length} shown of ${fmtInt(list.length + warningsNotListed)} · heuristics are labelled`
    : `${list.length} total · heuristics are labelled`;
  if (!list.length) {
    ui.findings.appendChild(h('div', { class: 'empty' }, 'No findings in the retained window.'));
    return;
  }
  const shown = state.showAllFindings ? list : list.slice(0, 8);
  ui.findings.appendChild(
    h(
      'ul',
      { class: 'findings' },
      shown.map((w) =>
        h(
          'li',
          { class: 'finding', 'data-kind': w.kind },
          h('div', { class: 'finding-kind' }, chip(w.kind, true)),
          h(
            'div',
            { class: 'finding-main' },
            h('div', { class: 'finding-title' }, w.title, w.endpoint ? h('span', { class: 'finding-endpoint mono' }, w.endpoint) : null),
            h('div', { class: 'sql-inline', title: w.sql }, w.sql),
            h('div', { class: 'finding-evidence' }, evidenceLine(w)),
          ),
          h(
            'button',
            {
              class: 'btn small',
              type: 'button',
              'aria-label': `Details: ${w.title}${w.endpoint ? ` on ${w.endpoint}` : ''}`,
              'data-key': `${w.kind} ${w.fingerprint} ${w.endpoint ?? ''}`,
              onclick: () => openFingerprint(w.fingerprint),
            },
            'Details',
          ),
        ),
      ),
    ),
  );
  if (list.length > 8) {
    ui.findings.appendChild(
      h(
        'div',
        { class: 'findings-more' },
        h('button', { class: 'btn small', type: 'button', 'data-key': 'findings-toggle', onclick: () => { state.showAllFindings = !state.showAllFindings; keepFocus(renderFindings); } }, state.showAllFindings ? 'Show fewer' : `Show all ${list.length} findings`),
      ),
    );
  }
}

/** Criteria checklist: measured value next to the configured threshold. */
function criteria(w: Warning): Array<string | Node> {
  const m = w.evidence.metrics;
  const s0 = w.evidence.samples[0];
  switch (w.kind) {
    case 'possible-n-plus-one':
      return [
        `The same SELECT shape ran ${m.maxRepeats} times within a single request (threshold ≥ ${m.minRepeats}).`,
        `Those executions used ${m.maxDistinctParameterSets} different parameter sets (threshold ≥ ${m.minDistinctParameterSets}), so this is not one value re-read repeatedly.`,
        'No moving OFFSET, so it is not a pagination loop.',
        `Seen in ${fmtInt(m.requests ?? 0)} ${m.requests === 1 ? 'request' : 'requests'}${w.endpoint ? ` to ${w.endpoint}` : ''}.`,
        ...(s0?.precedingSql ? [h('span', {}, 'Preceded in the same request by (likely the parent query): ', h('code', {}, s0.precedingSql))] : []),
      ];
    case 'repeated-identical-query':
      return [
        `The same SELECT ran ${m.maxIdenticalRepeats} times with identical parameters within a single request (threshold ≥ ${m.minRepeats}).`,
        `Seen in ${fmtInt(m.requests ?? 0)} ${m.requests === 1 ? 'request' : 'requests'}${w.endpoint ? ` to ${w.endpoint}` : ''}.`,
      ];
    case 'slow-query':
      return [`${m.slowCount} of ${m.count} retained executions took ≥ ${m.thresholdMs} ms (the configured threshold).`, `p95 ${fmtMs(m.p95Ms)}, max ${fmtMs(m.maxMs)}.`];
    case 'query-error':
      return [
        `${m.errorCount} of ${m.count} retained executions failed.`,
        ...(s0?.errorCode ? [`Most recent: ${s0.errorCode} (${s0.errorCategory}): ${s0.errorMessage ?? ''}`] : []),
      ];
  }
}

function sampleList(w: Warning): HTMLElement {
  return h(
    'ul',
    { class: 'samples' },
    w.evidence.samples.map((sm) => {
      const parts: Array<string | Node> = [];
      if (sm.requestId) parts.push(h('button', { class: 'link', type: 'button', onclick: () => openRequest(sm.requestId!) }, `request ${sm.requestId}`));
      else parts.push('outside any request');
      if (sm.endpoint) parts.push(` ${sm.endpoint}`);
      if (sm.repeats !== undefined) parts.push(` · ${sm.repeats} executions, ${sm.distinctParameterSets} distinct parameter sets, ${fmtMs(sm.totalDurationMs)} total`);
      if (sm.durationMs !== undefined && sm.repeats === undefined) parts.push(` · ${fmtMs(sm.durationMs)}`);
      if (sm.errorCode) parts.push(` · ${sm.errorCode}`);
      if (sm.startedAt) parts.push(` · ${fmtTime(sm.startedAt)}`);
      return h('li', {}, parts);
    }),
  );
}

/** Full explanation of one warning, used in the details drawers. */
function warningDetail(w: Warning, showSql: boolean): HTMLElement {
  return h(
    'article',
    { class: 'card warning-card', 'data-kind': w.kind },
    h('div', { class: 'warning-head' }, chip(w.kind), h('h3', { class: 'warning-title' }, w.title), w.endpoint ? h('span', { class: 'warning-endpoint' }, w.endpoint) : null),
    showSql ? h('pre', { class: 'sql' }, formatSql(w.sql)) : null,
    h('h4', {}, w.heuristic ? 'Why this is flagged (heuristic)' : 'Why this is flagged'),
    h('ul', { class: 'criteria', 'data-testid': 'criteria' }, criteria(w).map((c) => h('li', {}, h('span', { class: 'check', 'aria-hidden': 'true' }, '✓'), h('span', {}, c)))),
    w.suggestion ? h('div', { class: 'callout' }, h('h4', {}, 'Suggested investigation'), h('p', {}, w.suggestion)) : null,
    h('h4', {}, 'Caveats'),
    h('ul', { class: 'caveats' }, w.caveats.map((c) => h('li', {}, c))),
    h('details', { class: 'evidence', open: true }, h('summary', {}, `Evidence (${w.evidence.samples.length} most recent of ${fmtInt(w.evidence.occurrences)})`), sampleList(w)),
  );
}

function compare<T>(key: keyof T, dir: SortDir) {
  return (a: T, b: T): number => {
    const x = a[key] as unknown;
    const y = b[key] as unknown;
    const r = typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y));
    return dir === 'asc' ? r : -r;
  };
}

function renderEndpoints(): void {
  const snap = state.snapshot;
  if (!snap) return;
  clear(ui.endpointsTable);
  if (!snap.endpoints.length) {
    ui.endpointsTable.appendChild(h('div', { class: 'empty' }, 'No HTTP requests with queries yet.'));
    return;
  }
  const onSort = (key: keyof EndpointStats) => {
    state.epSort = { key, dir: state.epSort.key === key && state.epSort.dir === 'desc' ? 'asc' : 'desc' };
    keepFocus(renderEndpoints);
  };
  const cur = () => ({ key: String(state.epSort.key), dir: state.epSort.dir });
  const rows = [...snap.endpoints].sort(compare<EndpointStats>(state.epSort.key, state.epSort.dir));
  const endpointsNotListed = snap.omitted?.endpoints ?? 0;
  if (endpointsNotListed) {
    ui.endpointsTable.appendChild(h('p', { class: 'meta' }, `Top ${snap.endpoints.length} endpoints by database time; ${fmtInt(endpointsNotListed)} more not listed.`));
  }
  ui.endpointsTable.appendChild(
    h(
      'table',
      { 'data-testid': 'endpoints-table' },
      caption('Endpoint ranking'),
      h(
        'thead',
        {},
        h(
          'tr',
          {},
          sortableHeader('Endpoint', 'endpoint', cur, onSort, false),
          h('th', { scope: 'col' }, 'Issues'),
          sortableHeader('Requests', 'requests', cur, onSort),
          sortableHeader('Queries / req (avg)', 'avgQueriesPerRequest', cur, onSort),
          sortableHeader('Max / req', 'maxQueriesPerRequest', cur, onSort),
          sortableHeader('DB time total', 'dbTimeMs', cur, onSort),
          sortableHeader('DB time / req (avg)', 'avgDbTimeMs', cur, onSort),
          sortableHeader('DB time / req (p95)', 'p95DbTimeMs', cur, onSort),
          sortableHeader('Response (avg)', 'avgResponseMs', cur, onSort),
          sortableHeader('Slow', 'slowQueries', cur, onSort),
          sortableHeader('Errors', 'errorQueries', cur, onSort),
          sortableHeader('Warnings', 'warnings', cur, onSort),
        ),
      ),
      h(
        'tbody',
        {},
        rows.map((e) =>
          h(
            'tr',
            {
              class: 'clickable',
              tabindex: 0,
              'data-key': e.endpoint,
              onclick: () => filterEndpoint(e.endpoint),
              onkeydown: (ev: Event) => (ev as KeyboardEvent).key === 'Enter' && filterEndpoint(e.endpoint),
            },
            h('td', { class: 'mono' }, e.endpoint, e.routeMatched ? null : h('span', { class: 'meta', title: 'Route template not reported by the framework; path normalized' }, ' (path)')),
            h('td', {}, badges(endpointIssues(snap, e))),
            h('td', { class: 'num' }, fmtInt(e.requests)),
            h('td', { class: 'num' }, String(e.avgQueriesPerRequest)),
            h('td', { class: 'num' }, fmtInt(e.maxQueriesPerRequest)),
            h('td', { class: 'num' }, fmtMs(e.dbTimeMs)),
            h('td', { class: 'num' }, fmtMs(e.avgDbTimeMs)),
            h('td', { class: 'num' }, fmtMs(e.p95DbTimeMs)),
            h('td', { class: 'num' }, fmtMs(e.avgResponseMs)),
            h('td', { class: 'num' }, fmtInt(e.slowQueries)),
            h('td', { class: 'num' }, fmtInt(e.errorQueries)),
            h('td', { class: 'num' }, fmtInt(e.warnings)),
          ),
        ),
      ),
    ),
  );
}

function filterEndpoint(endpoint: string): void {
  state.filter.endpoint = endpoint;
  ui.endpointSelect.value = endpoint;
  renderQueries();
  scrollToId('queries');
}

function filteredFingerprints(): FingerprintStats[] {
  const snap = state.snapshot;
  if (!snap) return [];
  const f = state.filter;
  const text = f.text.trim().toLowerCase();
  return snap.fingerprints.filter((fp) => {
    if (text && !fp.sql.toLowerCase().includes(text) && !fp.fingerprint.startsWith(text)) return false;
    if (f.type !== 'ALL' && fp.statementType !== f.type) return false;
    if (f.endpoint !== 'ALL' && !fp.endpoints.some((e) => e.endpoint === f.endpoint)) return false;
    switch (f.flag) {
      case 'slow':
        return fp.slowCount > 0;
      case 'errors':
        return fp.errorCount > 0;
      case 'n1':
        return fp.warningKinds.includes('possible-n-plus-one');
      case 'repeated':
        return fp.warningKinds.includes('repeated-identical-query');
      default:
        return true;
    }
  });
}

function renderEndpointOptions(): void {
  const snap = state.snapshot;
  if (!snap) return;
  const current = state.filter.endpoint;
  clear(ui.endpointSelect);
  ui.endpointSelect.appendChild(h('option', { value: 'ALL' }, 'All endpoints'));
  const names = snap.endpoints.map((e) => e.endpoint).sort();
  if (current !== 'ALL' && !names.includes(current)) names.unshift(current);
  for (const n of names) ui.endpointSelect.appendChild(h('option', { value: n }, n));
  ui.endpointSelect.value = current;
}

function renderQueries(): void {
  const snap = state.snapshot;
  if (!snap) return;
  const rows = filteredFingerprints().sort(compare<FingerprintStats>(state.sort.key, state.sort.dir));
  const notListed = snap.omitted?.fingerprints ?? 0;
  ui.filterCount.textContent =
    `${rows.length} of ${snap.fingerprints.length} fingerprints` + (notListed ? ` (top by total time; ${fmtInt(notListed)} more retained, not listed)` : '');
  clear(ui.queriesTable);
  if (!rows.length) {
    ui.queriesTable.appendChild(h('div', { class: 'empty' }, snap.fingerprints.length ? 'No queries match the filters.' : 'No queries captured yet. Use the application, then refresh.'));
    return;
  }
  const onSort = (key: keyof FingerprintStats) => {
    state.sort = { key, dir: state.sort.key === key && state.sort.dir === 'desc' ? 'asc' : 'desc' };
    keepFocus(renderQueries);
  };
  const cur = () => ({ key: String(state.sort.key), dir: state.sort.dir });
  ui.queriesTable.appendChild(
    h(
      'table',
      { 'data-testid': 'queries-table' },
      caption('Queries by fingerprint'),
      h(
        'thead',
        {},
        h(
          'tr',
          {},
          h('th', { scope: 'col' }, 'Flags'),
          sortableHeader('Normalized SQL', 'sql', cur, onSort, false),
          sortableHeader('Type', 'statementType', cur, onSort, false),
          sortableHeader('Count', 'count', cur, onSort),
          sortableHeader('Total', 'totalMs', cur, onSort),
          sortableHeader('Avg', 'avgMs', cur, onSort),
          sortableHeader('p95', 'p95Ms', cur, onSort),
          sortableHeader('Max', 'maxMs', cur, onSort),
          sortableHeader('Slow', 'slowCount', cur, onSort),
          sortableHeader('Errors', 'errorCount', cur, onSort),
          sortableHeader('Last seen', 'lastSeen', cur, onSort),
        ),
      ),
      h(
        'tbody',
        {},
        rows.slice(0, 500).map((fp) =>
          h(
            'tr',
            {
              class: 'clickable',
              tabindex: 0,
              'data-fingerprint': fp.fingerprint,
              'data-key': fp.fingerprint,
              onclick: () => openFingerprint(fp.fingerprint),
              onkeydown: (ev: Event) => (ev as KeyboardEvent).key === 'Enter' && openFingerprint(fp.fingerprint),
            },
            h('td', {}, h('div', { class: 'flags' }, fp.structureWithheld ? withheldChip() : null, fp.warningKinds.map((k) => chip(k)))),
            h('td', { class: 'sql-col' }, h('span', { class: 'sql-inline', title: fp.sql }, fp.sql)),
            h('td', {}, fp.statementType),
            h('td', { class: 'num' }, fmtInt(fp.count)),
            h('td', { class: 'num' }, fmtMs(fp.totalMs)),
            h('td', { class: 'num' }, fmtMs(fp.avgMs)),
            h('td', { class: 'num' }, fmtMs(fp.p95Ms)),
            h('td', { class: 'num' }, fmtMs(fp.maxMs)),
            h('td', { class: 'num' }, fmtInt(fp.slowCount)),
            h('td', { class: 'num' }, fmtInt(fp.errorCount)),
            h('td', { class: 'num' }, fmtTime(fp.lastSeen)),
          ),
        ),
      ),
    ),
  );
}

/**
 * Runs a render that rebuilds some of these containers. Rebuilding replaces the focused element, which
 * would drop keyboard focus to <body> (on every auto-refresh). Afterwards, focus moves to the element
 * with the same data-key or, failing that, at the same position in the same container.
 */
function keepFocus(render: () => void): void {
  const active = document.activeElement;
  const scope = [ui.problems, ui.findings, ui.secondary, ui.endpointsTable, ui.queriesTable].find((el) => active && el.contains(active));
  if (!active || !scope) return render();
  const key = active.getAttribute('data-key');
  const index = [...scope.querySelectorAll(FOCUSABLE)].indexOf(active);
  render();
  if (active.isConnected) return;
  const next = (key ? scope.querySelector<HTMLElement>(`[data-key="${CSS.escape(key)}"]`) : null) ?? scope.querySelectorAll<HTMLElement>(FOCUSABLE)[index];
  next?.focus({ preventScroll: true });
}

function renderAll(): void {
  renderKpis();
  renderCharts();
  renderProblemEndpoints();
  renderFindings();
  renderEndpoints();
  renderEndpointOptions();
  renderQueries();
}

// ---------------------------------------------------------------- drawer (details)

let drawer: { root: HTMLElement; panel: HTMLElement; lastFocus: Element | null } | undefined;

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea, summary, [tabindex]:not([tabindex="-1"])';

function setBackgroundInert(inert: boolean): void {
  for (const el of [ui.topbar, ui.shell]) {
    if (inert) el.setAttribute('inert', '');
    else el.removeAttribute('inert');
  }
}

function closeDrawer(updateHash = true): void {
  if (!drawer) return;
  drawer.root.remove();
  setBackgroundInert(false);
  const focus = drawer.lastFocus;
  drawer = undefined;
  if (focus instanceof HTMLElement && focus.isConnected) focus.focus();
  if (updateHash && location.hash) history.replaceState(null, '', location.pathname + location.search);
}

/** Keeps Tab / Shift+Tab inside the open drawer (it is a modal dialog). */
function trapFocus(ev: KeyboardEvent): void {
  if (!drawer || ev.key !== 'Tab') return;
  const items = [...drawer.panel.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.offsetParent !== null || el === document.activeElement);
  if (!items.length) return;
  const first = items[0]!;
  const last = items[items.length - 1]!;
  const active = document.activeElement;
  if (ev.shiftKey && (active === first || !drawer.panel.contains(active))) {
    ev.preventDefault();
    last.focus();
  } else if (!ev.shiftKey && (active === last || !drawer.panel.contains(active))) {
    ev.preventDefault();
    first.focus();
  }
}

function showDrawer(title: string, body: HTMLElement): void {
  const lastFocus = drawer?.lastFocus ?? document.activeElement;
  drawer?.root.remove();
  const closeBtn = h('button', { class: 'btn', type: 'button', onclick: () => closeDrawer() }, 'Close');
  const panel = h(
    'aside',
    { class: 'drawer', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'drawer-title', 'data-testid': 'drawer' },
    h('div', { class: 'drawer-head' }, h('h2', { id: 'drawer-title' }, title), closeBtn),
    body,
  );
  const root = h('div', {}, h('div', { class: 'drawer-backdrop', onclick: () => closeDrawer() }), panel);
  document.body.appendChild(root);
  setBackgroundInert(true);
  drawer = { root, panel, lastFocus };
  closeBtn.focus();
}

function kv(pairs: Array<[string, string]>): HTMLElement {
  return h('div', { class: 'kv' }, pairs.map(([k, v]) => h('div', {}, h('div', { class: 'k' }, k), h('div', { class: 'v' }, v))));
}

/** Formatted SQL with a Copy button (shown only where the Clipboard API is available). */
function sqlBlock(sql: string, testId: string): HTMLElement {
  const formatted = formatSql(sql);
  const status = h('span', { class: 'meta', role: 'status' });
  const canCopy = window.isSecureContext && typeof navigator.clipboard?.writeText === 'function';
  const copy = canCopy
    ? h('button', {
        class: 'btn small copy',
        type: 'button',
        'data-testid': 'copy-sql',
        onclick: () => {
          navigator.clipboard.writeText(formatted).then(
            () => (status.textContent = 'Copied'),
            () => (status.textContent = 'Copy failed'),
          );
          window.setTimeout(() => (status.textContent = ''), 2000);
        },
      }, 'Copy SQL')
    : null;
  return h(
    'div',
    { class: 'sql-block' },
    h('div', { class: 'sql-block-head' }, h('span', { class: 'chart-sub' }, 'Normalized SQL (literals and parameters removed)'), status, copy),
    h('pre', { class: 'sql', 'data-testid': testId }, formatted),
  );
}

async function openFingerprint(fp: string): Promise<void> {
  if (location.hash !== `#/query/${fp}`) history.replaceState(null, '', `#/query/${fp}`);
  try {
    const d = await api<FingerprintDetails>(`api/fingerprints/${encodeURIComponent(fp)}`);
    const st = d.stats;
    // A withheld row without labels is the fallback row: ungrouped failed executions of any category (R-4).
    const ungrouped = st.sqlWithheld && !st.failureGroup;
    const histo = h('div', { class: 'chart' });
    const body = h(
      'div',
      { class: 'drawer-body' },
      h('div', {}, h('div', { class: 'flags' }, st.warningKinds.map((k) => chip(k)), h('span', { class: 'meta mono' }, st.failureGroup
        ? `failure group ${st.fingerprint} · ${st.failureGroup.dialect} · ${st.failureGroup.statementType} · ${st.failureGroup.category} · ${st.engines.join(', ')}`
        : ungrouped
          ? `ungrouped failed executions ${st.fingerprint} · ${Object.entries(st.errorCategories).map(([c, n]) => `${c}: ${n}`).join(', ')} · ${st.engines.join(', ')}`
          : `fingerprint ${st.fingerprint} · ${st.statementType} · ${st.engines.join(', ')}`))),
      sqlBlock(st.sql, 'drawer-sql'),
      textLimitNote(st) ? h('p', { class: 'meta', 'data-testid': 'text-limit-note' }, textLimitNote(st)) : null,
      st.structureWithheld ? h('p', { class: 'meta', 'data-testid': 'withheld-note' }, 'This statement\'s text is withheld, in whole or from some point on, because SQLOrbit could not read its form, its quoting or its encoding safely, or has no verified rules for its engine. This row groups statements by that fixed text, so it can hold different statements. Its count, timing and request are real; the N+1 and repeated-query checks do not read it.') : null,
      ungrouped
        ? h('p', { class: 'meta' }, 'The SQL of failed statements is withheld. This row is no failure group: it holds failed executions whose failure-group fingerprint could not be computed, whatever their dialect, statement type and error category. It is kept apart from successful executions; the request, endpoint and error code of each execution locate it.')
        : st.sqlWithheld
          ? h('p', { class: 'meta' }, 'The SQL of failed statements is withheld. This row is a failure group: failed executions with the same dialect, statement type and error category, which can come from different statements. It is kept apart from successful executions and its fingerprint changes when the process restarts; the request, endpoint and error code of each execution locate it.')
          : null,
      kv([
        ['Executions', fmtInt(st.count)],
        ['Average', fmtMs(st.avgMs)],
        ['p95', fmtMs(st.p95Ms)],
        ['Total', fmtMs(st.totalMs)],
        ['Min / max', `${fmtMs(st.minMs)} / ${fmtMs(st.maxMs)}`],
        ['Slow / errors', `${fmtInt(st.slowCount)} / ${fmtInt(st.errorCount)}`],
        ['Requests / outside', `${fmtInt(st.requestCount)} / ${fmtInt(st.outsideRequestCount)}`],
        ['Last seen', fmtTime(st.lastSeen)],
      ]),
      d.warnings.length ? h('div', { class: 'warnings' }, d.warnings.map((w) => warningDetail(w, false))) : h('p', { class: 'meta' }, 'No warnings for this query.'),
      chartCard('Duration distribution for this query', 'Executions per duration range (ms)', histo),
      h('h3', {}, 'Endpoints'),
      st.endpoints.length
        ? h('div', { class: 'card table-wrap' }, simpleTable(['Endpoint', 'Executions'], st.endpoints.map((e) => [e.endpoint, fmtInt(e.count)]), 1, 'Endpoints executing this query'))
        : h('p', { class: 'meta' }, 'Only executed outside HTTP requests.'),
      h('h3', {}, `Recent executions (${d.executions.length})`),
      h(
        'div',
        { class: 'card table-wrap' },
        simpleTable(
          ['Time', 'Duration', 'Result', 'Endpoint', 'Request', 'Params'],
          d.executions.map((e) => [
            fmtTime(e.startedAt),
            fmtMs(e.durationMs),
            e.success ? (e.slow ? 'slow' : 'ok') : `${e.error?.code ?? 'error'}: ${e.error?.message ?? ''}`,
            e.endpoint ?? 'outside request',
            e.requestId ? h('button', { class: 'link', type: 'button', onclick: () => openRequest(e.requestId!) }, e.requestId) : '–',
            `${e.paramCount} (values not collected)`,
          ]),
          1,
          'Recent executions of this query',
        ),
      ),
    );
    showDrawer(ungrouped ? 'Ungrouped failed executions' : st.sqlWithheld ? 'Failure group details' : 'Query details', body);
    barChart(histo, d.histogram.map(histogramDatum), { valueLabel: 'Executions' });
  } catch (err) {
    handleError(err);
  }
}

async function openRequest(id: string): Promise<void> {
  if (location.hash !== `#/request/${id}`) history.replaceState(null, '', `#/request/${id}`);
  try {
    const d = await api<RequestDetails>(`api/requests/${encodeURIComponent(id)}`);
    const r = d.request;
    const counts = new Map<string, number>();
    for (const q of d.queries) counts.set(q.fingerprint, (counts.get(q.fingerprint) ?? 0) + 1);
    const body = h(
      'div',
      { class: 'drawer-body' },
      kv([
        ['Endpoint', r.endpoint],
        ['Status', r.statusCode ? String(r.statusCode) : r.finished ? '–' : 'in progress'],
        ['Response time', fmtMs(r.durationMs)],
        ['Queries', fmtInt(r.queryCount)],
        ['DB time', fmtMs(r.dbTimeMs)],
        ['Failed queries', fmtInt(r.errorCount)],
        ['Started', fmtTime(r.startedAt)],
        ['Request id', r.id],
      ]),
      d.warnings.length ? h('div', { class: 'warnings' }, d.warnings.map((w) => warningDetail(w, true))) : null,
      h('h3', {}, 'Queries in execution order'),
      h('p', { class: 'meta' }, 'Rows marked on the left share a fingerprint with other queries in this request.'),
      h(
        'div',
        { class: 'card table-wrap' },
        h(
          'table',
          {},
          caption('Queries of this request in execution order'),
          h('thead', {}, h('tr', {}, h('th', { class: 'num', scope: 'col' }, '#'), h('th', { class: 'num', scope: 'col' }, 'Offset'), h('th', { class: 'num', scope: 'col' }, 'Duration'), h('th', { scope: 'col' }, 'SQL'), h('th', { scope: 'col' }, 'Result'))),
          h(
            'tbody',
            {},
            d.queries.map((q, i) =>
              h(
                'tr',
                {
                  class: `clickable${(counts.get(q.fingerprint) ?? 0) > 1 ? ' repeat-mark' : ''}`,
                  tabindex: 0,
                  onclick: () => openFingerprint(q.fingerprint),
                  onkeydown: (ev: Event) => (ev as KeyboardEvent).key === 'Enter' && openFingerprint(q.fingerprint),
                },
                h('td', { class: 'num' }, String(i + 1)),
                h('td', { class: 'num' }, q.requestOffsetMs !== undefined ? `+${fmtMs(q.requestOffsetMs)}` : '–'),
                h('td', { class: 'num' }, fmtMs(q.durationMs)),
                h('td', { class: 'sql-col' }, q.structureWithheld ? withheldChip() : null, ' ', h('span', { class: 'sql-inline' }, q.sql)),
                h('td', {}, q.success ? (q.slow ? 'slow' : 'ok') : q.error?.code ?? 'error'),
              ),
            ),
          ),
        ),
      ),
    );
    showDrawer(`Request ${r.method} ${r.route}`, body);
  } catch (err) {
    handleError(err);
  }
}

function routeFromHash(): void {
  const m = /^#\/(query|request)\/([\w-]+)$/.exec(location.hash);
  if (!m) return closeDrawer(false);
  if (m[1] === 'query') void openFingerprint(m[2]!);
  else void openRequest(m[2]!);
}

// ---------------------------------------------------------------- actions

let inFlight = false;
async function refresh(): Promise<void> {
  if (inFlight) return;
  inFlight = true;
  try {
    const snapshot = await api<Snapshot>('api/snapshot');
    // Started before a drawer opened: rebuilding the page under it would replace the element that
    // opened it, and focus could not return there on close. The next refresh shows the data.
    if (drawer) return;
    state.snapshot = snapshot;
    ui.status.hidden = true;
    keepFocus(renderAll);
  } catch (err) {
    handleError(err);
  } finally {
    inFlight = false;
  }
}

async function resetData(): Promise<void> {
  if (!window.confirm('Clear all captured SQLOrbit data in this process?')) return;
  try {
    await api('api/reset', { method: 'POST' });
    await refresh();
  } catch (err) {
    handleError(err);
  }
}

async function logout(): Promise<void> {
  try {
    await api('logout', { method: 'POST' });
  } catch {
    /* ignore: navigate to login regardless */
  }
  window.location.href = 'login';
}

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeDrawer();
  trapFocus(e);
});
window.addEventListener('hashchange', routeFromHash);
let resizeTimer: number | undefined;
window.addEventListener('resize', () => {
  window.clearTimeout(resizeTimer);
  resizeTimer = window.setTimeout(renderCharts, 150);
});
window.setInterval(() => {
  if (state.auto && document.visibilityState === 'visible' && !drawer) void refresh();
}, 5000);

void refresh().then(routeFromHash);
