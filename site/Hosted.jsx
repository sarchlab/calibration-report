// API data source (docs/backend-design.md §6): the run list and one run read
// from /api/v1 page by page, with server-computed summaries.
import {Anchor, Button, Paper, Tabs} from '@mantine/core';
import {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {PendingProgress, ReportBreadcrumb, ReportHeader, RunProgress, useChartTheme} from './Layout.jsx';
import {DeviceFilters, useDeviceQuery} from './DeviceFilters.jsx';
import {Benchmark, Summary} from './Charts.jsx';
import {Level, useLevels} from './Level.jsx';
import {LaunchesChanged, PointProvider} from './PointDetails.jsx';
import {
  API_VERSION,
  PAIRS_FORMAT,
  PLOTS_FORMAT,
  STALE_MS,
  SUMMARY_FORMAT,
  canonicalScope,
  deviceStatus,
  chartPromote,
  mergeUnitTotals,
  launchLabels,
  promotedParam,
  withRunStatus,
} from './model.js';
import {OverviewGroups, useOverviewGroups} from './OverviewGroups.jsx';
import {fullCharts} from './resample.js';
import {runCsv} from './csv.js';
import {PageControls, pageContaining, pageWindow} from './Pagination.jsx';
import {benchmarkAnchor, chartAnchor, pointAnchor, projectHref, runHref, useReportTarget} from './ReportLinks.jsx';
import {RunCard, RunTrend, runStats, trendRuns} from './ProjectRuns.jsx';

export const POLL_MS = 10_000;
const benchmarkPageSizes = [5, 10, 20, 50];
// Reads of one plot page (or of all pairs pages) before giving up on a run
// that keeps changing.
const PAGE_ATTEMPTS = 3;

class ReplacedRun extends Error {}

// The plot id of each loaded plot-page row, which "Show in chart" matches
// exactly (decoded parameters may round large integers), and the launches
// of a launch sum load from.
const rowPlot = new WeakMap();
// The plot page revision of each hosted chart row, so that its launches are
// read from the same data.
const rowRevision = new WeakMap();

export async function fetchJson(path, signal, resource = 'runs') {
  const response = await fetch(`api/${API_VERSION}/${resource}${path}`, {
    cache: 'no-cache',
    signal,
  });
  if (response.status === 409) throw new ReplacedRun();
  if (!response.ok) {
    let message = null;
    try {
      message = (await response.json()).error;
    } catch {
      // Not a JSON error body (a proxy or platform error page).
    }
    throw Object.assign(new Error(message ?? 'HTTP ' + response.status), {
      status: response.status,
    });
  }
  return response.json();
}

// Every comparison of a summary's scope (§5 Pairs) as fullCharts data. A
// continuation answered 503 means the cached record moved to a newer
// revision between pages: start over.
async function fetchPairs(runKey, rid, scope, program) {
  const base = (scope) =>
    `${runPath(runKey)}/pairs?rid=${rid}&scope=${encodeURIComponent(scope)}&format=${PAIRS_FORMAT}${program ? '&level=program' : ''}`;
  for (let attempt = 1; ; attempt++) {
    try {
      const pages = [await fetchJson(base(scope))];
      const [{revision, scope: canonical}] = pages;
      while (pages.at(-1).next !== null)
        pages.push(
          await fetchJson(
            `${base(canonical)}&offset=${pages.at(-1).next}&revision=${revision}`,
          ),
        );
      return fullCharts(pages);
    } catch (e) {
      if (e.status !== 503 || attempt === PAGE_ATTEMPTS) throw e;
    }
  }
}

// `loadPairs` for the summary shown (Summary): loads its scope's pairs at
// most once per run id, revision and scope, keeping only the latest load.
// A failed load, or pairs older than the summary (the server's record
// trailing it), is forgotten, so a later call loads again.
function usePairsLoader(runKey, summary, program) {
  const latest = useRef(null);
  const rid = summary?.rid;
  const revision = summary?.revision;
  const scope = summary?.scope;
  return useMemo(() => {
    if (rid === undefined) return undefined;
    const id = JSON.stringify([runKey, rid, revision, scope, program]);
    return () => {
      if (latest.current?.id !== id) {
        const promise = fetchPairs(runKey, rid, scope, program);
        const entry = {id, promise};
        latest.current = entry;
        const forget = () => {
          if (latest.current === entry) latest.current = null;
        };
        promise.then((full) => full.revision < revision && forget(), forget);
      }
      return latest.current.promise;
    };
  }, [runKey, rid, revision, scope, program]);
}

export const runPath = (key) => '/' + encodeURIComponent(key);
const isStale = (manifest) =>
  Date.now() - Date.parse(manifest.updated_at) > STALE_MS;

// Each run's card statistics (runStats), by run key, from one small /stats
// request per run (§5 Stats), a few at a time so a long project does not
// open every request at once. A run is requested again every POLL_MS while
// its statistics are pending (computed in the background; the card keeps
// its loading placeholder; a timer armed on the first pending answer gives
// up after STATS_PENDING_MS, aborting a request in flight, and failed
// requests other than 404 and 409 are retried until then), or while they
// trail a live run's revision. On projects with live listing updates,
// follow each active card until that run stops or goes quiet.
const STATS_CONCURRENCY = 4;
// A request that has not answered by then is aborted and counts as failed.
export const STATS_REQUEST_MS = 30_000;
export const STATS_PENDING_MS = 3 * 60_000;
const needsStatsPoll = (body, followLive) =>
  (followLive || body.summary.revision < body.revision) && body.state === 'running' && !isStale(body);
function useRunStats(runs, program, followLive) {
  const [stats, setStats] = useState(() => new Map());
  // A project poll may update the header while a costly cold computation
  // is in flight. Restart the queue only when its jobs change.
  const jobs = JSON.stringify(runs.map((run) => ({
    key: run.href, path: runPath(run.key), query: run.statsQuery, id: run.id,
  })));
  useEffect(() => {
    const controller = new AbortController();
    const {signal} = controller;
    const timers = new Set();
    // One job per run: the rid of its first answer, which later requests
    // name, its pending deadline timer, its request in flight, its last
    // shown answer, and whether it is retired (no more requests).
    const queue = JSON.parse(jobs).map((job) => ({
      ...job, rid: null, deadline: null, request: null, shown: null, retired: false,
    }));
    let active = 0;
    const set = (key, value) => {
      if (!signal.aborted) setStats((previous) => new Map(previous).set(key, value));
    };
    const later = (ms, fn) => {
      const timer = setTimeout(() => {
        timers.delete(timer);
        fn();
      }, ms);
      timers.add(timer);
      return timer;
    };
    const again = (job) => later(POLL_MS, () => {
      if (job.retired) return;
      queue.push(job);
      pump();
    });
    const cancel = (timer) => {
      clearTimeout(timer);
      timers.delete(timer);
    };
    const settle = (job) => {
      if (job.deadline === null) return;
      cancel(job.deadline);
      job.deadline = null;
    };
    const load = async (job) => {
      const request = new AbortController();
      const abort = () => request.abort();
      signal.addEventListener('abort', abort);
      job.request = request;
      let timedOut = false;
      const timeout = later(STATS_REQUEST_MS, () => {
        timedOut = true;
        request.abort();
      });
      try {
        const body = await fetchJson(
          `${job.path}/stats?${job.query}${job.rid === null ? '' : '&rid=' + job.rid}`,
          request.signal,
        );
        if (job.retired) return;
        job.rid = body.rid;
        if (body.pending) {
          job.deadline ??= later(STATS_PENDING_MS, () => {
            job.deadline = null;
            job.retired = true;
            job.request?.abort();
            set(job.key, {error: 'still being computed; reload later'});
          });
          again(job);
          return;
        }
        settle(job);
        job.shown = body;
        set(job.key, runStats(body.summary, body.group_keys, program));
        if (needsStatsPoll(body, followLive)) again(job);
      } catch (caught) {
        if (signal.aborted || job.retired) return;
        const e = timedOut ? new Error('request timed out') : caught;
        // A deleted or replaced run ends the job in any state.
        if (e instanceof ReplacedRun || e.status === 404) {
          settle(job);
          job.retired = true;
          set(job.key, {error: e instanceof ReplacedRun ? 'the run was replaced; reload' : e.message});
          return;
        }
        // While pending, a timeout, network error or 5xx is retried on the
        // same cadence, under the same deadline.
        if (job.deadline !== null && !(e.status < 500)) {
          again(job);
          return;
        }
        settle(job);
        // A failed poll keeps the statistics shown, and polls on while the
        // run is live.
        if (job.shown) {
          if (needsStatsPoll(job.shown, followLive)) again(job);
        } else set(job.key, {error: e.message || 'request failed'});
      } finally {
        cancel(timeout);
        signal.removeEventListener('abort', abort);
        job.request = null;
      }
    };
    const pump = () => {
      while (!signal.aborted && active < STATS_CONCURRENCY && queue.length) {
        const job = queue.shift();
        if (job.retired) continue;
        active++;
        load(job).finally(() => {
          active--;
          pump();
        });
      }
    };
    pump();
    return () => {
      controller.abort();
      for (const timer of timers) clearTimeout(timer);
    };
  }, [jobs, program, followLive]);
  return stats;
}

function ProjectRuns({page, filters}) {
  const {program, query} = filters;
  const runs = useMemo(() => {
    const devices = query.getAll('device');
    const groups = query.getAll('group');
    const includes = (key) => !devices.length || devices.includes(key);
    const listed = [];
    for (const run of page.project_runs ?? page.runs) {
      const params = new URLSearchParams({level: program ? 'program' : 'kernel'});
      let href = runHref(run.key);
      let selected;
      if (run.devices) {
        selected = run.devices.filter((d) => includes(d.key));
        if (!selected.length) continue;
        params.set('project', page.project.key);
        if (devices.length)
          for (const {key} of selected) params.append('device', key);
        if (groups.length) {
          const available = new Set(selected.flatMap((d) => d.result.groups.map((g) => g.key)));
          const chosen = groups.filter((key) => available.has(key));
          if (!chosen.length) continue;
          for (const key of chosen) params.append('group', key);
        }
        const link = new URLSearchParams(params);
        link.set('run', run.key);
        // The run Overview includes every group by default.
        if (program) link.delete('level');
        href = '?' + link;
      } else {
        if (!includes('')) continue;
        if (groups.length && run.groups) {
          const chosen = run.groups.filter((g) => groups.includes(g.key));
          if (!chosen.length) continue;
          for (const group of chosen) params.append('group', group.key);
        }
      }
      // Physical and project-local keys have separate namespaces.
      listed.push({...run, ...(selected && deviceStatus(selected)),
        devices: selected, href, statsQuery: params.toString()});
    }
    return listed;
  }, [page, program, query]);
  const stats = useRunStats(runs, program, !!page.project_runs);
  const trend = useMemo(() => trendRuns(runs, stats), [runs, stats]);
  return (
    <>
      {!runs.length && <p>No runs match this selection.</p>}
      <RunTrend runs={trend} program={program} />
      <ul className="run-list">
        {runs.map((run) => (
          <li key={run.href}>
            <RunCard run={run} program={program} stats={stats.get(run.href) ?? {loading: true}} />
          </li>
        ))}
      </ul>
    </>
  );
}

export function RunList({projectKey}) {
  const [page, setPage] = useState(null);
  const [error, setError] = useState(null);
  const filters = useDeviceQuery();
  useEffect(() => {
    const controller = new AbortController();
    const query = projectKey ? '?' + new URLSearchParams({project: projectKey}) : '';
    let timer;
    let live = false;
    async function load() {
      try {
        const next = await fetchJson(query, controller.signal, projectKey ? 'runs' : 'projects');
        if (controller.signal.aborted) return;
        live = next.project_runs?.some((r) => r.status === 'running' && !isStale(r));
        setPage((old) => JSON.stringify(old) === JSON.stringify(next) ? old : next);
        setError(null);
      } catch (e) {
        if (e.name !== 'AbortError') setError(e.message);
      }
      if (live && !controller.signal.aborted) timer = setTimeout(load, POLL_MS);
    }
    load();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [projectKey]);
  const project = page?.project;
  const title = project?.name ?? (projectKey ? 'Project' : 'Projects');
  useEffect(() => {
    document.title = title + ' · Calibration Report';
  }, [title]);
  return (
    <main>
      <ReportBreadcrumb project={project ?? (projectKey ? {key: projectKey, name: title} : null)} />
      <header className="report-header"><h1>{title}</h1></header>
      {error && <p role="alert">{error}</p>}
      {!page && !error && <p role="status">Loading {projectKey ? 'runs' : 'projects'}</p>}
      {project && page.runs.length === 0 && <p>No runs yet.</p>}
      {Array.isArray(page) && page.length === 0 && <p>No projects yet.</p>}
      {project && page.runs.length > 0 && (
        <>
          <DeviceFilters runs={page.project_runs ?? page.runs} project filters={filters} />
          <ProjectRuns key={filters.query.toString()} page={page} filters={filters} />
        </>
      )}
      {Array.isArray(page) && (
        <ul className="run-list">
          {page.map((item) => (
            <li key={item.key}>
              <Paper withBorder radius="md" p="md" className="run-item project-item">
                <Anchor href={projectHref(item.key)}>{item.name}</Anchor>
                <span className="muted">{item.runs.toLocaleString()} {item.runs === 1 ? 'run' : 'runs'}</span>
              </Paper>
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}

const isLive = (manifest) =>
  manifest?.state === 'running' &&
  !isStale(manifest) &&
  document.visibilityState === 'visible';

// The next manifest to show: never an older revision of the same run, and
// the previous objects when the data is unchanged, so charts do not redraw;
// a same-revision manifest still brings its `updated_at`, `status`, `ended`
// and `report.live`.
function mergeManifest(previous, next) {
  if (!previous || previous.id !== next.id) return next;
  if (next.revision < previous.revision) return previous;
  if (next.revision > previous.revision) return next;
  // The same data: only the last write and what the run shows (runStatus,
  // which crosses the idle cutoff or comes back on a heartbeat without a
  // new revision) may have changed.
  if (
    previous.has_timing === next.has_timing &&
    previous.updated_at === next.updated_at &&
    previous.status === next.status &&
    previous.ended === next.ended &&
    previous.report.live === next.report.live
  )
    return previous;
  return {
    ...previous,
    has_timing: next.has_timing,
    updated_at: next.updated_at,
    status: next.status,
    ended: next.ended,
    report: previous.report.live === next.report.live
      ? previous.report
      : {...previous.report, live: next.report.live},
  };
}

// One poll chain: at most one manifest request in flight and one timer. It
// polls while the run is live, not stale, and the tab visible, and keeps
// polling after a failed request while the last known manifest is live.
// `polls` counts successful polls, changed or not; `stale` is published when
// polling stops because the run went quiet.
function useManifest(runKey) {
  const [manifest, setManifest] = useState(null);
  const [error, setError] = useState(null);
  const [polls, setPolls] = useState(0);
  const [stale, setStale] = useState(false);
  const [generation, setGeneration] = useState(0);
  const last = useRef(null);
  const refresh = useCallback(() => setGeneration((g) => g + 1), []);
  useEffect(() => {
    let timer = null;
    let inFlight = null;
    const publishStale = () =>
      setStale(last.current?.state === 'running' && isStale(last.current));
    const schedule = () => {
      clearTimeout(timer);
      timer = isLive(last.current) ? setTimeout(tick, POLL_MS) : null;
      publishStale();
    };
    // A scheduled request rechecks visibility and staleness first.
    function tick() {
      timer = null;
      if (isLive(last.current)) poll();
      else publishStale();
    }
    async function poll() {
      if (inFlight) return;
      const controller = new AbortController();
      inFlight = controller;
      try {
        const next = mergeManifest(
          last.current,
          await fetchJson(runPath(runKey), controller.signal),
        );
        if (inFlight !== controller) return;
        last.current = next;
        setManifest(next);
        setError(null);
        setPolls((n) => n + 1);
      } catch (e) {
        if (inFlight !== controller) return;
        setError(e.message);
      } finally {
        if (inFlight === controller) inFlight = null;
      }
      if (!controller.signal.aborted) schedule();
    }
    poll();
    const onVisibility = () => {
      if (document.visibilityState !== 'visible') {
        clearTimeout(timer);
        timer = null;
      } else if (!inFlight && !timer && last.current?.state === 'running') poll();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      inFlight?.abort();
      inFlight = null;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [runKey, generation]);
  return {manifest, error, polls, stale, refresh};
}

// One request at a time: a new or cancelled request supersedes the previous
// one, whose completion is ignored. Request state is cleared on success and
// on failure.
function useRequest() {
  const current = useRef(null);
  const [error, setError] = useState(null);
  const start = useCallback((run, onDone) => {
    current.current?.abort();
    const controller = new AbortController();
    current.current = controller;
    setError(null);
    run(controller.signal).then(
      (value) => {
        if (current.current !== controller) return;
        current.current = null;
        onDone(value);
      },
      (e) => {
        if (current.current !== controller) return;
        current.current = null;
        setError(e);
      },
    );
  }, []);
  const cancel = useCallback(() => {
    current.current?.abort();
    current.current = null;
  }, []);
  const pending = useCallback(() => current.current !== null, []);
  return {start, cancel, error, pending};
}

// The summary of the active scope. Once per successful manifest poll it is
// re-requested if the manifest shows newer data and the server's interval has
// passed. The first completed manifest supersedes any live request with a
// request for the final summary, and a live summary that settles after
// completion is followed by one request for the final summary.
function useSummary(runKey, manifest, polls, scope, onReplaced, program) {
  const [summary, setSummary] = useState(null);
  const request = useRequest();
  const {start, cancel, pending} = request;
  const rid = manifest?.id;
  const scopeKey = rid + '|' + scope + '|' + program;
  // Scopes whose final summary was requested, by trigger; a request made
  // while the manifest is completed is already the final one.
  const finals = useRef({completion: new Set(), settled: new Set()});
  // Read through refs so that only a poll re-evaluates.
  const latest = useRef(null);
  const load = useCallback(() => {
    if (latest.current?.manifest?.state === 'completed')
      finals.current.completion.add(scopeKey);
    start(
      (signal) =>
        fetchJson(
          `${runPath(runKey)}/summary?rid=${rid}&scope=${encodeURIComponent(scope)}&format=${SUMMARY_FORMAT}${program ? '&level=program' : ''}`,
          signal,
        ),
      (body) => setSummary({...body, requested: scopeKey}),
    );
  }, [runKey, rid, scope, start, scopeKey, program]);
  useEffect(() => {
    if (rid === undefined) return;
    load();
    return cancel;
  }, [rid, load, cancel]);
  useEffect(() => {
    if (request.error instanceof ReplacedRun) onReplaced();
  }, [request.error, onReplaced]);
  const received =
    summary?.requested === scopeKey && summary.rid === rid ? summary : null;
  // A summary ahead of the manifest may name benchmarks or series the
  // manifest does not declare yet: show it once a poll catches up.
  const shown = useRef(null);
  if (received && manifest && received.revision <= manifest.revision)
    shown.current = received;
  const current =
    shown.current?.requested === scopeKey && shown.current.rid === rid
      ? shown.current
      : null;
  latest.current = {current: received, load, manifest, scopeKey};
  useEffect(() => {
    const {current, load, manifest, scopeKey} = latest.current;
    if (!manifest || polls === 0) return;
    if (manifest.state === 'completed') {
      if (current?.state !== 'completed' && !finals.current.completion.has(scopeKey))
        load(); // supersedes an in-flight live request
      return;
    }
    if (!current || pending() || manifest.revision <= current.revision) return;
    const eligible =
      Date.now() >= Date.parse(current.computed_at) + current.min_interval * 1000;
    if (eligible) load();
  }, [polls, pending]);
  useEffect(() => {
    const {current, manifest, load, scopeKey} = latest.current;
    if (
      current &&
      current.state !== 'completed' &&
      manifest?.state === 'completed' &&
      !pending() &&
      !finals.current.settled.has(scopeKey)
    ) {
      finals.current.settled.add(scopeKey);
      load();
    }
  }, [received, pending]);
  return {summary: current, received, error: request.error, retry: load};
}

// One page of charts of a benchmark, following continuation cursors, with
// the promoted parameter `promote` (or none). After a failed refresh the
// previous page of the same query stays, marked stale. `total` is the
// page's chart count.
function usePlotPage(runKey, manifest, group, benchmark, window, promote, onReplaced, program) {
  const [page, setPage] = useState(null);
  const [attempt, setAttempt] = useState(0);
  const request = useRequest();
  const {start, cancel, pending} = request;
  const query = new URLSearchParams({
    rid: manifest.id,
    group,
    benchmark,
    offset: window.start,
    // The page size, so a growing last page keeps its query.
    limit: window.size,
    format: PLOTS_FORMAT,
    // Completed pages are immutable. Request the cache variant with keys.
    links: '1',
    levels: '1',
    ...(program && {level: 'program'}),
    ...(promote && {promote}),
  }).toString();
  const revision = manifest.state === 'running' ? manifest.revision : 'final';
  const wanted = useRef(revision);
  wanted.current = revision;
  const load = useCallback(() => {
    const loading = wanted.current;
    start(
      async (signal) => {
        // Each chart gathers its plots, and each plot its rows and error
        // totals over the chunks. All chunks of a page must come from one
        // revision, or a write between them could split a chart; a mixed
        // page is read again.
        for (let attempt = 0; attempt < PAGE_ATTEMPTS; attempt++) {
          const charts = new Map();
          let after = null,
            first = null,
            total = 0,
            mixed = false,
            programOnly = false;
          do {
            const body = await fetchJson(
              `${runPath(runKey)}/plots?${query}${after ? '&after=' + encodeURIComponent(after) : ''}`,
              signal,
            );
            if (body.program_only) {
              programOnly = true;
              if (!program) return {programOnly};
            }
            first ??= body.revision;
            if (body.revision !== first) {
              mixed = true;
              break;
            }
            total = body.total;
            for (const plot of body.plots) {
              if (!charts.has(plot.chart))
                charts.set(plot.chart, {parameters: plot.chart_key, plots: new Map()});
              const {plots} = charts.get(plot.chart);
              if (!plots.has(plot.id))
                plots.set(plot.id, {
                  params: plot.non_scaling_params,
                  kernel: plot.kernel,
                  rows: [],
                  totals: [],
                });
              const entry = plots.get(plot.id);
              for (const row of plot.rows) {
                rowPlot.set(row, plot.id);
                rowRevision.set(row, body.revision);
              }
              entry.rows.push(...plot.rows);
              entry.totals.push(plot.totals);
            }
            after = body.next;
          } while (after);
          if (mixed) continue;
          const gathered = [...charts].sort(([a], [b]) => a - b).map(([, {parameters, plots}]) => {
            const list = [...plots.values()].map((plot) => ({
              ...plot,
              totals: mergeUnitTotals(plot.totals),
            }));
            const {[promote]: _promoted, ...rest} = list[0].params;
            return {
              parameters,
              params: promote ? rest : list[0].params,
              kernel: list[0].kernel,
              plots: list,
            };
          });
          return {charts: gathered, total, programOnly};
        }
        throw new Error('The run kept changing while its page loaded');
      },
      (loaded) => setPage({query, revision: loading, ...loaded}),
    );
  }, [runKey, query, start]);
  // A new query (or Retry) replaces any load in flight.
  useEffect(() => {
    load();
    return cancel;
  }, [load, attempt, cancel]);
  // A new revision never aborts a load of the same query: it finishes, and
  // the page is then compared with the latest revision again.
  useEffect(() => {
    if (pending() || page?.query !== query || page.revision === revision) return;
    load();
  }, [revision, page, query, load, pending]);
  useEffect(() => {
    if (request.error instanceof ReplacedRun) onReplaced();
  }, [request.error, onReplaced]);
  const current = page?.query === query ? page : null;
  return {
    programOnly: !!current?.programOnly,
    charts: current?.charts ?? null,
    total: current?.total,
    error: request.error,
    retry: () => setAttempt((n) => n + 1),
  };
}

function RequestError({what, error, retry, stale = false}) {
  return (
    <p role="alert" className="request-error">
      {stale ? 'Could not refresh ' : 'Could not load '}
      {what}: {error.message}
      {stale && '. Showing older data.'}{' '}
      <Button size="compact-xs" variant="default" onClick={retry}>
        Retry
      </Button>
    </p>
  );
}

// `count` is the benchmark's unpromoted chart count (the manifest's); a
// promoted view counts its charts from its pages.
function HostedBenchmark({runKey, manifest, group, benchmark, count, wide, promote, onReplaced, program, numbered, lockProgram, locked, ...props}) {
  const [promotedCount, setPromotedCount] = useState(null);
  const shown = promote || program ? (promotedCount?.promote === promote ? promotedCount.total : count) : count;
  const window = pageWindow(shown, props.pagination, 6);
  const {charts, total, error, retry, programOnly} = usePlotPage(
    runKey,
    manifest,
    group,
    benchmark,
    window,
    promote,
    onReplaced,
    program,
  );
  useEffect(() => {
    if (programOnly) lockProgram(manifest.id, group, benchmark);
  }, [programOnly, lockProgram, manifest.id, group, benchmark]);
  useEffect(() => {
    if ((promote || program) && total !== undefined) setPromotedCount({promote, total});
  }, [promote, total, program]);
  const failed = error && !(error instanceof ReplacedRun);
  if (!charts)
    return (
      <Paper component="article" className="chart card" withBorder radius="md" p="md">
        {failed ? (
          <RequestError what={benchmark} error={error} retry={retry} />
        ) : (
          <p role="status">Loading {benchmark}</p>
        )}
      </Paper>
    );
  return (
    <div className="hosted-benchmark" data-stale={failed ? 'true' : undefined}>
      {failed && <RequestError what={benchmark} error={error} retry={retry} stale />}
      <Benchmark
        id={benchmark}
        groupId={group}
        charts={charts}
        count={promote || program ? (total ?? shown) : count}
        promote={promote}
        meta={manifest.benchmarks[benchmark]}
        paged
        wide={wide}
        program={program}
        programOnly={programOnly || locked}
        parameterOrder={manifest.param_keys[manifest.benchmark_keys.indexOf(benchmark)].filter(
          (key) => !numbered || !program || !launchLabels.includes(key))}
        {...props}
      />
    </div>
  );
}

// Builds the run's CSV in the browser from plot pages (§6) and saves it as
// `<run key>.csv`. A live run exports a snapshot; if pages were read at
// different revisions, a note says so.
function DownloadCsv({runKey, manifest}) {
  const [state, setState] = useState(null);
  const controller = useRef(null);
  useEffect(() => () => controller.current?.abort(), []);
  // Only the latest attempt updates the state.
  async function download() {
    controller.current?.abort();
    const current = new AbortController();
    controller.current = current;
    const latest = () => controller.current === current && !current.signal.aborted;
    setState({progress: 0});
    try {
      const {chunks, revisions} = await runCsv(
        manifest,
        (query, signal) => fetchJson(`${runPath(runKey)}/plots?${query}`, signal),
        {
          signal: current.signal,
          onProgress: ({plots, of}) => {
            if (latest()) setState({progress: of ? plots / of : 1});
          },
        },
      );
      if (!latest()) return;
      const url = URL.createObjectURL(
        new Blob(chunks, {type: 'text/csv;charset=utf-8'}),
      );
      try {
        const link = document.createElement('a');
        link.href = url;
        link.download = runKey + '.csv';
        link.click();
      } catch (e) {
        URL.revokeObjectURL(url);
        throw e;
      }
      setTimeout(() => URL.revokeObjectURL(url), 0);
      setState(
        revisions[0] !== revisions[1]
          ? {note: `Exported while the run changed (revisions ${revisions[0]}–${revisions[1]})`}
          : null,
      );
      controller.current = null;
    } catch (e) {
      if (!latest()) return;
      setState({
        error: e instanceof ReplacedRun ? 'The run was replaced; reload it' : e.message,
      });
      controller.current = null;
    }
  }
  const busy = state?.progress !== undefined;
  return (
    <>
      <Button size="compact-xs" variant="default" onClick={download} disabled={busy}>
        {busy ? `Preparing CSV ${Math.floor(100 * state.progress)}%` : 'Download CSV'}
      </Button>
      {state?.error && (
        <span role="alert" className="muted">
          CSV failed: {state.error}
        </span>
      )}
      {state?.note && <span className="muted">{state.note}</span>}
    </>
  );
}

export function HostedReport({runKey}) {
  const {manifest, error, polls, stale, refresh} = useManifest(runKey);
  const {scheme, theme} = useChartTheme();
  const [chosen, setChosen] = useState(null);
  const [target, cancelTarget, redirect] = useReportTarget();
  // A point target once its chart is located: {target, chartKey, anchor}.
  const [jump, setJump] = useState(null);
  const [notice, setNotice] = useState(null);
  // The closest view to a point no longer in the report (or not located):
  // its benchmark.
  const fallBack = useCallback((point, located = true) => {
    const {group, name} = point;
    setJump(null);
    redirect(point, {id: benchmarkAnchor(group, name), kind: 'benchmark', group, name});
    setNotice(located
      ? 'The linked point is no longer in this report; showing its benchmark.'
      : 'Could not locate the linked point; showing its benchmark.');
  }, [redirect]);
  const [pages, setPages] = useState(() => new Map());
  // The viewer's promotion choice per benchmark ('' for none); a benchmark
  // without one uses its declared default (promotedParam).
  // Calls are append-only for a run. Keep confirmed limits across
  // pagination, promotion and refresh, and discard them on replacement.
  const [locks, setLocks] = useState(null);
  const lockProgram = useCallback((id, group, name) => {
    const key = JSON.stringify([group, name]);
    setLocks((previous) => {
      const keys = previous?.id === id ? previous.keys : new Set();
      return keys.has(key) ? previous : {id, keys: new Set(keys).add(key)};
    });
  }, []);
  const programOnly = locks?.id === manifest?.id ? locks?.keys : null;
  const {program, setProgram, programs, select} = useLevels(programOnly);
  const [promotions, setPromotions] = useState(() => new Map());
  const rid = manifest?.id;
  const revision = manifest?.revision;
  const completed = manifest?.state === 'completed';
  const targetGroup = target?.group;
  const groupExists = targetGroup === null || manifest?.group_order.includes(targetGroup);
  const targetBenchmark = target && groupExists && targetGroup !== null && manifest?.plots[targetGroup]?.findIndex(
    ([index]) => manifest.benchmark_keys[index] === target.name,
  );
  useEffect(() => {
    if (!target || !rid) return;
    const {kind, group, name, parameters} = target;
    const point = kind === 'point';
    if (kind === 'summary') setNotice(null);
    if (point) setNotice(null);
    if (!groupExists || (kind !== 'summary' && !(targetBenchmark >= 0))) {
      if (completed) {
        cancelTarget(target);
        if (point) setNotice('The linked point is not in this report.');
      }
      return;
    }
    setChosen(group);
    if (kind === 'summary') return;
    setPages((current) => pageContaining(current, JSON.stringify([group]), targetBenchmark, 10));
    if (kind !== 'chart' && !point) return;

    if (!target.program && programOnly?.has(JSON.stringify([group, name]))) {
      setJump(null);
      redirect(target, {kind: 'benchmark', group, name, id: benchmarkAnchor(group, name)});
      return;
    }
    // A point is drawn in its unpromoted chart; a chart link names its
    // promotion, if any.
    select(JSON.stringify([group, name]), !!target.program);
    const promote = point ? null : chartPromote(parameters);
    setPromotions((current) =>
      (current.get(name) ?? null) === (promote ?? '') ? current : new Map(current).set(name, promote ?? ''));
    const controller = new AbortController();
    const query = new URLSearchParams({rid, group, benchmark: name, format: PLOTS_FORMAT, levels: 1,
      ...(promote && {promote}),
      ...(target.program && {level: 'program'}),
      ...(point ? {point: JSON.stringify([target.plot, target.x])} : {locate: parameters})});
    fetchJson(`${runPath(runKey)}/plots?${query}`, controller.signal).then(
      ({index, chart_key: chartKey, program_only: locked}) => {
        if (controller.signal.aborted) return;
        if (locked) {
          lockProgram(rid, group, name);
          return;
        }
        setPages((current) => pageContaining(current, JSON.stringify([group, name]), index, 6));
        if (point)
          setJump({target, chartKey, anchor: chartAnchor(group, name, chartKey, target.unit, target.program)});
      },
      (error) => {
        if (controller.signal.aborted) return;
        // A replaced run: the new manifest's rid locates the target again.
        if (error instanceof ReplacedRun) refresh();
        else if (error.status === 400 || error.status === 404) {
          if (!point) cancelTarget(target);
          else fallBack(target);
        }
        else if (point) fallBack(target, false);
      },
    );
    return () => controller.abort();
  }, [target, cancelTarget, redirect, fallBack, refresh, rid, revision, completed, groupExists, targetBenchmark, runKey, programOnly, lockProgram]);
  const [preferences, setPreferences] = useState(() => new Map());
  const setPreference = useCallback(
    (key, value) =>
      setPreferences((previous) => new Map(previous).set(key, value)),
    [],
  );
  const setPage = useCallback((key, value) => {
    cancelTarget();
    setPages((previous) => new Map(previous).set(key, value));
  }, [cancelTarget]);
  // In declaration order, which numeric-looking keys of an object lose.
  const groups = useMemo(
    () =>
      Object.entries(manifest?.report.groups ?? {})
        .map(([key, {name, headline}]) => ({key, name, headline, id: manifest.group_ids[key]}))
        .sort((a, b) => a.id - b.id),
    [manifest],
  );
  const [overviewKeys, toggleOverview] = useOverviewGroups(groups);
  const group = manifest && (chosen === null || manifest.group_order.includes(chosen)) ? chosen : null;
  const covered = groups
    .filter(({key}) => (group === null ? overviewKeys.has(key) : key === group))
    .map(({id}) => id);
  // The server's own name of the scope, so a warm request needs no database.
  const scope = covered.length ? canonicalScope(covered, groups) : null;
  const {
    summary,
    received,
    error: summaryError,
    retry: retrySummary,
  } = useSummary(runKey, manifest, polls, scope, refresh, program);
  const loadPairs = usePairsLoader(runKey, summary, program);
  // The located point's chart selects it once the summary of the new view
  // has loaded, whose arrival would otherwise drop the selection.
  const ready = summary !== null;
  const request = useMemo(() => {
    if (!jump || jump.target !== target || !ready) return null;
    const {plot, x, series, group, name, unit} = target;
    return {
      anchor: jump.anchor,
      group,
      benchmark: name,
      chartKey: jump.chartKey,
      unit,
      // The row of the plot at x: the point, or the sum of its launches.
      matches: (row, curve) => curve === series && row.x === x && rowPlot.get(row) === plot,
      // A launch sum of the plot at x whose series draws no point (a null
      // sum) opens its details as its status marker does.
      series,
      matchesSum: (row) => Boolean(row.launches) && row.x === x && rowPlot.get(row) === plot,
      done: (found) => {
        cancelTarget(target);
        setJump(null);
        if (!found) setNotice('The linked point is no longer in this chart.');
      },
      // The loaded page lacks the chart, or its plot of `unit`.
      missing: () => fallBack(target),
    };
  }, [jump, target, ready, cancelTarget, fallBack]);
  const restored = target?.kind === 'summary' ? target : null;
  // The link of a summary point to the same point in its benchmark chart.
  const pointHref = useCallback(({point, comparisons}) => {
    const values = manifest?.benchmarks[point.benchmark]?.values;
    const series = values && Object.keys(point.values).find(
      (key) => Object.hasOwn(values, key) && values[key].role === 'simulator_output',
    );
    const plot = comparisons[0]?.plot;
    if (!series || !Number.isSafeInteger(plot) || !manifest.group_order.includes(point.group))
      return null;
    return '#' + pointAnchor(point.group, point.benchmark, plot, point.x,
      comparisons[0].unit, series, program);
  }, [manifest, program]);
  // The launches of a loaded launch sum, page by page, from the revision of
  // its plot page: a page of another revision is discarded.
  const loadLaunches = useCallback(async (row, after, signal) => {
    const query = new URLSearchParams({rid: manifest.id, ...(after && {after})});
    const page = await fetchJson(
      `${runPath(runKey)}/launches/${rowPlot.get(row)}/${row.x}?${query}`,
      signal,
    );
    if (page.revision !== rowRevision.get(row)) throw new LaunchesChanged();
    return page;
  }, [runKey, manifest?.id]);
  const alternateStats = useMemo(() => new Map(
    summary?.alternate_stats?.map(([key, count, stats]) => [key, {count, stats}]),
  ), [summary]);
  const benchmarkStats = useMemo(
    () =>
      new Map(
        (summary?.benchmark_stats ?? []).map(([b, count, stats]) => [
          summary.benchmarks[b],
          {count, stats},
        ]),
      ),
    [summary],
  );
  // The newest point progress of this run seen in any scope's summary, so the
  // progress card keeps it while another scope's summary loads. It names no
  // benchmarks, so it need not wait for the manifest as `summary` does.
  const pointProgress = useRef(null);
  if (
    received?.point_progress &&
    (pointProgress.current?.rid !== received.rid ||
      pointProgress.current.revision <= received.revision)
  )
    pointProgress.current = received;
  useEffect(() => {
    if (manifest) document.title = manifest.report.title;
  }, [manifest]);
  if (!manifest)
    return (
      <main>
        <ReportBreadcrumb title={runKey} />
        <h1>Calibration report</h1>
        <p role={error ? 'alert' : 'status'}>
          {error ?? 'Waiting for report data'}{' '}
          {error && (
            <Button size="compact-xs" variant="default" onClick={refresh}>
              Retry
            </Button>
          )}
        </p>
      </main>
    );
  // What the run shows, resolved once (a legacy manifest has no `status`):
  // the header badge and the progress card agree. Polling keys off the
  // stored state.
  const run = withRunStatus(manifest);
  const live = run.status === 'running';
  const {report, progress} = manifest;
  // Both counts come from one run-wide snapshot, even during a level switch.
  const snapshot = pointProgress.current?.rid === manifest.id ? pointProgress.current : null;
  const configurations = program && snapshot?.program_progress;
  const derived = configurations || snapshot?.point_progress;
  const views = [
    {id: null, name: 'Overview'},
    ...manifest.group_order.map((id) => ({id, name: report.groups[id].name})),
  ];
  const entries = (group === null ? [] : manifest.plots[group] ?? []).map(
    ([b, count]) => ({key: manifest.benchmark_keys[b], count}),
  );
  const benchmarkPageKey = JSON.stringify([group]);
  const benchmarkWindow = pageWindow(entries.length, pages.get(benchmarkPageKey), 10);
  const behind = summary && summary.revision < manifest.revision;
  return (
    <PointProvider
      key={manifest.id}
      benchmarks={manifest.benchmarks}
      groups={report.groups}
      overview={group === null}
      resetKey={JSON.stringify([summary?.revision, group, scope, scheme])}
      request={request}
      pointHref={pointHref}
      dismiss={restored}
      loadLaunches={loadLaunches}
    >
      <main>
        {manifest.project && <ReportBreadcrumb project={manifest.project} title={report.title} />}
        <ReportHeader
          report={report}
          run={run}
          actions={<>
            {Object.values(manifest.benchmarks).some((b) => {
              const ns = Object.values(b.values).filter((s) => s.unit === 'ns');
              return ns.filter((s) => s.role === 'hardware_measurement').length === 1 &&
                ns.filter((s) => s.role === 'simulator_output').length === 1;
            }) && <Anchor size="xs" href={runHref(runKey) + '&timing=dispatch'}>All dispatch sums</Anchor>}
            {manifest.has_timing &&
              <Anchor size="xs" href={runHref(runKey) + '&timing=run&rid=' + manifest.id}>Timing accuracy</Anchor>}
            <DownloadCsv key={manifest.id} runKey={runKey} manifest={manifest} />
          </>}
          status={
            error
              ? 'Update failed: ' + error
              : stale
                ? 'No updates for 30 minutes'
                : 'Updated ' + new Date(manifest.updated_at).toLocaleTimeString()
          }
        >
          {(stale || error || manifest.state === 'failed') && (
            <Button size="compact-xs" variant="default" onClick={refresh}>
              {error ? 'Retry' : 'Refresh'}
            </Button>
          )}
        </ReportHeader>
        {manifest.logical_run && (
          <p className="muted">
            Device {manifest.device_key} · <a href={'?' + new URLSearchParams({
              project: manifest.project.key, run: manifest.logical_run,
            })}>Run overview</a>
          </p>
        )}
        {derived ? (
          <RunProgress
            progress={{
              total: derived.total,
              completed: derived.completed,
              running: derived.running,
              queued: derived.queued,
              unsuccessful: derived.failed,
              started_at: progress?.started_at,
            }}
            live={live}
            unit={configurations ? 'configurations' : 'points'}
          />
        ) : (
          <PendingProgress
            loading={scope !== null && !received && !summaryError}
            total={progress?.points ?? progress?.total ?? 0}
            startedAt={progress?.started_at}
            live={live}
            retry={scope !== null && summaryError ? retrySummary : null}
          />
        )}
        <Tabs
          value={JSON.stringify(group)}
          onChange={(value) => {
            cancelTarget();
            setNotice(null);
            setChosen(JSON.parse(value));
          }}
          className="report-tabs"
        >
          {views.length > 1 && (
            <Tabs.List aria-label="Report views">
              {views.map((view) => (
                <Tabs.Tab key={JSON.stringify(view.id)} value={JSON.stringify(view.id)}>
                  {view.name}
                </Tabs.Tab>
              ))}
            </Tabs.List>
          )}
          <Tabs.Panel value={JSON.stringify(group)}>
            {notice && (
              <p role="status" className="summary-note jump-notice">
                {notice}
              </p>
            )}
            {group === null && (
              <OverviewGroups
                groups={groups}
                selected={overviewKeys}
                toggle={(key) => {
                  cancelTarget();
                  toggleOverview(key);
                }}
              />
            )}
            <Level label="Summary level" program={program} onChange={setProgram} />
            {behind && (
              <p className="summary-note">
                Summary as of {new Date(summary.computed_at).toLocaleTimeString()}
              </p>
            )}
            {summaryError && !(summaryError instanceof ReplacedRun) && (
              <RequestError
                what="the summary"
                error={summaryError}
                retry={retrySummary}
              />
            )}
            {!summary && !summaryError && (
              <p role="status" className="summary-note">
                Loading summary
              </p>
            )}
            {summary && (
              <Summary key={String(program)} program={program}
                summary={summary}
                loadPairs={loadPairs}
                scope={group}
                groups={report.groups}
                named={group === null && overviewKeys.size > 1}
                theme={theme}
                preferences={preferences}
                setPreference={setPreference}
              />
            )}
            {summary?.count === 0 && group === null && (
              <p className="muted">No paired measurements yet.</p>
            )}
            <section className="charts" id="charts" aria-label="Benchmark plots">
              {group !== null && entries.length > 0 && (
                <>
                  <PageControls
                    label="Benchmark"
                    noun="benchmarks"
                    count={entries.length}
                    window={benchmarkWindow}
                    sizes={benchmarkPageSizes}
                    onChange={(value) => setPage(benchmarkPageKey, value)}
                  />
                  {entries
                    .slice(benchmarkWindow.start, benchmarkWindow.end)
                    .map(({key, count}) => {
                      const pageKey = JSON.stringify([group, key]);
                      const summed = programs.has(pageKey);
                      const numbered = manifest.numbered_plots?.some(([g, b]) => g === group && b === key);
                      const promotion = promotedParam(promotions.get(key), manifest.benchmarks[key], summed);
                      return (
                        <HostedBenchmark
                          key={pageKey + summed}
                          program={summed}
                          locked={programOnly?.has(pageKey)}
                          lockProgram={lockProgram}
                          numbered={numbered}
                          onLevel={(value) => {
                            select(pageKey, value);
                            setPage(pageKey, {page: 1, size: pages.get(pageKey)?.size ?? 6});
                          }}
                          runKey={runKey}
                          manifest={manifest}
                          group={group}
                          benchmark={key}
                          count={count}
                          wide={(program === summed ? benchmarkStats : alternateStats).get(key)}
                          promote={summed && numbered && launchLabels.includes(promotion) ? null : promotion}
                          onPromote={(choice) => {
                            cancelTarget();
                            setPromotions((current) => new Map(current).set(key, choice));
                            setPage(pageKey, {page: 1, size: pages.get(pageKey)?.size ?? 6});
                          }}
                          onReplaced={refresh}
                          theme={theme}
                          preferences={preferences}
                          setPreference={setPreference}
                          pagination={pages.get(pageKey)}
                          setPagination={(value) => setPage(pageKey, value)}
                        />
                      );
                    })}
                </>
              )}
            </section>
          </Tabs.Panel>
        </Tabs>
      </main>
    </PointProvider>
  );
}
