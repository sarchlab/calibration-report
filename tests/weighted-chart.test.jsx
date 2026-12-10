import {MantineProvider} from '@mantine/core';
import {fireEvent, render, screen, waitFor, within} from '@testing-library/react';
import {afterEach, expect, test} from 'vitest';
import {Report} from '../site/App.jsx';
import {benchmarkAnchor} from '../site/ReportLinks.jsx';
import {boxStats} from '../site/model.js';
import {WeightedChart, weightedSuite} from '../site/WeightedChart.jsx';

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
  expect(within(chart).getByRole('status').textContent).toBe('Device B · wideLaunches1Series1Error30%');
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
  expect(within(chart).getByRole('status').textContent).toBe('Device A · narrowLaunches1Series1Error20%');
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
  expect(within(dialog()).getByText('Outlier launches')).toBeTruthy();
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
    benchmarks: names.map((benchmark) => ({benchmark, error: 10, count: 1})),
  });
  const top = {group: 'x', error: 50, benchmarks: [{benchmark: 'c', error: 50, count: 1}]};
  const {error, columns} = weightedSuite([group('z', ['b', 'a']), group('y', ['a']), top]);
  expect(columns.map((column) => column.group + ' ' + column.benchmark)).toEqual(['x c', 'z a', 'z b', 'y a']);
  expect(error).toBe(20);
});

test('a column is one link to its benchmark, whose tooltip gives its box plot', () => {
  mount();
  fireEvent.click(screen.getByRole('tab', {name: 'Device A'}));
  const chart = figure('Benchmark error (weighted)');
  const svg = within(chart).getByRole('img');
  // Columns by decreasing benchmark error: wide (50%), then narrow (20%);
  // besides the section link, they are the chart's only links.
  const links = within(chart).getAllByRole('link', {name: /over \d series/});
  expect(links.map((link) => link.getAttribute('aria-label'))).toEqual([
    'wide: 50% over 2 series',
    'narrow: 20% over 1 series',
  ]);
  expect(within(chart).getAllByRole('link')).toHaveLength(3);
  expect(links[0].getAttribute('href')).toBe('#' + benchmarkAnchor('a', 'wide'));
  // Series at 10% and 90%: quartiles 30, 50, 70; whiskers at the extremes.
  fireEvent.mouseEnter(links[0]);
  expect(within(chart).getByRole('status').textContent).toBe(
    'wideLaunches2Series2Mean (weighted)50%Launch median50%Launch Q1–Q330% – 70%Launch whiskers10% – 90%',
  );
  fireEvent.mouseLeave(links[0]);
  // A lone launch has no box; its dot is the benchmark's.
  fireEvent.focus(links[1]);
  expect(within(chart).getByRole('status').textContent).toBe('narrowLaunches1Series1Error20%');
  expect(links[0].querySelector('.weighted-box')).toBeTruthy();
  expect(links[1].querySelector('.weighted-box')).toBeNull();
  fireEvent.mouseLeave(svg);
  expect(within(chart).queryByRole('status')).toBeNull();
});

const theme = {palette: ['#2b7884'], grid: '#eee', label: '#555', reference: '#777'};
// A benchmark of one series per launch error.
const column = (benchmark, errors) => ({
  benchmark,
  error: errors.reduce((a, b) => a + b, 0) / errors.length,
  count: errors.length,
  launches: errors.length,
  ...boxStats(errors),
});
const dots = () => screen.getAllByRole('link', {name: /over \d+ series$/});
const groupName = (key) => key;
const chart = (data) => (
  <MantineProvider>
    <WeightedChart data={[data]} count={1} groupName={groupName} scope="a" theme={theme} />
  </MantineProvider>
);
const num = (element, name) => Number(element.getAttribute(name));

