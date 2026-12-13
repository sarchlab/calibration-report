import {MantineProvider} from '@mantine/core';
import {fireEvent, render, screen, waitFor, within} from '@testing-library/react';
import {afterEach, expect, test} from 'vitest';
import {Report} from '../site/App.jsx';
import {benchmarkAnchor} from '../site/ReportLinks.jsx';
import {boxStats, buildSummary, launchesBeyond, weightedCharts, weightedTop} from '../site/model.js';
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
  expect(within(chart).getByRole('status').textContent).toBe('Device B · wideConfigurations1Series1Error30%');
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
  expect(within(chart).getByRole('status').textContent).toBe('Device A · narrowConfigurations1Series1Error20%');
});

test('the average and maximum error are in the S-curve card only', () => {
  mount();
  const card = (name) => screen.getByText(name, {selector: 'figcaption'}).closest('figure');
  expect(within(card('S-curve')).getByText('Average error')).toBeTruthy();
  expect(within(card('S-curve')).getByText('Max error')).toBeTruthy();
  for (const name of ['Absolute error distribution (CDF)', 'Measured vs. simulated', 'Rank: measured vs. simulated'])
    expect(within(card(name)).queryByText(/^(Average|Max) error$/)).toBeNull();
  const statNames = (name) => Array.from(card(name).querySelectorAll('.stats dt'), (dt) => dt.textContent);
  expect(statNames('Measured vs. simulated')).toEqual(['Pearson r (log)', 'Pearson r (raw)']);
  expect(statNames('Rank: measured vs. simulated')).toEqual([
    'Kendall’s τ-b', 'Pairwise ordering accuracy', 'Spearman’s ρ',
  ]);
});

