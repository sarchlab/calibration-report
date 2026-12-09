import {MantineProvider} from '@mantine/core';
import {fireEvent, render, screen, waitFor, within} from '@testing-library/react';
import {afterEach, expect, test} from 'vitest';
import {Report} from '../site/App.jsx';
import {benchmarkAnchor, chartAnchor} from '../site/ReportLinks.jsx';
import {plotKey} from '../site/model.js';
import {swarm, WeightedChart, weightedSuite} from '../site/WeightedChart.jsx';

const values = {
  hw: {name: 'Measured', unit: 'ns', role: 'hardware_measurement'},
  sim: {name: 'Simulated', unit: 'ns', role: 'simulator_output'},
};
// Group a: benchmark wide has series p=1 at 10% and p=2 at 90% (50%), and
// narrow one series at 20%: weighted 35%. Group b: narrow at 5%.
const snapshot = {
  report: {title: 'Weighted', groups: {a: {name: 'Device A'}, b: {name: 'Device B', headline: true}}},
  benchmarks: {
    wide: {scaling_param: 'x', params: {x: {unit: ''}, p: {unit: 'B'}}, values},
    narrow: {scaling_param: 'x', params: {x: {unit: ''}, p: {unit: 'B'}}, values},
  },
  data: [
    {group: 'a', benchmark: 'wide', x: 1, non_scaling_params: {p: 1}, values: {hw: 100, sim: 110}},
    {group: 'a', benchmark: 'wide', x: 1, non_scaling_params: {p: 2}, values: {hw: 100, sim: 190}},
    {group: 'a', benchmark: 'narrow', x: 1, non_scaling_params: {p: 1}, values: {hw: 100, sim: 120}},
    {group: 'b', benchmark: 'narrow', x: 1, non_scaling_params: {p: 1}, values: {hw: 100, sim: 105}},
  ],
};
const mount = () => render(<MantineProvider><Report snapshot={snapshot} /></MantineProvider>);
const figure = (name) => screen.getByText(name, {selector: 'figcaption'}).closest('figure');

afterEach(() => {
  window.location.hash = '';
});

// The weighted chart's statistics, as name-value pairs.
const weightedStats = (chart) =>
  [...chart.querySelectorAll('.stats > div')].map((entry) => [
    entry.querySelector('dt').textContent,
    entry.querySelector('dd').textContent,
  ]);

test('the Overview draws one weighted chart ranking the selected groups as one suite', () => {
  // Group b also has wide, at 30%: ranked together the groups interleave.
  const both = {
    ...snapshot,
    data: [
      ...snapshot.data,
      {group: 'b', benchmark: 'wide', x: 1, non_scaling_params: {p: 1}, values: {hw: 100, sim: 130}},
    ],
  };
  render(<MantineProvider><Report snapshot={both} /></MantineProvider>);
  const charts = () => document.querySelectorAll('.weighted-chart');
  expect(charts()).toHaveLength(1);
  const chart = figure('Benchmark error (weighted)');
  // A fixed title; the weighted error, the mean of all four benchmarks, is
  // in the statistics under the plot.
  expect(chart.querySelector('figcaption').textContent).toBe('Benchmark error (weighted)');
  expect(weightedStats(chart)).toEqual([['Weighted error', '26.3%']]);
  const svg = chart.querySelector('.weighted-plot svg');
  const lines = [...svg.querySelectorAll('line[stroke-dasharray="5 3"]')];
  expect(lines).toHaveLength(1);
  const links = within(chart).getAllByRole('link', {name: /over \d+ series$/});
  // From the largest error to the smallest.
  expect(links.map((link) => link.getAttribute('aria-label'))).toEqual([
    'Device A · wide: 50% over 2 series',
    'Device B · wide: 30% over 1 series',
    'Device A · narrow: 20% over 1 series',
    'Device B · narrow: 5% over 1 series',
  ]);
  // The line sits at the mean, between the 30% and 20% dots.
  const height = (link) => Number(link.querySelector('circle').getAttribute('cy'));
  const line = Number(lines[0].getAttribute('y1'));
  expect(line).toBeGreaterThan(height(links[1]));
  expect(line).toBeLessThan(height(links[2]));
  // Each column links in its own group; its tooltip names the group.
  expect(links[0].getAttribute('href')).toBe('#' + benchmarkAnchor('a', 'wide'));
  expect(links[1].getAttribute('href')).toBe('#' + benchmarkAnchor('b', 'wide'));
  fireEvent.mouseEnter(links[1]);
  expect(within(chart).getByRole('status').textContent).toBe('Device B · wideSeries1Error30%');
  // One group selected: its own error, no group names, the same title.
  fireEvent.click(within(screen.getByRole('group', {name: 'Groups in the summary'})).getByRole('button', {name: 'Device B'}));
  expect(charts()).toHaveLength(1);
  const one = figure('Benchmark error (weighted)');
  expect(weightedStats(one)).toEqual([['Weighted error', '35%']]);
  expect(within(one).getAllByRole('link', {name: /over \d+ series$/})[0].getAttribute('aria-label')).toBe(
    'wide: 50% over 2 series',
  );
  // A group tab has its own.
  fireEvent.click(screen.getByRole('tab', {name: 'Device B'}));
  expect(weightedStats(figure('Benchmark error (weighted)'))).toEqual([['Weighted error', '17.5%']]);
});

