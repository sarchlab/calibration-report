import {MantineProvider} from '@mantine/core';
import {fireEvent, render, screen, waitFor, within} from '@testing-library/react';
import {afterEach, expect, it, vi} from 'vitest';
import App, {Report} from '../site/App.jsx';
import {compareTimings, timingCsv, timingRows, timingStats, validateTiming} from '../site/timing/model.js';
import {withReference, supportsReference, release} from '../site/timing/mi300x.js';
import {example} from '../site/timing/example.js';
import pilot from '../site/timing/pilot.json';
import report from '../examples/data.json';

afterEach(() => {
  vi.unstubAllGlobals();
  history.replaceState(null, '', '/');
});

it('reproduces the paired hardware estimates without turning controls into predictions', () => {
  const rows = timingRows(validateTiming(pilot), 'steady');
  expect(rows.map((r) => r.hw.value.toFixed(4))).toEqual(['1743.5776', '8331.4053', '1744.1092', '8458.0146']);
  expect(rows.map((r) => r.markerDifference.toFixed(2))).toEqual(['0.22', '0.58', '0.24', '0.71']);
  expect(rows.every((r) => r.hw.samples.length === 16 && !r.sim.value && r.error === null)).toBe(true);
  expect(timingStats(rows)).toEqual({planned: 4, paired: 0});
  expect(timingRows(pilot, 'elapsed')).toHaveLength(12);
  expect(timingRows(pilot, 'first').every((r) => r.reason === 'No hardware measurement')).toBe(true);
});

it('takes differences inside repetitions, preserving common costs and direct first use', () => {
  const doc = structuredClone(example);
  doc.counts = [1, 2];
  doc.range = [1, 2];
  const c = doc.cases[0];
  doc.cases = [c];
  c.hardware.batches = [[100, 130], [1, 1000], [200, 220]];
  c.simulation.batches = [[7, 37]];
  const [row] = timingRows(validateTiming(doc), 'steady');
  expect(row.hw).toMatchObject({value: 30, low: 20, high: 999});
  expect(row.error).toBe(0);
  expect(timingRows(doc, 'elapsed').map((r) => r.hw.value)).toEqual([100, 220]);
  expect(timingRows(doc, 'first')[0].hw.value).toBe(3800);
  delete doc.range;
  expect(timingRows(doc, 'steady')).toEqual([]);
});

it('uses nearest rank and the arithmetic mean of absolute errors, one vote per eligible result', () => {
  const rows = timingRows(validateTiming(example), 'steady');
  expect(rows.map((r) => r.error)).toEqual([10, -20, 5, 60]);
  expect(timingStats(rows)).toEqual({planned: 4, paired: 4, average: 23.75, p50: 10,
    p90: 60, bias: 7.5, over15: 1, over2: 0});
  expect(timingStats([{error: -100}, {error: 100}, {error: null}]))
    .toMatchObject({average: 100, p50: 100, bias: 0, paired: 2, over2: 0});
  expect(timingStats([{error: 0}])).toMatchObject({average: 0, p50: 0});
});

it('exposes gaps, verification failures, invalid increments and contract mismatches without fallback', () => {
  const doc = structuredClone(example);
  doc.cases[0].simulation.batches[0][2] = null;
  doc.cases[1].simulation.contract = 'cp-only';
  doc.cases[2].hardware.exclusions = {steady: 'Unstable reference'};
  doc.cases[3].simulation.batches[0][2] = 1;
  const rows = timingRows(doc, 'steady');
  expect(rows.map((r) => r.reason)).toEqual(['Missing observation', 'Incompatible contract', 'Unstable reference', 'Invalid increment']);
  expect(timingStats(rows)).toEqual({planned: 4, paired: 0});
  expect(timingStats(timingRows(doc, 'elapsed')).paired).toBe(8);
  doc.cases[0].simulation.reason = 'Verification failed';
  expect(timingRows(doc, 'first')[0].reason).toBe('Verification failed');
});