test('the weighted chart expands to a full-screen overlay like the other summary charts', () => {
  // Mantine's test environment renders modals without transitions.
  render(<MantineProvider env="test"><Report snapshot={snapshot} /></MantineProvider>);
  fireEvent.click(screen.getByRole('button', {name: 'Expand Benchmark error (weighted)'}));
  const dialog = () => screen.getByRole('dialog');
  expect(within(dialog()).getByText('Benchmark error (weighted)')).toBeTruthy();
  expect(within(dialog()).getByText('Outlier configurations')).toBeTruthy();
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

test('a suite ranks by decreasing error, equal errors by group order, then in its group order', () => {
  const group = (key, names) => ({
    group: key,
    error: 10,
    benchmarks: names.map((benchmark) => ({benchmark, error: 10, count: 1})),
  });
  const top = {group: 'x', error: 50, benchmarks: [{benchmark: 'c', error: 50, count: 1}]};
  // Each group lists its benchmarks in order (weightedAccuracy).
  const {error, columns} = weightedSuite([group('z', ['a', 'b']), group('y', ['a']), top]);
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
    'wideConfigurations2Series2Mean (weighted)50%Configuration median50%Configuration Q1–Q330% – 70%Configuration whiskers10% – 90%',
  );
  fireEvent.mouseLeave(links[0]);
  // A lone launch has no box; its dot is the benchmark's.
  fireEvent.focus(links[1]);
  expect(within(chart).getByRole('status').textContent).toBe('narrowConfigurations1Series1Error20%');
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
  errors,
});
// The groups `data` with the trimmed axis's top edge and each column's
// counts beyond it, as weightedAccuracy finds them (from the columns'
// `errors`).
const withEdges = (data) => {
  const sorted = (errors) => Float64Array.from(errors).sort();
  const every = data.flatMap((group) => group.benchmarks.flatMap((b) => b.errors ?? []));
  if (!every.length) return {top: null, data};
  const top = weightedTop(sorted(every), data);
  return {
    top,
    data: data.map((group) => ({
      ...group,
      benchmarks: group.benchmarks.map((b) => (b.errors ? {...b, ...launchesBeyond(sorted(b.errors), top)} : b)),
    })),
  };
};
const dots = () => screen.getAllByRole('link', {name: /over \d+ series$/});
const groupName = (key) => key;
const chart = (data) => {
  const edges = withEdges([data]);
  return (
    <MantineProvider>
      <WeightedChart data={edges.data} top={edges.top} count={1} groupName={groupName} scope="a" theme={theme} />
    </MantineProvider>
  );
};
// Chooses a range or scale in the card.
const choose = (name) =>
  fireEvent.click(name === 'Y log' ? screen.getAllByRole('button', {name})[0] : screen.getAllByRole('radio', {name})[0]);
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

test('names with spaces never share a column key', () => {
  // "a b" + "c" and "a" + "b c" read alike when joined by a space.
  const group = (key, benchmark, error) => ({group: key, error, benchmarks: [column(benchmark, [error])]});
  const keys = (first, second) => [group('a b', 'c', first), group('a', 'b c', second)];
  const named = (data) => (
    <MantineProvider>
      <WeightedChart data={data} count={2} groupName={groupName} named scope={null} theme={theme} />
    </MantineProvider>
  );
  const view = render(named(keys(10, 20)));
  const labels = () => dots().map((link) => link.getAttribute('aria-label'));
  expect(labels()).toEqual(['a · b c: 20% over 1 series', 'a b · c: 10% over 1 series']);
  // Reordered by a live update: still one link each.
  view.rerender(named(keys(30, 20)));
  expect(labels()).toEqual(['a b · c: 30% over 1 series', 'a · b c: 20% over 1 series']);
  expect(document.querySelectorAll('.weighted-column')).toHaveLength(2);
});

test('errors two orders of magnitude apart choose a log axis, even when few', () => {
  const {container} = render(
    chart({group: 'a', error: 25.05, benchmarks: [column('big', [50]), column('small', [0.1])]}),
  );
  // Full: the small benchmark is not clamped to 1%.
  choose('Full');
  const ticks = [...container.querySelectorAll('.weighted-plot svg > g > text')].map((t) => t.textContent);
  expect(ticks).toEqual(['0.1%', '1%', '10%', '100%']);
  // The small benchmark sits on its decade, not on the floor of the plot.
  const [big, small] = dots().map((link) => num(link.querySelector(':scope > circle'), 'cy'));
  const grid = [...container.querySelectorAll('.weighted-plot svg > g > line')].map((line) => num(line, 'y1'));
  expect(small).toBeCloseTo(Math.max(...grid), 9);
  expect(big).toBeLessThan(small);
});

test('the tooltip stays within the visible part of a scrolled plot', () => {
  // 60 columns at the minimum band scroll; the view shows 300px of them.
  const data = {group: 'a', error: 10, benchmarks: Array.from({length: 60}, (_, i) => column('b' + i, [60 - i]))};
  const {container} = render(chart(data));
  const view = container.querySelector('.weighted-scroll');
  Object.defineProperty(view, 'clientWidth', {configurable: true, value: 300});
  const width = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth');
  Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {configurable: true, get: () => 150});
  try {
    const place = (scroll, index) => {
      view.scrollLeft = scroll;
      fireEvent.scroll(view);
      fireEvent.focus(dots()[index]);
      const left = parseFloat(container.querySelector('.weighted-tooltip').style.left);
      fireEvent.blur(dots()[index]);
      return left;
    };
    const centers = dots().map((link) => num(link.querySelector(':scope > circle'), 'cx'));
    // A column near the right edge of the view: the tooltip turns left of it.
    const right = centers.findIndex((cx) => cx > 500 + 280);
    expect(place(500, right)).toBeCloseTo(centers[right] - 14 - 150, 9);
    // A column scrolled out to the left: clamped to the view's left edge.
    expect(place(500, 0)).toBe(504);
    // And out to the right: clamped to its right edge.
    expect(place(0, 59)).toBe(300 - 150 - 4);
    // Within the view, right of its column.
    const inside = centers.findIndex((cx) => cx > 520);
    expect(place(500, inside)).toBeCloseTo(centers[inside] + 14, 9);
  } finally {
    Object.defineProperty(HTMLElement.prototype, 'offsetWidth', width);
  }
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


// Ticks, the plot's floor and top (the least and greatest grid lines' y),
// and the column triangles of the chart in `container`.
const axisOf = (container) => {
  const grid = [...container.querySelectorAll('.weighted-plot svg > g > line')].map((line) => num(line, 'y1'));
  return {
    ticks: [...container.querySelectorAll('.weighted-plot svg > g > text')].map((t) => t.textContent),
    floor: Math.max(...grid),
    top: Math.min(...grid),
    below: [...container.querySelectorAll('.weighted-plot .weighted-beyond.below')],
    above: [...container.querySelectorAll('.weighted-plot .weighted-beyond.above')],
  };
};
// The ys of a triangle's base and tip (beyondMark: base, base, tip), and
// its x.
const triangle = (path) => {
  const points = path.getAttribute('d').replace(/[MZ]/g, '').split('L').map((point) => point.split(',').map(Number));
  return {base: points[0][1], tip: points[2][1], x: points[2][0]};
};
const tooltip = (index = 0) => {
  fireEvent.mouseEnter(dots()[index]);
  const text = screen.getByRole('status').textContent;
  fireEvent.mouseLeave(dots()[index]);
  return text;
};
// Box, whiskers and dot within 10%–15% over 200 launches; outliers at 0
// and far below 1%, and far above 100%, the trimmed top edge (the 98th
// percentile is 15%, so the CDF stops at 100%).
const wide = () => ({
  ...column('wide', [0, 1e-7, 2e-7, ...Array.from({length: 200}, (_, i) => 10 + (i % 11) / 2), 1e5, 2e5]),
  error: 12,
});

test('a trimmed log axis runs from 1% to the top edge, marking launches beyond', () => {
  const {container} = render(chart({group: 'a', error: 12, benchmarks: [wide()]}));
  const axis = axisOf(container);
  expect(axis.ticks).toEqual(['1%', '10%', '100%']);
  // Triangles in the margins past both edges, pointing away from the plot,
  // inert and of the box's color.
  expect(axis.below).toHaveLength(1);
  expect(axis.above).toHaveLength(1);
  const [below, above] = [triangle(axis.below[0]), triangle(axis.above[0])];
  expect(below.base).toBeGreaterThan(axis.floor);
  expect(below.tip).toBeGreaterThan(below.base);
  expect(above.base).toBeLessThan(axis.top);
  expect(above.tip).toBeLessThan(above.base);
  expect(above.tip).toBeGreaterThanOrEqual(0);
  expect(axis.below[0].getAttribute('fill')).toBe(theme.palette[0]);
  expect(axis.below[0].closest('a')).toBeNull();
  expect(axis.below[0].closest('[pointer-events="none"]')).not.toBeNull();
  // The outliers beyond are not drawn one by one.
  expect(container.querySelectorAll('.weighted-outliers circle')).toHaveLength(0);
  expect(container.querySelector('.weighted-beyond-key').textContent).toBe('Launches beyond the axis');
  // The tooltip has the true statistics and the exact counts.
  const text = tooltip();
  expect(text).toContain('3 launches below the axis');
  expect(text).toContain('2 launches above the axis');
  expect(text).toContain('Launch whiskers10% – 15%');
});

test('Full cuts nothing: no triangles or counts, every outlier drawn', () => {
  const {container} = render(chart({group: 'a', error: 12, benchmarks: [wide()]}));
  choose('Full');
  const axis = axisOf(container);
  // A log axis from the least positive value's decade over everything.
  expect(axis.ticks[0]).toBe('1e-7%');
  expect(axis.ticks.at(-1)).toBe('1000000%');
  expect([axis.below, axis.above]).toEqual([[], []]);
  expect(container.querySelectorAll('.weighted-outliers circle')).toHaveLength(5);
  expect(container.querySelector('.weighted-beyond-key')).toBeNull();
  expect(tooltip()).not.toContain('the axis');
  // Linear and full: from 0 over everything.
  choose('Y log');
  const linear = axisOf(container);
  expect(linear.ticks[0]).toBe('0%');
  expect(parseFloat(linear.ticks.at(-1).replace(/,/g, ''))).toBeGreaterThanOrEqual(2e5);
  expect([linear.below, linear.above]).toEqual([[], []]);
  expect(container.querySelectorAll('.weighted-outliers circle')).toHaveLength(5);
});

test('a trimmed linear axis cuts only at the top: from 0, nothing below', () => {
  const {container} = render(chart({group: 'a', error: 12, benchmarks: [wide()]}));
  choose('Y log');
  const axis = axisOf(container);
  expect(axis.ticks[0]).toBe('0%');
  expect(parseFloat(axis.ticks.at(-1))).toBeLessThanOrEqual(100);
  expect(axis.below).toEqual([]);
  expect(axis.above).toHaveLength(1);
  // 0, 1e-7% and 2e-7% are drawn at the bottom; 1e5% and 2e5% are cut.
  expect(container.querySelectorAll('.weighted-outliers circle')).toHaveLength(3);
  const text = tooltip();
  expect(text).toContain('2 launches above the axis');
  expect(text).not.toContain('below the axis');
});

test('the axis scale and range are the automatic choice and Trimmed, remembered per scope', () => {
  const preferences = new Map();
  const set = [];
  const card = (scope) => {
    const edges = withEdges([{group: 'a', error: 12, benchmarks: [wide()]}]);
    return (
      <MantineProvider>
        <WeightedChart
          data={edges.data}
          top={edges.top}
          count={1}
          groupName={groupName}
          scope={scope}
          theme={theme}
          preferences={preferences}
          setPreference={(key, value) => {
            set.push([key, value]);
            preferences.set(key, value);
          }}
        />
      </MantineProvider>
    );
  };
  const view = render(card('a'));
  const pressed = () => screen.getByRole('button', {name: 'Y log'}).getAttribute('aria-pressed');
  const checked = (name) => screen.getByRole('radio', {name}).checked;
  expect([pressed(), checked('Trimmed')]).toEqual(['true', true]);
  choose('Full');
  view.rerender(card('a'));
  choose('Y log');
  view.rerender(card('a'));
  expect(set).toEqual([
    [JSON.stringify(['weighted-range', 'a']), false],
    [JSON.stringify(['weighted-log', 'a']), false],
  ]);
  expect([pressed(), checked('Full')]).toEqual(['false', true]);
  // Another scope has its own choices.
  view.rerender(card('b'));
  expect([pressed(), checked('Trimmed')]).toEqual(['true', true]);
  view.rerender(card('a'));
  expect([pressed(), checked('Full')]).toEqual(['false', true]);
});

test('the controls work in the full-screen overlay too', () => {
  // A launch at 0.1% makes a log axis with a launch under 1% to trim.
  const small = {
    ...snapshot,
    data: [
      ...snapshot.data,
      {group: 'a', benchmark: 'narrow', x: 2, non_scaling_params: {p: 1}, values: {hw: 100, sim: 100.1}},
    ],
  };
  render(<MantineProvider env="test"><Report snapshot={small} /></MantineProvider>);
  const card = figure('Benchmark error (weighted)');
  fireEvent.click(within(card).getByRole('button', {name: 'Expand Benchmark error (weighted)'}));
  const dialog = screen.getByRole('dialog');
  expect(within(dialog).getByRole('radio', {name: 'Trimmed'}).checked).toBe(true);
  fireEvent.click(within(dialog).getByRole('radio', {name: 'Full'}));
  expect(within(dialog).getByRole('radio', {name: 'Full'}).checked).toBe(true);
  const inline = card.querySelector(':scope > .scale-controls');
  expect(within(inline).getByRole('radio', {name: 'Full'}).checked).toBe(true);
  fireEvent.click(within(dialog).getByRole('button', {name: 'Y log'}));
  expect(within(dialog).getByRole('button', {name: 'Y log'}).getAttribute('aria-pressed')).toBe('false');
  expect(within(inline).getByRole('button', {name: 'Y log'}).getAttribute('aria-pressed')).toBe('false');
});

test('a trimmed log axis clamps boxes and dots under 1% to its floor, with their true values in the tooltip', () => {
  const {container} = render(
    chart({group: 'a', error: 25.2, benchmarks: [column('big', [50]), column('low', [0.2, 0.3, 0.4, 0.5, 0.6])]}),
  );
  const axis = axisOf(container);
  // From 1% to the top edge, the greatest launch (50%), labeled.
  expect(axis.ticks).toEqual(['1%', '10%', '50%']);
  const link = dots()[1];
  const box = link.querySelector('.weighted-box rect');
  expect(num(box, 'y')).toBeCloseTo(axis.floor, 9);
  expect(num(box, 'height')).toBeCloseTo(0, 9);
  expect(num(link.querySelector(':scope > circle'), 'cy')).toBeCloseTo(axis.floor, 9);
  expect(axis.below).toHaveLength(1);
  const text = tooltip(1);
  expect(text).toContain('Launch Q1–Q30.3% – 0.5%');
  expect(text).toContain('5 launches below the axis');
});

test('one launch beyond the axis reads as one', () => {
  const one = {...column('one', [...Array.from({length: 200}, (_, i) => 10 + (i % 11) / 2), 1e5]), error: 15};
  render(chart({group: 'a', error: 15, benchmarks: [one]}));
  const text = tooltip();
  expect(text).toContain('1 launch above the axis');
  expect(text).not.toContain('below the axis');
});

test('a dot at the floor never covers its down triangle', () => {
  // A benchmark of exact matches only: its dot sits at the floor of the log
  // axis, and all its launches are below it.
  const {container} = render(
    chart({
      group: 'a',
      error: 16.7,
      benchmarks: [column('big', [50]), column('small', [0.1, 0.2]), column('exact', [0, 0, 0])],
    }),
  );
  const axis = axisOf(container);
  expect(axis.below).toHaveLength(2);
  const link = dots().find((dot) => dot.getAttribute('aria-label').startsWith('exact'));
  fireEvent.mouseEnter(link);
  // Hovered, the dot is largest: radius BIG + 1, outline 1 more.
  const dot = link.querySelector(':scope > circle');
  expect(num(dot, 'cy')).toBeCloseTo(axis.floor, 9);
  const reach = num(dot, 'cy') + num(dot, 'r') + num(dot, 'stroke-width') / 2;
  const mark = axis.below.map(triangle).find((shape) => Math.abs(shape.x - num(dot, 'cx')) < 1e-9);
  expect(mark.base).toBeGreaterThan(reach);
  expect(screen.getByRole('status').textContent).toContain('3 launches below the axis');
});

test('nothing to trim: no range control, and the full axis', () => {
  // 2%–500%: a log axis, nothing under 1% and nothing over the top edge.
  const {container} = render(
    chart({group: 'a', error: 251.25, benchmarks: [column('big', [500]), column('small', [2, 3])]}),
  );
  expect(screen.queryByRole('radio', {name: 'Full'})).toBeNull();
  expect(screen.getByRole('button', {name: 'Y log'}).getAttribute('aria-pressed')).toBe('true');
  const axis = axisOf(container);
  expect(axis.ticks).toEqual(['1%', '10%', '100%', '1000%']);
  expect([axis.below, axis.above]).toEqual([[], []]);
  expect(container.querySelector('.weighted-beyond-key')).toBeNull();
});

test('a hosted summary draws an outlier exactly when its counts leave it inside the axis', () => {
  // A thousand launches at 10% put the top edge at 100%; outliers just off
  // it and off 1%, which four significant digits would round onto them.
  const outliers = [0.99996, 1.00004, 99.996, 100.004];
  const errors = [...Array(1000).fill(10), ...outliers];
  const benchmark = {
    scaling_param: 'x',
    params: {x: {unit: ''}},
    values: {
      hw: {name: 'Measured', unit: 'ns', role: 'hardware_measurement'},
      sim: {name: 'Simulated', unit: 'ns', role: 'simulator_output'},
    },
  };
  const rows = errors.map((error, index) => ({
    group: 'g',
    benchmark: 'b',
    x: 1,
    non_scaling_params: {},
    values: {hw: 100, sim: 100 + error},
    launch: {kernel: 'k', index},
  }));
  const summary = buildSummary({rows, benchmarks: {b: benchmark}, groups: [[1, 'g', 'G']], overview: false})({
    scurve: 0,
    cdf: 0,
    scatter: 0,
  });
  const {top, groups} = weightedCharts(summary);
  expect(top).toBe(100);
  const [encoded] = groups[0].benchmarks;
  // Each stays on its side of 1% and of 100%, at four digits.
  expect(encoded.outliers).toEqual([0.9999, 1, 100, 100.1]);
  expect([encoded.below, encoded.above]).toEqual([1, 1]);
  const {container} = render(
    <MantineProvider>
      <WeightedChart data={groups} top={top} count={1} groupName={groupName} scope="g" theme={theme} />
    </MantineProvider>,
  );
  expect(axisOf(container).ticks).toEqual(['1%', '10%', '100%']);
  // Drawn: 1% and 100%, the two the counts leave inside.
  expect(container.querySelectorAll('.weighted-outliers circle')).toHaveLength(outliers.length - 1 - 1);
  const text = tooltip();
  expect(text).toContain('1 launch below the axis');
  expect(text).toContain('1 launch above the axis');
});

test('a summary of an older format, without the trimmed edge or counts, draws full', () => {
  const benchmark = {
    scaling_param: 'x',
    params: {x: {unit: ''}},
    values: {
      hw: {name: 'Measured', unit: 'ns', role: 'hardware_measurement'},
      sim: {name: 'Simulated', unit: 'ns', role: 'simulator_output'},
    },
  };
  const rows = [0.001, 0.5, 10, 20, 900].map((error, index) => ({
    group: 'g',
    benchmark: 'b',
    x: 1,
    non_scaling_params: {},
    values: {hw: 100, sim: 100 + error},
    launch: {kernel: 'k', index},
  }));
  const current = buildSummary({rows, benchmarks: {b: benchmark}, groups: [[1, 'g', 'G']], overview: false})({
    scurve: 0,
    cdf: 0,
    scatter: 0,
  });
  // As format 8 encoded it: ten fields per benchmark, no weighted_top.
  const {weighted_top: _, ...old} = current;
  old.weighted = current.weighted.map(([group, error, list]) => [group, error, list.map((b) => b.slice(0, 10))]);
  const {top, groups} = weightedCharts(old);
  expect(top).toBeNull();
  const {container} = render(
    <MantineProvider>
      <WeightedChart data={groups} top={top} count={5} groupName={groupName} scope="g" theme={theme} />
    </MantineProvider>,
  );
  expect(dots()).toHaveLength(1);
  expect(screen.queryByRole('radio', {name: 'Full'})).toBeNull();
  const axis = axisOf(container);
  expect([axis.below, axis.above]).toEqual([[], []]);
  expect(tooltip()).not.toContain('the axis');
});

test('a trimmed log axis keeps its 1% floor when every launch is at most 1%', () => {
  const data = {group: 'a', error: 0.1, benchmarks: [column('one', [0.001, 0.002, 0.5]), column('two', [0.0001, 0.0002])]};
  const {container} = render(chart(data));
  // Trimming applies: every launch is under 1%.
  expect(screen.getByRole('radio', {name: 'Trimmed'}).checked).toBe(true);
  const axis = axisOf(container);
  expect(axis.ticks).toEqual(['1%']);
  // Everything sits on the floor, every column marked, with its count.
  for (const link of dots()) expect(num(link.querySelector(':scope > circle'), 'cy')).toBeCloseTo(axis.floor, 9);
  expect(axis.below).toHaveLength(2);
  expect(tooltip(0)).toContain('3 launches below the axis');
  expect(tooltip(1)).toContain('2 launches below the axis');
  // Full shows their real spread.
  choose('Full');
  const full = axisOf(container);
  expect(full.ticks).toEqual(['0.0001%', '0.001%', '0.01%', '0.1%', '1%']);
  expect(full.below).toEqual([]);
  const [first, second] = dots().map((link) => num(link.querySelector(':scope > circle'), 'cy'));
  expect(first).not.toBeCloseTo(second, 3);
});

test('a trimmed log axis just over 1% spans exactly the floor to the top edge', () => {
  const {container} = render(chart({group: 'a', error: 0.5055, benchmarks: [column('big', [1.01]), column('small', [0.001])]}));
  const axis = axisOf(container);
  // Both ends labeled, as they differ.
  expect(axis.ticks).toEqual(['1%', '1.01%']);
  // The 1.01% dot is at the top of the plot, the 0.001% one on the floor.
  const [big, small] = dots().map((link) => num(link.querySelector(':scope > circle'), 'cy'));
  expect(big).toBeCloseTo(axis.top, 9);
  expect(small).toBeCloseTo(axis.floor, 9);
  expect(tooltip(1)).toContain('1 launch below the axis');
});

test('a linear axis of tiny errors has distinct labels', () => {
  const {container} = render(chart({group: 'a', error: 2e-8, benchmarks: [column('tiny', [1e-8, 2e-8, 3e-8])]}));
  expect(screen.getByRole('button', {name: 'Y log'}).getAttribute('aria-pressed')).toBe('false');
  const {ticks} = axisOf(container);
  expect(ticks[0]).toBe('0%');
  expect(new Set(ticks).size).toBe(ticks.length);
  expect(ticks).toContain('3e-8%');
});

test('Y log on a scope of exact matches collapses onto 1%, and Full is linear from 0', () => {
  const {container} = render(
    chart({group: 'a', error: 0, benchmarks: [column('one', [0, 0, 0]), column('two', [0, 0])]}),
  );
  // Linear by default: nothing to trim.
  expect(screen.queryByRole('radio', {name: 'Full'})).toBeNull();
  choose('Y log');
  expect(screen.getByRole('radio', {name: 'Trimmed'}).checked).toBe(true);
  const axis = axisOf(container);
  expect(axis.ticks).toEqual(['1%']);
  const ys = dots().map((link) => num(link.querySelector(':scope > circle'), 'cy'));
  expect(ys.every((y) => Number.isFinite(y) && Math.abs(y - axis.floor) < 1e-9)).toBe(true);
  const line = container.querySelector('.weighted-plot line[stroke-dasharray="5 3"]');
  expect(num(line, 'y1')).toBeCloseTo(axis.floor, 9);
  expect(axis.below).toHaveLength(2);
  expect(tooltip(0)).toContain('3 launches below the axis');
  expect(tooltip(1)).toContain('2 launches below the axis');
  choose('Full');
  const full = axisOf(container);
  expect(full.ticks[0]).toBe('0%');
  expect(full.below).toEqual([]);
  expect(dots().every((link) => Number.isFinite(num(link.querySelector(':scope > circle'), 'cy')))).toBe(true);
});

test('a full log axis of errors near the largest double stays finite', () => {
  const {container} = render(
    chart({group: 'a', error: 5e307, benchmarks: [column('huge', [1e308]), column('small', [1])]}),
  );
  // Nothing to trim: the full axis, whose next decade would overflow.
  const axis = axisOf(container);
  expect(axis.ticks[0]).toBe('1%');
  expect(axis.ticks.at(-1)).toBe('1e+308%');
  expect(dots().every((link) => Number.isFinite(num(link.querySelector(':scope > circle'), 'cy')))).toBe(true);
  const [huge] = dots().map((link) => num(link.querySelector(':scope > circle'), 'cy'));
  expect(huge).toBeCloseTo(axis.top, 6);
});
