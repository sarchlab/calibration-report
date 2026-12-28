import {MantineProvider} from '@mantine/core';
import {fireEvent, render, screen, within} from '@testing-library/react';
import {describe, expect, test} from 'vitest';
import {Report} from './Snapshot.jsx';
import {drawChart, zoomAxes} from '../site/drawing.js';
import {
  averageRanks,
  buildPairs,
  buildSummary,
  comparisonPairs,
  correlationStats,
  pearson,
  pearsonCorrelations,
  rankPairs,
  summaryCharts,
} from '../site/model.js';
import {fullCharts, visibleRank} from '../site/resample.js';

const benchmarks = {
  b: {
    scaling_param: 'x',
    params: {x: {unit: ''}},
    values: {
      hw: {name: 'Measured', unit: 'ns', role: 'hardware_measurement'},
      sim: {name: 'Simulated', unit: 'ns', role: 'simulator_output'},
      hwc: {name: 'Measured cycles', unit: 'cycles', role: 'hardware_measurement'},
      simc: {name: 'Simulated cycles', unit: 'cycles', role: 'simulator_output'},
    },
  },
};
// 20 points with tied measured and simulated values; a second unit whose
// order differs, so per-unit ranks differ from ranks over both units.
const rows = Array.from({length: 20}, (_, i) => ({
  group: 'g',
  benchmark: 'b',
  plot: 1,
  x: i + 1,
  values: {
    hw: 100 + Math.floor(i / 2) * 10,
    sim: 100 + ((i * 7) % 5) * 30,
    hwc: 5000 - i * 100,
    simc: 4000 + ((i * 3) % 7) * 250,
  },
}));
const input = {rows, benchmarks, groups: [[1, 'g', 'G']], overview: false};
const pairs = comparisonPairs(rows, benchmarks);
const byUnit = Map.groupBy(pairs, (pair) => pair.unit);
// A comparison's identity across decoded and original pair objects.
const identity = (pair) => JSON.stringify([pair.unit, pair.point.x, pair.actual, pair.prediction]);