test('an Overview of several groups names its one group with comparisons', () => {
  // Group b is selected too but has no pair: its benchmarks still say A.
  const onlyA = {...snapshot, data: snapshot.data.filter((point) => point.group === 'a')};
  render(<MantineProvider><Report snapshot={onlyA} /></MantineProvider>);
  const chart = figure('Benchmark error (weighted)');
  expect(weightedStats(chart)).toEqual([['Weighted error', '35%']]);
  const links = within(chart).getAllByRole('link', {name: /over \d+ series$/});
  expect(links[1].getAttribute('aria-label')).toBe('Device A · narrow: 20% over 1 series');
  fireEvent.mouseEnter(links[1]);
  expect(within(chart).getByRole('status').textContent).toBe('Device A · narrowSeries1Error20%');
});

test('the average and maximum error are in the S-curve card only', () => {
  mount();
  const card = (name) => screen.getByText(name, {selector: 'figcaption'}).closest('figure');
  expect(within(card('S-curve')).getByText('Average error')).toBeTruthy();
  expect(within(card('S-curve')).getByText('Max error')).toBeTruthy();
  for (const name of ['Absolute error distribution (CDF)', 'Measured vs. simulated'])
    expect(within(card(name)).queryByText(/^(Average|Max) error$/)).toBeNull();
  expect(within(card('Measured vs. simulated')).getByText('Kendall’s τ-b')).toBeTruthy();
});

test('the weighted chart expands to a full-screen overlay like the other summary charts', () => {
  // Mantine's test environment renders modals without transitions.
  render(<MantineProvider env="test"><Report snapshot={snapshot} /></MantineProvider>);
  fireEvent.click(screen.getByRole('button', {name: 'Expand Benchmark error (weighted)'}));
  const dialog = () => screen.getByRole('dialog');
  expect(within(dialog()).getByText('Benchmark error (weighted)')).toBeTruthy();
  expect(within(dialog()).getByText('Parameter series')).toBeTruthy();
  const plot = within(dialog()).getByRole('img');
  expect(plot.closest('.chart-overlay-plot')).toBeTruthy();
  fireEvent.keyDown(document.activeElement ?? document.body, {key: 'Escape'});
  expect(screen.queryByRole('dialog')).toBeNull();
  // Following a benchmark from the overlay leaves it.
  fireEvent.click(screen.getByRole('button', {name: 'Expand Benchmark error (weighted)'}));
  const link = within(dialog()).getAllByRole('link', {name: /over \d+ series$/})[0];
  fireEvent.click(link);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(window.location.hash).toBe(link.getAttribute('href'));
  fireEvent.click(screen.getByRole('button', {name: 'Expand Benchmark error (weighted)'}));
  fireEvent.click(within(dialog()).getByRole('button', {name: 'Close expanded chart'}));
  expect(screen.queryByRole('dialog')).toBeNull();
});