test('a live update drops a hover whose column moved or went away', () => {
  const first = {group: 'a', error: 30, benchmarks: [column('x', [10, 30]), column('y', [40])]};
  const view = render(chart(first));
  fireEvent.mouseEnter(dots()[1]);
  expect(screen.getByRole('status').textContent).toContain('x');
  // Reordered: the hovered index now names another column.
  view.rerender(chart({...first, benchmarks: [column('y', [5]), column('x', [10, 30])]}));
  expect(screen.queryByRole('status')).toBeNull();
  fireEvent.mouseEnter(dots()[0]);
  expect(screen.getByRole('status').textContent).toContain('x');
  // The hovered column is gone.
  view.rerender(chart({...first, benchmarks: [column('y', [5])]}));
  expect(screen.queryByRole('status')).toBeNull();
});

test('a box spans the quartiles, its whiskers 1.5 IQR, and outliers beyond are inert circles', () => {
  const errors = [1, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 90];
  const {container} = render(chart({group: 'a', error: 20, benchmarks: [column('s', errors)]}));
  const [link] = dots();
  const box = link.querySelector('.weighted-box rect');
  const [upper, lower, top, bottom] = link.querySelectorAll('.weighted-box line');
  const median = link.querySelectorAll('.weighted-box line')[4];
  // Pixels grow downward: hi above q3, the median inside the box, lo below q1.
  expect(num(upper, 'y1')).toBeLessThan(num(box, 'y'));
  expect(num(upper, 'y2')).toBeCloseTo(num(box, 'y'), 9);
  expect(num(median, 'y1')).toBeGreaterThan(num(box, 'y'));
  expect(num(median, 'y1')).toBeLessThan(num(box, 'y') + num(box, 'height'));
  expect(num(lower, 'y1')).toBeCloseTo(num(box, 'y') + num(box, 'height'), 9);
  expect(num(top, 'y1')).toBe(num(upper, 'y1'));
  expect(num(bottom, 'y1')).toBe(num(lower, 'y2'));
  // Outliers 1% and 90%, beyond the whiskers, outside the link.
  const outliers = [...container.querySelectorAll('.weighted-outliers circle')];
  expect(outliers).toHaveLength(2);
  expect(outliers.map((c) => num(c, 'cy')).sort((a, b) => a - b)[0]).toBeLessThan(num(top, 'y1'));
  expect(outliers.map((c) => num(c, 'cy')).sort((a, b) => b - a)[0]).toBeGreaterThan(num(bottom, 'y1'));
  expect(container.querySelector('.weighted-outliers').getAttribute('pointer-events')).toBe('none');
  expect(outliers.some((c) => c.closest('a'))).toBe(false);
});

test('a box of launches draws with one series, and the weighted dot may sit outside it', () => {
  // One series of nine launches at 10% and one at 100%: the box sits at
  // 10%, the dot at a weighted 55% above it.
  const launches = [...Array(9).fill(10), 100];
  const one = {benchmark: 'm', error: 55, count: 1, launches: 10, ...boxStats(launches)};
  render(chart({group: 'a', error: 55, benchmarks: [one]}));
  const [link] = dots();
  const box = link.querySelector('.weighted-box rect');
  expect(box).toBeTruthy();
  expect(num(link.querySelector(':scope > circle'), 'cy')).toBeLessThan(num(box, 'y'));
  fireEvent.mouseEnter(link);
  expect(screen.getByRole('status').textContent).toBe(
    'mLaunches10Series1Mean (weighted)55%Launch median10%Launch Q1–Q310% – 10%Launch whiskers10% – 10%',
  );
  expect(document.querySelectorAll('.weighted-outliers circle')).toHaveLength(1);
});