describe('ranks', () => {
  test('ties share their average rank; a single value ranks first', () => {
    expect([...averageRanks([30, 10, 20, 20])]).toEqual([4, 1, 2.5, 2.5]);
    expect([...averageRanks([])]).toEqual([]);
    const ranked = rankPairs([
      {actual: 30, prediction: 1},
      {actual: 10, prediction: 1},
      {actual: 20, prediction: 2},
      {actual: 20, prediction: 3},
    ]);
    expect(ranked.map((pair) => pair.measuredRank)).toEqual([4, 1, 2.5, 2.5]);
    expect(ranked.map((pair) => pair.simulatedRank)).toEqual([1.5, 1.5, 3, 4]);
    const [single] = rankPairs([{actual: 5, prediction: 7}]);
    expect([single.measuredRank, single.simulatedRank]).toEqual([1, 1]);
  });

  test('a summary ranks its sampled points among all comparisons of their unit', () => {
    const summary = buildSummary(input)({scurve: 2, cdf: 2, scatter: 4});
    const charts = summaryCharts(summary);
    expect(charts.scatter.map((unit) => unit.unit).sort()).toEqual(['cycles', 'ns']);
    for (const unit of charts.scatter) {
      const all = byUnit.get(unit.unit);
      expect(unit.count).toBe(all.length);
      expect(unit.ranked).toHaveLength(4);
      // The in-memory snapshot's ranks over every comparison of the unit.
      const exact = new Map(rankPairs(all).map((pair) => [identity(pair), pair]));
      // Ranks among the sample alone would differ.
      const amongSample = new Map(rankPairs(unit.pairs).map((pair) => [identity(pair), pair]));
      let differs = false;
      for (const pair of unit.ranked) {
        const expected = exact.get(identity(pair));
        expect(pair.measuredRank).toBe(expected.measuredRank);
        expect(pair.simulatedRank).toBe(expected.simulatedRank);
        const sampled = amongSample.get(identity(pair));
        differs ||= sampled.measuredRank !== pair.measuredRank;
      }
      expect(differs).toBe(true);
    }
    // Ranks are encoded per sampled point, alongside the sample.
    for (const chart of Object.values(summary.scatter)) {
      expect(chart.measured_rank).toHaveLength(chart.sample.length);
      expect(chart.simulated_rank).toHaveLength(chart.sample.length);
    }
  });

  test('zoomed full data ranks every comparison of a unit as the in-memory snapshot does', () => {
    const full = fullCharts([{...buildPairs(input), revision: 1}]);
    for (const [unit, all] of byUnit) {
      const exact = new Map(rankPairs(all).map((pair) => [identity(pair), pair]));
      const shown = visibleRank(full, unit, null, 1000);
      expect(shown).toHaveLength(all.length);
      for (const pair of shown) {
        expect(pair.measuredRank).toBe(exact.get(identity(pair)).measuredRank);
        expect(pair.simulatedRank).toBe(exact.get(identity(pair)).simulatedRank);
      }
      // A view keeps the comparisons inside it, at most `limit`.
      const view = {x: [1, 10], y: [1, 20]};
      const inside = visibleRank(full, unit, view, 1000);
      expect(inside.length).toBeGreaterThan(0);
      expect(inside.length).toBeLessThan(all.length);
      expect(inside.every((pair) => pair.measuredRank <= 10)).toBe(true);
      expect(visibleRank(full, unit, null, 3)).toHaveLength(3);
    }
  });

  test('a summary without ranks or Pearson values degrades to no rank sample and no entries', () => {
    const summary = buildSummary(input)({scurve: 2, cdf: 2, scatter: 4});
    for (const chart of Object.values(summary.scatter)) {
      delete chart.measured_rank;
      delete chart.simulated_rank;
      delete chart.pearson;
    }
    const charts = summaryCharts(summary);
    for (const unit of charts.scatter) {
      expect(unit.ranked).toEqual([]);
      expect(correlationStats(unit.pearson)).toEqual([]);
    }
  });
});