it('rejects invalid identities and ambiguous endpoint arrays', () => {
  const doc = structuredClone(pilot);
  expect(() => validateTiming({...doc, range: [10, 20]})).toThrow(/range/);
  expect(() => validateTiming({...doc, counts: [1, 1]})).toThrow(/counts/);
  expect(() => validateTiming({...doc, cases: [...doc.cases, doc.cases[0]]})).toThrow(/unique/);
  doc.cases[0].hardware.batches[0].pop();
  expect(() => validateTiming(doc)).toThrow(/observations/);
});

it('applies matched coverage to release deltas and checks the measurement protocol', () => {
  const now = structuredClone(example);
  now.cases.pop();
  now.cases[0].simulation = null;
  now.cases[1].wait = 'Other';
  const all = () => true;
  expect(compareTimings(now, example, 'steady', all)).toMatchObject({
    before: {paired: 1, average: 5}, after: {paired: 1, average: 5}, onlyNow: 1, onlyBefore: 2, excluded: 1,
  });
  expect(() => compareTimings({...now, start: 'CP'}, example, 'steady', all)).toThrow(/start/);
  expect(() => compareTimings({...now, range: [16, 256]}, example, 'steady', all)).toThrow(/range/);
});

it('exports raw measurements alongside status with the existing CSV protections', () => {
  const doc = structuredClone(pilot);
  doc.cases[0].label = '=1+1';
  const csv = timingCsv(doc, 'steady', timingRows(doc, 'steady'));
  expect(csv).toContain("'=1+1");
  expect(csv).toContain('unscored,No matching simulated interval');
  expect(csv).toContain('[[37375,454204,7145742]');
  expect(csv.split('\r\n')).toHaveLength(6);
});