test('a whisker inside the box has no length, on either side', () => {
  // Upper: q3 (40) lies past 20, the last value inside the fence.
  const {unmount} = render(chart({group: 'a', error: 32.5, benchmarks: [column('u', [0, 10, 20, 100])]}));
  let [link] = dots();
  let box = link.querySelector('.weighted-box rect');
  let [upper, lower] = link.querySelectorAll('.weighted-box line');
  expect(num(upper, 'y1')).toBeCloseTo(num(box, 'y'), 9);
  expect(num(upper, 'y2')).toBeCloseTo(num(box, 'y'), 9);
  expect(num(lower, 'y2')).toBeGreaterThan(num(lower, 'y1'));
  fireEvent.mouseEnter(link);
  expect(screen.getByRole('status').textContent).toContain('Launch whiskers0% – 40%');
  unmount();
  // Lower: q1 (60) lies below 80, the first value inside the fence.
  render(chart({group: 'a', error: 67.5, benchmarks: [column('l', [0, 80, 90, 100])]}));
  [link] = dots();
  box = link.querySelector('.weighted-box rect');
  [upper, lower] = link.querySelectorAll('.weighted-box line');
  expect(num(lower, 'y1')).toBeCloseTo(num(box, 'y') + num(box, 'height'), 9);
  expect(num(lower, 'y2')).toBeCloseTo(num(box, 'y') + num(box, 'height'), 9);
  expect(num(upper, 'y1')).toBeLessThan(num(upper, 'y2'));
  fireEvent.mouseEnter(link);
  expect(screen.getByRole('status').textContent).toContain('Launch whiskers60% – 100%');
});

test('a column can be followed again after returning to the Overview, inline and expanded', async () => {
  render(<MantineProvider env="test"><Report snapshot={snapshot} /></MantineProvider>);
  const card = () => document.getElementById(benchmarkAnchor('a', 'wide'));
  const column = (root) => within(root).getAllByRole('link', {name: /wide: 50% over 2 series$/})[0];
  const overview = () => fireEvent.click(screen.getByRole('tab', {name: 'Overview'}));
  for (const [round, expanded] of [false, true, false, true].entries()) {
    overview();
    await waitFor(() => expect(card()).toBeNull());
    // From the second round the fragment already names the benchmark.
    if (round) expect(window.location.hash).toBe('#' + benchmarkAnchor('a', 'wide'));
    let root = figure('Benchmark error (weighted)');
    if (expanded) {
      fireEvent.click(screen.getByRole('button', {name: 'Expand Benchmark error (weighted)'}));
      root = screen.getByRole('dialog');
    }
    fireEvent.click(column(root));
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => expect(card()).toBeTruthy());
    expect(screen.getByRole('tab', {name: 'Device A'}).getAttribute('aria-selected')).toBe('true');
    expect(window.location.hash).toBe('#' + benchmarkAnchor('a', 'wide'));
  }
});

test('a modified click on a column is left to the browser', () => {
  mount();
  const [link] = within(figure('Benchmark error (weighted)')).getAllByRole('link', {name: /over \d+ series$/});
  const event = new MouseEvent('click', {bubbles: true, cancelable: true, ctrlKey: true});
  link.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(false);
  expect(window.location.hash).toBe('');
});

test('equal launches draw a flat box at their error', () => {
  render(chart({group: 'a', error: 4, benchmarks: [column('e', [4, 4, 4])]}));
  const [link] = dots();
  const box = link.querySelector('.weighted-box rect');
  expect(num(box, 'height')).toBe(0);
  expect(num(link.querySelectorAll('.weighted-box line')[4], 'y1')).toBe(num(box, 'y'));
  expect(num(link.querySelector(':scope > circle'), 'cy')).toBe(num(box, 'y'));
  expect(document.querySelectorAll('.weighted-outliers circle')).toHaveLength(0);
});

test('exact matches sit at the floor of a log axis', () => {
  // Errors over five decades choose a log axis.
  const errors = [0, 0, 0, 0.01, 0.1, 1, 10, 100, 1000];
  const {container} = render(chart({group: 'a', error: 123, benchmarks: [column('z', errors)]}));
  const ticks = [...container.querySelectorAll('.weighted-tick')].map((t) => t.textContent);
  // Decades from the least drawn positive value, the median 0.1%.
  expect(ticks.slice(0, 4)).toEqual(['0.1%', '1%', '10%', '100%']);
  const grid = [...container.querySelectorAll('.weighted-plot svg > g > line')].map((line) => num(line, 'y1'));
  const floor = Math.max(...grid);
  const [link] = dots();
  // q1 and the low whisker are 0: at the floor.
  const box = link.querySelector('.weighted-box rect');
  expect(num(box, 'y') + num(box, 'height')).toBeCloseTo(floor, 9);
  expect(num(link.querySelectorAll('.weighted-box line')[1], 'y2')).toBeCloseTo(floor, 9);
});

