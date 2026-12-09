import {MantineProvider} from '@mantine/core';
import {fireEvent, render, screen, within} from '@testing-library/react';
import {afterEach, expect, test} from 'vitest';
import {Report} from '../site/App.jsx';
import {benchmarkAnchor, chartAnchor} from '../site/ReportLinks.jsx';
import {plotKey} from '../site/model.js';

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

test('the Overview has one weighted chart per selected group, each with its own number', () => {
  mount();
  expect(within(figure('Device A · Benchmark error (weighted)')).getByText('35%')).toBeTruthy();
  expect(within(figure('Device B · Benchmark error (weighted)')).getByText('5%')).toBeTruthy();
  // Toggling a group off removes its panel.
  fireEvent.click(within(screen.getByRole('group', {name: 'Groups in the summary'})).getByRole('button', {name: 'Device B'}));
  expect(screen.queryByText('Device B · Benchmark error (weighted)')).toBeNull();
  // The weighted number is on the chart only, not in the statistics.
  expect(screen.getAllByText('35%')).toHaveLength(1);
  // A group tab has its own, unprefixed.
  fireEvent.click(screen.getByRole('tab', {name: 'Device B'}));
  expect(within(figure('Benchmark error (weighted)')).getByText('5%')).toBeTruthy();
});

test('hovering shows a benchmark or a series, and clicking jumps to it', () => {
  mount();
  fireEvent.click(screen.getByRole('tab', {name: 'Device A'}));
  const chart = figure('Benchmark error (weighted)');
  const svg = within(chart).getByRole('img');
  const W = Number(svg.getAttribute('width'));
  const H = Number(svg.getAttribute('height'));
  svg.getBoundingClientRect = () => ({left: 0, top: 0, width: W, height: H});
  // Columns by benchmark error: narrow (20%), then wide (50%).
  const links = within(chart).getAllByRole('link', {name: /over \d series/});
  expect(links.map((link) => link.getAttribute('aria-label'))).toEqual([
    'narrow: 20% over 1 series',
    'wide: 50% over 2 series',
  ]);
  expect(links[1].getAttribute('href')).toBe('#' + benchmarkAnchor('a', 'wide'));
  const at = (circle) => ({clientX: Number(circle.getAttribute('cx')), clientY: Number(circle.getAttribute('cy'))});
  const big = links[1].querySelector('circle');
  fireEvent.mouseMove(svg, at(big));
  let tooltip = within(chart).getByRole('status');
  expect(tooltip.textContent).toBe('wideSeries2Error50%');
  // The p=2 series sits far above its benchmark's dot.
  const small = [...svg.querySelectorAll('circle[fill-opacity="0.35"]')]
    .reduce((top, circle) => (Number(circle.getAttribute('cy')) < Number(top.getAttribute('cy')) ? circle : top));
  fireEvent.mouseMove(svg, at(small));
  tooltip = within(chart).getByRole('status');
  expect(tooltip.textContent).toBe('widep=2 BError90%');
  fireEvent.click(svg, at(small));
  expect(window.location.hash).toBe('#' + chartAnchor('a', 'wide', plotKey({p: 2}), 'ns'));
  fireEvent.mouseLeave(svg);
  expect(within(chart).queryByRole('status')).toBeNull();
});