it('switches timing populations, updates the charts and preserves a deep link', async () => {
  history.replaceState(null, '', '/?timing=example');
  render(<App/>);
  const scores = await screen.findByRole('region', {name: 'Timing scores'});
  expect(scores.textContent).toContain('23.75%');
  expect(screen.getByText('4 paired measurements')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', {name: 'Program elapsed'}));
  expect(scores.textContent).toContain('12 / 12');
  fireEvent.change(screen.getByLabelText('Wait policy'), {target: {value: 'Final wait'}});
  expect(scores.textContent).toContain('6 / 6');
  expect(screen.getByText('6 paired measurements')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', {name: 'First use'}));
  expect(scores.textContent).toContain('2 / 2');
  fireEvent.click(within(screen.getByLabelText('Timing comparisons')).getAllByRole('button')[1]);
  expect((await screen.findByRole('dialog')).textContent).toContain('Fresh');
  expect(location.search).toContain('metric=first&wait=Final+wait&case=');
});

it('opens the same optional timing snapshot in hosted and file viewers', async () => {
  const {unmount} = render(<MantineProvider><Report snapshot={{...report, timing: pilot}}/></MantineProvider>);
  expect(screen.getByRole('link', {name: 'Timing accuracy'}).getAttribute('href')).toBe('?timing=file');
  unmount();
  for (const [source, url, body] of [
    ['file', './data.json', {timing: pilot}],
    ['run&run=attempt&rid=7', 'api/v1/runs/attempt/timing?rid=7', pilot],
  ]) {
    history.replaceState(null, '', '/?timing=' + source);
    const fetch = vi.fn(async () => ({ok: true, json: async () => body}));
    vi.stubGlobal('fetch', fetch);
    const view = render(<App/>);
    await waitFor(() => expect(screen.getByText('0 / 4')).toBeTruthy());
    expect(fetch.mock.calls[0][0]).toBe(url);
    expect(screen.queryByText('0.00%')).toBeNull();
    view.unmount();
  }
});

it('the dispatch explorer counts all rows, plots the paired population and pages raw launches', async () => {
  history.replaceState(null, '', '/?run=production&timing=dispatch');
  const root = 'api/v1/runs/production';
  const endpoint = root + '/dispatch?rid=42';
  const points = Array.from({length: 14}, (_, i) => [1, i + 1, 2, 100, 125, null]);
  points.push([2, 1, 1, 100, 100, 'verification_failed'], [2, 2, 1, 50, null, null]);
  const replies = {
    [root]: {id: 42, report: {title: 'Real run', groups: {micro: {name: 'Micro'}, full: {name: 'Full'}}},
      benchmarks: {a: {}, b: {}}, updated_at: '2026-12-25T17:00:00Z'},
    [endpoint]: {revision: 6, data: points},
    [endpoint + '&layout=1']: {data: {1: ['micro', 'a', 'n', {}], 2: ['full', 'b', 'size', {}]}},
    [endpoint + '&plot=1&x=1']: {revision: 6, next: '8', data: [{kernel: 'first', launch: 1, id: 8}]},
    [endpoint + '&plot=1&x=1&after=8']: {revision: 6, next: null, data: [{kernel: 'last', launch: 1, id: 9}]},
  };
  vi.stubGlobal('fetch', vi.fn(async (url) => ({ok: true, json: async () => replies[url]})));
  render(<App/>);
  const scores = await screen.findByRole('region', {name: 'Timing scores'});
  expect(scores.textContent).toContain('14 / 16');
  expect(scores.textContent).toContain('25.00%');
  expect(screen.getByText('14 paired measurements')).toBeTruthy();
  expect(screen.getByRole('img', {name: /16 configurations/})).toBeTruthy();
  fireEvent.change(screen.getByLabelText('Coverage'), {target: {value: 'unpaired'}});
  expect(scores.textContent).toContain('0 / 2');
  fireEvent.change(screen.getByLabelText('Coverage'), {target: {value: ''}});
  fireEvent.click(screen.getByRole('button', {name: 'Micro'}));
  expect(scores.textContent).toContain('14 / 14');
  expect(screen.getByRole('img', {name: /14 configurations/})).toBeTruthy();
  expect(screen.queryByRole('img', {name: /16 configurations/})).toBeNull();
  fireEvent.click(screen.getAllByRole('button', {name: 'a'})[0]);
  expect((await screen.findByText('last')).tagName).toBe('TD');
  expect(screen.getByText('first')).toBeTruthy();
});

it('joins the pinned release plan by parameters, fails closed on drift and keeps pending cases unscored', () => {
  const manifest = {
    report: {description: 'Simulation commit ' + release}, project: {key: 'mgpusim'}, device_key: 'MI300X',
    progress: {total: 2, points: 3},
    benchmarks: {strided_write: {params: {n: {}, stride: {}, option: {}}, scaling_param: 'n'}},
  };
  expect(supportsReference('mgpusim-mi300x-v5.8.1', manifest)).toBe(true);
  expect(supportsReference('other', manifest)).toBe(false);
  const written = {group: 'micro', benchmark: 'strided_write', fixed: {option: '(unspecified)', stride: 32},
    x: 16, calls: 2, hardware: 120, simulation: 108, error: -100 / 9};
  const reference = {series: [{
    benchmark: 'strided_store', axis: 'n', kind: 'micro', parameters: {stride: 32},
    cases: [[1, {}, [35], [0]], [16, {}, [50, 70], [0, 1]]],
  }], names: ['k', 'k2']};
  const join = (rows) => withReference({manifest, rows}, reference);
  const {rows} = join([written]);
  expect(rows[0]).toMatchObject({hardware: 35, simulation: null, error: null, reason: 'pending'});
  expect(rows[1]).toBe(written);
  expect(timingStats(rows)).toMatchObject({paired: 1, planned: 2});
  for (const change of [{hardware: 119}, {x: 2}, {calls: 8}, {fixed: {stride: 32}}])
    expect(() => join([{...written, ...change}])).toThrow(/disagree/);
  expect(() => join([written, written])).toThrow(/disagree/);
  reference.series[0].cases[0][0] = 16;
  expect(() => join([written])).toThrow(/disagree/);
});
