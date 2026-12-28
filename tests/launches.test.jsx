// Launches as a point property: sums per kernel, promotion (slopes), and
// the removal of launch groups and launch ordinals (README, "Launches" and
// "Promotion").
import {MantineProvider} from '@mantine/core';
import {fireEvent, render, screen, waitFor, within} from '@testing-library/react';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {describe, expect, test} from 'vitest';
import {Report} from './Snapshot.jsx';
import {sameRow} from '../site/Charts.jsx';
import {PointDescription} from '../site/PointDetails.jsx';
import {chartAnchor} from '../site/ReportLinks.jsx';
import * as model from '../site/model.js';
import {
  chartPromote,
  groupCharts,
  indexReport,
  launchSum,
  linearFit,
  plotKey,
  promotedAxis,
  promotedParam,
  promotedRows,
  rowMarks,
  summedRows,
} from '../site/model.js';
import {gaussianPoints, hwOf, launchReport, nwBenchmark, nwPoints, simOf, sradPoints} from './launch-fixture.js';

const launch = (index, values, statuses) => ({
  group: 'gpu',
  benchmark: 'b',
  x: 4,
  non_scaling_params: {p: 1},
  launch: {kernel: 'k', index},
  values,
  ...(statuses && {statuses}),
});

describe('launch sums', () => {
  test('sum each series over the launches at one x', () => {
    const row = launchSum([launch(2, {hw: 3, sim: 4}), launch(1, {hw: 1, sim: 2})]);
    expect(row).toMatchObject({
      group: 'gpu', benchmark: 'b', x: 4, non_scaling_params: {p: 1}, launch: {kernel: 'k'},
    });
    expect({...row.values}).toEqual({hw: 4, sim: 6});
    expect('statuses' in row).toBe(false);
    expect(row.launches).toEqual({count: 2, unavailable: {}, marks: {}});
  });

  test('make a series unavailable when any launch lacks a valid value, and count those launches', () => {
    const row = launchSum(
      [
        launch(1, {hw: 1, sim: 2}),
        launch(2, {hw: 3, sim: null}, {sim: {state: 'failed', reason: 'crash'}}),
        launch(3, {hw: 5, sim: null}, {sim: {state: 'running'}}),
        launch(4, {hw: 7}),
        launch(5, {hw: 9, sim: null}, {sim: {state: 'failed', reason: 'crash'}}),
        launch(6, {hw: 11, sim: Infinity}),
      ],
      true,
    );
    expect({...row.values}).toEqual({hw: 36, sim: null});
    // Missing, null, non-finite and queued values all count as unavailable.
    expect({...row.launches.unavailable}).toEqual({sim: 5});
    // The marker shows a drawn status other than `running` if there is one.
    expect({...row.statuses}).toEqual({sim: {state: 'failed', reason: 'crash'}});
    // Launches without a value or a drawn status (k = 4 and 6) are counted
    // as unavailable.
    expect(row.launches.marks.sim).toEqual([
      ['failed', null, 2, [['crash', 2]], 0],
      ['running', null, 1, [[null, 1]], 0],
      ['unavailable', null, 2, [[null, 2]], 0],
    ]);
    expect(rowMarks(row, 'sim')).toEqual([
      {status: {state: 'failed', reason: 'crash'}, launches: 2},
      {status: {state: 'running'}, launches: 1},
      {status: {state: 'unavailable'}, launches: 2},
    ]);
    expect(rowMarks(row, 'hw')).toEqual([]);
    // Kept launches are in index order.
    expect(row.launches.rows.map((point) => point.launch.index)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  test('leave queued-only sums undrawn, mark partly queued ones, and keep points without a launch', () => {
    const queued = launchSum([launch(1, {hw: null}, {hw: {state: 'queued'}}), launch(2, {hw: null})]);
    expect(queued.values.hw).toBeNull();
    expect('statuses' in queued).toBe(false);
    expect(rowMarks(queued, 'hw')).toEqual([]);
    // A sum missing for a launch without a drawn status is still marked and
    // counted, never left out silently.
    const partly = launchSum([launch(1, {hw: 1}), launch(2, {hw: null}, {hw: {state: 'queued'}})]);
    expect(partly.values.hw).toBeNull();
    expect(partly.statuses).toEqual({hw: {state: 'unavailable'}});
    expect(rowMarks(partly, 'hw')).toEqual([{status: {state: 'unavailable'}, launches: 1}]);
    // Complete hardware makes the sum drawable, so two statusless simulated
    // nulls are marked too.
    const statusless = launchSum([launch(1, {hw: 1, sim: null}), launch(2, {hw: 2, sim: null})]);
    expect({...statusless.values}).toEqual({hw: 3, sim: null});
    expect(rowMarks(statusless, 'sim')).toEqual([{status: {state: 'unavailable'}, launches: 2}]);
    const plain = {group: 'gpu', benchmark: 'b', x: 1, non_scaling_params: {}, values: {hw: 1}};
    expect(launchSum([plain])).toBe(plain);
    expect(rowMarks({...plain, values: {hw: null}, statuses: {hw: {state: 'timeout'}}}, 'hw')).toEqual([
      {status: {state: 'timeout'}, launches: 1},
    ]);
    // summedRows drops rows that draw nothing and orders by x.
    const rows = summedRows([
      {...launch(1, {hw: 2}), x: 8},
      launch(1, {hw: null}, {hw: {state: 'queued'}}),
      launch(2, {hw: null}),
      {...launch(2, {hw: 3}), x: 8},
    ]);
    expect(rows.map((row) => [row.x, row.values.hw])).toEqual([[8, 5]]);
  });

  test('bound the reasons a sum lists and count the launches with other reasons', () => {
    const sum = model.launchAccumulator();
    for (let k = 1; k <= 50; k++)
      sum.add(launch(k, {hw: k, sim: null}, {sim: {state: k % 2 ? 'failed' : 'timeout',
        reason: 'reason ' + (k % 7) + ' ' + 'r'.repeat(900)}}));
    const row = sum.row();
    expect(row.launches.count).toBe(50);
    expect(row.launches.unavailable).toEqual({sim: 50});
    const [failed, timeout] = row.launches.marks.sim;
    // Exact counts per state; at most SUM_REASONS reasons over both states.
    expect(failed.slice(0, 3)).toEqual(['failed', null, 25]);
    expect(timeout.slice(0, 3)).toEqual(['timeout', null, 25]);
    expect(failed[3].length + timeout[3].length).toBe(model.SUM_REASONS);
    for (const [, , launches, reasons, others] of [failed, timeout])
      expect(reasons.reduce((n, [, k]) => n + k, 0) + others).toBe(launches);
    const marks = rowMarks(row, 'sim');
    expect(marks.at(-1)).toEqual({status: {state: 'timeout', reason: 'other reasons'}, launches: timeout[4]});
    expect(JSON.stringify(row).length).toBeLessThan((model.SUM_REASONS + 1) * 1000 + 1000);
  });

  test('a file report has one plot per parameters and kernel, summed per x', () => {
    const {benchmarks, data} = launchReport();
    const nw = indexReport(data, benchmarks).groups.get('gpu').benchmarks[0];
    expect(nw.plots.map((plot) => [plot.params.penalty, plot.kernel])).toEqual([
      [1, 'nw_kernel1'], [1, 'nw_kernel2'], [10, 'nw_kernel1'], [10, 'nw_kernel2'],
    ]);
    const rows = summedRows(nw.plots[1].points);
    // nw_kernel2 runs k = n/16 + 1 .. 2n/16 - 1.
    expect(rows.map((row) => row.x)).toEqual([32, 48, 64]);
    const ks = [5, 6, 7];
    expect(rows[2].values).toEqual({
      hw: ks.reduce((sum, k) => sum + hwOf(64, k), 0),
      sim: ks.reduce((sum, k) => sum + simOf(64, k), 0),
    });
    expect(rows[2].launches.count).toBe(3);
    // Pairs stay one per launch.
    expect(nw.plots[1].pairs).toHaveLength(1 + 2 + 3);
  });
});

describe('plot and chart names', () => {
  test('a kernel is part of a plot name, and promotion names its parameter', () => {
    expect(plotKey({b: 2, a: 1})).toBe('[["a",1],["b",2]]');
    expect(plotKey({a: 1}, 'k')).toBe('[[["a",1]],"k"]');
    const plots = [
      {params: {p: 1, q: 'x'}, kernel: 'k1'},
      {params: {p: 2, q: 'x'}, kernel: 'k1'},
      {params: {p: 1, q: 'x'}, kernel: 'k2'},
      {params: {p: 1, q: 'y'}, kernel: null},
    ];
    expect(groupCharts(plots).map((chart) => chart.plots.length)).toEqual([1, 1, 1, 1]);
    const promoted = groupCharts(plots, 'p');
    expect(promoted.map((chart) => [chart.params, chart.kernel, chart.plots.length])).toEqual([
      [{q: 'x'}, 'k1', 2],
      [{q: 'x'}, 'k2', 1],
      [{q: 'y'}, null, 1],
    ]);
    expect(chartPromote(promoted[0].parameters)).toBe('p');
    // Not promoted: entries (even three of them), objects, kernels.
    for (const name of [plotKey({a: 1, b: 2, c: 3}), plotKey({a: 1}, 'k'), '{"a":1}', '[{"a":1},"k"]', 'not json'])
      expect(chartPromote(name)).toBeNull();
    expect(chartPromote('[{"a":1},null,"p"]')).toBe('p');
  });

  test('the promoted parameter: a choice, else the declared default, else none', () => {
    const meta = {...nwBenchmark, promote: 'penalty'};
    expect(promotedParam(undefined, meta)).toBe('penalty');
    expect(promotedParam('', meta)).toBeNull();
    expect(promotedParam(undefined, nwBenchmark)).toBeNull();
    expect(promotedParam('penalty', nwBenchmark)).toBe('penalty');
    // Never the scaling parameter or an undeclared one.
    expect(promotedParam('n', meta)).toBeNull();
    expect(promotedParam('missing', meta)).toBeNull();
    expect(promotedParam(undefined, {...nwBenchmark, promote: 'n'})).toBeNull();
  });
});

describe('slopes', () => {
  test('ordinary least squares with at least two distinct x values', () => {
    expect(linearFit([[1, 3], [2, 5], [3, 7]])).toEqual({slope: 2, intercept: 1, n: 3});
    const fit = linearFit([[0, 1], [1, 2], [2, 2]]);
    expect(fit.slope).toBeCloseTo(0.5);
    expect(fit.intercept).toBeCloseTo(7 / 6);
    expect(linearFit([[1, 3]])).toBeNull();
    expect(linearFit([])).toBeNull();
    expect(linearFit([[2, 3], [2, 5]])).toBeNull();
  });

  const plot = (p, rows) => ({params: {p, q: 1}, kernel: 'k', rows});
  const row = (x, hw, sim) => ({group: 'g', benchmark: 'b', x, non_scaling_params: {}, values: {hw, sim}});
  const curves = [{id: 'hw'}, {id: 'sim'}];

  test('one point per plot at its promoted value, over valid values only', () => {
    const plots = [
      plot(10, [row(1, 2, 3), row(2, 4, null), row(3, 6, 9)]),
      plot(2, [row(1, 1, 1), row(2, 1, 1)]),
      // One valid x: no slope, so no point.
      plot(5, [row(1, 1, 1), row(2, null, null)]),
    ];
    const rows = promotedRows(plots, 'p', curves);
    expect(rows.map((r) => [r.x, {...r.values}])).toEqual([
      [2, {hw: 0, sim: 0}],
      [10, {hw: 2, sim: 3}],
    ]);
    expect(rows[1].promoted.fits.sim).toEqual({slope: 3, intercept: 0, n: 2});
    expect(rows[1].promoted.rows).toBe(plots[0].rows);
    expect(rows[1].non_scaling_params).toEqual({p: 10, q: 1});
    expect(rows[1].launch).toBeUndefined();
    // A series with fewer than 2 valid values is left out of its point.
    const partial = promotedRows([plot(1, [row(1, 1, 1), row(2, 3, null)])], 'p', curves);
    expect({...partial[0].values}).toEqual({hw: 2});
  });

  test('a pin follows its launch, not an equal-valued sibling launch', () => {
    const pair = (index) => ({
      id: '["hw","sim"]', plot: 3, actual: 10, prediction: 11, rank: 0,
      point: {...launch(index, {hw: 10, sim: 11})},
    });
    // A pinned comparison stays when the full data draws the same launch,
    // and closes when it draws its sibling with the same values.
    expect(sameRow(pair(1), pair(1))).toBe(true);
    expect(sameRow(pair(1), pair(2))).toBe(false);
  });

  test('a fit keeps the differences of large nearby x values', () => {
    expect(linearFit([[2 ** 53, 1], [2 ** 53 + 2, 3]])).toEqual({slope: 1, intercept: 1 - 2 ** 53, n: 2});
  });

  test('a categorical parameter gets a deterministic categorical axis', () => {
    const plots = ['b10', 'b2', true, 'a'].map((p, i) => plot(p, [row(1, 0, 0), row(2, i, i)]));
    const axis = promotedAxis(plots, 'p');
    expect(axis.categories).toEqual(['a', 'b2', 'b10', 'true']);
    const rows = promotedRows(plots, 'p', curves, axis);
    expect(rows.map((r) => [r.x, r.promoted.value])).toEqual([[0, 'a'], [1, 'b2'], [2, 'b10'], [3, true]]);
    // The same order whatever the plot order.
    expect(promotedAxis([...plots].reverse(), 'p').categories).toEqual(axis.categories);
    expect(promotedAxis([plot(3, []), plot(1.5, [])], 'p').categories).toBeNull();
  });

  test('categories keep typed values apart and disambiguate only colliding labels', () => {
    const plots = [true, 'true', 1, '1', 'x'].map((p) => plot(p, [row(1, 0, 0), row(2, 1, 1)]));
    const axis = promotedAxis(plots, 'p');
    expect(axis.categories).toEqual(['"1"', '1', '"true"', 'true', 'x']);
    expect([true, 'true', 1, '1', 'x'].map(axis.position)).toEqual([3, 2, 1, 0, 4]);
    const rows = promotedRows(plots, 'p', curves, axis);
    expect(new Set(rows.map((r) => r.x)).size).toBe(5);
  });
});

test('only numbered historical launch labels and their groups fold into a program', () => {
  const point = (label, group) => ({
    group: 'gpu', benchmark: 'example', x: 10,
    non_scaling_params: {launch: label, launch_group: group, size: 3},
    values: {hw: 2, sim: 3},
  });
  const rows = model.programRows([point('#1 first', 'a'), point('#2 next', 'b'),
    point('normal', 'a'), point('normal', 'b')]);
  expect(rows).toHaveLength(3);
  expect(rows[0].values).toEqual({hw: 4, sim: 6});
  expect(rows[0].non_scaling_params).toEqual({size: 3});
  expect(rows[1].non_scaling_params.launch_group).toBe('a');
});

describe('removed launch groupings', () => {
  test('leave no code behind', () => {
    for (const name of ['chartParams', 'isLaunchGroup', 'parseLaunch', 'launchOrdinalBenchmarks',
      'launchBands', 'launchGroupRows'])
      expect(name in model).toBe(false);
    const sources = ['site/model.js', 'site/Charts.jsx', 'site/drawing.js', 'site/PointDetails.jsx',
      'site/Hosted.jsx', 'site/App.jsx', 'site/csv.js', 'netlify/lib/api.js']
      .map((file) => readFileSync(join(process.cwd(), file), 'utf8'))
      .join('\n');
    for (const pattern of [/launch_ordinal/, /launchOrdinal/, /\bxOf\b/, /\blineOf\b/,
      /non_scaling_params\.launch/, /dispatches/])
      expect(sources).not.toMatch(pattern);
  });

  test('the schema declares launch and promote', () => {
    const schema = JSON.parse(readFileSync(join(process.cwd(), 'data.schema.json'), 'utf8'));
    expect(schema.$defs.point.properties.launch).toEqual({$ref: '#/$defs/launch'});
    expect(schema.$defs.launch).toMatchObject({
      required: ['kernel', 'index'],
      additionalProperties: false,
      properties: {index: {type: 'integer', minimum: 1}},
    });
    expect(schema.$defs.benchmark.properties.promote.type).toBe('string');
    expect(schema.$defs.benchmark.properties.divide_by_x).toMatchObject({type: 'boolean', default: false});
    expect(schema.$defs.benchmark.properties.display_level).toMatchObject({enum: ['program', 'kernel']});
    expect(schema.$defs.benchmark.dependentRequired.promote_breaks).toEqual(['promote']);
    expect(schema.$defs.benchmark.properties.promote_breaks).toMatchObject({
      type: 'array', minItems: 1, maxItems: 2, uniqueItems: true, items: {type: 'number'},
    });
  });
});

const mount = (snapshot) =>
  render(
    <MantineProvider>
      <Report snapshot={snapshot} />
    </MantineProvider>,
  );
const articles = () => screen.getAllByRole('article');
const headings = (card) => [...card.querySelectorAll('.series h3')].map((h) => h.textContent);
const pinned = () => document.querySelector('.point-detail-pinned');
// Opens a <details> disclosure (jsdom does not toggle it on a click).
function disclose(summary) {
  const disclosure = summary.closest('details');
  disclosure.open = true;
  fireEvent(disclosure, new Event('toggle'));
}

describe('Y ÷ X', () => {
  test('normalizes sums without changing raw launch rows, missing values or status', () => {
    const sum = launchSum([launch(1, {hw: 6, sim: 2}), launch(2, {hw: 2, sim: 4})]);
    const [divided] = model.divideRowsByX([sum]);
    expect(divided.values).toEqual({hw: 2, sim: 1.5});
    expect(divided.rawRow).toBe(sum);
    expect(sum.values).toEqual({hw: 8, sim: 6});
    const status = {sim: {state: 'failed'}};
    const special = JSON.parse('{"__proto__":12,"constructor":8}');
    const [zero, negative, tiny] = model.divideRowsByX([0, -4, Number.MIN_VALUE].map(
      (x) => ({x, values: special, statuses: status})));
    expect(Object.keys(zero.values)).toHaveLength(0);
    expect(zero.statuses).toBe(status);
    expect(negative.values.__proto__).toBe(-3);
    expect(negative.values.constructor).toBe(-2);
    expect(Object.keys(tiny.values)).toHaveLength(0);
  });

  test('shows the quotient in native units plus original durations and the raw launch table', () => {
    const meta = {scaling_param: 'array_bytes', params: {array_bytes: {unit: 'B'}, p: {unit: ''}},
      values: {hw: {name: 'GPU', unit: 'ns', role: 'hardware_measurement'}}};
    const sum = launchSum([launch(1, {hw: 6e6}), launch(2, {hw: 2e6})], true);
    const [point] = model.divideRowsByX([sum]);
    render(<MantineProvider><PointDescription description={{point}} benchmarks={{b: meta}}
      groups={{gpu: {name: 'GPU'}}} /></MantineProvider>);
    expect(screen.getByText('2,000,000')).toBeTruthy();
    expect(screen.getByText('ns/B')).toBeTruthy();
    expect(screen.getByText('Original 8 ms')).toBeTruthy();
    disclose(document.querySelector('summary'));
    expect(screen.getByText('8 ms')).toBeTruthy();
    expect(screen.getByText('6 ms')).toBeTruthy();
  });

  test('a sparse positive sweep uses log X in ratio mode and remembers a manual scale', () => {
    const points = [4096, 4194304, 67108864, 134217728, 201326592].map((x) =>
      ({...launch(1, {hw: x * 2, sim: x * 3}), x, benchmark: 'rodinia_nw',
        non_scaling_params: {penalty: 1}}));
    mount(launchReport(points));
    fireEvent.click(screen.getByRole('tab', {name: 'GPU'}));
    const chart = within(articles()[0]);
    const toggle = chart.getByRole('button', {name: /Y ÷ X for/});
    const xLog = chart.getByRole('button', {name: 'X log'});
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(toggle);
    expect(xLog.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(xLog);
    fireEvent.click(toggle);
    fireEvent.click(toggle);
    expect(xLog.getAttribute('aria-pressed')).toBe('false');
  });

  test('applies the benchmark default to every chart and keeps manual overrides across promotion', () => {
    const meta = {...nwBenchmark, divide_by_x: true};
    const data = nwPoints().map((p) => ({...p, x: p.x === 32 ? 0 : p.x}));
    mount(launchReport(data, {rodinia_nw: meta}));
    fireEvent.click(screen.getByRole('tab', {name: 'GPU'}));
    const card = articles()[0];
    const toggle = within(card).getByRole('button', {name: /Y ÷ X for/});
    const labels = () => [...card.querySelectorAll('.series canvas')].map((c) => c.getAttribute('aria-label'));
    const stats = () => card.querySelector('.benchmark-error').textContent;
    const rawStats = stats();
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    expect(labels().length).toBeGreaterThan(0);
    expect(labels().every((s) => s.includes('Y ÷ X'))).toBe(true);
    expect(screen.getByText(/undefined at X = 0/)).toBeTruthy();
    const select = within(card).getByRole('combobox', {name: /X axis/});
    fireEvent.change(select, {target: {value: 'penalty'}});
    expect(toggle.disabled).toBe(true);
    expect(labels().every((s) => !s.includes('Y ÷ X'))).toBe(true);
    fireEvent.change(select, {target: {value: ''}});
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(toggle);
    expect(screen.queryByText(/undefined at X = 0/)).toBeNull();
    expect(labels().every((s) => !s.includes('Y ÷ X'))).toBe(true);
    expect(stats()).toBe(rawStats);
  });
});

describe('in-memory snapshot', () => {
  test.each([true, false])('a chart link overrides the level default (program %s)', async (program) => {
    const meta = {...nwBenchmark, promote: 'penalty', display_level: 'program'};
    const key = program ? plotKey({penalty: 1}) : JSON.stringify([[], 'nw_kernel1', 'penalty']);
    const id = chartAnchor('gpu', 'rodinia_nw', key, 'ns', program);
    window.history.replaceState(null, '', '#' + id);
    try {
      mount(launchReport(nwPoints(), {rodinia_nw: meta}));
      await waitFor(() => expect(document.getElementById(id)?.hasAttribute('data-current-permalink')).toBe(true));
      expect(screen.getByRole('combobox', {name: /X axis/}).value).toBe(program ? '' : 'penalty');
    } finally {
      window.history.replaceState(null, '', window.location.pathname);
    }
  });

  test('the chart level scopes defaults while manual choices carry across levels', () => {
    const meta = {...nwBenchmark, promote: 'penalty', divide_by_x: true, display_level: 'program'};
    mount(launchReport(nwPoints(), {rodinia_nw: meta}));
    fireEvent.click(screen.getByRole('tab', {name: 'GPU'}));
    const [card] = articles();
    const button = (name) => within(card).getByRole('button', {name});
    const axis = within(card).getByRole('combobox', {name: /X axis/});
    const ratio = button(/Y ÷ X for/);
    expect(axis.value).toBe('');
    expect(ratio.getAttribute('aria-pressed')).toBe('false');
    expect(headings(card)).toHaveLength(4);
    fireEvent.click(button('Program'));
    expect(axis.value).toBe('penalty');
    expect(ratio.disabled).toBe(true);
    expect(headings(card)).toHaveLength(1);
    fireEvent.change(axis, {target: {value: ''}});
    expect(ratio.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(button('Kernel'));
    expect(ratio.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(ratio);
    fireEvent.click(button('Program'));
    expect(axis.value).toBe('');
    fireEvent.click(button('Kernel'));
    expect(ratio.getAttribute('aria-pressed')).toBe('true');
    fireEvent.change(axis, {target: {value: 'penalty'}});
    expect(headings(card)).toEqual(['nw_kernel1', 'nw_kernel2']);
    expect(ratio.disabled).toBe(true);
  });

  test.each([true, false])('live 100→101 calls locks only the affected benchmark (legacy %s)', (legacy) => {
    const make = (count) => {
      const data = Array.from({length: count}, (_, i) => ({
        group: 'gpu', benchmark: 'rodinia_nw', x: 1, values: {hw: 2, sim: 3},
        non_scaling_params: {penalty: 1, ...(legacy && {launch: '#' + (101 + i) + ' k', launch_group: String(i % 2)})},
        ...(!legacy && {launch: {kernel: 'k' + (i % 2), index: 101 + i}}),
      }));
      const nw = legacy ? {...nwBenchmark, params: {...nwBenchmark.params, launch: {unit: ''}, launch_group: {unit: ''}}} : nwBenchmark;
      return launchReport([...data, ...gaussianPoints()], {rodinia_nw: nw});
    };
    const view = mount(make(100));
    fireEvent.click(screen.getByRole('tab', {name: 'GPU'}));
    const kernel = (index) => within(articles()[index]).getByRole('button', {name: 'Kernel'});
    expect(kernel(0).disabled).toBe(false);
    view.rerender(<MantineProvider><Report snapshot={make(101)} revision={1} /></MantineProvider>);
    expect(kernel(0).disabled).toBe(true);
    expect(kernel(1).disabled).toBe(false);
    expect(headings(articles()[0])).toEqual(['penalty=1']);
    expect(within(articles()[0]).queryByRole('navigation')).toBeNull();
    fireEvent.click(within(screen.getByRole('group', {name: 'Summary level'})).getByRole('button', {name: 'Kernel'}));
    expect(kernel(0).disabled).toBe(true);
    expect(screen.getByText((101 + gaussianPoints().length) + ' paired measurements')).toBeTruthy();
  });

  test('summary defaults to program while each chart stays independently on kernel', () => {
    mount(launchReport(nwPoints()));
    expect(screen.getByText('6 paired measurements')).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', {name: 'GPU'}));
    const [nw] = articles();
    expect(headings(nw)).toHaveLength(4);
    fireEvent.click(within(nw).getByRole('button', {name: 'Program'}));
    expect(headings(nw)).toEqual(['penalty=1', 'penalty=10']);
    const summary = screen.getByRole('group', {name: 'Summary level'});
    fireEvent.click(within(summary).getByRole('button', {name: 'Kernel'}));
    expect(screen.getByText('30 paired measurements')).toBeTruthy();
    expect(headings(nw)).toHaveLength(2);
  });

  test('charts sum launches per kernel, with launch details and counted markers', () => {
    const data = [
      ...nwPoints({unavailable: (n, k) => (n === 48 && k <= 2 ? {state: 'timeout'} : null)}),
      ...sradPoints(),
    ];
    mount(launchReport(data));
    fireEvent.click(screen.getByRole('tab', {name: 'GPU'}));
    const [nw, srad] = articles();
    expect(headings(nw)).toEqual([
      'nw_kernel1 · penalty=1',
      'nw_kernel2 · penalty=1',
      'nw_kernel1 · penalty=10',
      'nw_kernel2 · penalty=10',
    ]);
    expect(headings(srad)).toEqual(['srad_cuda_1 · iterations=1', 'srad_cuda_2 · iterations=1']);
    const series = nw.querySelectorAll('.series')[0];
    // The statistics count launches, not sums: 2 + 3 + 4, two timed out.
    expect(within(series).getByTitle('Based on 7 paired measurements')).toBeTruthy();
    const marker = within(series).getByRole('button', {name: /Simulator kernel time/});
    expect(marker.getAttribute('aria-label')).toBe('n (cells) = 48\nSimulator kernel time · Timed out · 2 of 3 launches');
    const canvas = within(series).getByRole('img');
    expect(canvas.getAttribute('aria-label')).toMatch(/^Comparison by n \(cells\), /);
    canvas.focus();
    fireEvent.keyDown(canvas, {key: 'Home'});
    const details = pinned();
    expect(details.querySelector('.point-kernel').textContent).toBe('nw_kernel1');
    expect(within(details).getByText('Launches at this X').nextSibling.textContent).toBe('2');
    disclose(within(details).getByText('Launches (2)'));
    const table = details.querySelector('.point-launch-list table');
    expect([...table.querySelectorAll('tbody th')].map((th) => th.textContent)).toEqual(['#1', '#2']);
    expect(table.querySelector('tfoot th').textContent).toBe('Sum');
    expect(within(details).getByText('Error between sums')).toBeTruthy();
  });

  test('a status-only sum opens its details and launch list from its marker', () => {
    const data = nwPoints({sizes: [32, 64], penalties: [1]}).map((point) =>
      point.x === 64 && point.launch.kernel === 'nw_kernel1'
        ? {...point, values: {hw: null, sim: null},
          statuses: {sim: {state: 'failed', reason: 'reason ' + point.launch.index}}}
        : point);
    mount(launchReport(data));
    fireEvent.click(screen.getByRole('tab', {name: 'GPU'}));
    const series = articles()[0].querySelectorAll('.series')[0];
    fireEvent.click(within(series).getByRole('button', {name: /Simulator kernel time · Failed/}));
    const details = pinned();
    expect(details.querySelector('.point-kernel').textContent).toBe('nw_kernel1');
    expect(within(details).getByText('Launches at this X').nextSibling.textContent).toBe('4');
    disclose(within(details).getByText('Launches (4)'));
    const cells = [...details.querySelectorAll('.point-launch-list tbody tr')].map((tr) => tr.textContent);
    // Each launch's own reason, beside its state, also the 4th distinct
    // reason that the marker leaves out.
    expect(within(series).getByRole('button', {name: /Failed/}).getAttribute('aria-label')).not.toContain('reason 4');
    expect(cells[3]).toContain('failed · reason 4');
  });

  test('the declared default promotes a parameter; the selector overrides it, including with none', () => {
    const data = nwPoints({sizes: [32, 48, 64], penalties: [1, 10, 2]});
    mount(launchReport(data, {rodinia_nw: {...nwBenchmark, promote: 'penalty'}}));
    fireEvent.click(screen.getByRole('tab', {name: 'GPU'}));
    const [nw] = articles();
    const select = within(nw).getByRole('combobox', {name: 'X axis of rodinia nw'});
    expect(select.value).toBe('penalty');
    expect(headings(nw)).toEqual(['nw_kernel1', 'nw_kernel2']);
    const canvas = within(nw.querySelectorAll('.series')[0]).getByRole('img');
    expect(canvas.getAttribute('aria-label')).toMatch(/^Comparison by penalty, /);
    // One slope point per penalty, in numeric order.
    canvas.focus();
    fireEvent.keyDown(canvas, {key: 'Home'});
    expect(screen.getByText('1 / 6')).toBeTruthy();
    const details = pinned();
    expect(within(details).getByText('Linear fit over n')).toBeTruthy();
    expect(within(details).getAllByText('Slope')).toHaveLength(2);
    expect(within(details).getByText('Penalty').nextSibling.textContent).toBe('1');
    expect(details.querySelector('.point-unit').textContent).toBe('ms/cells');
    expect(within(details).getByText('Points (3)')).toBeTruthy();
    // None: back to one chart per (parameters, kernel).
    fireEvent.change(select, {target: {value: ''}});
    expect(headings(articles()[0])).toHaveLength(6);
    expect(pinned()).toBeNull();
    fireEvent.change(within(articles()[0]).getByRole('combobox', {name: /^X axis/}), {target: {value: 'penalty'}});
    expect(headings(articles()[0])).toEqual(['nw_kernel1', 'nw_kernel2']);
  });

  test('a categorical parameter is promoted on a categorical axis', () => {
    const data = gaussianPoints({sizes: [3, 4, 5]}).flatMap((point) =>
      ['fast', 'slow'].map((mode) => ({
        ...point,
        non_scaling_params: {mode},
        values: {hw: point.values.hw * (mode === 'slow' ? 2 : 1), sim: point.values.sim},
      })),
    );
    mount(launchReport(data, {
      rodinia_gaussian: {scaling_param: 'size', params: {size: {unit: ''}, mode: {unit: ''}}, values: nwBenchmark.values},
    }));
    fireEvent.click(screen.getByRole('tab', {name: 'GPU'}));
    const [gaussian] = articles();
    expect(headings(gaussian)).toHaveLength(4);
    fireEvent.change(within(gaussian).getByRole('combobox', {name: /^X axis/}), {target: {value: 'mode'}});
    expect(headings(articles()[0])).toEqual(['Fan1', 'Fan2']);
    const canvas = within(articles()[0].querySelectorAll('.series')[0]).getByRole('img');
    // The log X button is disabled for a categorical axis.
    const xLog = within(articles()[0].querySelectorAll('.series')[0]).getByRole('button', {name: 'X log'});
    expect(xLog.disabled).toBe(true);
    canvas.focus();
    fireEvent.keyDown(canvas, {key: 'End'});
    expect(pinned().textContent).toContain('Modeslow');
  });
});

describe('point details', () => {
  const benchmarks = {rodinia_nw: nwBenchmark};
  const groups = {gpu: {name: 'GPU'}};

  test('load the launches of a hosted sum page by page while the list is open', async () => {
    const points = nwPoints({sizes: [64], penalties: [1]}).filter((p) => p.launch.kernel === 'nw_kernel1');
    const row = launchSum(points);
    expect(row.launches.rows).toBeUndefined();
    const calls = [];
    const load = async (point, after) => {
      calls.push(after);
      expect(point).toBe(row);
      return after === null
        ? {rows: points.slice(0, 2), next: '2'}
        : {rows: points.slice(2), next: null};
    };
    render(
      <MantineProvider>
        <PointDescription
          description={{point: row, comparisons: []}}
          benchmarks={benchmarks}
          groups={groups}
          loadLaunches={load}
        />
      </MantineProvider>,
    );
    expect(calls).toEqual([]);
    disclose(screen.getByText('Launches (4)'));
    await waitFor(() =>
      expect([...document.querySelectorAll('tbody th')].map((th) => th.textContent)).toEqual(['#1', '#2', '#3', '#4']));
    expect(calls).toEqual([null, '2']);
    expect(screen.queryByText(/Loading launches/)).toBeNull();
  });
});
