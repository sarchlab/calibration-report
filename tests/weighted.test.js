import {expect, test} from 'vitest';
import {cdfTrim} from '../site/drawing.js';
import {
  OUTLIER_DOTS,
  OUTLIER_DOTS_TOTAL,
  buildSummary,
  outlierDots,
  comparisonPairs,
  boxStats,
  launchesBeyond,
  WEIGHTED_FLOOR,
  weightedTop,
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
  weightedFromPairs(comparisonPairs(rows, benchmarks), groups).groups;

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
  expect([a.count, a.launches]).toEqual([2, 4]);
  // The box is over the four launches: 10, 10, 30 and 40.
  expect([a.lo, a.median, a.hi]).toEqual([10, 20, 40]);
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
  expect(group.error).toBe(30);
  // The box keeps every launch: ten at 10% and one at 50%, an outlier.
  expect(group.benchmarks[0]).toMatchObject({count: 1, launches: 11, median: 10, hi: 10, outliers: [50]});
});

test('pools all kernels of a parameter set in one series', () => {
  const rows = [
    row('g', 'b', 1, 10, launch('k1', 0)),
    row('g', 'b', 1, 30, launch('k2', 0)),
    row('g', 'b', 2, 20, launch('k2', 0)),
  ];
  const [group] = weighted(rows);
  expect(group.benchmarks[0].count).toBe(1);
  // x=1: mean(10, 30) = 20; x=2: 20.
  expect(group.benchmarks[0].error).toBe(20);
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

test('the summary encodes the box plot of each benchmark compactly, as in the full snapshot', () => {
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
  // Series 12.35% and 20% (launches 10%, 30% and 12.35%): [benchmark,
  // error, series, launches, q1, median, q3, lo, hi, outliers, above,
  // below]: none beyond the trimmed axis, whose top is the greatest launch
  // error, 30% (under 100%).
  const [[benchmarkIndex, ...rest]] = first[2];
  expect(summary.benchmarks[benchmarkIndex]).toBe('a');
  expect(rest).toEqual([16.17, 2, 3, 11.17, 12.35, 21.17, 10, 30, [], 0, 0]);
  expect(summary.weighted_top).toBe(30);
  // No plots beyond the samples' (none here).
  expect(summary.plots).toEqual({});
  const file = weightedFromPairs(comparisonPairs(rows, benchmarks), ['g', 'h']);
  const decoded = weightedCharts(summary);
  const compact = (value) => Number(value.toPrecision(4));
  expect(decoded).toEqual({
    top: file.top,
    groups: file.groups.map((group) => ({
      ...group,
      error: compact(group.error),
      benchmarks: group.benchmarks.map((b) => ({
        ...b,
        ...Object.fromEntries(['error', 'q1', 'median', 'q3', 'lo', 'hi'].map((k) => [k, compact(b[k])])),
        outliers: b.outliers.map(compact),
      })),
    })),
  });
});

test('weightedAccuracy groups series by the given parameter-set name', () => {
  const pairs = comparisonPairs(
    [row('g', 'b', 1, 10, {series: 7}), row('g', 'b', 1, 30, {series: 8})],
    benchmarks,
  );
  const {groups: [group]} = weightedAccuracy(pairs, (pair) => pair.point.series, ['g']);
  expect([group.benchmarks[0].count, group.benchmarks[0].lo, group.benchmarks[0].hi]).toEqual([2, 10, 30]);
});

test('the box is over launches, so the weighted dot can sit outside it', () => {
  // Series p=1: nine launches at 10%; p=2: one at 100%. Weighted: the mean
  // of the two series, 55%; the launches: nine at 10% and one at 100%.
  const rows = [
    ...Array.from({length: 9}, (_, i) => row('g', 'a', 1, 10, {non_scaling_params: {p: 1}, ...launch('k', i)})),
    row('g', 'a', 1, 100, {non_scaling_params: {p: 2}, ...launch('k', 0)}),
  ];
  const [{benchmarks: [a]}] = weighted(rows);
  expect([a.count, a.launches]).toEqual([2, 10]);
  expect(a.error).toBe(55);
  expect([a.q1, a.median, a.q3, a.lo, a.hi, a.outliers]).toEqual([10, 10, 10, 10, 10, [100]]);
  expect(a.error).toBeGreaterThan(a.q3);
});

test('a box plot has linearly interpolated quartiles, whiskers at 1.5 IQR and outliers on both sides', () => {
  // numpy: percentile(values, [25, 50, 75]) = 5.25, 8.5, 11.75; IQR 6.5,
  // fences -4.5 and 21.5.
  const values = [-10, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 40];
  // Out of order, as series come.
  const box = boxStats([...values].reverse());
  expect(box.q1).toBeCloseTo(5.25, 12);
  expect(box.median).toBeCloseTo(8.5, 12);
  expect(box.q3).toBeCloseTo(11.75, 12);
  expect([box.lo, box.hi, box.outliers]).toEqual([3, 14, [-10, 40]]);
  // One series: everything is its error.
  expect(boxStats([7])).toEqual({q1: 7, median: 7, q3: 7, lo: 7, hi: 7, outliers: []});
  // All equal: a flat box and no outliers.
  expect(boxStats([4, 4, 4, 4])).toEqual({q1: 4, median: 4, q3: 4, lo: 4, hi: 4, outliers: []});
  // Exact matches are values like any other.
  expect(boxStats([0, 0, 0, 1])).toEqual({q1: 0, median: 0, q3: 0.25, lo: 0, hi: 0.25, outliers: [1]});
});

test('a whisker never points into the box, and outliers stay those beyond the fences', () => {
  // q3 = 40 is interpolated past every value inside the upper fence (88.75):
  // the upper whisker has no length, and 100 is an outlier.
  expect(boxStats([0, 10, 20, 100])).toEqual({q1: 7.5, median: 15, q3: 40, lo: 0, hi: 40, outliers: [100]});
  // The mirror image: q1 = 60, below every value inside the lower fence.
  expect(boxStats([0, 80, 90, 100])).toEqual({q1: 60, median: 85, q3: 92.5, lo: 60, hi: 100, outliers: [0]});
});

test('a benchmark with many outliers keeps exact statistics and draws a rank sample, extremes included', () => {
  // 1000 series at 10%, and 300 outliers on either side of them.
  const errors = [
    ...Array.from({length: 1000}, () => 10),
    ...Array.from({length: 300}, (_, i) => 0.001 * (i + 1)),
    ...Array.from({length: 300}, (_, i) => 1000 + i),
  ];
  const rows = errors.flatMap((error, i) => [1, 2].map((x) => row('g', 'a', x, error, {non_scaling_params: {p: i}})));
  const [group] = weighted(rows);
  const [a] = group.benchmarks;
  // Each series has a launch at each of two x.
  expect([a.count, a.launches]).toEqual([1600, 3200]);
  expect([a.q1, a.median, a.q3, a.lo, a.hi]).toEqual([10, 10, 10, 10, 10]);
  expect(a.outliers).toHaveLength(OUTLIER_DOTS);
  // The extremes are always drawn, the rest evenly spaced by rank.
  expect(a.outliers[0]).toBeCloseTo(0.001, 9);
  expect(a.outliers.at(-1)).toBeCloseTo(1299, 9);
  expect(a.outliers).toEqual([...a.outliers].sort((x, y) => x - y));
  // The mean counts every series.
  const mean = errors.reduce((sum, e) => sum + e, 0) / errors.length;
  expect(a.error).toBeCloseTo(mean, 6);
  // The summary encodes the count and the sampled outliers.
  const summary = buildSummary({
    rows: rows.map((r, i) => ({...r, plot: Math.floor(i / 2) + 1})),
    benchmarks, groups: [[1, 'g', 'G']], overview: false,
  })({scurve: 0, cdf: 0, scatter: 0});
  const [decoded] = weightedCharts(summary).groups[0].benchmarks;
  expect([decoded.count, decoded.launches, decoded.outliers.length]).toEqual([1600, 3200, OUTLIER_DOTS]);
  expect(decoded.outliers.at(-1)).toBe(1299);
  // The counts beyond the trimmed axis are exact over every launch, alike in
  // both representations: the 600 launches under 1%, and those over the top edge.
  const all = rows.map((r) => r.values.sim - r.values.hw);
  const top = weightedCharts(summary).top;
  expect(decoded.below).toBe(600);
  expect(decoded.above).toBe(all.filter((error) => error > top).length);
  expect(decoded.above).toBeGreaterThan(0);
  expect([a.above, a.below]).toEqual([decoded.above, decoded.below]);
});

test('the trimmed top edge is the CDF edge, over the same comparisons', () => {
  // One launch per error 1%–300%: the CDF's 98th percentile, past 100%.
  const rows = Array.from({length: 300}, (_, i) => row('g', 'a', 1, i + 1, {non_scaling_params: {p: i}}));
  const pairs = comparisonPairs(rows, benchmarks);
  const cap = cdfTrim(pairs, pairs.length, false);
  expect(cap).toBeGreaterThan(100);
  const {top, groups} = weightedFromPairs(pairs, ['g']);
  // Rounded up to four significant digits, as the summary encodes it.
  expect(Number(top.toPrecision(4))).toBe(top);
  expect(top).toBeGreaterThanOrEqual(cap);
  expect(top - cap).toBeLessThan(0.1);
  expect(groups[0].benchmarks[0].above).toBe(300 - Math.floor(top));
});

test('the trimmed top edge never cuts a box or a dot', () => {
  // A thousand launches at 5% put the 98th percentile at 5%, so the CDF
  // stops at 100%; a benchmark of ten launches at 500% raises the edge.
  const rows = [
    ...Array.from({length: 1000}, (_, i) => row('g', 'a', 1, 5, {non_scaling_params: {p: i}})),
    ...Array.from({length: 10}, (_, i) => row('g', 'b', 1, 500, {...launch('k', i)})),
  ];
  const pairs = comparisonPairs(rows, benchmarks);
  expect(cdfTrim(pairs, pairs.length, false)).toBe(100);
  const {top, groups} = weightedFromPairs(pairs, ['g']);
  expect(top).toBe(500);
  expect(groups[0].benchmarks.map((b) => b.above)).toEqual([0, 0]);
});

test('launches beyond count those over the top edge and those under 1%, exact matches included', () => {
  const sorted = Float64Array.from([0, 0, 0.5, 0.99999, 1, 50, 100, 100.0001, 300]);
  expect(WEIGHTED_FLOOR).toBe(1);
  expect(launchesBeyond(sorted, 100)).toEqual({above: 2, below: 4});
  expect(launchesBeyond(new Float64Array(0), 100)).toEqual({above: 0, below: 0});
  // The edge, from every launch and the groups' boxes and dots.
  const groups = [{error: 20, benchmarks: [{error: 20, q3: 40}]}];
  expect(weightedTop(Float64Array.from([1, 2, 3]), groups)).toBe(40);
  // The 98th percentile of 1, 2 and 1234.56: 2 + 0.94 × 1232.56 = 1160.6,
  // rounded up to four digits.
  expect(weightedTop(Float64Array.from([1, 2, 1234.56]), groups)).toBe(1161);
});

test('many benchmarks share the dot budget, each keeping its extremes', () => {
  expect(outlierDots(10)).toBe(OUTLIER_DOTS);
  expect(outlierDots(1000)).toBe(OUTLIER_DOTS_TOTAL / 1000);
  expect(outlierDots(16000)).toBe(2);
});

test('benchmarks whose encoded errors tie rank alike in the hosted summary and the full snapshot', async () => {
  const {weightedSuite} = await import('../site/WeightedChart.jsx');
  // b and a differ past four digits, and c in another group ties them there.
  const rows = [
    row('g', 'a', 1, 10.00001),
    row('g', 'b', 1, 10.00002),
    row('h', 'c', 1, 10.00003),
  ];
  const input = {rows, benchmarks, groups: [[1, 'g', 'G'], [2, 'h', 'H']], overview: true};
  const summary = buildSummary(input)({scurve: 0, cdf: 0, scatter: 0});
  const order = (groups) => weightedSuite(groups).columns.map((column) => column.group + ' ' + column.benchmark);
  const file = order(weightedFromPairs(comparisonPairs(rows, benchmarks), ['g', 'h']).groups);
  expect(order(weightedCharts(summary).groups)).toEqual(file);
  // Ties at four digits by group order, then by exact error within one.
  expect(file).toEqual(['g b', 'g a', 'h c']);
});