describe('Pearson correlation', () => {
  test('log and raw values against hand-computed results', () => {
    // r = 11 / √(5 · 26).
    expect(pearson([1, 2, 3, 4], [2, 4, 5, 9])).toBeCloseTo(11 / Math.sqrt(130), 12);
    const sample = [
      {actual: 1, prediction: 1},
      {actual: 10, prediction: 100},
      {actual: 100, prediction: 100},
    ];
    // log10: x = 0, 1, 2 and y = 0, 2, 2, so r = 2 / √(2 · 8/3) = √3 / 2.
    // raw: deviations (−36, −27, 63) and (−66, 33, 33).
    const [log, raw] = pearsonCorrelations(sample);
    expect(log).toBeCloseTo(Math.sqrt(3) / 2, 12);
    expect(raw).toBeCloseTo(3564 / Math.sqrt(5994 * 6534), 12);
    expect(correlationStats([log, raw])).toEqual([
      ['Pearson r (log)', '0.8660'],
      ['Pearson r (raw)', '0.5695'],
    ]);
  });

  test('fewer than two values or zero variance give no value', () => {
    expect(pearson([], [])).toBeNull();
    expect(pearson([1], [2])).toBeNull();
    expect(pearson([3, 3, 3], [1, 2, 3])).toBeNull();
    expect(pearson([1, 2, 3], [5, 5, 5])).toBeNull();
    expect(pearsonCorrelations([{actual: 1, prediction: 2}])).toEqual([null, null]);
    expect(correlationStats([null, null])).toEqual([
      ['Pearson r (log)', '—'],
      ['Pearson r (raw)', '—'],
    ]);
    // Perfect correlation stays within [−1, 1].
    expect(pearson([1e9, 2e9, 3e9], [3e9, 6e9, 9e9])).toBe(1);
  });

  test('an axis of repeated values has no correlation, raw or log', () => {
    // 0.1 · 3 does not average back to 0.1 exactly.
    expect(pearson([0.1, 0.1, 0.1], [1, 2, 4])).toBeNull();
    expect(pearson([1, 2, 4], [0.1, 0.1, 0.1])).toBeNull();
    const constant = [0.3, 0.7, 1.9, 5.5].map((prediction) => ({actual: 0.1, prediction}));
    expect(pearsonCorrelations(constant)).toEqual([null, null]);
    // Repeated log values: log10(3) is inexact, the same each time.
    const logConstant = [3, 3, 3, 3].map((actual, i) => ({actual, prediction: 10 + i ** 2}));
    expect(pearsonCorrelations(logConstant)[0]).toBeNull();
  });

  test('huge and tiny scales neither overflow nor underflow', () => {
    const xs = [1, 2, 3, 5];
    for (const scale of [1e150, 1e-150, 1e300, 1e-300]) {
      expect(pearson(xs.map((x) => x * scale), xs.map((x) => 3 * x * scale))).toBeCloseTo(1, 12);
      expect(pearson(xs.map((x) => x * scale), xs.map((x) => -x * scale))).toBeCloseTo(-1, 12);
      expect(pearson([1, 2, 3, 4].map((x) => x * scale), [2, 4, 5, 9].map((y) => y * scale)))
        .toBeCloseTo(11 / Math.sqrt(130), 12);
    }
    // Large values close together keep their precision.
    expect(pearson([1e9 + 1, 1e9 + 2, 1e9 + 3, 1e9 + 4], [2, 4, 5, 9])).toBeCloseTo(11 / Math.sqrt(130), 6);
  });

  test('closely spaced values keep their differences, raw and log', () => {
    // A constant offset keeps r = 1 exactly in value terms.
    const measured = [1e9 + 1, 1e9 + 2, 1e9 + 3, 1e9 + 5];
    // Scaling before centring gave 0.9999999999999994.
    expect(pearson(measured, measured.map((v) => v + 7))).toBe(1);
    const offset = pearsonCorrelations(measured.map((actual) => ({actual, prediction: actual + 7})));
    expect(offset[1]).toBe(1);
    // Identical series of distinct values a few ulps apart: absolute log10
    // values round together (no spread), relative logs keep them apart.
    const close = [0, 1, 3, 4].map((k) => 12345.678 * (1 + k * 2.3e-16));
    expect(new Set(close).size).toBe(4);
    expect(new Set(close.map(Math.log10)).size).toBe(1);
    const [log, raw] = pearsonCorrelations(close.map((v) => ({actual: v, prediction: v})));
    expect(log).toBeCloseTo(1, 9);
    expect(raw).toBeCloseTo(1, 9);
    // Truly equal values still have no spread.
    expect(pearsonCorrelations([5, 5, 5].map((actual, i) => ({actual, prediction: i + 1})))).toEqual([null, null]);
  });

  test('the log version skips non-positive values', () => {
    const [log, raw] = pearsonCorrelations([
      {actual: 0, prediction: 50},
      {actual: 1, prediction: 1},
      {actual: 10, prediction: 100},
      {actual: 100, prediction: 100},
    ]);
    expect(log).toBeCloseTo(Math.sqrt(3) / 2, 12);
    expect(raw).toBeCloseTo(pearson([0, 1, 10, 100], [50, 1, 100, 100]), 12);
  });

  test('the summary carries each unit’s exact values, separate from its stats', () => {
    const summary = buildSummary(input)({scurve: 0, cdf: 0, scatter: 0});
    for (const [unit, all] of byUnit) {
      expect(summary.scatter[unit].pearson).toEqual(pearsonCorrelations(all));
      expect(summary.scatter[unit].stats.map(([name]) => name)).toEqual([
        'Kendall’s τ-b', 'Pairwise ordering accuracy', 'Spearman’s ρ', 'Average error', 'Max error',
      ]);
    }
  });
});

