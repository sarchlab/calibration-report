import {MantineProvider} from '@mantine/core';
import {fireEvent, render, screen, within} from '@testing-library/react';
import {expect, test} from 'vitest';
import {RunCard, RunTrend, runStats} from '../site/ProjectRuns.jsx';

const summary = (pearson) => ({
  count: 3,
  stats: [['Average error', '44.22%'], ['Max error', '568.27%']],
  percentiles: [['P50', '32.6%'], ['P90', '95.4%'], ['P95', '131%'], ['P98', '186%']],
  scatter: {
    ns: {
      stats: [
        ['Kendall’s τ-b', '0.7079'],
        ['Pairwise ordering accuracy', '85.23% (1,290/1,514)'],
        ['Spearman’s ρ', '0.8744'],
      ],
      ...(pearson && {pearson}),
    },
  },
  program_progress: {total: 10, completed: 7, running: 0, failed: 0, queued: 3},
  computed_at: '2026-11-29T12:00:00Z',
});
const run = (key, started) => ({
  key,
  title: 'Run ' + key,
  state: 'completed',
  updated_at: '2026-11-29T12:00:00Z',
  progress: {started_at: started},
});
const mount = (element) => render(<MantineProvider>{element}</MantineProvider>);
// A card's ranking entries as [name, value] pairs.
const ranking = () =>
  Array.from(
    screen.getByRole('heading', {name: 'Ranking'}).parentElement.querySelectorAll('.run-stat'),
    (entry) => [entry.querySelector('dt').textContent, entry.querySelector('dd').textContent],
  );

test('a run card ranks by Spearman, Pairwise and Pearson r (log) with the raw r in parentheses', () => {
  mount(<RunCard run={run('a', '2026-11-28T00:00:00Z')} stats={runStats(summary([0.94891, 0.99887]))} />);
  expect(ranking()).toEqual([
    ['Spearman’s ρ', '0.8744'],
    ['Pairwise', '85.23%'],
    ['Pearson r (log)', '0.9489 (0.9989)'],
  ]);
  const detail = screen.getByText('(0.9989)', {exact: false});
  expect(detail.tagName).toBe('SMALL');
  expect(detail.className).toBe('run-stat-detail');
});

test('a run card shows — for Pearson when its summary lacks it or has no value', () => {
  const {unmount} = mount(<RunCard run={run('a', null)} stats={runStats(summary(null))} />);
  expect(ranking()[2]).toEqual(['Pearson r (log)', '—']);
  unmount();
  mount(<RunCard run={run('a', null)} stats={runStats(summary([null, 0.5]))} />);
  expect(ranking()[2]).toEqual(['Pearson r (log)', '—']);
});

test('the trend has Pearson r (log) as a third ranking series, with a gap where it is missing', () => {
  const runs = [
    {...run('v1', '2026-11-01T00:00:00Z'), numbers: runStats(summary(null)).numbers, points: null},
    {...run('v2', '2026-11-02T00:00:00Z'), numbers: runStats(summary([0.91, 0.95])).numbers, points: null},
    {...run('v3', '2026-11-03T00:00:00Z'), numbers: runStats(summary([0.93, 0.97])).numbers, points: null},
  ];
  mount(<RunTrend runs={runs} />);
  const panel = screen.getByText('Ranking').closest('.run-trend-panel');
  expect(Array.from(panel.querySelectorAll('.run-trend-legend li'), (li) => li.textContent)).toEqual([
    'Spearman', 'Pairwise', 'Pearson r (log)',
  ]);
  const label = within(panel).getByRole('img').getAttribute('aria-label');
  expect(label).toContain('v1 Spearman 0.874, Pairwise 85.23%, Pearson r (log) —');
  expect(label).toContain('v3 Spearman 0.874, Pairwise 85.23%, Pearson r (log) 0.930');
  // Its own color, the palette's third.
  const strokes = Array.from(panel.querySelectorAll('svg[role="img"] polyline'), (line) => line.getAttribute('stroke'));
  expect(new Set(strokes).size).toBe(3);
  // The run without a value breaks the line: Pearson's starts at v2.
  const markers = panel.querySelectorAll('svg[role="img"] circle');
  expect(markers).toHaveLength(3 + 3 + 2);
  // Hovering a run lists its value.
  fireEvent.mouseEnter(panel.querySelectorAll('svg[role="img"] rect[fill="transparent"]')[2]);
  expect(within(panel).getByRole('status').textContent).toContain('Pearson r (log)0.930');
});

test('dense trends keep version labels and reveal exact completion on tap', () => {
  const runs = Array.from({length: 11}, (_, i) => ({
    ...run('build-' + i, null), shortLabel: 'v5.6.' + i,
    numbers: runStats(summary(null)).numbers,
    points: {total: 200000, completed: 104267, failed: 0, running: 0, queued: 95733},
  }));
  mount(<RunTrend runs={runs} />);
  expect(screen.getAllByText('v5.6.10')).toHaveLength(3);
  const bars = screen.getByRole('img', {name: /^Completed configurations by run/});
  // Stacks and their clip paths must start at zero even when all totals are positive.
  expect(bars.innerHTML).not.toMatch(/NaN|Infinity/);
  expect([...bars.querySelectorAll('.run-trend-tick')].map(t => t.textContent)).toContain('0');
  const segments = bars.querySelectorAll('g[clip-path] rect');
  expect(segments).toHaveLength(22);
  for (const rect of segments) expect(Number(rect.getAttribute('height'))).toBeGreaterThan(0);
  expect(bars.querySelector('.run-trend-bar-value').textContent).toBe('104K');
  fireEvent.click(bars.querySelector('rect[fill="transparent"]'));
  expect(screen.getByRole('status').textContent).toContain('104,267');
  expect(screen.getByRole('status').textContent).toContain('52.1%');
});

test('log axes toggle independently and only for valid data', () => {
  const data = (v) => ['a', 'b'].map(key => ({
    ...run(key, null), numbers: {...runStats(summary(null)).numbers, ...v}, points: null,
  }));
  const {unmount} = mount(<RunTrend runs={data({})} />);
  const error = screen.getByRole('button', {name: 'Log Y'});
  const ranking = screen.getByRole('button', {name: 'Log gap to 1'});
  expect(error.getAttribute('aria-pressed')).toBe('true');
  expect(ranking.getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(error);
  expect(error.getAttribute('aria-pressed')).toBe('false');
  expect(ranking.getAttribute('aria-pressed')).toBe('true');
  expect(screen.getByRole('img', {name: /^Ranking by run/}).innerHTML).not.toMatch(/NaN|Infinity/);
  unmount();
  mount(<RunTrend runs={data({P50: 0, Spearman: 1})} />);
  expect(screen.getByRole('button', {name: 'Log Y'}).disabled).toBe(true);
  expect(screen.getByRole('button', {name: 'Log gap to 1'}).disabled).toBe(true);
});
