import { clear, fmtInt, fmtMs, fmtTime, h, s } from './dom';

/**
 * Hand-rolled SVG charts. Single series each (one blue), hairline grid, no
 * second axis, hover tooltips with generous hit targets, and a table view.
 */

export interface BarDatum {
  label: string;
  value: number;
  tooltip: string;
  dim?: boolean;
}

const HEIGHT = 180;
const PAD = { top: 14, right: 8, bottom: 24, left: 40 };

function niceMax(v: number): number {
  if (v <= 0) return 1;
  const pow = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 2, 2.5, 5, 10]) if (v <= m * pow) return m * pow;
  return 10 * pow;
}

function ticks(max: number): number[] {
  return [0, max / 2, max];
}

function tooltip(container: HTMLElement): { show(x: number, y: number, title: string, rows: Array<[string, string]>): void; hide(): void } {
  const tip = h('div', { class: 'tooltip', role: 'status', hidden: true });
  container.appendChild(tip);
  return {
    show(x, y, title, rows) {
      clear(tip);
      tip.appendChild(h('div', { class: 'tt-title' }, title));
      for (const [k, v] of rows) tip.appendChild(h('div', { class: 'tt-row' }, h('span', { class: 'dot series' }), k, h('span', { class: 'tt-value' }, v)));
      tip.hidden = false;
      const w = container.clientWidth;
      const tw = tip.offsetWidth;
      tip.style.left = `${Math.max(0, Math.min(w - tw, x - tw / 2))}px`;
      tip.style.top = `${Math.max(0, y - tip.offsetHeight - 8)}px`;
    },
    hide() {
      tip.hidden = true;
    },
  };
}

function axisY(svg: SVGSVGElement, width: number, max: number, format: (v: number) => string): void {
  const plotH = HEIGHT - PAD.top - PAD.bottom;
  for (const t of ticks(max)) {
    const y = PAD.top + plotH - (t / max) * plotH;
    svg.appendChild(s('line', { class: t === 0 ? 'baseline' : 'grid-line', x1: PAD.left, x2: width - PAD.right, y1: y, y2: y }));
    svg.appendChild(s('text', { class: 'axis-label', x: PAD.left - 6, y: y + 4, 'text-anchor': 'end' }, format(t)));
  }
}

export function barChart(
  container: HTMLElement,
  data: BarDatum[],
  opts: { valueLabel: string; format?: (v: number) => string; marker?: { index: number; label: string }; xLabelEvery?: number },
): void {
  clear(container);
  const format = opts.format ?? ((v: number) => fmtInt(Math.round(v)));
  if (!data.length || data.every((d) => d.value === 0)) {
    container.appendChild(h('div', { class: 'chart-empty' }, 'No queries captured yet.'));
    return;
  }
  const width = Math.max(260, container.clientWidth || 600);
  const plotW = width - PAD.left - PAD.right;
  const plotH = HEIGHT - PAD.top - PAD.bottom;
  const max = niceMax(Math.max(...data.map((d) => d.value)));
  const svg = s('svg', { viewBox: `0 0 ${width} ${HEIGHT}`, height: HEIGHT, role: 'img', 'aria-label': opts.valueLabel });
  axisY(svg, width, max, format);

  const slot = plotW / data.length;
  const gap = Math.min(2, slot * 0.2); // 2px surface gap between adjacent bars
  const barW = Math.max(1, slot - gap);
  const tip = tooltip(container);
  // Thin x labels so they never collide: ~6.5px per character at 11px.
  const longest = Math.max(...data.map((d) => d.label.length));
  const every = opts.xLabelEvery ?? Math.max(1, Math.ceil((longest * 6.5 + 10) / slot));

  data.forEach((d, i) => {
    const x = PAD.left + i * slot + gap / 2;
    const bh = (d.value / max) * plotH;
    const y = PAD.top + plotH - bh;
    if (bh > 0) {
      const r = Math.min(4, barW / 2, bh);
      // Rounded data-end, square at the baseline.
      const path = `M${x},${PAD.top + plotH} V${y + r} Q${x},${y} ${x + r},${y} H${x + barW - r} Q${x + barW},${y} ${x + barW},${y + r} V${PAD.top + plotH} Z`;
      svg.appendChild(s('path', { class: `bar${d.dim ? ' dim' : ''}`, d: path }));
    }
    if (i % every === 0) {
      svg.appendChild(s('text', { class: 'axis-label', x: x + barW / 2, y: HEIGHT - 6, 'text-anchor': 'middle' }, d.label));
    }
    const hit = s('rect', { class: 'hit', x: PAD.left + i * slot, y: PAD.top, width: slot, height: plotH });
    hit.addEventListener('pointerenter', () => tip.show(x + barW / 2, y, d.tooltip, [[opts.valueLabel, format(d.value)]]));
    hit.addEventListener('pointerleave', () => tip.hide());
    svg.appendChild(hit);
  });

  if (opts.marker && opts.marker.index >= 0 && opts.marker.index < data.length) {
    const mx = PAD.left + opts.marker.index * slot;
    svg.appendChild(s('line', { class: 'threshold', x1: mx, x2: mx, y1: PAD.top - 4, y2: PAD.top + plotH }));
    const anchorEnd = mx > width * 0.6;
    svg.appendChild(s('text', { class: 'threshold-label', x: anchorEnd ? mx - 4 : mx + 4, y: PAD.top + 6, 'text-anchor': anchorEnd ? 'end' : 'start' }, opts.marker.label));
  }
  container.insertBefore(svg, container.firstChild);
}