// Draws `spec` on a context that records dashed lines.
function drawRecorded(spec) {
  const dashed = [];
  let dash = [];
  let path = [];
  const target = {};
  const context = new Proxy(target, {
    get(_, name) {
      if (name === 'measureText') return (text) => ({width: String(text).length * 5});
      if (name === 'setLineDash') return (value) => (dash = value);
      if (name === 'restore') return () => (dash = []);
      if (name === 'beginPath') return () => (path = []);
      if (name === 'moveTo' || name === 'lineTo') return (x, y) => path.push([x, y]);
      if (name === 'stroke') return () => dash.length && dashed.push(path);
      if (name in target) return target[name];
      return () => {};
    },
    set(_, name, value) {
      target[name] = value;
      return true;
    },
  });
  const canvas = document.createElement('canvas');
  canvas.getContext = () => context;
  const theme = {grid: '#ddd', label: '#333', reference: '#555', palette: ['#078'], roles: new Map()};
  return {result: drawChart(canvas, spec, theme, {}), dashed, canvas};
}

describe('rank chart drawing', () => {
  const ranked = rankPairs(byUnit.get('ns'));
  test('linear 1–N axes, a y = x diagonal and points at their ranks', () => {
    const {result, dashed, canvas} = drawRecorded({kind: 'rank', pairs: ranked, colors: new Map(), unit: 'ns'});
    const {x, y} = result.axes;
    expect(x.scale).toBe('linear');
    expect(x.domain).toEqual([1, 20]);
    expect(y.domain).toEqual([1, 20]);
    expect(x.ticks.map((tick) => tick.label)).toContain('20');
    expect(dashed).toContainEqual([
      [x.position(1), y.position(1)],
      [x.position(20), y.position(20)],
    ]);
    expect(canvas.getAttribute('aria-label')).toMatch(/^Rank of measured versus simulated/);
    expect(result.hitPoints).toHaveLength(ranked.length);
    for (const point of result.hitPoints) {
      const pair = point.description.comparisons[0];
      expect(point.x).toBeCloseTo(x.position(pair.measuredRank));
      expect(point.y).toBeCloseTo(y.position(pair.simulatedRank));
      expect(point.description.extra).toEqual({
        'Measured rank': String(pair.measuredRank),
        'Simulated rank': String(pair.simulatedRank),
      });
    }
    expect(zoomAxes.rank).toEqual(['x', 'y']);
  });

  test('zoomed rank ticks keep distinct labels', () => {
    const canvas = document.createElement('canvas');
    const theme = {grid: '#ddd', label: '#333', reference: '#555', palette: ['#078'], roles: new Map()};
    for (const view of [{x: [10, 11], y: [10.01, 10.03]}, {x: [1, 20], y: [10, 12]}]) {
      const {axes} = drawChart(canvas, {kind: 'rank', pairs: ranked, colors: new Map()}, theme, {}, {view});
      for (const axis of [axes.x, axes.y]) {
        const labels = axis.ticks.map((tick) => tick.label);
        expect(labels.length).toBeGreaterThan(2);
        expect(new Set(labels).size).toBe(labels.length);
      }
    }
    const {axes} = drawChart(canvas, {kind: 'rank', pairs: ranked, colors: new Map()}, theme, {},
      {view: {x: [10, 11], y: [1, 20]}});
    expect(axes.x.ticks.map((tick) => tick.label)).toEqual(['10', '10.2', '10.4', '10.6', '10.8', '11']);
    expect(axes.y.ticks.map((tick) => tick.label)).toContain('20');
  });

  test('the domain uses total count rather than sample size, and centers a singleton', () => {
    const spec = {kind: 'rank', pairs: ranked.slice(0, 2), colors: new Map(), count: 1203};
    const {axes} = drawRecorded(spec).result;
    expect(axes.x.domain).toEqual([1, 1203]);
    expect(axes.y.ticks.at(-1).label).toBe('1,203');
    const one = rankPairs(ranked.slice(0, 1));
    const {result} = drawRecorded({...spec, pairs: one, count: 1});
    expect(result.axes.x.ticks.map((tick) => tick.label)).toEqual(['1']);
    expect(result.hitPoints[0].x).toBeCloseTo(result.axes.x.position(1));
  });

  test('`shown` points are drawn over the same axes', () => {
    const {result} = drawRecorded({kind: 'rank', pairs: ranked, colors: new Map(), shown: ranked.slice(0, 3)});
    expect(result.axes.x.domain).toEqual([1, 20]);
    expect(result.hitPoints).toHaveLength(3);
  });
});

