import {MantineProvider} from '@mantine/core';
import {fireEvent, render, screen, waitFor, within} from '@testing-library/react';
import {afterEach, describe, expect, test, vi} from 'vitest';
import {HostedReport, RunList, STATS_PENDING_MS, STATS_REQUEST_MS} from '../site/Hosted.jsx';
import {PointDescription} from '../site/PointDetails.jsx';
import {RunProgress, SiteHeader} from '../site/Layout.jsx';
import {benchmarkAnchor, chartAnchor, pointAnchor, summaryAnchor} from '../site/ReportLinks.jsx';
import {
  buildPairs,
  buildSummary,
  comparisonPairs,
  isVisibleRow,
  correlationStats,
  launchSum,
  pearsonCorrelations,
  rankPairs,
  summaryLimits,
  SUMMARY_FORMAT,
  unitErrorTotals,
} from '../site/model.js';
import {pairPages, projectStats} from '../netlify/lib/api.js';

const benchmarks = {
  gemm: {
    scaling_param: 'size',
    // Producer-chosen names that plain objects and key order mishandle.
    params: JSON.parse(
      '{"size":{"unit":""},"launch":{"unit":""},"__proto__":{"unit":""},' +
        '"constructor":{"unit":""},"10":{"unit":""},"2":{"unit":""}}',
    ),
    values: {
      hw: {name: 'Measured', unit: 'ns', role: 'hardware_measurement'},
      sim: {name: 'Simulated', unit: 'ns', role: 'simulator_output'},
    },
  },
};
const groups = [[3, 'a', 'Device A'], [4, 'b', 'Device B']];
const report = {
  title: 'Hosted fixture',
  description: '',
  live: true,
  groups: {a: {name: 'Device A'}, b: {name: 'Device B'}},
};
// Plot ids: launch 0 and 1 of each group.
const rows = groups.flatMap(([, group], g) =>
  [0, 1].flatMap((launch) =>
    [1, 2, 4].map((x) => ({
      group,
      benchmark: 'gemm',
      x,
      plot: 10 + 2 * g + launch,
      non_scaling_params: {launch},
      values: {hw: 100 * x, sim: 100 * x + 10 * (launch + 1)},
    })),
  ),
);
const paramKeys = [['size', 'launch', '__proto__', 'constructor', '10', '2']];
const manifest = (revision, state = 'running', updatedAt) => ({
  id: 7,
  revision,
  state,
  updated_at: updatedAt,
  report,
  group_ids: {a: 3, b: 4},
  group_order: ['a', 'b'],
  benchmark_keys: ['gemm'],
  param_keys: paramKeys,
  progress: {total: 24, completed: 12, running: 0, started_at: '2026-11-24T15:00:00Z'},
  benchmarks,
  plots: {a: [[0, 2]], b: [[0, 2]]},
});
// A benchmark that a later revision declares, with large errors.
const fftMeta = {
  scaling_param: 'n',
  params: {n: {unit: ''}},
  values: benchmarks.gemm.values,
};
const fftRows = [1, 2].map((x) => ({
  group: 'a', benchmark: 'fft', x, plot: 50, non_scaling_params: {},
  values: {hw: 100, sim: 900 + x},
}));
// A benchmark of a later revision whose comparison (same unit) is new.
const convMeta = {
  scaling_param: 'n',
  params: {n: {unit: ''}},
  values: {
    hwc: {name: 'Measured conv', unit: 'ns', role: 'hardware_measurement'},
    simc: {name: 'Simulated conv', unit: 'ns', role: 'simulator_output'},
  },
};
const convRows = [1, 2, 3].map((x) => ({
  group: 'a', benchmark: 'conv', x, plot: 60, non_scaling_params: {},
  values: {hwc: 100 * x, simc: 110 * x},
}));
// The groups a scope covers; `headline` names the headline groups.
function scopeGroups(scope, headline) {
  const ids = scope.split(':')[1]?.split(',').map(Number);
  return groups.filter(([id, key]) => (ids ? ids.includes(id) : !headline || headline.includes(key)));
}
// With `pageParams`, rows carry the parameters that plot pages give them.
function summary(scope, revision, computedAt, limits = summaryLimits, fft = false, headline = undefined, pageParams = false) {
  const scoped = scopeGroups(scope, headline);
  const keys = scoped.map(([, key]) => key);
  return {
    rid: 7,
    key: 'demo',
    scope,
    revision,
    state: 'running',
    computed_at: computedAt,
    min_interval: 60,
    ...buildSummary({
      rows: [...rows, ...(fft ? fftRows : [])].filter((row) => keys.includes(row.group)).map((row) =>
        pageParams && row.benchmark === 'gemm'
          ? {...row, non_scaling_params: plotPage(row.group, 0, pageParams === 'same')
            .plots[row.non_scaling_params.launch].non_scaling_params}
          : row),
      benchmarks: fft ? {...benchmarks, fft: fftMeta} : benchmarks,
      groups: scoped,
      overview: scoped.length > 1,
    })(limits),
  };
}
// With `sameParams`, both plots have parameters that decode alike, though
// their exact chart keys differ (integers beyond 2^53). `launch` here is an
// ordinary parameter, as in runs written before launches were a point
// property.
function plotPage(group, bump = 0, sameParams = false) {
  const g = groups.findIndex(([, key]) => key === group);
  const plots = [0, 1].map((launch) => {
    const plotRows = rows
      .filter((row) => row.group === group && row.non_scaling_params.launch === launch)
      .filter(isVisibleRow)
      .map(({plot, ...point}) => ({...point, values: {...point.values, sim: point.values.sim + bump}}));
    // jsonb key order, and keys that object literals cannot hold.
    const exact = `{"10":900719925474099${2 + launch}}`;
    const params = sameParams ? JSON.parse(exact) : JSON.parse(
      `{"2":"d","10":"c","constructor":"b","__proto__":"a","launch":${launch}}`,
    );
    return {
      id: 10 + 2 * g + launch,
      chart: 100 + launch,
      chart_key: sameParams ? exact : JSON.stringify(params),
      non_scaling_params: params,
      kernel: null,
      rows: plotRows.map((row) => ({...row, non_scaling_params: params})),
    };
  });
  return {revision: 1, total: 2, plots, next: null};
}

// With `launchSums`, each chart row is the sum of two launches of kernel k.
// With `statusOnlyX`, the launches at that x have no value and a failed
// simulation.
// With `failedSibling`, launch 2 of every sum has a failed simulation.
const launchesOf = (row, statusOnlyX, failedSibling = false) => [1, 2].map((index) => ({
  ...row,
  launch: {kernel: 'k', index},
  ...(row.x === statusOnlyX
    ? {values: {hw: null, sim: null}, statuses: {sim: {state: 'failed', reason: 'crash ' + index}}}
    : failedSibling && index === 2
      ? {values: {hw: row.values.hw / 2, sim: null}, statuses: {sim: {state: 'failed', reason: 'crash'}}}
      : {values: {hw: row.values.hw / 2, sim: row.values.sim / 2}}),
}));

// A plot page's error totals, as the server computes them from its rows.
const withTotals = (plot) => ({...plot, totals: unitErrorTotals(comparisonPairs(plot.rows, benchmarks))});

// `updatedAt` changes only when a test simulates a write or heartbeat.
function stubApi(state) {
  state.updatedAt ??= new Date().toISOString();
  const calls = [];
  vi.stubGlobal('fetch', async (url, {signal} = {}) => {
    const path = String(url);
    calls.push(path);
    const failure = state.failures?.find((f) => path.includes(f.match));
    if (failure) {
      state.failures.splice(state.failures.indexOf(failure), 1);
      if (failure.reject) throw new TypeError('Network down');
      if (failure.html)
        return {ok: false, status: 502, json: async () => JSON.parse('<html>')};
      return {ok: false, status: failure.status ?? 500,
        json: async () => ({error: failure.status === 404 ? 'Unknown run' : 'Server busy'})};
    }
    // A held response answers with the state at request time.
    const hold = state.holds?.find((h) => path === h.match || path.includes(h.match + '?'));
    const snapshot = {...state};
    if (hold) {
      state.holds.splice(state.holds.indexOf(hold), 1);
      // Like fetch, an aborted request rejects.
      await Promise.race([hold.promise, new Promise((_, reject) => signal?.addEventListener('abort',
        () => reject(new DOMException('Aborted', 'AbortError'))))]);
      Object.assign(snapshot, hold.answer ?? {});
    }
    return respond(path, snapshot);
  });
  function respond(path, state) {
    const query = new URLSearchParams(path.split('?')[1]);
    let body;
    if (path === 'api/v1/projects') body = [{key: 'mgpusim', name: 'MGPUSim', runs: 1}];
    else if (path === 'api/v1/runs?project=mgpusim') body = {
      project: {key: 'mgpusim', name: 'MGPUSim'},
      runs: (state.runKeys ?? ['demo']).map((key) => ({
        key, title: key === 'demo' ? 'Hosted fixture' : key, state: 'running',
        updated_at: state.runUpdatedAt ? state.updatedAt : new Date().toISOString(),
      })),
    };
    else if (path === 'api/v1/runs/demo') {
      body = manifest(state.revision, state.state, state.updatedAt);
      body.project = {key: 'mgpusim', name: 'MGPUSim'};
      if (state.headline) body.report = {...report, groups: Object.fromEntries(
        Object.entries(report.groups).map(([key, group]) =>
          [key, state.headline.includes(key) ? {...group, headline: true} : group]))};
      if (state.logicalRun) Object.assign(body, {logical_run: state.logicalRun, device_key: 'First'});
      if (state.title) body.report = {...body.report, title: state.title};
      // What the API derives (runStatus) when the test sets it.
      if (state.status) {
        Object.assign(body, {status: state.status, ended: state.ended ?? null});
        body.report = {...body.report, live: state.status === 'running'};
      }
      if (state.finished) body.report = {...body.report, live: false};
      if (state.noGroups)
        Object.assign(body, {report: {...report, groups: {}}, group_ids: {}, group_order: [], plots: {}});
      if (state.deepLink) body.plots.b = [[0, 8]];
      if (state.divideByX)
        body.benchmarks = {gemm: {...body.benchmarks.gemm, divide_by_x: true}};
      if (state.promote)
        body.benchmarks = {gemm: {...body.benchmarks.gemm, promote: state.promote}};
      if (state.promoteBreaks)
        body.benchmarks = {gemm: {...body.benchmarks.gemm, promote_breaks: state.promoteBreaks}};
      if (state.displayLevel)
        body.benchmarks = {gemm: {...body.benchmarks.gemm, display_level: state.displayLevel}};
      // A second unit, whose plots have no rows.
      if (state.twoUnits) body.benchmarks = {gemm: {...body.benchmarks.gemm, values: {
        ...body.benchmarks.gemm.values,
        hw2: {name: 'Measured ms', unit: 'ms', role: 'hardware_measurement'},
        sim2: {name: 'Simulated ms', unit: 'ms', role: 'simulator_output'},
      }}};
      if (state.manifestFft) {
        body.benchmarks = {...body.benchmarks, fft: fftMeta};
        body.benchmark_keys = [...body.benchmark_keys, 'fft'];
        body.param_keys = [...body.param_keys, ['n']];
      }
    } else if (/^api\/v1\/runs\/[^/?]+\/stats/.test(path)) {
      // A run card's statistics: pending while `statsPending` (true, or the
      // pending run keys), else the overview summary at `summaryRevision`,
      // projected.
      const key = path.split('/')[3];
      body = {
        rid: 7,
        key,
        state: state.state ?? 'running',
        revision: state.revision,
        updated_at: state.updatedAt,
        group_keys: Object.keys(report.groups),
      };
      if (Array.isArray(state.statsPending) ? state.statsPending.includes(key) : state.statsPending)
        body.pending = true;
      else {
        const full = summary('overview', state.summaryRevision ?? state.revision, state.computedAt,
          state.limits, false, state.headline);
        if (state.pointProgress) full.point_progress = state.pointProgress;
        if (state.programProgress) full.program_progress = state.programProgress;
        body.summary = projectStats(full);
      }
    } else if (path.includes('/summary')) {
      body = summary(
        query.get('scope'),
        state.summaryRevision ?? state.revision,
        state.computedAt,
        state.limits,
        state.summaryFft,
        state.headline,
        state.pageParams,
      );
      body.alternate_stats = body.benchmark_stats.map(([b, count, stats]) => [
        body.benchmarks[b], count, stats,
      ]);
      if (state.emptyScope === query.get('scope'))
        Object.assign(body, {count: 0, stats: [], percentiles: [], scatter: {}});
      if (state.state) body.state = state.state;
      if (state.pointProgress) body.point_progress = state.pointProgress;
      if (state.programProgress) body.program_progress = state.programProgress;
    }
    else if (path.includes('/pairs')) {
      // Every pair of the scope; with `pairsLimit`, in pages of that size.
      const scope = query.get('scope');
      const scoped = scopeGroups(scope, state.headline);
      const keys = scoped.map(([, key]) => key);
      // With `pairsConv`, a newer revision adds a comparison the summary lacks.
      const conv = state.pairsConv ? convRows : [];
      const pages = pairPages(
        buildPairs({
          rows: [...rows, ...conv].filter((row) => keys.includes(row.group)),
          benchmarks: state.pairsConv ? {...benchmarks, conv: convMeta} : benchmarks,
          groups: scoped,
          overview: scoped.length > 1,
        }),
        // `pairsRevisions` answers successive first pages at these revisions.
        {rid: 7, key: 'demo', scope, revision: (query.get('revision') ?? state.pairsRevisions?.shift()) ?? state.pairsRevision ?? state.revision, state: 'running'},
        state.pairsLimit,
      );
      body = pages.find((page) => page.offset === Number(query.get('offset') ?? 0));
      // With `pairsRenumber`, other plots with the same parameters and
      // measurements: each plot id plus 1000.
      if (state.pairsRenumber && body) body = {
        ...body,
        plots: Object.fromEntries(Object.entries(body.plots).map(([id, plot]) => [Number(id) + 1000, plot])),
        samples: {...body.samples, plot: body.samples.plot.map((id) => id + 1000)},
      };
      if (state.pairsTooLarge)
        return {ok: false, status: 413, json: async () => ({error: 'Full data too large; the summary keeps its sample'})};
    }
    else if (path.includes('/plots') && query.has('levels') && state.programOnly &&
      !query.has('level')) {
      body = {revision: state.revision, program_only: true};
    }
    else if (path.includes('/plots') && query.has('point')) {
      // The chart of a point's plot: its index on the benchmark's only page.
      if (state.locateMissing)
        return {ok: false, status: 404, json: async () => ({error: 'Unknown chart'})};
      const [id, x] = JSON.parse(query.get('point'));
      if (!Number.isSafeInteger(id) || !Number.isFinite(x))
        return {ok: false, status: 400, json: async () => ({error: 'Invalid point'})};
      const {plots} = plotPage(query.get('group'), 0, state.pageParams === 'same');
      const plot = plots.find((p) => p.id === id);
      if (!plot) return {ok: false, status: 404, json: async () => ({error: 'Unknown chart'})};
      const charts = [...new Set(plots.map((p) => p.chart))];
      body = {index: charts.indexOf(plot.chart), chart_key: plot.chart_key};
    }
    else if (path.includes('/plots') && query.has('locate')) {
      if (state.locateMissing)
        return {ok: false, status: 404, json: async () => ({error: 'Unknown chart'})};
      body = {index: 7};
    }
    else if (path.includes('/plots') && state.deepLink && query.get('offset') === '6') {
      body = plotPage(query.get('group'));
    }
    else if (path.includes('/plots')) {
      body = plotPage(query.get('group'), state.bump, state.pageParams === 'same');
      if (state.programOnly && query.has('levels')) body.program_only = true;
      // Promoted, the plots differ only in the promoted parameter: one chart.
      const promote = query.get('promote');
      if (promote) body = {...body, total: 1, plots: body.plots.map((plot) => {
        const {[promote]: _promoted, ...rest} = plot.non_scaling_params;
        return {...plot, chart: 100, chart_key: JSON.stringify([rest, null, promote])};
      })};
      // With `pageDropX`, the page lacks the points at that x.
      if (state.pageDropX !== undefined)
        body.plots = body.plots.map((p) => ({...p, rows: p.rows.filter((row) => row.x !== state.pageDropX)}));
      // With `plotRevisions`, a page comes in two chunks, each answered at
      // the next listed revision.
      if (state.plotRevisions) {
        body.revision = state.plotRevisions.shift() ?? body.revision;
        body = query.get('after')
          ? {...body, plots: body.plots.slice(1)}
          : {...body, plots: body.plots.slice(0, 1), next: '100:4'};
      }
    }
    else if (path.includes('/launches/')) {
      // One launch per page; `launchRevisions` answers successive pages at
      // these revisions.
      const [plot, x] = path.split('?')[0].split('/').slice(-2).map(Number);
      const row = plotPage(rows.find((r) => r.plot === plot).group).plots
        .find((p) => p.id === plot).rows.find((r) => r.x === x);
      const after = Number(query.get('after') ?? 0);
      body = {
        revision: state.launchRevisions?.shift() ?? state.revision,
        rows: launchesOf(row, state.statusOnlyX, state.failedSibling).slice(after, after + 1),
        next: after === 0 ? '1' : null,
      };
    }
    if (path.includes('/plots') && body?.plots && state.launchSums)
      body = {...body, plots: body.plots.map((plot) => ({
        ...plot, kernel: 'k', rows: plot.rows.map((row) => launchSum(launchesOf(row, state.statusOnlyX, state.failedSibling))),
      }))};
    if (path.includes('/plots') && body?.plots) body = {...body, plots: body.plots.map(withTotals)};
    const text = JSON.stringify(body);
    return {ok: true, status: 200, json: async () => JSON.parse(text)};
  }
  return calls;
}