test('a suite ranks by decreasing error, equal errors by group order, then benchmark', () => {
  const group = (key, names) => ({
    group: key,
    error: 10,
    benchmarks: names.map((benchmark) => ({benchmark, error: 10, count: 1, series: []})),
  });
  const top = {group: 'x', error: 50, benchmarks: [{benchmark: 'c', error: 50, count: 1, series: []}]};
  const {error, columns} = weightedSuite([group('z', ['b', 'a']), group('y', ['a']), top]);
  expect(columns.map((column) => column.group + ' ' + column.benchmark)).toEqual(['x c', 'z a', 'z b', 'y a']);
  expect(error).toBe(20);
});

test('hovering shows a benchmark or a series, and clicking jumps to it', () => {
  mount();
  fireEvent.click(screen.getByRole('tab', {name: 'Device A'}));
  const chart = figure('Benchmark error (weighted)');
  const svg = within(chart).getByRole('img');
  // Columns by decreasing benchmark error: wide (50%), then narrow (20%).
  const links = within(chart).getAllByRole('link', {name: /over \d series/});
  expect(links.map((link) => link.getAttribute('aria-label'))).toEqual([
    'wide: 50% over 2 series',
    'narrow: 20% over 1 series',
  ]);
  expect(links[0].getAttribute('href')).toBe('#' + benchmarkAnchor('a', 'wide'));
  fireEvent.mouseEnter(links[0]);
  expect(within(chart).getByRole('status').textContent).toBe('wideSeries2Error50%');
  // The p=2 series sits far above its benchmark's dot.
  const small = [...svg.querySelectorAll('.weighted-series')]
    .reduce((top, circle) => (Number(circle.getAttribute('cy')) < Number(top.getAttribute('cy')) ? circle : top));
  fireEvent.mouseLeave(links[0]);
  fireEvent.mouseEnter(small);
  expect(within(chart).getByRole('status').textContent).toBe('widep=2 BError90%');
  fireEvent.click(small);
  expect(window.location.hash).toBe('#' + chartAnchor('a', 'wide', plotKey({p: 2}), 'ns'));
  fireEvent.mouseLeave(svg);
  expect(within(chart).queryByRole('status')).toBeNull();
});

const theme = {palette: ['#2b7884'], grid: '#eee', label: '#555', reference: '#777'};
const column = (benchmark, errors) => ({
  benchmark,
  error: errors.reduce((a, b) => a + b, 0) / errors.length,
  count: errors.length,
  series: errors.map((error, i) => ({error, params: {p: i}, kernel: null, unit: 'ns'})),
});
const dots = () => screen.getAllByRole('link', {name: /over \d+ series$/});
const groupName = (key) => key;
const chart = (data) => (
  <MantineProvider>
    <WeightedChart data={[data]} count={1} groupName={groupName} scope="a" benchmarks={{}} theme={theme} />
  </MantineProvider>
);

test('a live update drops a hover whose mark moved or went away', () => {
  const first = {group: 'a', error: 30, benchmarks: [column('x', [10, 30]), column('y', [40])]};
  const view = render(chart(first));
  fireEvent.mouseEnter(view.container.querySelectorAll('.weighted-series')[1]);
  expect(screen.getByRole('status').textContent).toContain('x');
  // Reordered: the hovered series' index now names another mark.
  view.rerender(chart({...first, benchmarks: [column('y', [5]), column('x', [10, 30])]}));
  expect(screen.queryByRole('status')).toBeNull();
  fireEvent.mouseEnter(dots()[0]);
  expect(screen.getByRole('status').textContent).toContain('x');
  // The hovered column is gone.
  view.rerender(chart({...first, benchmarks: [column('y', [5])]}));
  expect(screen.queryByRole('status')).toBeNull();
});