describe('in-memory snapshot rank card', () => {
  const snapshot = {
    report: {groups: {g: {name: 'G'}}},
    benchmarks,
    data: rows.map(({plot, ...row}) => ({...row, non_scaling_params: {}})),
  };
  const mount = () =>
    render(<MantineProvider env="test"><Report snapshot={snapshot} /></MantineProvider>);
  const card = (name) => screen.getByText(name, {selector: 'figcaption'}).closest('figure');

  test('follows the scatter card, one plot per unit, with ranking statistics and point ranks', () => {
    mount();
    const captions = Array.from(document.querySelectorAll('#summary figcaption'), (node) => node.textContent);
    expect(captions.indexOf('Rank: measured vs. simulated')).toBe(captions.indexOf('Measured vs. simulated') + 1);
    const rank = card('Rank: measured vs. simulated');
    const plots = rank.querySelectorAll('.plot');
    expect(plots).toHaveLength(2);
    // The in-memory snapshot draws every comparison: no sample note.
    expect(within(rank).queryByText(/comparisons shown/)).toBeNull();
    for (const plot of plots)
      expect(Array.from(plot.querySelectorAll('.stats dt'), (dt) => dt.textContent)).toEqual([
        'Kendall’s τ-b', 'Pairwise ordering accuracy', 'Spearman’s ρ',
      ]);
    const scatter = card('Measured vs. simulated');
    for (const plot of scatter.querySelectorAll('.plot')) {
      const entries = Array.from(plot.querySelectorAll('.stats > div'), (entry) => [
        entry.querySelector('dt').textContent,
        entry.querySelector('dd').textContent,
      ]);
      expect(entries.map(([name]) => name)).toEqual(['Pearson r (log)', 'Pearson r (raw)']);
    }
    // Exact values of the in-memory snapshot's own comparisons.
    const [log, raw] = pearsonCorrelations(byUnit.get('ns'));
    expect(within(scatter).getByText(log.toFixed(4))).toBeTruthy();
    expect(within(scatter).getByText(raw.toFixed(4))).toBeTruthy();
    // Point details show both ranks.
    const canvas = within(plots[0]).getByRole('img');
    canvas.focus();
    fireEvent.keyDown(canvas, {key: 'Home'});
    const details = screen.getByRole('group', {name: 'Point details'});
    expect(details.textContent).toMatch(/Measured rank\d+(?:\.5)?/);
    expect(details.textContent).toMatch(/Simulated rank\d+(?:\.5)?/);
  });

  test('expands to a full-screen overlay', () => {
    mount();
    fireEvent.click(screen.getByRole('button', {name: 'Expand Rank: measured vs. simulated · ms'}));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText('Rank: measured vs. simulated · ms')).toBeTruthy();
    expect(within(dialog).getByRole('img').getAttribute('aria-label')).toMatch(/^Rank of measured/);
    expect(within(dialog).getByRole('button', {name: 'Reset zoom'})).toBeTruthy();
  });
});