function deferred() {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return {promise, resolve};
}

let visibility = 'visible';
Object.defineProperty(document, 'visibilityState', {
  configurable: true,
  get: () => visibility,
});
function setVisibility(value) {
  visibility = value;
  document.dispatchEvent(new Event('visibilitychange'));
}
// Step a second at a time so React commits between polls.
async function advance(seconds) {
  for (let i = 0; i < seconds; i++) await vi.advanceTimersByTimeAsync(1000);
}
afterEach(() => {
  vi.useRealTimers();
  visibility = 'visible';
  window.history.replaceState(null, '', window.location.pathname);
});

const mount = (element) => render(<MantineProvider>{element}</MantineProvider>);
// A status badge's tooltip text, through its aria-describedby.
const tip = (badge) => document.getElementById(badge.getAttribute('aria-describedby'))?.textContent ?? null;

test('projects link to their own run list', async () => {
  stubApi({revision: 1});
  mount(<RunList />);
  expect((await screen.findByRole('link', {name: 'MGPUSim'})).getAttribute('href'))
    .toBe('?project=mgpusim');
});

test('the project links each run by key and its breadcrumb links home', async () => {
  stubApi({revision: 1});
  mount(<RunList projectKey="mgpusim" />);
  const link = await screen.findByRole('link', {name: 'Hosted fixture'});
  expect(link.getAttribute('href')).toBe('?run=demo');
  expect(screen.getByRole('link', {name: 'Projects'}).getAttribute('href')).toBe('./');
});

test('a physical attempt links back to its project-local logical run', async () => {
  stubApi({revision: 1, logicalRun: 'study-4'});
  mount(<HostedReport runKey="demo" />);
  const link = await screen.findByRole('link', {name: 'Run overview'});
  expect(link.getAttribute('href')).toBe('?project=mgpusim&run=study-4');
});

test('a failed hosted run shows finished, with how it ended, and no failure badge', async () => {
  stubApi({revision: 1, state: 'failed'});
  mount(<HostedReport runKey="demo" />);
  await screen.findByText('Overview · Accuracy summary');
  const badge = document.querySelector('.report-header .run-status');
  expect(badge.textContent).toBe('finished');
  expect(tip(badge)).toBe('Workflow reported a failed job');
  expect(document.querySelectorAll('.report-header .run-status')).toHaveLength(1);
  // A failed run may be reopened: Refresh stays.
  expect(screen.getByRole('button', {name: 'Refresh'})).toBeTruthy();
});

describe('a refreshed manifest of the same revision', () => {
  const hour = 60 * 60_000;
  const badge = () => document.querySelector('.report-header .run-status');
  const live = () => document.querySelector('.live-progress') !== null;
  const pointProgress = {total: 24, completed: 12, running: 2, failed: 0, queued: 10};

  test('turns running into finished across the idle cutoff', async () => {
    // Last written just under 24 hours ago: quiet, so the viewer stops
    // polling and offers Refresh.
    const written = new Date(Date.now() - 24 * hour + 60_000).toISOString();
    const state = {revision: 1, updatedAt: written, status: 'running', computedAt: written, pointProgress};
    stubApi(state);
    mount(<HostedReport runKey="demo" />);
    await screen.findByText('Overview · Accuracy summary');
    expect(badge().textContent).toBe('running');
    await waitFor(() => expect(live()).toBe(true));
    // The cutoff passes: same revision and write, now finished.
    Object.assign(state, {status: 'finished', ended: 'stale'});
    fireEvent.click(screen.getByRole('button', {name: 'Refresh'}));
    await waitFor(() => expect(badge().textContent).toBe('finished'));
    expect(tip(badge())).toBe('No new data since ' + new Date(written).toLocaleString());
    expect(live()).toBe(false);
  });

  test('turns a stale run back into running after a heartbeat', async () => {
    const written = new Date(Date.now() - 25 * hour).toISOString();
    const state = {revision: 1, updatedAt: written, status: 'finished', ended: 'stale', computedAt: written, pointProgress};
    stubApi(state);
    mount(<HostedReport runKey="demo" />);
    await screen.findByText('Overview · Accuracy summary');
    expect(badge().textContent).toBe('finished');
    expect(live()).toBe(false);
    // A heartbeat: a new write time, no new revision.
    const beat = new Date().toISOString();
    Object.assign(state, {updatedAt: beat, status: 'running', ended: null});
    fireEvent.click(screen.getByRole('button', {name: 'Refresh'}));
    await waitFor(() => expect(badge().textContent).toBe('running'));
    expect(tip(badge())).toBe('Last data ' + new Date(beat).toLocaleString());
    await waitFor(() => expect(live()).toBe(true));
  });
});

test('a legacy manifest without a status, quiet for over a day, shows finished without live progress', async () => {
  // No `status` and the fixture's stale `report.live: true`: the status is
  // worked out once, and the badge and the progress card agree.
  const written = new Date(Date.now() - 25 * 60 * 60_000).toISOString();
  stubApi({revision: 1, updatedAt: written, computedAt: written,
    pointProgress: {total: 24, completed: 12, running: 2, failed: 0, queued: 10}});
  mount(<HostedReport runKey="demo" />);
  await screen.findByText('Overview · Accuracy summary');
  const badge = document.querySelector('.report-header .run-status');
  expect(badge.textContent).toBe('finished');
  expect(tip(badge)).toBe('No new data since ' + new Date(written).toLocaleString());
  expect(document.querySelector('.live-progress')).toBeNull();
});

test('a project card shows a stale running run as finished', async () => {
  stubApi({revision: 1, updatedAt: new Date(Date.now() - 25 * 60 * 60_000).toISOString(), runUpdatedAt: true});
  mount(<RunList projectKey="mgpusim" />);
  await screen.findByRole('link', {name: 'Hosted fixture'});
  const badge = document.querySelector('.run-card .run-status');
  expect(badge.textContent).toBe('finished');
  expect(tip(badge)).toMatch(/^No new data since /);
});

test('the header keeps the text home link and theme settings without a logo', async () => {
  mount(<SiteHeader />);
  const home = screen.getByRole('link', {name: 'Calibration Report'});
  expect(home.getAttribute('href')).toBe('./');
  expect(home.textContent).toBe('Calibration Report');
  expect(screen.queryByRole('img')).toBeNull();
  fireEvent.click(screen.getByRole('button', {name: 'Settings'}));
  expect(await screen.findByRole('menuitemradio', {name: 'Dark'})).toBeTruthy();
});

test('a hosted chart link selects the device and locates the server-side series page', async () => {
  const chart = plotPage('b').plots[1];
  const id = chartAnchor('b', 'gemm', chart.chart_key, 'ns');
  window.history.replaceState(null, '', '#' + id);
  const calls = stubApi({revision: 1, deepLink: true, computedAt: new Date().toISOString()});
  mount(<HostedReport runKey="demo" />);
  expect(await screen.findByText('Device B accuracy summary')).toBeTruthy();
  await waitFor(() => expect(document.getElementById(id)?.hasAttribute('data-current-permalink')).toBe(true));
  expect(calls.some((url) => url.includes('group=b') && url.includes('locate='))).toBe(true);
  expect(calls.some((url) => url.includes('group=b') && url.includes('offset=6') && url.includes('links=1'))).toBe(true);
  expect(screen.getByRole('link', {name: 'MGPUSim'}).getAttribute('href')).toBe('?project=mgpusim');
  expect(document.querySelector('[href="#' + summaryAnchor('b', 'scurve') + '"]')).toBeTruthy();
});

