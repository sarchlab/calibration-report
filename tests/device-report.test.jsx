import {MantineProvider} from '@mantine/core';
import {act, fireEvent, render, screen, waitFor, within} from '@testing-library/react';
import {afterEach, expect, test, vi} from 'vitest';
import {DeviceReport} from '../site/DeviceReport.jsx';
import {RunList} from '../site/Hosted.jsx';
import {appendDevice, deviceRun, speedups} from '../netlify/lib/devices.js';
import {buildPairs, buildSummary, programRows, summaryLimits} from '../site/model.js';
import {nwBenchmark} from './launch-fixture.js';

const project = {key: 'demo', name: 'Example'};
const now = Date.now();
const attempts = ['First', 'Second', 'Third'].map((name, i) => ({
  title: 'Three devices', logical_run: 'experiment', key: 'attempt-' + i, id: i + 1,
  device_key: name, state: 'completed', status: 'finished', ended: 'completed',
  updated_at: new Date(now).toISOString(), progress: {started_at: null},
  groups: [{id: i + 1, key: 'core', name: 'Core', headline: true}, {id: 10 + i, key: 'extra', name: 'Extended'}],
}));
const run = deviceRun(attempts);
const legacy = {...attempts[0], title: 'Legacy', key: 'old', logical_run: null, device_key: null};

async function fixture(url) {
  const devices = url.searchParams.getAll('device');
  const source = attempts.filter((a) => !devices.length || devices.includes(a.device_key));
  const program = url.searchParams.get('level') === 'program';
  const input = {overview: true, groups: [], comparisons: []};
  for (const {device_key: device, key, id} of source) {
    const data = {
      groups: [[id, 'core', 'Core']], benchmarks: {work: nwBenchmark},
      rows: [1, 2].map((index) => ({
        group: 'core', benchmark: 'work', x: 100, non_scaling_params: {penalty: 1},
        fixed: '{"penalty":1}', launch: {kernel: 'main', index}, plot: id,
        values: {hw: 12 / id, sim: 10 / id},
      })),
    };
    if (program) data.rows = programRows(data.rows);
    await appendDevice(input, {key, device}, {...data, batches: [data.rows]});
  }
  const summary = buildSummary(input)(summaryLimits);
  summary.revision = 'fixture';
  if (source.length > 1) {
    const baseline = url.searchParams.get('baseline') ?? source[0].device_key;
    const speed = speedups(input, baseline);
    summary.speedup = {...buildPairs(speed), baseline, stats: speed.stats};
  }
  return {project, run, summary};
}

function setup(element, query) {
  window.history.replaceState(null, '', '?' + query);
  const api = vi.fn(async (path) => {
    const url = new URL(path, 'http://localhost/');
    const body = url.pathname.endsWith('/runs')
      ? {project, runs: [...attempts, legacy], project_runs: [run, legacy]}
      : await fixture(url);
    return {ok: true, json: async () => body};
  });
  vi.stubGlobal('fetch', api);
  render(<MantineProvider env="test">{element}</MantineProvider>);
  return api;
}
afterEach(() => window.history.replaceState(null, '', window.location.pathname));
const button = (name) => screen.getByRole('button', {name});
const click = (name) => fireEvent.click(button(name));

test('project defaults include legacy data, headline groups and Program, then send selected filters', async () => {
  const api = setup(<RunList projectKey="demo" />, 'project=demo');
  expect((await screen.findByRole('link', {name: 'Legacy'})).getAttribute('href')).toBe('?run=old');
  for (const name of ['First', 'Second', 'Third', 'Unspecified', 'Core', 'Program'])
    expect(button(name).getAttribute('aria-pressed')).toBe('true');
  expect(button('Extended').getAttribute('aria-pressed')).toBe('false');
  click('Unspecified');
  expect(screen.queryByRole('link', {name: 'Legacy'})).toBeNull();
  click('Third');
  click('Extended');
  click('Kernel');
  const link = screen.getByRole('link', {name: 'Three devices'});
  const params = new URL(link.href).searchParams;
  expect(params.getAll('device')).toEqual(['First', 'Second']);
  expect(params.getAll('group')).toEqual(['core', 'extra']);
  expect(params.get('level')).toBe('kernel');
  await waitFor(() => expect(api.mock.calls.at(-1)[0]).toContain('/stats?level=kernel'));
});

