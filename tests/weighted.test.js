import {expect, test} from 'vitest';
import {
  SERIES_DOTS,
  SERIES_DOTS_TOTAL,
  buildSummary,
  seriesDots,
  comparisonPairs,
  weightedAccuracy,
  weightedCharts,
  weightedFromPairs,
} from '../site/model.js';

const benchmark = (params) => ({
  scaling_param: 'x',
  params: {x: {unit: ''}, ...Object.fromEntries(params.map((p) => [p, {unit: ''}]))},
  values: {
    hw: {name: 'Measured', unit: 'ns', role: 'hardware_measurement'},
    sim: {name: 'Simulated', unit: 'ns', role: 'simulator_output'},
  },
});
const benchmarks = {a: benchmark(['p']), b: benchmark([]), c: benchmark([])};
// A comparison `error` percent off (simulated over measured).
const row = (group, name, x, error, extra = {}) => ({
  group,
  benchmark: name,
  x,
  non_scaling_params: {},
  values: {hw: 100, sim: 100 + error},
  ...extra,
});
const launch = (kernel, index) => ({launch: {kernel, index}});
const weighted = (rows, groups = ['g']) =>
  weightedFromPairs(comparisonPairs(rows, benchmarks), groups);

test('nests launches in x, x in series, series in benchmarks and benchmarks in the group', () => {
  const rows = [
    // a, p=1: x=1 has launches at 10% and 30% (x error 20%), x=2 one at 40%.
    row('g', 'a', 1, 10, {non_scaling_params: {p: 1}, ...launch('k', 0)}),
    row('g', 'a', 1, 30, {non_scaling_params: {p: 1}, ...launch('k', 1)}),
    row('g', 'a', 2, 40, {non_scaling_params: {p: 1}, ...launch('k', 0)}),
    // a, p=2: 10% at its only x.
    row('g', 'a', 1, 10, {non_scaling_params: {p: 2}}),
    // b: a point without launch counts as one launch; underestimates count
    // by their absolute error, -50 being 100% (100 / 50 - 1).
    row('g', 'b', 1, -50),
  ];
  const [group] = weighted(rows);
  const [b, a] = [group.benchmarks.find((x) => x.benchmark === 'b'), group.benchmarks.find((x) => x.benchmark === 'a')];
  // Series p=1: mean(20, 40) = 30; p=2: 10; a = mean(30, 10) = 20.
  expect(a.series.map((s) => [s.params, s.error])).toEqual([[{p: 2}, 10], [{p: 1}, 30]]);
  expect(a.error).toBe(20);
  expect(b.error).toBe(100);
  expect(group.error).toBe(60);
  // Benchmarks by decreasing error.
  expect(group.benchmarks.map((x) => x.benchmark)).toEqual(['b', 'a']);
});

test('removes the launch-count bias across x', () => {
  // Ten launches at 10% at x=1 and one at 50% at x=2: each x counts once.
  const rows = [
    ...Array.from({length: 10}, (_, i) => row('g', 'b', 1, 10, launch('k', i))),
    row('g', 'b', 2, 50, launch('k', 0)),
  ];
  const [group] = weighted(rows);
  expect(group.benchmarks[0].series[0].error).toBe(30);
  expect(group.error).toBe(30);
});

test('pools all kernels of a parameter set in one series', () => {
  const rows = [
    row('g', 'b', 1, 10, launch('k1', 0)),
    row('g', 'b', 1, 30, launch('k2', 0)),
    row('g', 'b', 2, 20, launch('k2', 0)),
  ];
  const [group] = weighted(rows);
  expect(group.benchmarks[0].series).toHaveLength(1);
  // x=1: mean(10, 30) = 20; x=2: 20.
  expect(group.benchmarks[0].series[0]).toMatchObject({error: 20, kernel: 'k1', unit: 'ns'});
});

test('skips invalid launches, and x, series, benchmarks and groups left without one', () => {
  const invalid = (extra) => ({values: {hw: 100}, ...extra});
  const rows = [
    row('g', 'b', 1, 10, launch('k', 0)),
    row('g', 'b', 1, 0, invalid(launch('k', 1))),
    // An x with no valid launch does not count as 0.
    row('g', 'b', 2, 0, invalid(launch('k', 0))),
    // A benchmark without a valid comparison is left out.
    row('g', 'c', 1, 0, invalid()),
    row('h', 'c', 1, 0, {values: {hw: 0, sim: 5}}),
  ];
  const groups = weighted(rows, ['g', 'h']);
  expect(groups).toHaveLength(1);
  expect(groups[0].benchmarks.map((x) => [x.benchmark, x.error])).toEqual([['b', 10]]);
});

test('does not depend on the order of the comparisons', () => {
  const rows = Array.from({length: 40}, (_, i) =>
    row('g', i % 2 ? 'a' : 'b', i % 5, ((i * 37) % 23) * 1.37 + 0.1, {
      non_scaling_params: i % 2 ? {p: i % 3} : {},
      ...launch('k', i),
    }));
  expect(weighted([...rows].reverse())).toEqual(weighted(rows));
});

