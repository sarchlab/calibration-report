import {MantineProvider} from '@mantine/core';
import {fireEvent, render, screen, within} from '@testing-library/react';
import {expect, test} from 'vitest';
import {chartAnchor} from '../site/ReportLinks.jsx';
import {Report} from '../site/App.jsx';
import {pageWindow} from '../site/Pagination.jsx';

function fixture(benchmarkCount = 12, seriesCount = 8) {
  const benchmarks = {};
  const data = [];
  for (let i = 0; i < benchmarkCount; i++) {
    const id = 'benchmark_' + i;
    benchmarks[id] = {
      scaling_param: 'size', params: {size: {unit: ''}, launch: {unit: ''}},
      values: {
        hw: {name: 'Measured', unit: 'ns', role: 'hardware_measurement'},
        sim: {name: 'Simulated', unit: 'ns', role: 'simulator_output'},
      },
    };
    for (const group of ['a', 'b'])
      for (let launch = 0; launch < seriesCount; launch++)
        data.push({group, benchmark: id, x: 1, non_scaling_params: {launch}, values: {hw: 10 + launch, sim: 20 + launch}});
  }
  return {
    report: {title: 'Pagination fixture', groups: {a: {name: 'Device A'}, b: {name: 'Device B'}}},
    benchmarks, data,
  };
}
function mount(snapshot) {
  const view = render(<MantineProvider><Report snapshot={snapshot} /></MantineProvider>);
  return (next, revision = 0) => view.rerender(<MantineProvider><Report snapshot={next} revision={revision} /></MantineProvider>);
}
const switchDevice = (name = 'Device A') => fireEvent.click(screen.getByRole('tab', {name}));
const nav = (name) => screen.getByRole('navigation', {name: name + ' pagination'});
const jump = (name, page) => {
  const input = within(nav(name)).getByRole('textbox', {name: name + ' page'});
  fireEvent.change(input, {target: {value: String(page)}});
  fireEvent.keyDown(input, {key: 'Enter'});
};
const firstSeries = 'Series for benchmark 0';
const articles = () => screen.getAllByRole('article');
const pin = (article) => {
  const canvas = within(article).getAllByRole('img')[0];
  canvas.focus();
  fireEvent.keyDown(canvas, {key: 'Home'});
};

test('two-level pages mount only visible charts, preserve summary population and remember device pages', () => {
  mount(fixture());
  switchDevice();
  expect(articles()).toHaveLength(10);
  expect(articles()[0].querySelectorAll('.series')).toHaveLength(6);
  expect(screen.getByText('96 paired measurements')).toBeTruthy();
  const summary = screen.getByRole('region', {name: 'Accuracy summary'});
  const before = summary.textContent;
  const summaryCanvas = within(summary).getAllByRole('img')[0];
  jump(firstSeries, 2);
  expect(articles()[0].querySelectorAll('.series')).toHaveLength(2);
  expect(summary.textContent).toBe(before);
  expect(within(summary).getAllByRole('img')[0]).toBe(summaryCanvas);
  pin(articles()[0]);
  expect(screen.getByRole('group', {name: 'Point details'})).toBeTruthy();
  jump('Benchmark', 2);
  expect(articles()).toHaveLength(2);
  expect(screen.queryByRole('group', {name: 'Point details'})).toBeNull();
  expect(summary.textContent).toBe(before);
  switchDevice('Device B');
  expect(articles()).toHaveLength(10);
  expect(articles()[0].querySelectorAll('.series')).toHaveLength(6);
  switchDevice();
  expect(articles()).toHaveLength(2);
  jump('Benchmark', 1);
  expect(articles()[0].querySelectorAll('.series')).toHaveLength(2);
  pin(articles()[0]);
  jump(firstSeries, 1);
  expect(screen.queryByRole('group', {name: 'Point details'})).toBeNull();
});

test('page sizes and direct jumps reach every item and clamp invalid typed pages', () => {
  mount(fixture());
  switchDevice();
  fireEvent.change(within(nav('Benchmark')).getByRole('combobox'), {target: {value: '5'}});
  expect(articles()).toHaveLength(5);
  jump('Benchmark', 3);
  expect(articles()).toHaveLength(2);
  expect(within(articles()[1]).getByRole('heading', {level: 2}).textContent).toBe('benchmark 11');
  jump('Benchmark', 99);
  expect(within(nav('Benchmark')).getByRole('textbox').value).toBe('3');
  jump('Benchmark', 0);
  expect(within(nav('Benchmark')).getByRole('textbox').value).toBe('1');
  fireEvent.change(within(nav(firstSeries)).getByRole('combobox'), {target: {value: '12'}});
  expect(articles()[0].querySelectorAll('.series')).toHaveLength(8);
  switchDevice('Device B');
  switchDevice();
  expect(articles()).toHaveLength(5);
  expect(articles()[0].querySelectorAll('.series')).toHaveLength(8);
});

test('live refresh retains valid pages and persists clamps for inactive devices and series', () => {
  const original = fixture();
  const update = mount(original);
  switchDevice();
  jump(firstSeries, 2);
  jump('Benchmark', 2);
  update({...original, data: [...original.data]}, 1);
  expect(articles()).toHaveLength(2);
  expect(within(nav('Benchmark')).getByRole('textbox').value).toBe('2');
  switchDevice('Device B');
  const reduced = {...original, data: original.data.filter((point) => point.group === 'b' || (Number(point.benchmark.split('_')[1]) < 4 && point.non_scaling_params.launch < 3))};
  update(reduced, 2);
  update({...original, data: [...original.data]}, 3);
  switchDevice();
  expect(within(nav('Benchmark')).getByRole('textbox').value).toBe('1');
  expect(within(nav(firstSeries)).getByRole('textbox').value).toBe('1');
  expect(articles()[0].querySelectorAll('.series')).toHaveLength(6);
});