test('device filters remove stale details, change exact totals, expose physical links and hide a solo speedup', async () => {
  setup(<DeviceReport projectKey="demo" runKey="experiment" />, 'project=demo&run=experiment');
  await screen.findByText('3 paired measurements');
  const baseline = screen.getByRole('combobox', {name: 'Baseline'});
  expect(baseline.value).toBe('First');
  expect(screen.getByText('Mean symmetric error')).toBeTruthy();
  const links = Array.from(document.querySelectorAll('.weighted-column'), (link) => link.getAttribute('href'));
  expect(links).toHaveLength(3);
  for (const link of links) expect(link).toMatch(/^\?run=attempt-[0-2]#report-/);
  const scatter = screen.getByRole('img', {name: /Measured versus predicted values/});
  fireEvent.change(baseline, {target: {value: 'Third'}});
  expect(scatter.isConnected).toBe(true);
  await waitFor(() => expect(baseline.value).toBe('Third'));
  expect(scatter.isConnected).toBe(true);
  expect(window.location.search).toContain('baseline=Third');
  const chart = screen.getByRole('img', {name: /Measured versus simulated speedup/});
  fireEvent.keyDown(chart, {key: 'Home'});
  const panel = screen.getByRole('group', {name: 'Point details'});
  expect(within(panel).getByText('First · Core')).toBeTruthy();
  expect(within(panel).queryByText('Show in chart')).toBeNull();
  click('First');
  await screen.findByText('2 paired measurements');
  expect(screen.queryByRole('group', {name: 'Point details'})).toBeNull();
  click('Second');
  await screen.findByText('1 paired measurements');
  expect(screen.queryByText('Cross-device speedup')).toBeNull();
  expect(screen.getByText('Benchmarks and CSV').getAttribute('href')).toBe('?run=attempt-2');
  click('Kernel');
  await screen.findByText('2 paired measurements');
  expect(screen.queryByText('Cross-device speedup')).toBeNull();
  const plot = screen.getByRole('img', {name: /Measured versus predicted values/});
  fireEvent.keyDown(plot, {key: 'Home'});
  expect(screen.getByText('Show in chart').getAttribute('href')).toMatch(/^\?run=attempt-2#report-/);
  click('First');
  await screen.findByText('4 paired measurements');
  expect(screen.getByText('Cross-device speedup')).toBeTruthy();
});

test('partial and retry links identify the correct attempts without replacing successful measurements', async () => {
  const partial = {...attempts[0], state: 'failed', ended: 'failed'};
  const retry = {...attempts[1], id: 5, key: 'retry', state: 'running', status: 'running', ended: null};
  const updated = deviceRun([partial, attempts[1], retry, attempts[2]]);
  const payload = await fixture(new URL('http://localhost/?level=program'));
  vi.stubGlobal('fetch', async () => ({ok: true, json: async () => ({...payload, run: updated})}));
  render(<MantineProvider env="test"><DeviceReport projectKey="demo" runKey="experiment" /></MantineProvider>);
  expect(await screen.findByText('Partial results · failed')).toBeTruthy();
  expect(screen.getByText('Latest attempt · running').getAttribute('href')).toBe('?run=retry');
  expect(screen.getAllByText('Benchmarks and CSV').map((link) => link.getAttribute('href')))
    .toEqual(['?run=attempt-0', '?run=attempt-1', '?run=attempt-2']);
});

test('advancing one physical revision does not restart unrelated card requests', async () => {
  vi.useFakeTimers({shouldAdvanceTime: true});
  let revision = 0;
  const live = {...legacy, id: 10, state: 'running', status: 'running', ended: null};
  const body = await fixture(new URL('http://localhost/?level=program'));
  const api = vi.fn(async (path) => {
    const url = new URL(path, 'http://localhost/');
    if (url.pathname.endsWith('/runs')) return {ok: true, json: async () => ({
      project, runs: [live, ...attempts], project_runs: [{...live, revision: ++revision}, run],
    })};
    const state = url.pathname.includes('/old/') ? live : run;
    return {ok: true, json: async () => ({...body, ...state, rid: state.id})};
  });
  vi.stubGlobal('fetch', api);
  render(<MantineProvider env="test"><RunList projectKey="demo" /></MantineProvider>);
  await screen.findByText('Three devices');
  await act(async () => vi.advanceTimersByTimeAsync(10_500));
  const calls = api.mock.calls.map(([path]) => path);
  expect(revision).toBe(2);
  expect(calls.filter((path) => path.includes('/old/stats'))).toHaveLength(2);
  expect(calls.filter((path) => path.includes('/experiment/stats'))).toHaveLength(1);
});
