import {Level, useLevels} from './Level.jsx';
import {
  MantineProvider,
  Tabs,
  createTheme,
  localStorageColorSchemeManager,
  useComputedColorScheme,
} from '@mantine/core';
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
} from 'react';
import {Benchmark, Summary} from './Charts.jsx';
import {DeviceReport} from './DeviceReport.jsx';
import {HostedReport, RunList} from './Hosted.jsx';
import {ReportHeader, RunProgress, SiteHeader, useChartTheme} from './Layout.jsx';
import {PointProvider} from './PointDetails.jsx';
import {KERNEL_LAUNCH_LIMIT, chartPromote, groupCharts, indexReport, launchLabels, programParams, programRows, promotedParam} from './model.js';
import {OverviewGroups, useOverviewGroups} from './OverviewGroups.jsx';
import {PageControls, pageContaining, pageWindow} from './Pagination.jsx';
import {benchmarkAnchor, useReportTarget} from './ReportLinks.jsx';

const TimingPage = lazy(() => import('./timing/TimingReport.jsx'));
const emptyView = {pairs: [], benchmarks: []};
const benchmarkPageSizes = [5, 10, 20, 50];
const storageKey = 'calibration-report-theme';
const colorManager = localStorageColorSchemeManager({key: storageKey});
const mantineTheme = createTheme({
  primaryColor: 'teal',
  fontFamily: 'Inter, system-ui, sans-serif',
  defaultRadius: 'sm',
});