describe('Show in chart', () => {
  const details = () => screen.queryByRole('group', {name: 'Point details'});
  const link = () => details() && within(details()).queryByRole('link', {name: 'Show in chart'});
  const configuration = () =>
    [...details().querySelectorAll('.point-kernel, .point-configuration')].map((el) => el.textContent);
  const pinSummaryPoint = async () => {
    await waitFor(() => expect(document.querySelector('#summary canvas')).toBeTruthy());
    const scurve = document.querySelector('#summary canvas');
    scurve.focus();
    fireEvent.keyDown(scurve, {key: 'End'});
    return details();
  };
  const simulated = () =>
    details().querySelector('.point-measurement[data-role="simulator_output"]').textContent;
  // Plot ids: 10 + 2 × group index + launch.

  test('jumps from an Overview point to the same point of its benchmark chart', async () => {
    const calls = stubApi({revision: 1, pageParams: true, computedAt: new Date().toISOString()});
    mount(<HostedReport runKey="demo" />);
    await screen.findByText('12 paired measurements');
    await pinSummaryPoint();
    const shown = configuration();
    const anchor = link();
    expect(anchor.getAttribute('href')).toMatch(/^#report-/);
    fireEvent.click(anchor);
    await waitFor(() => expect(link()).toBeNull());
    await waitFor(() => expect(details()).toBeTruthy());
    expect(screen.getByRole('tab', {selected: true}).textContent).toMatch(/^Device [AB]$/);
    // The same point, in a benchmark chart: no link, and the focus is on it.
    expect(configuration()).toEqual(shown);
    expect(document.activeElement.id).toBe('pinned-point-description');
    expect(calls.some((url) => url.includes('point='))).toBe(true);
    // Arrow keys continue along the chart's points.
    const position = () => within(details()).getByText(/^\d+ \/ \d+$/).textContent;
    const before = position();
    fireEvent.keyDown(document.activeElement, {key: 'ArrowRight'});
    expect(position()).not.toBe(before);
    // Back returns to the summary chart the point came from.
    window.history.back();
    await waitFor(() => expect(screen.getByRole('tab', {selected: true}).textContent).toBe('Overview'));
    await waitFor(() =>
      expect(document.getElementById(summaryAnchor(null, 'scurve'))?.hasAttribute('data-current-permalink')).toBe(true));
  });

  test('round-trips the point through the hash and opens a group off in the Overview', async () => {
    window.history.replaceState(null, '', '#' + pointAnchor('a', 'gemm', 11, 4, 'ns', 'sim'));
    stubApi({revision: 1, headline: ['b'], computedAt: new Date().toISOString()});
    mount(<HostedReport runKey="demo" />);
    expect(await screen.findByText('Device A accuracy summary')).toBeTruthy();
    await waitFor(() => expect(details()).toBeTruthy());
    // `launch` here is an ordinary parameter.
    expect(configuration()).toEqual(['Configuration2d10cSize4Constructorb  proto  aLaunch1']);
    expect(details().querySelector('.point-measurement-selected').dataset.role).toBe('simulator_output');
    expect(link()).toBeNull();
  });

  test('falls back to the chart or the benchmark with a notice', async () => {
    window.history.replaceState(null, '', '#' + pointAnchor('a', 'gemm', 10, 999, 'ns', 'sim'));
    const state = {revision: 1, computedAt: new Date().toISOString()};
    stubApi(state);
    const {unmount} = mount(<HostedReport runKey="demo" />);
    expect(await screen.findByText('The linked point is no longer in this chart.')).toBeTruthy();
    expect(details()).toBeNull();
    unmount();

    window.history.replaceState(null, '', '#' + pointAnchor('a', 'gemm', 10, 1, 'ns', 'sim'));
    stubApi({...state, locateMissing: true});
    mount(<HostedReport runKey="demo" />);
    expect(await screen.findByText(/no longer in this report; showing its benchmark/)).toBeTruthy();
    await waitFor(() =>
      expect(document.getElementById(benchmarkAnchor('a', 'gemm'))?.hasAttribute('data-current-permalink')).toBe(true));
    expect(screen.getByRole('tab', {selected: true}).textContent).toBe('Device A');
    expect(details()).toBeNull();
  });

  // Pins group A's largest error from its summary: plot 11 at x 1.
  const pinGroupSummaryPoint = async () => {
    fireEvent.click(await screen.findByRole('tab', {name: 'Device A'}));
    await screen.findByText('Device A accuracy summary');
    await pinSummaryPoint();
    expect(document.body.classList.contains('point-details-open')).toBe(true);
  };

  test('a modified or cancelled click opens the link elsewhere and leaves this tab', async () => {
    stubApi({revision: 1, pageParams: true, computedAt: new Date().toISOString()});
    mount(<HostedReport runKey="demo" />);
    await pinGroupSummaryPoint();
    const replace = vi.spyOn(window.history, 'replaceState');
    // Stands in for the browser, which opens these in another tab or window.
    const stay = (event) => event.preventDefault();
    document.addEventListener('click', stay);
    try {
      for (const init of [{ctrlKey: true}, {metaKey: true}, {shiftKey: true}, {altKey: true}, {button: 1}]) {
        fireEvent.click(link(), init);
        expect(replace).not.toHaveBeenCalled();
        expect(link()).toBeTruthy();
      }
      document.removeEventListener('click', stay);
      // A click another handler cancelled.
      const cancel = (event) => event.preventDefault();
      document.addEventListener('click', cancel, true);
      fireEvent.click(link());
      document.removeEventListener('click', cancel, true);
      expect(replace).not.toHaveBeenCalled();
      expect(link()).toBeTruthy();
      expect(window.location.hash).toBe('');
    } finally {
      document.removeEventListener('click', stay);
      replace.mockRestore();
    }
  });

  test('a failed same-group jump closes the source pin and shows the summary', async () => {
    stubApi({revision: 1, pageParams: true, locateMissing: true, computedAt: new Date().toISOString()});
    const {unmount} = mount(<HostedReport runKey="demo" />);
    await pinGroupSummaryPoint();
    fireEvent.click(link());
    expect(await screen.findByText(/no longer in this report; showing its benchmark/)).toBeTruthy();
    expect(details()).toBeNull();
    expect(document.body.classList.contains('point-details-open')).toBe(false);
    unmount();

    window.history.replaceState(null, '', window.location.pathname);
    stubApi({revision: 1, pageParams: true, pageDropX: 1, computedAt: new Date().toISOString()});
    mount(<HostedReport runKey="demo" />);
    await pinGroupSummaryPoint();
    fireEvent.click(link());
    expect(await screen.findByText('The linked point is no longer in this chart.')).toBeTruthy();
    expect(details()).toBeNull();
    expect(document.body.classList.contains('point-details-open')).toBe(false);
  });

  test('a locator failure on a completed run falls back to the benchmark', async () => {
    window.history.replaceState(null, '', '#' + pointAnchor('a', 'gemm', 10, 1, 'ns', 'sim'));
    stubApi({revision: 1, state: 'completed', failures: [{match: 'point='}], computedAt: new Date().toISOString()});
    mount(<HostedReport runKey="demo" />);
    expect(await screen.findByText('Could not locate the linked point; showing its benchmark.')).toBeTruthy();
    await waitFor(() =>
      expect(document.getElementById(benchmarkAnchor('a', 'gemm'))?.hasAttribute('data-current-permalink')).toBe(true));
    expect(details()).toBeNull();
  });

  test('other report links leave an expanded chart open', async () => {
    stubApi({revision: 1, computedAt: new Date().toISOString()});
    render(<MantineProvider env="test"><HostedReport runKey="demo" /></MantineProvider>);
    fireEvent.click(await screen.findByRole('button', {name: /^Expand S-curve/}));
    expect(screen.getByRole('dialog')).toBeTruthy();
    window.history.pushState(null, '', '#' + summaryAnchor(null, 'cdf'));
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  test('falls back to the benchmark when the chart no longer draws the linked unit', async () => {
    // gemm declares ns and ms; the located chart draws only ns.
    window.history.replaceState(null, '', '#' + pointAnchor('a', 'gemm', 10, 1, 'ms', 'sim2'));
    const calls = stubApi({revision: 1, twoUnits: true, computedAt: new Date().toISOString()});
    mount(<HostedReport runKey="demo" />);
    expect(await screen.findByText(/no longer in this report; showing its benchmark/)).toBeTruthy();
    expect(calls.some((url) => url.includes('point='))).toBe(true);
    await waitFor(() =>
      expect(document.getElementById(benchmarkAnchor('a', 'gemm'))?.hasAttribute('data-current-permalink')).toBe(true));
    expect(document.querySelectorAll('.series canvas').length).toBeGreaterThan(0);
    expect(details()).toBeNull();
  });

  test('opens the plot the summary point names, not one with equal decoded parameters', async () => {
    // Both plots of a group decode to {10: 9007199254740992}.
    stubApi({revision: 1, pageParams: 'same', computedAt: new Date().toISOString()});
    mount(<HostedReport runKey="demo" />);
    fireEvent.click(await screen.findByRole('tab', {name: 'Device A'}));
    await screen.findByText('Device A accuracy summary');
    // The largest error is plot 11 at x 1 (plot 10 there draws 0.00011),
    // the smallest plot 10 at x 4 (plot 11 there draws 0.00042).
    for (const [key, value] of [['End', '0.00012ms'], ['Home', '0.00041ms']]) {
      const scurve = document.querySelector('#summary canvas');
      scurve.focus();
      fireEvent.keyDown(scurve, {key});
      expect(simulated()).toContain(value);
      fireEvent.click(link());
      await waitFor(() => expect(link()).toBeNull());
      await waitFor(() => expect(details()).toBeTruthy());
      expect(simulated()).toContain(value);
      window.history.back();
      await waitFor(() => expect(details()).toBeNull());
    }
  });

  test('links points pinned in an expanded summary chart', async () => {
    stubApi({revision: 1, pageParams: true, computedAt: new Date().toISOString()});
    render(<MantineProvider env="test"><HostedReport runKey="demo" /></MantineProvider>);
    fireEvent.click(await screen.findByRole('button', {name: /^Expand S-curve/}));
    const canvas = within(screen.getByRole('dialog')).getByRole('img');
    canvas.focus();
    fireEvent.keyDown(canvas, {key: 'End'});
    const shown = simulated();
    fireEvent.click(link());
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(link()).toBeNull());
    await waitFor(() => expect(details()).toBeTruthy());
    expect(simulated()).toBe(shown);
    expect(document.activeElement.id).toBe('pinned-point-description');
    window.history.back();
    await waitFor(() => expect(screen.getByRole('tab', {selected: true}).textContent).toBe('Overview'));
    await waitFor(() =>
      expect(document.getElementById(summaryAnchor(null, 'scurve'))?.hasAttribute('data-current-permalink')).toBe(true));
  });

  test('Back from a jump in the same group shows its summary again, and Forward returns', async () => {
    stubApi({revision: 1, pageParams: true, computedAt: new Date().toISOString()});
    mount(<HostedReport runKey="demo" />);
    fireEvent.click(await screen.findByRole('tab', {name: 'Device A'}));
    await screen.findByText('Device A accuracy summary');
    await pinSummaryPoint();
    const shown = simulated();
    fireEvent.click(link());
    await waitFor(() => expect(link()).toBeNull());
    await waitFor(() => expect(details()).toBeTruthy());
    expect(simulated()).toBe(shown);
    window.history.back();
    // The benchmark pin closes so that the desktop shows the summary.
    await waitFor(() => expect(details()).toBeNull());
    expect(document.body.classList.contains('point-details-open')).toBe(false);
    expect(screen.getByRole('tab', {selected: true}).textContent).toBe('Device A');
    await waitFor(() =>
      expect(document.getElementById(summaryAnchor('a', 'scurve'))?.hasAttribute('data-current-permalink')).toBe(true));
    window.history.forward();
    await waitFor(() => expect(details()).toBeTruthy());
    expect(link()).toBeNull();
    expect(simulated()).toBe(shown);
    expect(document.activeElement.id).toBe('pinned-point-description');
  });

  test('is offered only for summary points', async () => {
    stubApi({revision: 1, computedAt: new Date().toISOString()});
    mount(<HostedReport runKey="demo" />);
    await screen.findByText('12 paired measurements');
    fireEvent.click(screen.getByRole('tab', {name: 'Device A'}));
    await waitFor(() => expect(document.querySelectorAll('.series canvas')).toHaveLength(2));
    const canvas = document.querySelector('.series canvas');
    canvas.focus();
    fireEvent.keyDown(canvas, {key: 'End'});
    expect(details()).toBeTruthy();
    expect(link()).toBeNull();
  });
});

test('an unavailable hosted chart stops resolving across live revisions', async () => {
  vi.useFakeTimers({shouldAdvanceTime: true});
  const id = chartAnchor('b', 'gemm', JSON.stringify([['launch', 'missing']]), 'ns');
  window.history.replaceState(null, '', '#' + id);
  const state = {revision: 1, locateMissing: true, computedAt: new Date().toISOString()};
  const calls = stubApi(state);
  mount(<HostedReport runKey="demo" />);
  await screen.findByText('Device B accuracy summary');
  state.revision = 2;
  await advance(11);
  expect(calls.filter((url) => url === 'api/v1/runs/demo').length).toBeGreaterThan(1);
  expect(calls.filter((url) => url.includes('locate='))).toHaveLength(1);
});

test('a hosted run shows the server summary and server-paged series', async () => {
  const calls = stubApi({revision: 1, computedAt: new Date().toISOString()});
  mount(<HostedReport runKey="demo" />);
  expect(await screen.findByText('Overview · Accuracy summary')).toBeTruthy();
  expect(screen.getByText('12 paired measurements')).toBeTruthy();
  expect(screen.getByText('Device A · Simulated vs. Measured')).toBeTruthy();
  fireEvent.click(screen.getByRole('tab', {name: 'Device A'}));
  expect(await screen.findByText('Device A accuracy summary')).toBeTruthy();
  // The weighted chart, decoded from the server summary.
  const weighted = screen.getByText('Benchmark error (weighted)', {selector: 'figcaption'}).closest('figure');
  const [column] = within(weighted).getAllByRole('link', {name: /^gemm: .+% over \d+ series$/});
  expect(within(weighted).getAllByRole('link')).toHaveLength(2);
  expect(column.getAttribute('href')).toBe('#' + benchmarkAnchor('a', 'gemm'));
  fireEvent.mouseEnter(column);
  expect(within(weighted).getByRole('status').textContent).toMatch(/^gemmConfigurations\d+Series\d+(Error|Mean \(weighted\))/);
  // The average and maximum error are in the S-curve card only.
  const summaryCard = (name) => screen.getByText(name, {selector: 'figcaption'}).closest('figure');
  expect(within(summaryCard('S-curve')).getByText('Average error')).toBeTruthy();
  for (const name of ['Absolute error distribution (CDF)', 'Measured vs. simulated', 'Rank: measured vs. simulated'])
    expect(within(summaryCard(name)).queryByText(/^(Average|Max) error$/)).toBeNull();
  // Linear correlation under the scatter, the ranking statistics under the
  // rank card.
  const statNames = (name) =>
    Array.from(summaryCard(name).querySelectorAll('.stats dt'), (dt) => dt.textContent);
  expect(statNames('Measured vs. simulated')).toEqual(['Pearson r (log)', 'Pearson r (raw)']);
  expect(statNames('Rank: measured vs. simulated')).toEqual([
    'Kendall’s τ-b', 'Pairwise ordering accuracy', 'Spearman’s ρ',
  ]);
  const card = await screen.findByRole('article');
  expect(within(card).getByText('Benchmark-wide error')).toBeTruthy();
  expect(card.querySelectorAll('.series')).toHaveLength(2);
  // Parameters follow declaration order, not the API's key order.
  for (const heading of card.querySelectorAll('.series h3'))
    expect(heading.textContent).toMatch(/^launch=\d · {3}proto {2}=a · constructor=b · 10=c · 2=d$/);
  expect(calls).toContain(`api/v1/runs/demo/summary?rid=7&scope=group%3A3&format=${SUMMARY_FORMAT}&level=program`);
  expect(calls.some((c) => c.includes('/plots?rid=7&group=a&benchmark=gemm&offset=0&limit=6&format=4'))).toBe(true);
});

test.each([true, false])('a hosted link respects the launch limit (program %s)', async (program) => {
  const chart = plotPage('b').plots[1];
  const hash = chartAnchor('b', 'gemm', chart.chart_key, 'ns', program);
  window.history.replaceState(null, '', '#' + hash);
  const calls = stubApi({revision: 1, deepLink: true, computedAt: new Date().toISOString(), programOnly: true});
  mount(<HostedReport runKey="demo" />);
  const selector = await screen.findByRole('group', {name: 'gemm curve level'});
  expect(within(selector).getByRole('button', {name: 'Kernel'}).disabled).toBe(true);
  expect(within(selector).getByRole('button', {name: 'Program'}).getAttribute('aria-pressed')).toBe('true');
  expect(calls.some((url) => url.includes('/plots?') && url.includes('level=program'))).toBe(true);
});

test('a hosted chart stays in Program when the summary switches to Kernel', async () => {
  const calls = stubApi({revision: 1, computedAt: new Date().toISOString(), promote: 'launch'});
  mount(<HostedReport runKey="demo" />);
  fireEvent.click(await screen.findByRole('tab', {name: 'Device A'}));
  const summary = () => within(screen.getByRole('group', {name: 'Summary level'}));
  const chart = () => within(screen.getByRole('group', {name: 'gemm curve level'}));
  await screen.findByText('Benchmark-wide error');
  expect(summary().getByRole('button', {name: 'Program'}).getAttribute('aria-pressed')).toBe('true');
  expect(chart().getByRole('button', {name: 'Kernel'}).getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(chart().getByRole('button', {name: 'Program'}));
  await screen.findByText('Benchmark-wide error');
  const pages = calls.filter((path) => path.includes('/plots?'));
  expect(pages.at(-1)).toContain('&level=program');
  expect(screen.getByRole('combobox', {name: 'X axis of gemm'}).value).toBe('launch');
  fireEvent.click(summary().getByRole('button', {name: 'Kernel'}));
  await screen.findByText('Benchmark-wide error');
  expect(chart().getByRole('button', {name: 'Program'}).getAttribute('aria-pressed')).toBe('true');
  expect(calls.filter((path) => path.includes('/plots?'))).toEqual(pages);
  expect(calls.filter((path) => path.includes('/summary?')).at(-1)).not.toContain('level=program');
});

test.each([true, false])('a chart link overrides the level default (program %s)', async (program) => {
  const chart = plotPage('a').plots[0];
  const {launch: _launch, ...rest} = chart.non_scaling_params;
  // Link to raw Program data or to a promoted Kernel chart, both contrary to the defaults.
  const key = program ? chart.chart_key : JSON.stringify([rest, null, 'launch']);
  const id = chartAnchor('a', 'gemm', key, 'ns', program);
  window.history.replaceState(null, '', '#' + id);
  stubApi({revision: 1, computedAt: new Date().toISOString(), promote: 'launch', displayLevel: 'program'});
  mount(<HostedReport runKey="demo" />);
  await waitFor(() => expect(document.getElementById(id)?.hasAttribute('data-current-permalink')).toBe(true));
  expect(screen.getByRole('combobox', {name: 'X axis of gemm'}).value).toBe(program ? '' : 'launch');
});

test('a hosted chart requests slopes only at the declared level until a manual choice', async () => {
  const calls = stubApi({revision: 1, computedAt: new Date().toISOString(), promote: 'launch',
    displayLevel: 'kernel', promoteBreaks: [0]});
  mount(<HostedReport runKey="demo" />);
  fireEvent.click(await screen.findByRole('tab', {name: 'Device A'}));
  const page = () => calls.filter((url) => url.includes('/plots?')).at(-1);
  const axis = () => screen.findByRole('combobox', {name: 'X axis of gemm'});
  const level = (name) => within(screen.getByRole('group', {name: 'gemm curve level'})).getByRole('button', {name});
  expect((await axis()).value).toBe('launch');
  expect(page()).toContain('&promote=launch');
  const split = await screen.findByRole('button', {name: 'Split X'});
  const count = calls.length;
  expect(split.getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(split);
  expect(within(split.closest('.scale-group')).getByRole('button', {name: 'X log'}).disabled).toBe(true);
  expect(calls.length).toBe(count);
  fireEvent.click(level('Program'));
  expect((await axis()).value).toBe('');
  expect(screen.queryByRole('button', {name: 'Split X'})).toBeNull();
  expect(page()).toContain('&level=program');
  expect(page()).not.toContain('&promote=');
  fireEvent.change(await axis(), {target: {value: 'launch'}});
  await waitFor(() => expect(page()).toContain('&promote=launch'));
  expect(page()).toContain('&level=program');
});

test('a hosted chart locked to Program uses its Program division default', async () => {
  stubApi({revision: 1, computedAt: new Date().toISOString(), programOnly: true,
    divideByX: true, displayLevel: 'program'});
  mount(<HostedReport runKey="demo" />);
  fireEvent.click(await screen.findByRole('tab', {name: 'Device A'}));
  const selector = await screen.findByRole('group', {name: 'gemm curve level'});
  expect(within(selector).getByRole('button', {name: 'Kernel'}).disabled).toBe(true);
  expect(screen.getByRole('button', {name: 'Y ÷ X for gemm'}).getAttribute('aria-pressed')).toBe('true');
});

test('a hosted display default can be turned off without fetching or changing the observations', async () => {
  const calls = stubApi({revision: 1, computedAt: new Date().toISOString(), divideByX: true});
  mount(<HostedReport runKey="demo" />);
  await screen.findByText('Overview · Accuracy summary');
  fireEvent.click(screen.getByRole('tab', {name: 'Device A'}));
  await screen.findByText('Benchmark-wide error');
  const button = screen.getByRole('button', {name: 'Y ÷ X for gemm'});
  const chart = () => screen.getByRole('article').querySelector('.series canvas');
  await waitFor(() => expect(chart()?.getAttribute('aria-label')).toContain('Y ÷ X'));
  const pages = calls.filter((p) => p.includes('/plots?'));
  fireEvent.click(button);
  expect(button.getAttribute('aria-pressed')).toBe('false');
  expect(chart().getAttribute('aria-label')).not.toContain('Y ÷ X');
  expect(calls.filter((p) => p.includes('/plots?'))).toEqual(pages);
});

test('a hosted benchmark pages its declared promotion until the selector changes it', async () => {
  const calls = stubApi({revision: 1, computedAt: new Date().toISOString(), promote: 'launch'});
  mount(<HostedReport runKey="demo" />);
  expect(await screen.findByText('Overview · Accuracy summary')).toBeTruthy();
  fireEvent.click(screen.getByRole('tab', {name: 'Device A'}));
  await screen.findByText('Benchmark-wide error');
  const pages = () => calls.filter((c) => c.includes('/plots?') && c.includes('group=a'));
  expect(pages().at(-1)).toContain('&promote=launch');
  const select = screen.getByRole('combobox', {name: 'X axis of gemm'});
  expect(select.value).toBe('launch');
  // Both plots differ only in `launch`: one chart of slopes over it.
  await waitFor(() => expect(screen.getByRole('article').querySelectorAll('.series')).toHaveLength(1));
  fireEvent.change(select, {target: {value: ''}});
  await waitFor(() => expect(pages().at(-1)).not.toContain('promote='));
  await waitFor(() => expect(screen.getByRole('article').querySelectorAll('.series')).toHaveLength(2));
});

test('a plot page whose chunks span revisions is read again', async () => {
  const state = {
    revision: 1,
    computedAt: new Date().toISOString(),
    plotRevisions: [1, 2, 2, 2],
  };
  const calls = stubApi(state);
  mount(<HostedReport runKey="demo" />);
  expect(await screen.findByText('Overview · Accuracy summary')).toBeTruthy();
  fireEvent.click(screen.getByRole('tab', {name: 'Device A'}));
  await screen.findByText('Benchmark-wide error');
  const pages = calls.filter((c) => c.includes('/plots?') && c.includes('group=a'));
  expect(pages).toHaveLength(4);
  expect(pages[1]).toContain('&after=100%3A4');
  expect(pages[2]).not.toContain('after=');
  // Both chunks of the second reading, at one revision, give both charts.
  const card = screen.getByRole('article');
  expect(card.querySelectorAll('.series')).toHaveLength(2);
});

test('a live summary is re-requested only after new data and the interval', async () => {
  vi.useFakeTimers({shouldAdvanceTime: true});
  const state = {revision: 1, computedAt: new Date().toISOString()};
  const calls = stubApi(state);
  mount(<HostedReport runKey="demo" />);
  await screen.findByText('Overview · Accuracy summary');
  const summaries = () => calls.filter((c) => c.includes('/summary')).length;
  expect(summaries()).toBe(1);
  state.revision = 2;
  await advance(50);
  expect(calls.filter((c) => c === 'api/v1/runs/demo').length).toBeGreaterThan(1);
  expect(summaries()).toBe(1);
  expect(screen.getByText(/Summary as of/)).toBeTruthy();
  await advance(30);
  expect(summaries()).toBe(2);
  expect(screen.queryByText(/Summary as of/)).toBeNull();
  vi.useRealTimers();
});

test('a failed manifest poll is shown and polling continues', async () => {
  vi.useFakeTimers({shouldAdvanceTime: true});
  const state = {revision: 1, computedAt: new Date().toISOString(), failures: []};
  stubApi(state);
  mount(<HostedReport runKey="demo" />);
  await screen.findByText('Overview · Accuracy summary');
  state.failures.push({match: 'api/v1/runs/demo', reject: true});
  await vi.advanceTimersByTimeAsync(10_000);
  expect(await screen.findByText('Update failed: Network down')).toBeTruthy();
  expect(screen.getByRole('button', {name: 'Retry'})).toBeTruthy();
  state.revision = 2;
  state.title = 'Run 18';
  await vi.advanceTimersByTimeAsync(10_000);
  await waitFor(() => expect(screen.queryByText(/Update failed/)).toBeNull());
  expect(screen.getByRole('heading', {name: 'Run 18'})).toBeTruthy();
  vi.useRealTimers();
});

test('failed summary and plot requests of a completed run can be retried', async () => {
  const state = {
    revision: 3,
    state: 'completed',
    computedAt: new Date().toISOString(),
    failures: [{match: '/summary'}],
  };
  const calls = stubApi(state);
  mount(<HostedReport runKey="demo" />);
  const summaryError = await screen.findByRole('alert');
  expect(summaryError.textContent).toContain('Could not load the summary: Server busy');
  fireEvent.click(within(summaryError).getByRole('button', {name: 'Retry'}));
  expect(await screen.findByText('Overview · Accuracy summary')).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();

  state.failures.push({match: '/plots'});
  fireEvent.click(screen.getByRole('tab', {name: 'Device B'}));
  const plotError = await screen.findByText(/Could not load gemm: Server busy/);
  fireEvent.click(within(plotError).getByRole('button', {name: 'Retry'}));
  await waitFor(() =>
    expect(screen.getByRole('article').querySelectorAll('.series')).toHaveLength(2),
  );
  expect(calls.filter((c) => c.includes('/plots')).length).toBe(2);
});

test('a summary whose sample is empty shows exact statistics and no charts', async () => {
  stubApi({revision: 1, computedAt: new Date().toISOString(), limits: {scurve: 0, cdf: 0, scatter: 0}});
  mount(<HostedReport runKey="demo" />);
  expect(await screen.findByText('12 paired measurements')).toBeTruthy();
  // S-curve, CDF, scatter and rank card.
  expect(screen.getAllByText('No sample available')).toHaveLength(4);
});

test('the summary shows a loading state and non-JSON errors as HTTP status', async () => {
  const gate = deferred();
  const state = {
    revision: 1,
    computedAt: new Date().toISOString(),
    holds: [{match: 'api/v1/runs/demo/summary', promise: gate.promise}],
    failures: [],
  };
  stubApi(state);
  mount(<HostedReport runKey="demo" />);
  expect(await screen.findByText('Loading summary')).toBeTruthy();
  state.failures.push({match: '/summary', html: true});
  fireEvent.click(screen.getByRole('tab', {name: 'Device A'}));
  expect((await screen.findByRole('alert')).textContent).toContain(
    'Could not load the summary: HTTP 502',
  );
  expect(screen.queryByText('Loading summary')).toBeNull();
  gate.resolve();
});

test('a failed plot refresh keeps the older page, marked stale, until Retry', async () => {
  vi.useFakeTimers({shouldAdvanceTime: true});
  const state = {revision: 1, computedAt: new Date().toISOString(), failures: []};
  stubApi(state);
  mount(<HostedReport runKey="demo" />);
  await screen.findByText('Overview · Accuracy summary');
  fireEvent.click(screen.getByRole('tab', {name: 'Device A'}));
  await waitFor(() => expect(document.querySelectorAll('.series')).toHaveLength(2));
  const statsText = () =>
    [...document.querySelectorAll('.series .stats')].map((el) => el.textContent).join('|');
  const live = statsText();
  Object.assign(state, {revision: 2, state: 'completed', bump: 50});
  state.failures.push({match: '/plots'});
  await advance(10);
  const alert = await screen.findByText(/Could not refresh gemm: Server busy/);
  expect(document.querySelector('.hosted-benchmark').dataset.stale).toBe('true');
  expect(statsText()).toBe(live);
  fireEvent.click(within(alert).getByRole('button', {name: 'Retry'}));
  await waitFor(() => expect(statsText()).not.toBe(live));
  expect(document.querySelector('.hosted-benchmark').dataset.stale).toBeUndefined();
  expect(screen.queryByText(/Could not refresh/)).toBeNull();
});

test('hiding and resuming during a pending poll keeps one chain and never rolls back', async () => {
  vi.useFakeTimers({shouldAdvanceTime: true});
  const state = {revision: 1, computedAt: new Date().toISOString(), holds: []};
  const calls = stubApi(state);
  mount(<HostedReport runKey="demo" />);
  await screen.findByText('Overview · Accuracy summary');
  const polls = () => calls.filter((c) => c === 'api/v1/runs/demo').length;
  const gate = deferred();
  state.holds.push({match: 'api/v1/runs/demo', promise: gate.promise, answer: {revision: 3, title: 'Run 20'}});
  await advance(10);
  expect(polls()).toBe(2);
  setVisibility('hidden');
  setVisibility('visible');
  await advance(1);
  expect(polls()).toBe(2); // the pending request is the only one
  gate.resolve();
  await waitFor(() => expect(screen.getByRole('heading', {name: 'Run 20'})).toBeTruthy());
  // An older revision arriving later is ignored.
  Object.assign(state, {revision: 2, title: 'Run 16'});
  await advance(10);
  expect(polls()).toBe(3);
  await advance(10);
  expect(polls()).toBe(4);
  expect(screen.getByRole('heading', {name: 'Run 20'})).toBeTruthy();
  expect(screen.queryByText('Run 16')).toBeNull();
});

test('a summary behind the manifest is re-requested at most once per poll', async () => {
  vi.useFakeTimers({shouldAdvanceTime: true});
  // The client clock is ahead: the throttled summary always looks due.
  const state = {
    revision: 2,
    summaryRevision: 1,
    computedAt: new Date(Date.now() - 10 * 60_000).toISOString(),
  };
  const calls = stubApi(state);
  mount(<HostedReport runKey="demo" />);
  await screen.findByText('Overview · Accuracy summary');
  const summaries = () => calls.filter((c) => c.includes('/summary')).length;
  await advance(1);
  expect(summaries()).toBe(1);
  await advance(35);
  expect(calls.filter((c) => c === 'api/v1/runs/demo')).toHaveLength(4);
  expect(summaries()).toBe(4);
});

test('completion supersedes a pending live summary with the final one', async () => {
  vi.useFakeTimers({shouldAdvanceTime: true});
  const state = {
    revision: 1,
    summaryRevision: 1,
    computedAt: new Date(Date.now() - 10 * 60_000).toISOString(),
    holds: [],
  };
  const calls = stubApi(state);
  mount(<HostedReport runKey="demo" />);
  await screen.findByText('Overview · Accuracy summary');
  const gate = deferred();
  state.holds.push({match: 'api/v1/runs/demo/summary', promise: gate.promise});
  Object.assign(state, {revision: 2, summaryRevision: undefined});
  await advance(11); // the live summary request is held
  expect(calls.filter((c) => c.includes('/summary'))).toHaveLength(2);
  Object.assign(state, {revision: 3, state: 'completed'});
  await advance(10);
  await waitFor(() => expect(calls.filter((c) => c.includes('/summary'))).toHaveLength(3));
  gate.resolve(); // the superseded live response arrives last
  await advance(1);
  expect(screen.queryByText(/Summary as of/)).toBeNull();
  await advance(20);
  expect(calls.filter((c) => c.includes('/summary'))).toHaveLength(3);
  expect(calls.filter((c) => c === 'api/v1/runs/demo')).toHaveLength(3);
});

test('an unchanged manifest still triggers the summary at the first eligible poll', async () => {
  vi.useFakeTimers({shouldAdvanceTime: true});
  const state = {revision: 1, computedAt: new Date().toISOString()};
  const calls = stubApi(state);
  mount(<HostedReport runKey="demo" />);
  await screen.findByText('Overview · Accuracy summary');
  const summaries = () => calls.filter((c) => c.includes('/summary')).length;
  state.revision = 2; // a write, with updated_at kept fixed
  await advance(50);
  expect(summaries()).toBe(1);
  expect(screen.getByText(/Summary as of/)).toBeTruthy();
  await advance(15);
  expect(summaries()).toBe(2);
  await advance(30);
  expect(summaries()).toBe(2);
  expect(screen.queryByText(/Summary as of/)).toBeNull();
});

test('a run that goes quiet stops polling and offers Refresh', async () => {
  vi.useFakeTimers({shouldAdvanceTime: true});
  const state = {
    revision: 1,
    computedAt: new Date().toISOString(),
    updatedAt: new Date(Date.now() - 30 * 60_000 + 15_000).toISOString(),
  };
  const calls = stubApi(state);
  mount(<HostedReport runKey="demo" />);
  await screen.findByText('Overview · Accuracy summary');
  const polls = () => calls.filter((c) => c === 'api/v1/runs/demo').length;
  expect(screen.queryByRole('button', {name: 'Refresh'})).toBeNull();
  await advance(25);
  const refresh = await screen.findByRole('button', {name: 'Refresh'});
  expect(screen.getByText('No updates for 30 minutes')).toBeTruthy();
  const stopped = polls();
  await advance(30);
  expect(polls()).toBe(stopped);
  state.updatedAt = new Date().toISOString(); // the run wrote again
  fireEvent.click(refresh);
  await waitFor(() => expect(screen.queryByRole('button', {name: 'Refresh'})).toBeNull());
  await advance(11);
  expect(polls()).toBe(stopped + 2);
});

test('point details skip series a point lacks, even with inherited names', () => {
  const meta = JSON.parse(
    '{"b":{"scaling_param":"x","params":{"x":{"unit":""}},"values":{' +
      '"hw":{"name":"Measured","unit":"ns","role":"hardware_measurement"},' +
      '"constructor":{"name":"Builder","unit":"ns"},' +
      '"sim":{"name":"Simulated","unit":"ns","role":"simulator_output"}}}}',
  );
  const point = {
    group: 'a', benchmark: 'b', x: 1, non_scaling_params: {},
    values: {hw: 5, sim: null},
    statuses: {sim: {state: 'timeout', reason: 'took too long'}},
  };
  render(
    <MantineProvider>
      <PointDescription description={{point}} benchmarks={meta} groups={report.groups} />
    </MantineProvider>,
  );
  expect(document.querySelectorAll('.point-measurement')).toHaveLength(2);
  expect(screen.queryByText('Builder')).toBeNull();
  expect(screen.getByText('took too long')).toBeTruthy();
});

test('a summary ahead of the manifest waits for it before showing new benchmarks', async () => {
  vi.useFakeTimers({shouldAdvanceTime: true});
  const state = {revision: 1, computedAt: new Date(Date.now() - 10 * 60_000).toISOString()};
  const calls = stubApi(state);
  mount(<HostedReport runKey="demo" />);
  await screen.findByText('12 paired measurements');
  const select = (key) => {
    const [scurve] = screen.getAllByRole('img');
    scurve.focus();
    fireEvent.keyDown(scurve, {key});
  };
  // The manifest shows revision 2; the summary is computed at revision 3,
  // after a write that declared fft.
  Object.assign(state, {revision: 2, summaryRevision: 3, summaryFft: true});
  await advance(11);
  await waitFor(() => expect(calls.filter((c) => c.includes('/summary'))).toHaveLength(2));
  expect(screen.getByText('12 paired measurements')).toBeTruthy();
  select('End');
  expect(screen.getByRole('group', {name: 'Point details'})).toBeTruthy();
  Object.assign(state, {revision: 3, summaryRevision: undefined, manifestFft: true});
  await advance(10);
  expect(await screen.findByText('14 paired measurements')).toBeTruthy();
  select('End');
  expect(screen.getByRole('group', {name: 'Point details'}).textContent).toMatch(/^fftDevice A/);
});

test('a failed run offers Refresh and resumes polling when it runs again', async () => {
  vi.useFakeTimers({shouldAdvanceTime: true});
  const state = {revision: 1, state: 'failed', computedAt: new Date().toISOString()};
  const calls = stubApi(state);
  mount(<HostedReport runKey="demo" />);
  const refresh = await screen.findByRole('button', {name: 'Refresh'});
  const polls = () => calls.filter((c) => c === 'api/v1/runs/demo').length;
  await advance(15);
  expect(polls()).toBe(1);
  Object.assign(state, {state: undefined, revision: 2, updatedAt: new Date().toISOString()});
  fireEvent.click(refresh);
  await waitFor(() => expect(screen.queryByRole('button', {name: 'Refresh'})).toBeNull());
  await advance(11);
  expect(polls()).toBe(3);
});

test('a plot load in flight finishes before the next revision is fetched', async () => {
  vi.useFakeTimers({shouldAdvanceTime: true});
  const state = {revision: 1, computedAt: new Date().toISOString(), holds: []};
  const calls = stubApi(state);
  mount(<HostedReport runKey="demo" />);
  await screen.findByText('Overview · Accuracy summary');
  const gate = deferred();
  state.holds.push({match: 'api/v1/runs/demo/plots', promise: gate.promise});
  fireEvent.click(screen.getByRole('tab', {name: 'Device A'}));
  const plots = () => calls.filter((c) => c.includes('/plots')).length;
  await waitFor(() => expect(plots()).toBe(1));
  Object.assign(state, {revision: 2, bump: 50});
  await advance(11); // the poll sees revision 2 while the load is pending
  expect(plots()).toBe(1);
  gate.resolve();
  await waitFor(() => expect(plots()).toBe(2));
  await waitFor(() => expect(document.querySelectorAll('.series')).toHaveLength(2));
  await advance(11);
  expect(plots()).toBe(2);
});

test('refreshed rows clear a pinned point; a failed refresh keeps it', async () => {
  vi.useFakeTimers({shouldAdvanceTime: true});
  const state = {revision: 1, computedAt: new Date().toISOString(), failures: []};
  stubApi(state);
  mount(<HostedReport runKey="demo" />);
  await screen.findByText('Overview · Accuracy summary');
  fireEvent.click(screen.getByRole('tab', {name: 'Device A'}));
  await waitFor(() => expect(document.querySelectorAll('.series')).toHaveLength(2));
  const canvas = document.querySelector('.series canvas');
  canvas.focus();
  fireEvent.keyDown(canvas, {key: 'Home'});
  const details = () => screen.queryByRole('group', {name: 'Point details'});
  expect(details()).toBeTruthy();
  Object.assign(state, {revision: 2, bump: 50});
  state.failures.push({match: '/plots'});
  await advance(11);
  const alert = await screen.findByText(/Could not refresh gemm/);
  expect(details()).toBeTruthy(); // the old page, and its selection, stay
  fireEvent.click(within(alert).getByRole('button', {name: 'Retry'}));
  await waitFor(() => expect(screen.queryByText(/Could not refresh/)).toBeNull());
  expect(details()).toBeNull();
});

describe('the progress card', () => {
  const pointProgress = {total: 30, completed: 20, running: 3, failed: 2, queued: 5};
  const live = (extra) => ({revision: 1, computedAt: new Date().toISOString(), pointProgress, ...extra});
  const held = (promise) => [{match: 'api/v1/runs/demo/summary', promise}];
  const card = () => screen.getByRole('region', {name: 'Run progress'});
  const skeletons = () => card().querySelectorAll('.mantine-Skeleton-root');
  const loading = () => screen.queryByText('Loading run progress');
  const retry = () => within(card()).queryByRole('button', {name: 'Retry run progress'});

  test('the summary level switches progress between configurations and launches', async () => {
    stubApi(live({programProgress: {total: 10, completed: 6, running: 1, failed: 1, queued: 2}}));
    mount(<HostedReport runKey="demo" />);
    await screen.findByText('10 configurations');
    const level = within(await screen.findByRole('group', {name: 'Summary level'}));
    const completed = () => within(card()).getByText('Completed').closest('li').querySelector('strong').textContent;
    expect(completed()).toBe('6');
    fireEvent.click(level.getByRole('button', {name: 'Kernel'}));
    expect(within(card()).getByText('30 points')).toBeTruthy();
    expect(completed()).toBe('20');
    fireEvent.click(level.getByRole('button', {name: 'Program'}));
    expect(within(card()).getByText('10 configurations')).toBeTruthy();
  });

  test('is a placeholder until the summary gives the point progress', async () => {
    const gate = deferred();
    stubApi(live({holds: held(gate.promise)}));
    mount(<HostedReport runKey="demo" />);
    expect((await screen.findByText('Loading run progress')).getAttribute('role')).toBe('status');
    expect(card().getAttribute('aria-busy')).toBe('true');
    expect(loading().closest('[aria-busy]')).toBeNull();
    expect(skeletons()).toHaveLength(6);
    for (const skeleton of skeletons()) expect(skeleton.closest('[aria-hidden="true"]')).toBeTruthy();
    // No count is shown, only the known start time.
    const text = card().textContent;
    expect(text).toBe('Run progressCompletedRunningFailedNot startedStarted ' +
      new Date('2026-11-24T15:00:00Z').toLocaleString());
    gate.resolve();
    expect(await screen.findByText('30 points')).toBeTruthy();
    expect(loading()).toBeNull();
    expect(card().hasAttribute('aria-busy')).toBe(false);
    expect(skeletons()).toHaveLength(0);
    const count = (label) =>
      within(card()).getByText(label).closest('li').querySelector('strong').textContent;
    expect([count('Completed'), count('Running'), count('Failed'), count('Not started')]).toEqual(
      ['20', '3', '2', '5'],
    );
  });

  test('of a finished run is a placeholder of the same items', async () => {
    const gate = deferred();
    stubApi(live({state: 'completed', finished: true, holds: held(gate.promise)}));
    mount(<HostedReport runKey="demo" />);
    await screen.findByText('Loading run progress');
    const labels = () => [...card().querySelectorAll('.progress-item > span')].map((el) => el.textContent);
    const pending = labels();
    expect(skeletons()).toHaveLength(4);
    expect(card().textContent).not.toMatch(/\b12\b|24 /);
    gate.resolve();
    expect(await screen.findByText('20 / 30 points')).toBeTruthy();
    expect(labels()).toEqual(pending);
    expect(skeletons()).toHaveLength(0);
  });

  test('says when the summary failed, until a retry succeeds', async () => {
    stubApi(live({failures: [{match: '/summary'}]}));
    mount(<HostedReport runKey="demo" />);
    expect(await screen.findByText('Run progress unavailable')).toBeTruthy();
    expect(loading()).toBeNull();
    expect(skeletons()).toHaveLength(0);
    fireEvent.click(retry());
    expect(await screen.findByText('30 points')).toBeTruthy();
    expect(screen.queryByText('Run progress unavailable')).toBeNull();
  });

  test('does not load without a scope or without point progress', async () => {
    const gate = deferred();
    stubApi(live({noGroups: true, holds: held(gate.promise)}));
    const {unmount} = mount(<HostedReport runKey="demo" />);
    expect(await screen.findByText('Run progress unavailable')).toBeTruthy();
    expect([loading(), retry()]).toEqual([null, null]);
    unmount();

    stubApi(live({pointProgress: undefined}));
    mount(<HostedReport runKey="demo" />);
    await screen.findByText('Overview · Accuracy summary');
    expect(screen.getByText('Run progress unavailable')).toBeTruthy();
    expect([loading(), retry()]).toEqual([null, null]);
  });

  test('keeps the newest counts while another scope loads or fails', async () => {
    const gate = deferred();
    const state = live({failures: []});
    stubApi(state);
    mount(<HostedReport runKey="demo" />);
    await screen.findByText('30 points');
    state.holds = held(gate.promise);
    fireEvent.click(screen.getByRole('tab', {name: 'Device A'}));
    expect(screen.getByText('Loading summary')).toBeTruthy();
    expect(screen.getByText('30 points')).toBeTruthy();
    expect(loading()).toBeNull();
    state.failures.push({match: '/summary'});
    fireEvent.click(screen.getByRole('tab', {name: 'Device B'}));
    expect((await screen.findByRole('alert')).textContent).toContain('Server busy');
    expect(screen.getByText('30 points')).toBeTruthy();
  });

  test('does not wait for the manifest to reach the summary', async () => {
    // A quiet run no longer polls, so its manifest may stay behind.
    stubApi(live({summaryRevision: 2, updatedAt: new Date(Date.now() - 3600_000).toISOString()}));
    mount(<HostedReport runKey="demo" />);
    expect(await screen.findByText('30 points')).toBeTruthy();
    expect(screen.getByText('Loading summary')).toBeTruthy();
  });
});

test('Download CSV pages every plot and saves one file named after the run', async () => {
  const calls = stubApi({revision: 1, computedAt: new Date().toISOString()});
  const saved = [];
  // jsdom has no object URLs.
  URL.createObjectURL = (blob) => {
    saved.push(blob);
    return 'blob:csv';
  };
  URL.revokeObjectURL = () => {};
  const clicks = [];
  const click = vi
    .spyOn(HTMLAnchorElement.prototype, 'click')
    .mockImplementation(function () {
      clicks.push(this.download);
    });
  mount(<HostedReport runKey="demo" />);
  fireEvent.click(await screen.findByRole('button', {name: 'Download CSV'}));
  await waitFor(() => expect(clicks).toEqual(['demo.csv']));
  click.mockRestore();
  delete URL.createObjectURL;
  delete URL.revokeObjectURL;
  const text = await saved[0].text();
  const lines = text.split('\r\n');
  expect(lines[0]).toBe(
    'benchmark,group,scaling_param,x,kernel,launch_index,launch,__proto__,constructor,10,2,' +
      'hw,hw_state,hw_reason,sim,sim_state,sim_reason',
  );
  expect(lines.slice(1, -1)).toHaveLength(12);
  expect(lines[1]).toBe('gemm,a,size,1,,,0,a,b,c,d,100,,,110,,');
  expect(calls.filter((c) => c.includes('/plots?') && c.includes('limit=48'))).toHaveLength(2);
  expect(screen.getByRole('button', {name: 'Download CSV'}).disabled).toBe(false);
});

test('a failed CSV download keeps its error until a retry succeeds', async () => {
  const state = {
    revision: 1,
    computedAt: new Date().toISOString(),
    failures: [{match: 'group=a&benchmark=gemm&offset=0&limit=48'}],
  };
  const calls = stubApi(state);
  const saved = [];
  URL.createObjectURL = (blob) => {
    saved.push(blob);
    return 'blob:csv';
  };
  URL.revokeObjectURL = () => {};
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  mount(<HostedReport runKey="demo" />);
  fireEvent.click(await screen.findByRole('button', {name: 'Download CSV'}));
  expect((await screen.findByRole('alert')).textContent).toBe('CSV failed: Server busy');
  // The sibling worker (group b) finishing later does not clear the error.
  await new Promise((r) => setTimeout(r, 20));
  expect(screen.getByRole('alert').textContent).toBe('CSV failed: Server busy');
  expect(saved).toHaveLength(0);
  fireEvent.click(screen.getByRole('button', {name: 'Download CSV'}));
  await waitFor(() => expect(saved).toHaveLength(1));
  expect(screen.queryByRole('alert')).toBeNull();
  expect((await saved[0].text()).split('\r\n').slice(1, -1)).toHaveLength(12);
  expect(calls.filter((c) => c.includes('/plots?') && c.includes('limit=48'))).toHaveLength(4);
  click.mockRestore();
  delete URL.createObjectURL;
  delete URL.revokeObjectURL;
});

test('a failed save shows its error and a retry saves the file', async () => {
  stubApi({revision: 1, computedAt: new Date().toISOString()});
  const saved = [];
  let fail = true;
  URL.createObjectURL = (blob) => {
    if (fail) {
      fail = false;
      throw new Error('Out of memory');
    }
    saved.push(blob);
    return 'blob:csv';
  };
  URL.revokeObjectURL = () => {};
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  mount(<HostedReport runKey="demo" />);
  fireEvent.click(await screen.findByRole('button', {name: 'Download CSV'}));
  expect((await screen.findByRole('alert')).textContent).toBe('CSV failed: Out of memory');
  expect(screen.getByRole('button', {name: 'Download CSV'}).disabled).toBe(false);
  fireEvent.click(screen.getByRole('button', {name: 'Download CSV'}));
  await waitFor(() => expect(saved).toHaveLength(1));
  expect(screen.queryByRole('alert')).toBeNull();
  click.mockRestore();
  delete URL.createObjectURL;
  delete URL.revokeObjectURL;
});

test('the non-live progress card shows the unit next to the completed ratio', () => {
  mount(
    <>
      <RunProgress progress={{total: 30, completed: 28, running: 0}} live={false} unit="points" />
      <RunProgress progress={{total: 5, completed: 5, running: 0}} live={false} />
    </>,
  );
  expect(screen.getByText('28 / 30 points')).toBeTruthy();
  expect(screen.getByText('5 / 5 configurations')).toBeTruthy();
});

describe('expanded summary charts', () => {
  const testMount = (element) => render(<MantineProvider env="test">{element}</MantineProvider>);
  const overlay = async (name) => {
    fireEvent.click(await screen.findByRole('button', {name: new RegExp('^Expand ' + name)}));
    return within(screen.getByRole('dialog')).getByRole('img');
  };
  const pairsCalls = (calls) => calls.filter((path) => path.includes('/pairs'));
  // The pinned details' "index / count" of the overlay's last drawn point.
  const lastPoint = (canvas) => {
    fireEvent.keyDown(canvas, {key: 'End'});
    return within(screen.getByRole('dialog')).getByRole('group', {name: 'Point details'});
  };

  test('load every pair once, on the first zoom, and draw zoomed views from it', async () => {
    // A two-point sample of twelve comparisons.
    const limits = {scurve: 2, cdf: 2, scatter: 2};
    const calls = stubApi({revision: 1, computedAt: new Date().toISOString(), limits, pairsLimit: 640});
    testMount(<HostedReport runKey="demo" />);
    const canvas = await overlay('S-curve');
    expect(pairsCalls(calls)).toEqual([]);
    expect(lastPoint(canvas).textContent).toContain('2 / 2');
    fireEvent.wheel(canvas, {deltaY: -10, clientX: 170, clientY: 90});
    expect(screen.getByText('Loading full data…').getAttribute('role')).toBe('status');
    await waitFor(() => expect(screen.queryByText('Loading full data…')).toBeNull());
    // Paged: continuations name the canonical scope and the first page's revision.
    const pages = pairsCalls(calls);
    expect(pages.length).toBeGreaterThan(1);
    expect(pages[0]).toBe('api/v1/runs/demo/pairs?rid=7&scope=overview&format=2&level=program');
    expect(pages[1]).toMatch(/scope=overview&format=2&level=program&offset=\d+&revision=1$/);
    // The zoomed view draws all twelve, ranked among all twelve.
    const details = lastPoint(canvas);
    expect(details.textContent).toContain('12 / 12');
    expect(details.textContent).toContain('Case rank12');
    // Later gestures, and the other charts of the same summary, reuse it.
    fireEvent.wheel(canvas, {deltaY: -10, clientX: 170, clientY: 90});
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', {name: 'Close expanded chart'}));
    const scatter = await overlay('Measured vs. simulated');
    fireEvent.wheel(scatter, {deltaY: -10, clientX: 170, clientY: 90});
    await waitFor(() => expect(lastPoint(scatter).textContent).toMatch(/\b(1[0-2]|[3-9]) \/ /));
    expect(pairsCalls(calls)).toHaveLength(pages.length);
    // Reset returns to the sample.
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', {name: 'Reset zoom'}));
    expect(lastPoint(scatter).textContent).toContain('2 / 2');
  });

  test('the rank card ranks its sample among every comparison, and zoomed full data alike', async () => {
    const limits = {scurve: 2, cdf: 2, scatter: 2};
    const calls = stubApi({revision: 1, computedAt: new Date().toISOString(), limits, pairsLimit: 640});
    testMount(<HostedReport runKey="demo" />);
    const caption = await screen.findByText('Rank: measured vs. simulated', {selector: 'figcaption'});
    const figure = caption.closest('figure');
    expect(within(figure).getByText('2 of 12 comparisons shown')).toBeTruthy();
    expect(Array.from(figure.querySelectorAll('.stats dt'), (dt) => dt.textContent)).toEqual([
      'Kendall’s τ-b', 'Pairwise ordering accuracy', 'Spearman’s ρ',
    ]);
    // The overview's twelve comparisons, ranked as the in-memory snapshot ranks them.
    const exact = new Set(
      rankPairs(comparisonPairs(rows, benchmarks)).flatMap((pair) =>
        [pair.measuredRank, pair.simulatedRank].map(String),
      ),
    );
    const ranksOf = (details) =>
      ['Measured', 'Simulated'].map(
        (side) => details.textContent.match(new RegExp(side + ' rank([\\d.]+)'))[1],
      );
    const canvas = await overlay('Rank: measured vs. simulated');
    let details = lastPoint(canvas);
    expect(details.textContent).toContain('2 / 2');
    for (const rank of ranksOf(details)) expect(exact).toContain(rank);
    fireEvent.wheel(canvas, {deltaY: -10, clientX: 170, clientY: 90});
    await waitFor(() => expect(screen.queryByText('Loading full data…')).toBeNull());
    expect(pairsCalls(calls).length).toBeGreaterThan(0);
    await waitFor(() => expect(lastPoint(canvas).textContent).toMatch(/\b([3-9]|1[0-2]) \/ /));
    details = lastPoint(canvas);
    for (const rank of ranksOf(details)) expect(exact).toContain(rank);
  });

  test('keep drawing the sample when the pairs fail to load', async () => {
    const limits = {scurve: 2, cdf: 2, scatter: 2};
    const calls = stubApi({
      revision: 1,
      computedAt: new Date().toISOString(),
      limits,
      failures: [{match: '/pairs'}],
    });
    testMount(<HostedReport runKey="demo" />);
    const canvas = await overlay('Absolute error distribution \\(CDF\\)');
    fireEvent.wheel(canvas, {deltaY: -10, clientX: 170, clientY: 90});
    expect(await screen.findByText('Full data unavailable; showing the sample')).toBeTruthy();
    expect(pairsCalls(calls)).toHaveLength(1);
    expect(lastPoint(canvas).textContent).toMatch(/[12] \/ [12]/);
  });

  test('restart paging when the cached pairs move to a newer revision', async () => {
    const limits = {scurve: 2, cdf: 2, scatter: 2};
    const state = {revision: 1, computedAt: new Date().toISOString(), limits, pairsLimit: 640};
    const calls = stubApi(state);
    const fetchStub = globalThis.fetch;
    let moved = false;
    vi.stubGlobal('fetch', async (url) => {
      // The first continuation finds the record moved on.
      if (String(url).includes('revision=') && !moved) {
        moved = true;
        calls.push(String(url));
        return {ok: false, status: 503, json: async () => ({error: 'The run changed; start over'})};
      }
      return fetchStub(url);
    });
    testMount(<HostedReport runKey="demo" />);
    const canvas = await overlay('S-curve');
    fireEvent.wheel(canvas, {deltaY: -10, clientX: 170, clientY: 90});
    await waitFor(() => expect(screen.queryByText('Loading full data…')).toBeNull());
    expect(screen.queryByText('Full data unavailable; showing the sample')).toBeNull();
    const first = pairsCalls(calls).filter((path) => !path.includes('offset='));
    expect(first).toHaveLength(2);
    expect(lastPoint(canvas).textContent).toContain('12 / 12');
  });
});

describe('expanded summary charts across revisions and selections', () => {
  const testMount = (element) => render(<MantineProvider env="test">{element}</MantineProvider>);
  const limits = {scurve: 2, cdf: 2, scatter: 2};
  const overlay = async (name) => {
    fireEvent.click(await screen.findByRole('button', {name: new RegExp('^Expand ' + name)}));
    return within(screen.getByRole('dialog')).getByRole('img');
  };
  const lastPoint = (canvas) => {
    fireEvent.keyDown(canvas, {key: 'End'});
    return within(screen.getByRole('dialog')).getByRole('group', {name: 'Point details'});
  };

  const pairsCalls = (calls) => calls.filter((path) => path.includes('/pairs'));
  const zoomIn = (canvas) => fireEvent.wheel(canvas, {deltaY: -10, clientX: 170, clientY: 90});

  test('pairs of a newer revision than the summary are not drawn', async () => {
    // The newer pairs name a benchmark the manifest does not declare yet.
    const calls = stubApi({revision: 1, computedAt: new Date().toISOString(), limits, pairsConv: true, pairsRevision: 2});
    testMount(<HostedReport runKey="demo" />);
    const canvas = await overlay('S-curve');
    zoomIn(canvas);
    await waitFor(() => expect(screen.queryByText('Loading full data…')).toBeNull());
    expect(pairsCalls(calls)).toHaveLength(1);
    expect(screen.queryByRole('status')).toBeNull();
    fireEvent.pointerMove(canvas, {pointerType: 'mouse', clientX: 170, clientY: 90});
    expect(lastPoint(canvas).textContent).toContain('2 / 2');
  });

  test('a live summary reaching the pairs revision while zoomed draws the full data without another gesture', async () => {
    vi.useFakeTimers({shouldAdvanceTime: true});
    const state = {revision: 1, computedAt: new Date().toISOString(), limits, pairsRevision: 2};
    const calls = stubApi(state);
    testMount(<HostedReport runKey="demo" />);
    const canvas = await overlay('S-curve');
    zoomIn(canvas);
    await advance(1);
    expect(pairsCalls(calls)).toHaveLength(1);
    expect(lastPoint(canvas).textContent).toContain('2 / 2');
    state.revision = 2;
    await advance(80);
    expect(pairsCalls(calls)).toHaveLength(2);
    expect(within(screen.getByRole('dialog')).getByRole('button', {name: 'Reset zoom'}).disabled).toBe(false);
    expect(lastPoint(canvas).textContent).toContain('12 / 12');
    vi.useRealTimers();
  });

  test('a superseded pairs response is ignored', async () => {
    vi.useFakeTimers({shouldAdvanceTime: true});
    const held = deferred();
    const state = {
      revision: 1,
      computedAt: new Date().toISOString(),
      limits,
      holds: [{match: 'api/v1/runs/demo/pairs', promise: held.promise}],
    };
    const calls = stubApi(state);
    testMount(<HostedReport runKey="demo" />);
    const canvas = await overlay('S-curve');
    zoomIn(canvas);
    // The revision-1 request is still out when the summary moves to 2.
    state.revision = 2;
    await advance(80);
    expect(pairsCalls(calls)).toHaveLength(2);
    expect(lastPoint(canvas).textContent).toContain('12 / 12');
    held.resolve();
    await advance(1);
    expect(screen.queryByRole('status')).toBeNull();
    expect(lastPoint(canvas).textContent).toContain('12 / 12');
    vi.useRealTimers();
  });

  test('a pin survives full data that draws the same points', async () => {
    // The default limits sample all twelve comparisons.
    const held = deferred();
    stubApi({
      revision: 1,
      computedAt: new Date().toISOString(),
      holds: [{match: 'api/v1/runs/demo/pairs', promise: held.promise}],
    });
    testMount(<HostedReport runKey="demo" />);
    const canvas = await overlay('S-curve');
    zoomIn(canvas);
    expect(lastPoint(canvas).textContent).toContain('12 / 12');
    held.resolve();
    await waitFor(() => expect(screen.queryByText('Loading full data…')).toBeNull());
    expect(within(screen.getByRole('dialog')).getByRole('group', {name: 'Point details'}).textContent)
      .toContain('12 / 12');
  });

  test('a pin on a plot that full data draws as another plot closes', async () => {
    const held = deferred();
    stubApi({
      revision: 1,
      computedAt: new Date().toISOString(),
      pairsRenumber: true,
      holds: [{match: 'api/v1/runs/demo/pairs', promise: held.promise}],
    });
    testMount(<HostedReport runKey="demo" />);
    const canvas = await overlay('S-curve');
    zoomIn(canvas);
    expect(lastPoint(canvas).textContent).toContain('12 / 12');
    held.resolve();
    await waitFor(() => expect(screen.queryByText('Loading full data…')).toBeNull());
    // Same measurements and parameters, but other plot ids.
    expect(within(screen.getByRole('dialog')).queryByRole('group', {name: 'Point details'})).toBeNull();
  });

  test('a pairs request finishing late leaves details pinned elsewhere alone', async () => {
    const held = deferred();
    stubApi({
      revision: 1,
      computedAt: new Date().toISOString(),
      limits,
      holds: [{match: 'api/v1/runs/demo/pairs', promise: held.promise}],
    });
    testMount(<HostedReport runKey="demo" />);
    // Zoom (starting the request), reset, then close the overlay.
    const canvas = await overlay('S-curve');
    fireEvent.wheel(canvas, {deltaY: -10, clientX: 170, clientY: 90});
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', {name: 'Reset zoom'}));
    // A reset overlay keeps its pinned details when the data arrives.
    fireEvent.keyDown(canvas, {key: 'End'});
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', {name: 'Close expanded chart'}));
    // Pin a point on an inline chart.
    const inline = screen.getAllByRole('img')[0];
    fireEvent.keyDown(inline, {key: 'End'});
    const pinned = screen.getByRole('group', {name: 'Point details'}).textContent;
    held.resolve();
    await waitFor(() => expect(screen.queryByText('Loading full data…')).toBeNull());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.getByRole('group', {name: 'Point details'}).textContent).toBe(pinned);
  });

  test('a reset overlay keeps its pinned details when the full data arrives', async () => {
    const held = deferred();
    stubApi({
      revision: 1,
      computedAt: new Date().toISOString(),
      limits,
      holds: [{match: 'api/v1/runs/demo/pairs', promise: held.promise}],
    });
    testMount(<HostedReport runKey="demo" />);
    const canvas = await overlay('S-curve');
    fireEvent.wheel(canvas, {deltaY: -10, clientX: 170, clientY: 90});
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', {name: 'Reset zoom'}));
    expect(lastPoint(canvas).textContent).toContain('2 / 2');
    held.resolve();
    await waitFor(() => expect(screen.queryByText('Loading full data…')).toBeNull());
    expect(within(screen.getByRole('dialog')).getByRole('group', {name: 'Point details'}).textContent)
      .toContain('2 / 2');
  });

  test('a zoomed overlay drops its own pinned details when its points are replaced', async () => {
    const held = deferred();
    stubApi({
      revision: 1,
      computedAt: new Date().toISOString(),
      limits,
      holds: [{match: 'api/v1/runs/demo/pairs', promise: held.promise}],
    });
    testMount(<HostedReport runKey="demo" />);
    const canvas = await overlay('S-curve');
    fireEvent.wheel(canvas, {deltaY: -10, clientX: 170, clientY: 90});
    expect(lastPoint(canvas).textContent).toContain('2 / 2');
    held.resolve();
    await waitFor(() =>
      expect(within(screen.getByRole('dialog')).queryByRole('group', {name: 'Point details'})).toBeNull(),
    );
    expect(lastPoint(canvas).textContent).toContain('12 / 12');
  });

  test('pairs trailing the summary are reloaded while zoomed until they match', async () => {
    vi.useFakeTimers({shouldAdvanceTime: true});
    // The first answer trails the summary (revision 2) at revision 1.
    const state = {revision: 2, computedAt: new Date().toISOString(), limits, pairsRevisions: [1]};
    const calls = stubApi(state);
    testMount(<HostedReport runKey="demo" />);
    const canvas = await overlay('S-curve');
    zoomIn(canvas);
    await advance(1);
    expect(pairsCalls(calls)).toHaveLength(1);
    expect(lastPoint(canvas).textContent).toContain('2 / 2');
    await advance(3);
    expect(pairsCalls(calls)).toHaveLength(2);
    expect(lastPoint(canvas).textContent).toContain('12 / 12');
    // Matching data stops the retries.
    await advance(20);
    expect(pairsCalls(calls)).toHaveLength(2);
    vi.useRealTimers();
  });

  test('a scope too large for full data keeps the sample and says so', async () => {
    const calls = stubApi({revision: 1, computedAt: new Date().toISOString(), limits, pairsTooLarge: true});
    testMount(<HostedReport runKey="demo" />);
    const canvas = await overlay('S-curve');
    zoomIn(canvas);
    expect(await screen.findByText('Full data too large; showing the sample')).toBeTruthy();
    expect(pairsCalls(calls)).toHaveLength(1);
    expect(lastPoint(canvas).textContent).toContain('2 / 2');
  });
});

describe('Overview group toggles', () => {
  const toggles = () => within(screen.getByRole('group', {name: 'Groups in the summary'}));
  const button = (name) => toggles().getByRole('button', {name});
  const pressed = () => ['Device A', 'Device B'].map((name) => button(name).getAttribute('aria-pressed'));
  const scopes = (calls, kind = 'summary') =>
    calls.filter((path) => path.includes('/' + kind + '?')).map((path) => new URLSearchParams(path.split('?')[1]).get('scope'));
  const live = (extra) => ({revision: 1, computedAt: new Date().toISOString(), ...extra});

  test('start at every group, choose the summary scope and survive tab switches', async () => {
    const calls = stubApi(live({headline: ['b']}));
    mount(<HostedReport runKey="demo" />);
    // Every group, not only the headline group the project page uses.
    expect(await screen.findByText('12 paired measurements')).toBeTruthy();
    expect(pressed()).toEqual(['true', 'true']);
    fireEvent.click(button('Device A'));
    expect(await screen.findByText('6 paired measurements')).toBeTruthy();
    expect(pressed()).toEqual(['false', 'true']);
    expect(button('Device B').getAttribute('aria-disabled')).toBe('true');
    // The last active group stays on.
    fireEvent.click(button('Device B'));
    expect(pressed()).toEqual(['false', 'true']);
    expect(scopes(calls)).toEqual(['groups:3,4', 'group:4']);

    fireEvent.click(button('Device A'));
    expect(pressed()).toEqual(['true', 'true']);
    expect(await screen.findByText('12 paired measurements')).toBeTruthy();
    fireEvent.click(button('Device B'));
    expect(await screen.findByText('6 paired measurements')).toBeTruthy();
    expect(scopes(calls)).toEqual(['groups:3,4', 'group:4', 'groups:3,4', 'group:3']);

    fireEvent.click(screen.getByRole('tab', {name: 'Device B'}));
    expect(await screen.findByText('Device B accuracy summary')).toBeTruthy();
    expect(screen.queryByRole('group', {name: 'Groups in the summary'})).toBeNull();
    fireEvent.click(screen.getByRole('tab', {name: 'Overview'}));
    await screen.findByText('Overview · Accuracy summary');
    expect(pressed()).toEqual(['true', 'false']);
  });

  test('start with every group when all are headline', async () => {
    const calls = stubApi(live({headline: ['a', 'b']}));
    mount(<HostedReport runKey="demo" />);
    expect(await screen.findByText('12 paired measurements')).toBeTruthy();
    expect(pressed()).toEqual(['true', 'true']);
    fireEvent.click(button('Device B'));
    expect(await screen.findByText('6 paired measurements')).toBeTruthy();
    fireEvent.click(button('Device B'));
    expect(await screen.findByText('12 paired measurements')).toBeTruthy();
    expect(scopes(calls)).toEqual(['groups:3,4', 'group:3', 'groups:3,4']);
  });

  test('a run without headline groups has none and covers every group', async () => {
    const calls = stubApi(live());
    mount(<HostedReport runKey="demo" />);
    expect(await screen.findByText('12 paired measurements')).toBeTruthy();
    expect(screen.queryByRole('group', {name: 'Groups in the summary'})).toBeNull();
    expect(scopes(calls)).toEqual(['overview']);
  });

  test('loading, error and empty states follow the selection; old numbers never do', async () => {
    const gate = deferred();
    const state = live({headline: ['b'], failures: [], emptyScope: 'group:3'});
    stubApi(state);
    mount(<HostedReport runKey="demo" />);
    await screen.findByText('12 paired measurements');
    fireEvent.click(button('Device A'));
    expect(await screen.findByText('6 paired measurements')).toBeTruthy();
    state.holds = [{match: 'api/v1/runs/demo/summary', promise: gate.promise}];
    fireEvent.click(button('Device A'));
    expect(screen.getByText('Loading summary')).toBeTruthy();
    expect(screen.queryByText(/paired measurements/)).toBeNull();
    // Switching on while it loads: the superseded response is ignored.
    state.failures.push({match: '/summary'});
    fireEvent.click(button('Device B'));
    expect((await screen.findByRole('alert')).textContent).toContain('Server busy');
    gate.resolve();
    await new Promise((resolve) => setTimeout(resolve));
    expect(screen.queryByText(/paired measurements/)).toBeNull();
    fireEvent.click(screen.getByRole('button', {name: 'Retry'}));
    expect(await screen.findByText('No paired measurements yet.')).toBeTruthy();
    expect(pressed()).toEqual(['true', 'false']);
  });

  test('a group declared headline later leaves the selection alone', async () => {
    vi.useFakeTimers({shouldAdvanceTime: true});
    const state = live({headline: ['b']});
    const calls = stubApi(state);
    mount(<HostedReport runKey="demo" />);
    await screen.findByText('12 paired measurements');
    Object.assign(state, {revision: 2, headline: ['a']});
    await advance(11);
    expect(screen.getByText('12 paired measurements')).toBeTruthy();
    expect(pressed()).toEqual(['true', 'true']);
    expect(new Set(scopes(calls))).toEqual(new Set(['groups:3,4']));
  });

  test('a zoomed chart loads the pairs of the selection', async () => {
    const calls = stubApi(live({headline: ['b'], limits: {scurve: 2, cdf: 2, scatter: 2}}));
    render(<MantineProvider env="test"><HostedReport runKey="demo" /></MantineProvider>);
    await screen.findByText('12 paired measurements');
    const zoom = async () => {
      fireEvent.click(await screen.findByRole('button', {name: /^Expand S-curve/}));
      const canvas = within(screen.getByRole('dialog')).getByRole('img');
      fireEvent.wheel(canvas, {deltaY: -10, clientX: 170, clientY: 90});
      await waitFor(() => expect(screen.queryByText('Loading full data…')).toBeNull());
      fireEvent.keyDown(canvas, {key: 'End'});
      const {textContent} = within(screen.getByRole('dialog')).getByRole('group', {name: 'Point details'});
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', {name: 'Close expanded chart'}));
      return textContent;
    };
    expect(await zoom()).toContain('12 / 12');
    fireEvent.click(button('Device A'));
    await screen.findByText('6 paired measurements');
    expect(await zoom()).toContain('6 / 6');
    expect(scopes(calls, 'pairs')).toEqual(['groups:3,4', 'group:4']);
  });

  test('the project page shows the overview statistics and which groups they cover', async () => {
    const pointProgress = {total: 24, completed: 12, running: 0, failed: 0, queued: 12};
    const programProgress = {total: 8, completed: 2, running: 0, failed: 0, queued: 6};
    const calls = stubApi(live({headline: ['b'], pointProgress, programProgress}));
    mount(<RunList projectKey="mgpusim" />);
    expect(await screen.findByText('Error and ranking cover Device B only.')).toBeTruthy();
    expect(calls.filter((path) => path.includes('/stats'))).toEqual(['api/v1/runs/demo/stats?level=program']);
    // Progress spans the entire run, even when the headline covers one group.
    const card = screen.getByRole('heading', {name: 'Configurations'}).parentElement;
    expect(within(card).getByText('/ 8')).toBeTruthy();
    expect(within(card).getByText('25.0%')).toBeTruthy();
    expect(screen.queryByText('/ 24')).toBeNull();
    // Launch 1 of x=1 is 20% off and launch 0 10%, and so on by 1/x.
    expect(screen.getAllByText('8.75%').length).toBeGreaterThan(0);
  });

  test('the project page card shows the overview’s Pearson r, raw in parentheses', async () => {
    stubApi(live());
    mount(<RunList projectKey="mgpusim" />);
    const heading = await screen.findByRole('heading', {name: 'Ranking'});
    const [log, raw] = correlationStats(pearsonCorrelations(comparisonPairs(rows, benchmarks)))
      .map(([, value]) => value);
    const entry = within(heading.parentElement).getByText('Pearson r (log)').parentElement;
    expect(entry.querySelector('dd').textContent).toBe(log + ' (' + raw + ')');
  });

  test('the project page names no groups when all are covered', async () => {
    stubApi(live());
    mount(<RunList projectKey="mgpusim" />);
    await screen.findByRole('heading', {name: 'Error'});
    expect(screen.queryByText(/Error and ranking cover/)).toBeNull();
  });
});

describe('project card statistics', () => {
  const statsCalls = (calls) => calls.filter((path) => path.includes('/stats'));
  const asOf = (iso) => `Statistics as of ${new Date(iso).toLocaleString()}`;
  const pointProgress = {total: 24, completed: 12, running: 0, failed: 0, queued: 12};
  const minutesAgo = (m) => new Date(Date.now() - m * 60_000).toISOString();

  test('one small request per card, none again once caught up', async () => {
    vi.useFakeTimers({shouldAdvanceTime: true});
    const calls = stubApi({revision: 1, computedAt: new Date().toISOString(), pointProgress});
    const {unmount} = mount(<RunList projectKey="mgpusim" />);
    await screen.findByRole('heading', {name: 'Error'});
    await advance(30);
    expect(statsCalls(calls)).toEqual(['api/v1/runs/demo/stats?level=program']);
    expect(calls.some((path) => path === 'api/v1/runs/demo' || path.includes('/summary'))).toBe(false);
    unmount();
  });

  test('shows trailing statistics at once and polls a live run until they catch up', async () => {
    vi.useFakeTimers({shouldAdvanceTime: true});
    const first = minutesAgo(5);
    const state = {revision: 2, summaryRevision: 1, computedAt: first, pointProgress};
    const calls = stubApi(state);
    const {unmount} = mount(<RunList projectKey="mgpusim" />);
    expect(await screen.findByText(asOf(first))).toBeTruthy();
    await advance(10);
    expect(statsCalls(calls)).toEqual(['api/v1/runs/demo/stats?level=program', 'api/v1/runs/demo/stats?level=program&rid=7']);
    expect(screen.getByText(asOf(first))).toBeTruthy();
    const second = new Date().toISOString();
    Object.assign(state, {summaryRevision: 2, computedAt: second});
    await advance(10);
    expect(await screen.findByText(asOf(second))).toBeTruthy();
    await advance(30);
    expect(statsCalls(calls)).toHaveLength(3);
    unmount();
  });

  test('a pending card keeps its placeholder, then shows the statistics', async () => {
    vi.useFakeTimers({shouldAdvanceTime: true});
    const state = {revision: 1, computedAt: new Date().toISOString(), pointProgress, statsPending: true};
    const calls = stubApi(state);
    const {unmount} = mount(<RunList projectKey="mgpusim" />);
    await waitFor(() => expect(statsCalls(calls)).toHaveLength(1));
    await advance(1);
    expect(screen.getByText('Loading statistics…')).toBeTruthy();
    await advance(10);
    expect(statsCalls(calls)).toHaveLength(2);
    expect(screen.getByText('Loading statistics…')).toBeTruthy();
    state.statsPending = false;
    await advance(10);
    expect(await screen.findByRole('heading', {name: 'Error'})).toBeTruthy();
    expect(screen.queryByText('Loading statistics…')).toBeNull();
    await advance(30);
    expect(statsCalls(calls)).toHaveLength(3);
    unmount();
  });

  test('stops polling a quiet or stopped run, and on unmount', async () => {
    vi.useFakeTimers({shouldAdvanceTime: true});
    for (const extra of [{updatedAt: minutesAgo(31)}, {state: 'failed'}]) {
      const calls = stubApi({revision: 2, summaryRevision: 1, computedAt: minutesAgo(40), pointProgress, ...extra});
      const {unmount} = mount(<RunList projectKey="mgpusim" />);
      await screen.findByRole('heading', {name: 'Error'});
      await advance(30);
      expect(statsCalls(calls)).toHaveLength(1);
      unmount();
    }
    const calls = stubApi({revision: 2, summaryRevision: 1, computedAt: minutesAgo(1), pointProgress});
    const {unmount} = mount(<RunList projectKey="mgpusim" />);
    await screen.findByRole('heading', {name: 'Error'});
    unmount();
    await advance(30);
    expect(statsCalls(calls)).toHaveLength(1);
  });

  test('gives up at the pending deadline even while a poll hangs', async () => {
    vi.useFakeTimers({shouldAdvanceTime: true});
    const state = {revision: 1, computedAt: new Date().toISOString(), pointProgress, statsPending: true};
    const calls = stubApi(state);
    const {unmount} = mount(<RunList projectKey="mgpusim" />);
    await waitFor(() => expect(statsCalls(calls)).toHaveLength(1));
    // Every poll hangs until its timeout; the last is in flight at the deadline.
    state.holds = Array.from({length: 10}, () => ({match: 'api/v1/runs/demo/stats', promise: new Promise(() => {})}));
    await advance(10);
    expect(statsCalls(calls)).toHaveLength(2);
    state.statsPending = false;
    await advance(STATS_PENDING_MS / 1000 - 10);
    expect(await screen.findByText('Statistics unavailable: still being computed; reload later')).toBeTruthy();
    const count = statsCalls(calls).length;
    await advance(60);
    expect(statsCalls(calls)).toHaveLength(count);
    unmount();
  });

  test('frees the slots of hung polls at their deadline for a queued card', async () => {
    vi.useFakeTimers({shouldAdvanceTime: true});
    const hung = ['r1', 'r2', 'r3', 'r4'];
    const first = minutesAgo(5);
    // r5 trails a live run and polls; the others stay pending.
    const state = {revision: 2, summaryRevision: 1, computedAt: first, pointProgress,
      runKeys: [...hung, 'r5'], statsPending: hung};
    const calls = stubApi(state);
    const {unmount} = mount(<RunList projectKey="mgpusim" />);
    expect(await screen.findByText(asOf(first))).toBeTruthy();
    expect(statsCalls(calls)).toHaveLength(5);
    // The pending runs' polls never answer, holding all four slots.
    state.holds = hung.map((key) => ({match: `api/v1/runs/${key}/stats`, promise: new Promise(() => {})}));
    await advance(20);
    expect(statsCalls(calls).filter((path) => path.includes('/r5/'))).toHaveLength(1);
    const second = new Date().toISOString();
    Object.assign(state, {summaryRevision: 2, computedAt: second});
    await advance(STATS_PENDING_MS / 1000);
    expect(await screen.findByText(asOf(second))).toBeTruthy();
    expect(screen.getAllByText('Statistics unavailable: still being computed; reload later')).toHaveLength(4);
    unmount();
  });

  test('times out stalled polls of shown cards, keeping their statistics, so a queued card proceeds', async () => {
    vi.useFakeTimers({shouldAdvanceTime: true});
    const stalled = ['r1', 'r2', 'r3', 'r4'];
    const first = minutesAgo(5);
    const state = {revision: 2, summaryRevision: 1, computedAt: first, pointProgress, runKeys: [...stalled, 'r5']};
    const calls = stubApi(state);
    const {unmount} = mount(<RunList projectKey="mgpusim" />);
    await waitFor(() => expect(screen.getAllByText(asOf(first))).toHaveLength(5));
    state.holds = stalled.map((key) => ({match: `api/v1/runs/${key}/stats`, promise: new Promise(() => {})}));
    await advance(15);
    const r5 = () => statsCalls(calls).filter((path) => path.includes('/r5/'));
    expect(r5()).toHaveLength(1);
    const second = new Date().toISOString();
    Object.assign(state, {summaryRevision: 2, computedAt: second});
    await advance(STATS_REQUEST_MS / 1000);
    expect(r5().length).toBeGreaterThan(1);
    expect(await screen.findAllByText(asOf(second))).not.toHaveLength(0);
    expect(screen.queryByText(/Statistics unavailable/)).toBeNull();
    // The stalled cards poll again and catch up too.
    await advance(15);
    expect(screen.getAllByText(asOf(second))).toHaveLength(5);
    unmount();
  });

  test('a timed-out first request shows the error', async () => {
    vi.useFakeTimers({shouldAdvanceTime: true});
    const calls = stubApi({revision: 1, computedAt: new Date().toISOString(), pointProgress,
      holds: [{match: 'api/v1/runs/demo/stats', promise: new Promise(() => {})}]});
    const {unmount} = mount(<RunList projectKey="mgpusim" />);
    await waitFor(() => expect(statsCalls(calls)).toHaveLength(1));
    await advance(STATS_REQUEST_MS / 1000);
    expect(await screen.findByText('Statistics unavailable: request timed out')).toBeTruthy();
    unmount();
  });

  test('a 404 after a trailing answer ends polling', async () => {
    vi.useFakeTimers({shouldAdvanceTime: true});
    const first = minutesAgo(5);
    const state = {revision: 2, summaryRevision: 1, computedAt: first, pointProgress, failures: []};
    const calls = stubApi(state);
    const {unmount} = mount(<RunList projectKey="mgpusim" />);
    expect(await screen.findByText(asOf(first))).toBeTruthy();
    state.failures.push({match: '/stats', status: 404});
    await advance(10);
    expect(await screen.findByText('Statistics unavailable: Unknown run')).toBeTruthy();
    await advance(30);
    expect(statsCalls(calls)).toHaveLength(2);
    unmount();
  });

  test('retries a failed poll while pending', async () => {
    vi.useFakeTimers({shouldAdvanceTime: true});
    const state = {revision: 1, computedAt: new Date().toISOString(), pointProgress, statsPending: true, failures: []};
    const calls = stubApi(state);
    const {unmount} = mount(<RunList projectKey="mgpusim" />);
    await waitFor(() => expect(statsCalls(calls)).toHaveLength(1));
    state.failures.push({match: '/stats'});
    await advance(10);
    expect(statsCalls(calls)).toHaveLength(2);
    expect(screen.getByText('Loading statistics…')).toBeTruthy();
    state.statsPending = false;
    await advance(10);
    expect(await screen.findByRole('heading', {name: 'Error'})).toBeTruthy();
    unmount();
  });

  test('gives up on statistics pending for about three minutes', async () => {
    vi.useFakeTimers({shouldAdvanceTime: true});
    const calls = stubApi({revision: 1, computedAt: new Date().toISOString(), pointProgress, statsPending: true});
    const {unmount} = mount(<RunList projectKey="mgpusim" />);
    await waitFor(() => expect(statsCalls(calls)).toHaveLength(1));
    await advance(STATS_PENDING_MS / 1000 + 10);
    expect(await screen.findByText('Statistics unavailable: still being computed; reload later')).toBeTruthy();
    const count = statsCalls(calls).length;
    expect(count).toBeGreaterThan(15);
    await advance(30);
    expect(statsCalls(calls)).toHaveLength(count);
    unmount();
  });
});

describe('launches of a hosted sum', () => {
  const disclose = (summary) => {
    const disclosure = summary.closest('details');
    disclosure.open = true;
    fireEvent(disclosure, new Event('toggle'));
  };
  const details = () => screen.queryByRole('group', {name: 'Point details'});
  const listed = () => [...details().querySelectorAll('tbody th')].map((th) => th.textContent);
  const open = async (state) => {
    const calls = stubApi(state);
    mount(<HostedReport runKey="demo" />);
    fireEvent.click(await screen.findByRole('tab', {name: 'Device A'}));
    await waitFor(() => expect(document.querySelectorAll('.series')).toHaveLength(2));
    const canvas = document.querySelector('.series canvas');
    canvas.focus();
    fireEvent.keyDown(canvas, {key: 'End'});
    disclose(within(details()).getByText('Launches (2)'));
    return {calls, canvas};
  };

  test('discards a launch page written after its sum and says so', async () => {
    // The second launch page comes from revision 2: a write between pages.
    const {calls} = await open({revision: 1, computedAt: new Date().toISOString(), launchSums: true,
      launchRevisions: [1, 2]});
    await within(details()).findByText(/The data changed since this chart loaded/);
    expect(listed()).toEqual(['#1']);
    expect(calls.filter((c) => c.includes('/launches/'))).toEqual([
      'api/v1/runs/demo/launches/10/4?rid=7',
      'api/v1/runs/demo/launches/10/4?rid=7&after=1',
    ]);
  });

  test('a new selection clears the old launches at once', async () => {
    const state = {revision: 1, computedAt: new Date().toISOString(), launchSums: true, holds: []};
    const {canvas} = await open(state);
    await waitFor(() => expect(listed()).toEqual(['#1', '#2']));
    // The launches of the newly selected sum are still loading.
    const gate = deferred();
    state.holds.push({match: 'api/v1/runs/demo/launches/10/2', promise: gate.promise});
    fireEvent.keyDown(canvas, {key: 'ArrowLeft'});
    await waitFor(() => expect(details().textContent).toContain('2'));
    const list = details().querySelector('.point-launch-list');
    if (list?.open) expect(listed()).toEqual([]);
    else disclose(within(details()).getByText('Launches (2)'));
    expect(listed()).toEqual([]);
    gate.resolve();
    await waitFor(() => expect(listed()).toEqual(['#1', '#2']));
  });

  test('a status-only sum opens its details and launches from its marker', async () => {
    stubApi({revision: 1, computedAt: new Date().toISOString(), launchSums: true, statusOnlyX: 4});
    mount(<HostedReport runKey="demo" />);
    fireEvent.click(await screen.findByRole('tab', {name: 'Device A'}));
    await waitFor(() => expect(document.querySelectorAll('.series')).toHaveLength(2));
    const series = document.querySelector('.series');
    fireEvent.click(within(series).getByRole('button', {name: /Failed/}));
    disclose(within(details()).getByText('Launches (2)'));
    await waitFor(() => expect(listed()).toEqual(['#1', '#2']));
    expect(details().querySelector('.point-launch-list tbody').textContent).toContain('failed · crash 2');
  });

  test('Show in chart opens a sum whose simulated value is unavailable', async () => {
    stubApi({revision: 1, pageParams: true, computedAt: new Date().toISOString(), launchSums: true,
      failedSibling: true});
    render(<MantineProvider env="test"><HostedReport runKey="demo" /></MantineProvider>);
    fireEvent.click(await screen.findByRole('button', {name: /^Expand S-curve/}));
    const canvas = within(screen.getByRole('dialog')).getByRole('img');
    canvas.focus();
    fireEvent.keyDown(canvas, {key: 'End'});
    fireEvent.click(within(details()).getByRole('link', {name: 'Show in chart'}));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(within(details() ?? document.body).queryByText('Launches (2)')).toBeTruthy());
    expect(screen.queryByText('The linked point is no longer in this chart.')).toBeNull();
    disclose(within(details()).getByText('Launches (2)'));
    await waitFor(() => expect(listed()).toEqual(['#1', '#2']));
  });
});