test('a lone series sits at the center of its column, under its benchmark', () => {
  const data = {group: 'a', error: 20, benchmarks: Array.from({length: 40}, (_, i) => column('b' + i, [10 + i]))};
  const {container} = render(chart(data));
  const big = dots()[0].querySelector('circle');
  const small = container.querySelectorAll('.weighted-series')[0];
  expect([small.getAttribute('cx'), small.getAttribute('cy')]).toEqual([big.getAttribute('cx'), big.getAttribute('cy')]);
  // The benchmark's dot, painted later, is on top.
  expect(small.compareDocumentPosition(big) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

// The drawn series dots of each column of a rendered chart, {cx, cy}, and
// the columns' centers and band.
const swarmOf = (container) => {
  const centers = [...container.querySelectorAll('a > circle')].map((c) => Number(c.getAttribute('cx')));
  const series = [...container.querySelectorAll('.weighted-plot svg > g')].filter((g) => g.querySelector('.weighted-series'));
  return {
    centers,
    band: centers.length > 1 ? centers[1] - centers[0] : null,
    columns: series.map((g) =>
      [...g.querySelectorAll('.weighted-series')].map((c) => ({cx: Number(c.getAttribute('cx')), cy: Number(c.getAttribute('cy'))})),
    ),
  };
};

test('series dots form a swarm: no two overlap, and equal errors spread evenly to both sides', () => {
  // A spread of errors, a run of equal ones and a near tie.
  const errors = [5, 8, 8.2, 12, 12, 12, 12, 12, 15, 15.1, 15.2, 30, 31, 45];
  const data = {group: 'a', error: 20, benchmarks: [column('s', errors), column('t', [20])]};
  const {container} = render(chart(data));
  const {centers: all, columns} = swarmOf(container);
  // Column s is second: its error (17.3%) is below t's.
  const dotsOf = columns[1];
  const centers = [all[1]];
  for (let a = 0; a < dotsOf.length; a++)
    for (let b = a + 1; b < dotsOf.length; b++)
      expect(Math.hypot(dotsOf[a].cx - dotsOf[b].cx, dotsOf[a].cy - dotsOf[b].cy)).toBeGreaterThanOrEqual(5);
  // The five 12% dots: the center, then pairs at equal distances either side.
  const twelve = dotsOf.filter((dot, j) => errors[j] === 12).map((dot) => +(dot.cx - centers[0]).toFixed(6));
  expect(twelve[0]).toBe(0);
  const d = Math.abs(twelve[1]);
  expect(twelve.map(Math.abs).sort((x, y) => x - y)).toEqual([0, d, d, 2 * d, 2 * d]);
  expect(twelve.reduce((sum, x) => sum + x, 0)).toBeCloseTo(0);
  // A lone error sits at the center.
  expect(dotsOf[errors.indexOf(45)].cx).toBe(centers[0]);
});

test('the swarm is deterministic and alternates sides by distance', () => {
  const offsets = swarm([50, 50, 50, 50, 50], 100);
  expect(offsets).toEqual(swarm([50, 50, 50, 50, 50], 100));
  expect(offsets[0]).toBe(0);
  expect(offsets[1]).toBeCloseTo(-5.5);
  expect(offsets[2]).toBeCloseTo(5.5);
  expect(offsets.slice(3).map(Math.abs)).toEqual([11, 11]);
  expect(Math.sign(offsets[3])).toBe(-Math.sign(offsets[4]));
  // Far apart heights: every dot at the center.
  expect(swarm([10, 30, 50], 100)).toEqual([0, 0, 0]);
});

test('a crowded swarm stays inside its band, at the edges', () => {
  const data = {
    group: 'a',
    error: 20,
    benchmarks: Array.from({length: 40}, (_, i) => column('b' + i, Array.from({length: 30}, () => 10 + i))),
  };
  const {container} = render(chart(data));
  const {centers, band, columns} = swarmOf(container);
  columns.forEach((column, i) => {
    for (const dot of column) expect(Math.abs(dot.cx - centers[i])).toBeLessThanOrEqual(band / 2 - 2.5 + 1e-9);
    // Unclamped dots never overlap.
    const free = column.filter((dot) => Math.abs(dot.cx - centers[i]) < band / 2 - 2.5 - 1e-9);
    for (let a = 0; a < free.length; a++)
      for (let b = a + 1; b < free.length; b++)
        expect(Math.hypot(free[a].cx - free[b].cx, free[a].cy - free[b].cy)).toBeGreaterThanOrEqual(5);
    expect(column.some((dot) => Math.abs(Math.abs(dot.cx - centers[i]) - (band / 2 - 2.5)) < 1e-9)).toBe(true);
  });
});

test('a sampled column says how many of its series it draws', () => {
  const many = column('m', Array.from({length: 300}, (_, i) => i + 1));
  const data = {group: 'a', error: many.error, benchmarks: [{...many, series: many.series.slice(0, 200)}]};
  render(chart(data));
  fireEvent.mouseEnter(dots()[0]);
  expect(screen.getByRole('status').textContent).toBe('mSeries300Drawn200 of 300Error151%');
  expect(screen.getByText(/draws a sample of them/)).toBeTruthy();
});

test('a series tooltip counts the other drawn series of its column with the same error', () => {
  // 10.06% sits well under half a pixel from 10% but is another error.
  const data = {group: 'a', error: 15, benchmarks: [column('t', [10, 10, 10, 10.06, 30])]};
  const {container} = render(chart(data));
  const [first, , , close, last] = container.querySelectorAll('.weighted-series');
  expect(Math.abs(Number(close.getAttribute('cy')) - Number(first.getAttribute('cy')))).toBeLessThan(0.5);
  fireEvent.mouseEnter(first);
  expect(screen.getByRole('status').textContent).toBe('tp=0Error10%+2 more series with the same error');
  fireEvent.mouseEnter(close);
  expect(screen.getByRole('status').textContent).toBe('tp=3Error10.1%');
  fireEvent.mouseEnter(last);
  expect(screen.getByRole('status').textContent).toBe('tp=4Error30%');
});

test('a series dot whose promoted chart draws nothing opens its benchmark', async () => {
  // One x per parameter set: the promoted chart has no slope to draw.
  const oneX = {
    report: {title: 'One x', groups: {a: {name: 'Device A'}}},
    benchmarks: {promo: {scaling_param: 'x', params: {x: {unit: ''}, p: {unit: ''}}, values, promote: 'p'}},
    data: [1, 2].map((p) => ({group: 'a', benchmark: 'promo', x: 1, non_scaling_params: {p}, values: {hw: 100, sim: 100 + 10 * p}})),
  };
  render(<MantineProvider><Report snapshot={oneX} /></MantineProvider>);
  fireEvent.click(document.querySelector('.weighted-chart .weighted-series'));
  const card = '#' + benchmarkAnchor('a', 'promo');
  await waitFor(() => expect(window.location.hash).toBe(card));
  expect(document.getElementById(card.slice(1))).toBeTruthy();
});

test('a series dot whose chart draws opens it', async () => {
  mount();
  fireEvent.click(screen.getByRole('tab', {name: 'Device A'}));
  const chart = figure('Benchmark error (weighted)');
  fireEvent.click(chart.querySelector('.weighted-series'));
  await waitFor(() => expect(document.getElementById(window.location.hash.slice(1))).toBeTruthy());
  expect(window.location.hash).not.toBe('#' + benchmarkAnchor('a', 'narrow'));
});

test('a series lookup answered after a newer click or a navigation sets no target', async () => {
  // Lookups that ignore their abort signal, answered in reverse order.
  const answers = [];
  const locateSeries = (group, benchmark, series) =>
    new Promise((resolve) => answers.push(() => resolve('key-' + series.params.p)));
  const data = {group: 'a', error: 20, benchmarks: [column('x', [10, 30])]};
  data.benchmarks[0].series.forEach((one, i) => (one.plot = 100 + i));
  const {container} = render(
    <MantineProvider>
      <WeightedChart data={[data]} count={1} groupName={groupName} scope="a" benchmarks={{}} theme={theme} locateSeries={locateSeries} />
    </MantineProvider>,
  );
  const [first, second] = container.querySelectorAll('.weighted-series');
  fireEvent.click(first);
  fireEvent.click(second);
  answers[1]();
  await waitFor(() => expect(window.location.hash).toBe('#' + chartAnchor('a', 'x', 'key-1', 'ns')));
  answers[0]();
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(window.location.hash).toBe('#' + chartAnchor('a', 'x', 'key-1', 'ns'));
  // A lookup outlived by the reader's own navigation is dropped too.
  fireEvent.click(first);
  window.location.hash = 'elsewhere';
  answers[2]();
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(window.location.hash).toBe('#elsewhere');
});