test('empty page ranges and page counts clamp without hiding the final items', () => {
  expect(pageWindow(0, {page: 3, size: 10}, 10)).toEqual({page: 1, size: 10, total: 1, start: 0, end: 0});
  expect(pageWindow(21, {page: 9, size: 10}, 10)).toEqual({page: 3, size: 10, total: 3, start: 20, end: 21});
});

test('unmounting benchmark plots leaves a selected summary chart intact', () => {
  mount(fixture(12, 1));
  switchDevice();
  const summary = screen.getByRole('region', {name: 'Accuracy summary'});
  pin(summary);
  const details = screen.getByRole('group', {name: 'Point details'});
  jump('Benchmark', 2);
  expect(screen.getByRole('group', {name: 'Point details'})).toBe(details);
  expect(articles()).toHaveLength(2);
});

test('a file chart permalink opens the device, benchmark page and series page', () => {
  const id = chartAnchor('b', 'benchmark_11', JSON.stringify([['launch', 7]]), 'ns');
  window.history.replaceState(null, '', '#' + id);
  try {
    mount(fixture());
    expect(screen.getByRole('tab', {name: 'Device B'}).getAttribute('aria-selected')).toBe('true');
    expect(within(nav('Benchmark')).getByRole('textbox').value).toBe('2');
    expect(within(nav('Series for benchmark 11')).getByRole('textbox').value).toBe('2');
    expect(document.getElementById(id)).toBeTruthy();
  } finally {
    window.history.replaceState(null, '', window.location.pathname);
  }
});

test('manual pagination cancels an unresolved file chart link during live updates', () => {
  const id = chartAnchor('b', 'benchmark_11', JSON.stringify([['launch', 99]]), 'ns');
  window.history.replaceState(null, '', '#' + id);
  try {
    const original = fixture();
    original.report.live = true;
    const update = mount(original);
    expect(within(nav('Benchmark')).getByRole('textbox').value).toBe('2');
    jump('Benchmark', 1);
    update({...original, data: [...original.data]}, 1);
    expect(within(nav('Benchmark')).getByRole('textbox').value).toBe('1');
    expect(window.location.hash).toBe('#' + id);
  } finally {
    window.history.replaceState(null, '', window.location.pathname);
  }
});

test('the file Overview covers every group until its toggles change', () => {
  const original = fixture(1, 2);
  original.report.groups.b.headline = true;
  // A third group without comparisons.
  original.report.groups.c = {name: 'Device C'};
  mount(original);
  const row = () => within(screen.getByRole('group', {name: 'Groups in the summary'}));
  const button = (name) => row().getByRole('button', {name});
  const pressed = () => row().getAllByRole('button').map((b) => b.getAttribute('aria-pressed'));
  // Every group starts selected, headline or not.
  expect(pressed()).toEqual(['true', 'true', 'true']);
  expect(screen.getByText('4 paired measurements')).toBeTruthy();
  fireEvent.click(button('Device A'));
  fireEvent.click(button('Device C'));
  expect(pressed()).toEqual(['false', 'true', 'false']);
  expect(screen.getByText('2 paired measurements')).toBeTruthy();
  fireEvent.click(button('Device B'));
  expect(pressed()).toEqual(['false', 'true', 'false']);
  expect(button('Device B').getAttribute('aria-disabled')).toBe('true');
  fireEvent.click(button('Device A'));
  expect(screen.getByText('4 paired measurements')).toBeTruthy();
  expect(screen.getByText('Device A · Simulated vs. Measured')).toBeTruthy();
  // Other views have no toggles, and the choice survives them.
  switchDevice();
  expect(screen.queryByRole('group', {name: 'Groups in the summary'})).toBeNull();
  expect(screen.getByText('2 paired measurements')).toBeTruthy();
  fireEvent.click(screen.getByRole('tab', {name: 'Overview'}));
  expect(pressed()).toEqual(['true', 'true', 'false']);
  // A pinned point does not outlive the selection it belongs to.
  pin(screen.getByRole('region', {name: 'Accuracy summary'}));
  expect(screen.getByRole('group', {name: 'Point details'})).toBeTruthy();
  fireEvent.click(button('Device C'));
  expect(screen.queryByRole('group', {name: 'Point details'})).toBeNull();
  fireEvent.click(button('Device A'));
  fireEvent.click(button('Device B'));
  expect(pressed()).toEqual(['false', 'false', 'true']);
  expect(screen.queryByText(/paired measurements$/)).toBeNull();
  expect(screen.getByText('No paired measurements yet.')).toBeTruthy();
});

test('without headline groups the file Overview covers every group', () => {
  mount(fixture(1, 2));
  expect(screen.getByText('4 paired measurements')).toBeTruthy();
  expect(screen.queryByRole('group', {name: 'Groups in the summary'})).toBeNull();
  expect(screen.queryByText('No paired measurements yet.')).toBeNull();
});

test('a file without headline groups or pairs opens its first group, as before', () => {
  const original = fixture(1, 2);
  for (const point of original.data) delete point.values.sim;
  mount(original);
  expect(screen.queryByRole('tab', {name: 'Overview'})).toBeNull();
  expect(screen.getByRole('tab', {name: 'Device A'}).getAttribute('aria-selected')).toBe('true');
  expect(screen.queryByText('No paired measurements yet.')).toBeNull();
});

test('a one-group file report has no toggles', () => {
  const original = fixture(1, 2);
  delete original.report.groups.b;
  original.data = original.data.filter((point) => point.group === 'a');
  mount(original);
  expect(screen.getByText('2 paired measurements')).toBeTruthy();
  expect(screen.queryByRole('group', {name: 'Groups in the summary'})).toBeNull();
});