test('the summary encodes them compactly with the series plots, as the file viewer has them', () => {
  // Plots 1 and 2 are two kernels of one parameter set (series 1); plot 3 another.
  const rows = [
    row('g', 'a', 1, 10, {plot: 1, series: 1, non_scaling_params: {p: 1}, ...launch('k1', 0)}),
    row('g', 'a', 1, 30, {plot: 2, series: 1, non_scaling_params: {p: 1}, ...launch('k2', 0)}),
    row('g', 'a', 1, 12.345678, {plot: 3, series: 3, non_scaling_params: {p: 2}}),
    row('h', 'b', 1, 5, {plot: 4, series: 4}),
  ];
  const input = {rows, benchmarks, groups: [[1, 'g', 'G'], [2, 'h', 'H']], overview: true};
  const summary = buildSummary(input)({scurve: 0, cdf: 0, scatter: 0});
  const [first] = summary.weighted;
  expect(first[0]).toBe(0);
  const [[benchmarkIndex, error, count, refs, errors, pairs]] = first[2];
  expect(count).toBe(2);
  expect(summary.benchmarks[benchmarkIndex]).toBe('a');
  expect(refs).toEqual([3, 1]);
  expect(errors).toEqual([12.35, 20]);
  expect(error).toBe(16.17);
  expect(pairs).toEqual([0, 0]);
  expect(summary.plots[1]).toEqual([0, benchmarkIndex, {p: 1}, 'k1']);
  const file = weightedFromPairs(comparisonPairs(rows, benchmarks), ['g', 'h']);
  const decoded = weightedCharts(summary);
  expect(decoded.map((g) => g.group)).toEqual(['g', 'h']);
  expect(decoded[0].benchmarks[0].series).toEqual(
    file[0].benchmarks[0].series.map((s) => ({...s, error: Number(s.error.toPrecision(4)), plot: expect.any(Number)})),
  );
  // Without detail the series name no plot.
  const bare = buildSummary(input)({scurve: 0, cdf: 0, scatter: 0}, false);
  expect(bare.weighted[0][2][0][3]).toBeNull();
  expect(Object.keys(bare.plots)).toEqual([]);
  expect(weightedCharts(bare)[0].benchmarks[0].series[0].params).toBeNull();
});

test('weightedAccuracy groups series by the given parameter-set name', () => {
  const pairs = comparisonPairs(
    [row('g', 'b', 1, 10, {series: 7}), row('g', 'b', 1, 30, {series: 8})],
    benchmarks,
  );
  const [group] = weightedAccuracy(pairs, (pair) => pair.point.series, ['g']);
  expect(group.benchmarks[0].series.map((s) => s.error)).toEqual([10, 30]);
});

test('a benchmark with more series than dots keeps exact errors and draws a rank sample', () => {
  // 1000 series at 1%, 2%, ... 1000%, each at two x.
  const rows = Array.from({length: 1000}, (_, i) => [1, 2].map((x) =>
    row('g', 'a', x, i + 1, {non_scaling_params: {p: i}}))).flat();
  const [group] = weighted(rows);
  const [a] = group.benchmarks;
  expect(a.count).toBe(1000);
  expect(a.series).toHaveLength(SERIES_DOTS);
  // The extremes are always drawn, and the rest evenly spaced by rank.
  expect(a.series[0].error).toBeCloseTo(1, 9);
  expect(a.series.at(-1).error).toBeCloseTo(1000, 9);
  expect(a.series[100].params).toEqual({p: Math.round((100 * 999) / 199)});
  // Means over all 1000 series, not the drawn ones.
  expect(a.error).toBeCloseTo(500.5, 9);
  expect(group.error).toBeCloseTo(500.5, 9);
  // The summary encodes the count and only the drawn series' plots.
  const summary = buildSummary({
    rows: rows.map((r, i) => ({...r, plot: Math.floor(i / 2) + 1})),
    benchmarks, groups: [[1, 'g', 'G']], overview: false,
  })({scurve: 0, cdf: 0, scatter: 0});
  const [[, , [[, benchmarkError, count, refs, errors]]]] = summary.weighted;
  expect([benchmarkError, count, refs.length, errors.length]).toEqual([500.5, 1000, SERIES_DOTS, SERIES_DOTS]);
  expect(Object.keys(summary.plots)).toHaveLength(SERIES_DOTS);
  expect(weightedCharts(summary)[0].benchmarks[0].count).toBe(1000);
});

test('many benchmarks share the dot budget, each keeping its extremes', () => {
  expect(seriesDots(10)).toBe(SERIES_DOTS);
  expect(seriesDots(1000)).toBe(SERIES_DOTS_TOTAL / 1000);
  expect(seriesDots(16000)).toBe(2);
});