export interface LinePoint {
  t: number;
  value: number;
  count: number;
}

export function lineChart(container: HTMLElement, points: LinePoint[], opts: { valueLabel: string; bucketMs: number }): void {
  clear(container);
  const withData = points.filter((p) => p.count > 0);
  if (withData.length === 0) {
    container.appendChild(h('div', { class: 'chart-empty' }, 'No queries captured yet.'));
    return;
  }
  const width = Math.max(260, container.clientWidth || 600);
  const plotW = width - PAD.left - PAD.right;
  const plotH = HEIGHT - PAD.top - PAD.bottom;
  const max = niceMax(Math.max(...withData.map((p) => p.value)));
  const svg = s('svg', { viewBox: `0 0 ${width} ${HEIGHT}`, height: HEIGHT, role: 'img', 'aria-label': opts.valueLabel });
  axisY(svg, width, max, (v) => fmtMs(v));
  const n = points.length;
  const xOf = (i: number) => PAD.left + (n === 1 ? plotW / 2 : (i / (n - 1)) * plotW);
  const yOf = (v: number) => PAD.top + plotH - (v / max) * plotH;

  // Gaps (intervals without queries) break the line instead of drawing a fake zero.
  let d = '';
  let pen = false;
  points.forEach((p, i) => {
    if (p.count === 0) {
      pen = false;
      return;
    }
    d += `${pen ? 'L' : 'M'}${xOf(i)},${yOf(p.value)} `;
    pen = true;
  });
  svg.appendChild(s('path', { class: 'line', d }));
  points.forEach((p, i) => {
    const prevEmpty = i === 0 || points[i - 1]!.count === 0;
    const nextEmpty = i === n - 1 || points[i + 1]!.count === 0;
    if (p.count > 0 && prevEmpty && nextEmpty) svg.appendChild(s('circle', { class: 'marker', cx: xOf(i), cy: yOf(p.value), r: 4 }));
  });

  const labelEvery = Math.max(1, Math.ceil(n / Math.max(1, Math.floor(plotW / 84))));
  points.forEach((p, i) => {
    if (i % labelEvery !== 0) return;
    // Keep edge labels inside the plot.
    const anchor = n > 1 && i === 0 ? 'start' : n > 1 && i >= n - labelEvery ? 'end' : 'middle';
    svg.appendChild(s('text', { class: 'axis-label', x: xOf(i), y: HEIGHT - 6, 'text-anchor': anchor }, fmtTime(p.t)));
  });

  // Hover layer: hidden until the pointer is over the plot.
  const cross = s('line', { class: 'crosshair', y1: PAD.top, y2: PAD.top + plotH, x1: 0, x2: 0, visibility: 'hidden' });
  const dot = s('circle', { class: 'marker', r: 5, cx: 0, cy: 0, visibility: 'hidden' });
  svg.appendChild(cross);
  svg.appendChild(dot);
  const tip = tooltip(container);
  const hit = s('rect', { class: 'hit', x: PAD.left, y: PAD.top, width: plotW, height: plotH });
  hit.addEventListener('pointermove', (ev) => {
    const rect = svg.getBoundingClientRect();
    const scale = width / rect.width;
    const px = (ev.clientX - rect.left) * scale;
    const i = Math.max(0, Math.min(n - 1, Math.round(((px - PAD.left) / plotW) * (n - 1))));
    const p = points[i]!;
    const x = xOf(i);
    cross.setAttribute('x1', String(x));
    cross.setAttribute('x2', String(x));
    cross.setAttribute('visibility', 'visible');
    if (p.count > 0) {
      dot.setAttribute('cx', String(x));
      dot.setAttribute('cy', String(yOf(p.value)));
      dot.setAttribute('visibility', 'visible');
    } else {
      dot.setAttribute('visibility', 'hidden');
    }
    tip.show(x / scale, (p.count > 0 ? yOf(p.value) : PAD.top + plotH / 2) / scale, `${fmtTime(p.t)} (+${Math.round(opts.bucketMs / 1000)} s)`, [
      [opts.valueLabel, p.count > 0 ? fmtMs(p.value) : 'no queries'],
      ['Queries', fmtInt(p.count)],
    ]);
  });
  hit.addEventListener('pointerleave', () => {
    tip.hide();
    cross.setAttribute('visibility', 'hidden');
    dot.setAttribute('visibility', 'hidden');
  });
  svg.appendChild(hit);
  container.insertBefore(svg, container.firstChild);
}