export function useReport() {
  const [state, setState] = useState({
    snapshot: null,
    revision: 0,
    waiting: true,
  });
  useEffect(() => {
    let stopped = false,
      timer,
      live = false;
    const controller = new AbortController();
    async function refresh() {
      try {
        const response = await fetch('./data.json', {
          cache: 'no-store',
          signal: controller.signal,
        });
        if (!response.ok) throw new Error('Data unavailable');
        const raw = await response.json();
        const report = {
          ...raw.report,
          groups: raw.report?.groups ?? raw.groups,
        };
        const snapshot = {...raw, report, data: raw.data ?? raw.points};
        const signature = JSON.stringify([
          report.groups,
          snapshot.benchmarks,
          snapshot.data,
        ]);
        live = report.live === true;
        if (!stopped)
          setState((previous) => {
            const same = signature === previous.signature;
            if (same) {
              snapshot.report.groups = previous.snapshot.report.groups;
              snapshot.benchmarks = previous.snapshot.benchmarks;
              snapshot.data = previous.snapshot.data;
            }
            return {
              snapshot,
              signature,
              revision: previous.revision + (same ? 0 : 1),
              waiting: false,
            };
          });
      } catch (error) {
        if (!stopped && error.name !== 'AbortError')
          setState((previous) => ({...previous, waiting: true}));
      }
      if (!stopped && live) timer = setTimeout(refresh, 10000);
    }
    refresh();
    return () => {
      stopped = true;
      controller.abort();
      clearTimeout(timer);
    };
  }, []);
  return state;
}
export function Report({snapshot, revision = 0, waiting = false}) {
  const {report, benchmarks, data, progress} = snapshot;
  const [chosenGroup, setGroup] = useState(undefined);
  const [target, cancelTarget, redirect] = useReportTarget();
  const [pages, setPages] = useState(() => new Map());
  const setPage = useCallback((key, value) => {
    cancelTarget();
    setPages((previous) => new Map(previous).set(key, value));
  }, [cancelTarget]);
  const [preferences, setPreferences] = useState(() => new Map());
  const setPreference = useCallback(
    (key, value) =>
      setPreferences((previous) => new Map(previous).set(key, value)),
    [],
  );
  const {scheme, theme} = useChartTheme();
  const index = useMemo(
    () => indexReport(data, benchmarks),
    [data, benchmarks],
  );
  const {totals, programOnly} = useMemo(() => {
    const sums = programRows(data);
    const programOnly = new Set();
    for (const row of sums)
      if (row.launchCount > KERNEL_LAUNCH_LIMIT)
        programOnly.add(JSON.stringify([row.group, row.benchmark]));
    return {totals: indexReport(sums, benchmarks), programOnly};
  }, [data, benchmarks]);
  const {program, setProgram, programs, select} = useLevels(programOnly);
  const summaries = program ? totals : index;
  const {pairs} = summaries;
  const isProgram = (group, benchmark) => programs.has(JSON.stringify([group, benchmark.id]));
  const curve = (group, benchmark) =>
    isProgram(group, benchmark)
      ? totals.groups.get(group)?.benchmarks.find((b) => b.id === benchmark.id) ?? benchmark
      : benchmark;
  const groupIds = [...index.groups.keys()];
  const collapsed = (group, benchmark) => isProgram(group, benchmark) &&
    benchmark.plots.every(({params}) => programParams(params) !== params);
  // The viewer's promotion choice per benchmark ('' for none); a benchmark
  // without one uses its declared default (promotedParam).
  const [promotions, setPromotions] = useState(() => new Map());
  const promotion = (group, benchmark) => {
    const key = promotedParam(promotions.get(benchmark.id), benchmarks[benchmark.id], isProgram(group, benchmark));
    return collapsed(group, benchmark) && launchLabels.includes(key) ? null : key;
  };
  // The charts of each benchmark of each group, under its promotion.
  const charts = useMemo(() => {
    const all = new Map();
    for (const [groupId, view] of index.groups)
      for (const benchmark of view.benchmarks)
        all.set(
          JSON.stringify([groupId, benchmark.id]),
          groupCharts(
            curve(groupId, benchmark).plots,
            promotion(groupId, benchmark),
          ),
        );
    return all;
  }, [index, promotions, benchmarks, programs, totals]);
  // Clamp every remembered page on a live update, including inactive views.
  // Persist the clamp so later growth does not unexpectedly restore an old page.
  useEffect(() => {
    setPages((previous) => {
      let next = previous;
      for (const [key, settings] of previous) {
        const [groupId, benchmarkId] = JSON.parse(key);
        const view = index.groups.get(groupId) ?? emptyView;
        const count =
          benchmarkId === undefined
            ? view.benchmarks.length
            : (charts.get(key)?.length ?? 0);
        const {page} = pageWindow(count, settings, settings.size);
        if (page !== settings.page) {
          if (next === previous) next = new Map(previous);
          next.set(key, {...settings, page});
        }
      }
      return next;
    });
  }, [index, charts]);
  const group =
    (chosenGroup === null && pairs.length) || groupIds.includes(chosenGroup)
      ? chosenGroup
      : pairs.length
        ? null
        : groupIds[0];
  const overview = group === null;
  useEffect(() => {
    if (chosenGroup !== group) setGroup(group);
  }, [chosenGroup, group]);
  useEffect(() => {
    if (!target) return;
    const {group, kind, name, parameters} = target;
    const view = index.groups.get(group);
    if (kind === 'summary') {
      if ((group === null ? pairs : view?.pairs)?.length) setGroup(group);
      else if (report.live !== true) cancelTarget(target);
      return;
    }
    const i = view?.benchmarks.findIndex((benchmark) => benchmark.id === name) ?? -1;
    if (i === -1) {
      if (report.live !== true) cancelTarget(target);
      return;
    }
    setGroup(group);
    if (kind === 'chart' && !target.program && programOnly.has(JSON.stringify([group, name]))) {
      redirect(target, {kind: 'benchmark', group, name, id: benchmarkAnchor(group, name)});
      return;
    }
    // A chart link names its promotion, if any.
    const promote = kind === 'chart' ? chartPromote(parameters) : null;
    if (kind === 'chart')
      setPromotions((current) =>
        (current.get(name) ?? null) === (promote ?? '') ? current : new Map(current).set(name, promote ?? ''));
    if (kind === 'chart') select(JSON.stringify([group, name]), !!target.program);
    const targetView = target.program ? totals.groups.get(group) : view;
    const j = kind === 'chart'
      ? groupCharts(targetView?.benchmarks.find((b) => b.id === name)?.plots ?? [], promote).findIndex(
          (chart) => chart.parameters === parameters,
        )
      : -1;
    if (kind === 'chart' && j < 0 && report.live !== true) cancelTarget(target);
    setPages((current) => {
      const next = pageContaining(current, JSON.stringify([group]), i, 10);
      return j < 0 ? next : pageContaining(next, JSON.stringify([group, name]), j, 6);
    });
  }, [target, cancelTarget, redirect, index, totals, programOnly, pairs, report.live]);
  const view = index.groups.get(group) ?? emptyView;
  const declaredGroups = useMemo(
    () => Object.entries(report.groups ?? {}).map(([key, {name, headline}]) => ({key, name, headline})),
    [report.groups],
  );
  const [overviewKeys, toggleOverview] = useOverviewGroups(declaredGroups);
  const overviewPairs = useMemo(
    () =>
      overviewKeys.size === declaredGroups.length
        ? pairs
        : pairs.filter((pair) => overviewKeys.has(pair.group)),
    [pairs, declaredGroups, overviewKeys],
  );
  const groupPairs = overview ? overviewPairs : summaries.groups.get(group)?.pairs ?? [];
  const benchmarkPageKey = JSON.stringify([group]);
  const benchmarkWindow = pageWindow(
    view.benchmarks.length,
    pages.get(benchmarkPageKey),
    10,
  );
  const views = groupIds.map((id) => ({id, name: report.groups[id].name}));
  if (pairs.length) views.unshift({id: null, name: 'Overview'});
  useEffect(() => {
    document.title = report.title || 'Calibration report';
  }, [report.title]);
  return (
    <PointProvider
      benchmarks={benchmarks}
      groups={report.groups}
      overview={overview}
      resetKey={JSON.stringify([revision, group, overview ? [...overviewKeys] : null, scheme])}
    >
      <main>
        <ReportHeader
          report={report}
          status={
            waiting
              ? 'Waiting for report data'
              : progress?.updated_at
                ? 'Updated ' + new Date(progress.updated_at).toLocaleTimeString()
                : ''
          }
          dataLink="./data.json"
          actions={snapshot.timing && <a href="?timing=file">Timing accuracy</a>}
        />
        <RunProgress progress={progress} live={report.live === true} />
        <Tabs
          value={JSON.stringify(group) ?? 'empty'}
          onChange={(value) => {
            cancelTarget();
            setGroup(JSON.parse(value));
          }}
          className="report-tabs"
        >
          {views.length > 1 && (
            <Tabs.List aria-label="Report views">
              {views.map((view) => (
                <Tabs.Tab
                  key={JSON.stringify(view.id)}
                  value={JSON.stringify(view.id)}
                >
                  {view.name}
                </Tabs.Tab>
              ))}
            </Tabs.List>
          )}
          <Tabs.Panel value={JSON.stringify(group) ?? 'empty'}>
            {overview && (
              <OverviewGroups
                groups={declaredGroups}
                selected={overviewKeys}
                toggle={(key) => {
                  cancelTarget();
                  toggleOverview(key);
                }}
              />
            )}
            <Level label="Summary level" program={program} onChange={setProgram} />
            <Summary program={program}
              pairs={groupPairs}
              scope={group}
              groups={report.groups}
              named={overview && overviewKeys.size > 1}
              theme={theme}
              preferences={preferences}
              setPreference={setPreference}
            />
            {overview && groupPairs.length === 0 && (
              <p className="muted">No paired measurements yet.</p>
            )}
            <section
              className="charts"
              id="charts"
              aria-label="Benchmark plots"
            >
              {!overview && view.benchmarks.length > 0 && (
                <>
                  <PageControls
                    label="Benchmark"
                    noun="benchmarks"
                    count={view.benchmarks.length}
                    window={benchmarkWindow}
                    sizes={benchmarkPageSizes}
                    onChange={(value) => setPage(benchmarkPageKey, value)}
                  />
                  {view.benchmarks
                    .slice(benchmarkWindow.start, benchmarkWindow.end)
                    .map((benchmark) => {
                      const pageKey = JSON.stringify([group, benchmark.id]);
                      return (
                        <Benchmark
                          key={pageKey}
                          id={benchmark.id}
                          groupId={group}
                          charts={charts.get(pageKey)}
                          meta={benchmarks[benchmark.id]}
                          pairs={curve(group, benchmark).pairs}
                          program={programs.has(pageKey)}
                          programOnly={programOnly.has(pageKey)}
                          onLevel={(value) => {
                            select(pageKey, value);
                            setPage(pageKey, {page: 1, size: pages.get(pageKey)?.size ?? 6});
                          }}
                          parameterOrder={collapsed(group, benchmark)
                            ? Object.keys(benchmarks[benchmark.id].params).filter((key) => !launchLabels.includes(key))
                            : undefined}
                          promote={promotion(group, benchmark)}
                          onPromote={(choice) => {
                            cancelTarget();
                            setPromotions((current) => new Map(current).set(benchmark.id, choice));
                            setPage(pageKey, {page: 1, size: pages.get(pageKey)?.size ?? 6});
                          }}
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
function FileReport() {
  const {snapshot, revision, waiting} = useReport();
  return snapshot ? (
    <Report snapshot={snapshot} revision={revision} waiting={waiting} />
  ) : (
    <main>
      <h1>Calibration report</h1>
      <p role="status">Waiting for report data</p>
    </main>
  );
}
// A run and its project keep query-string routes, so copies on static hosts
// still work under a subdirectory.
function LoadedReport() {
  const scheme = useComputedColorScheme('light', {
    getInitialValueInEffect: false,
  });
  useLayoutEffect(() => {
    document.documentElement.dataset.theme = scheme;
  }, [scheme]);
  const query = new URLSearchParams(window.location.search);
  const run = query.get('run');
  const project = query.get('project');
  const timing = query.get('timing');
  return (
    <>
      <SiteHeader />
      {timing ? (
        <Suspense fallback={<main>Loading timing data…</main>}>
          <TimingPage source={timing} run={run} rid={query.get('rid')}/>
        </Suspense>
      ) : run && project ? (
        <DeviceReport projectKey={project} runKey={run} />
      ) : run ? (
        <HostedReport runKey={run} />
      ) : project || import.meta.env.VITE_HOSTED === '1' ? (
        <RunList projectKey={project} />
      ) : (
        <FileReport />
      )}
    </>
  );
}
export default function App() {
  return (
    <MantineProvider
      theme={mantineTheme}
      colorSchemeManager={colorManager}
      defaultColorScheme="auto"
    >
      <LoadedReport />
    </MantineProvider>
  );
}
