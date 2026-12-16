import {Button} from '@mantine/core';
import {useEffect, useMemo, useState} from 'react';
import {Summary} from './Charts.jsx';
import {DeviceFilters, useDeviceQuery} from './DeviceFilters.jsx';
import {fetchJson, POLL_MS, runPath} from './Hosted.jsx';
import {ReportBreadcrumb, ReportHeader, RunProgress, useChartTheme} from './Layout.jsx';
import {PointProvider} from './PointDetails.jsx';
import {benchmarkAnchor, pointAnchor, runHref, useReportTarget} from './ReportLinks.jsx';
import {deviceStatus, STALE_MS} from './model.js';
import {fullCharts} from './resample.js';

// Poll only while an attempt is live. Updating the filters cancels the
// previous request. A same-revision heartbeat keeps the chart objects.
function useDeviceSummary(scope, baseline) {
  const path = scope + (baseline ? '&baseline=' + encodeURIComponent(baseline) : '');
  const [state, setState] = useState(null);
  const [error, setError] = useState(null);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    let timer;
    let live = false;
    let loading = false;
    async function load() {
      if (loading) return;
      loading = true;
      try {
        const next = await fetchJson(path, controller.signal);
        if (controller.signal.aborted) return;
        live = next.run.devices.some(({latest}) => latest.status === 'running' &&
          Date.now() - Date.parse(latest.updated_at) <= STALE_MS);
        setState((old) => ({
          ...next, path, scope,
          summary: old?.path === path && old.summary.revision === next.summary.revision
            ? old.summary : next.summary,
        }));
        setError(null);
      } catch (e) {
        if (!controller.signal.aborted) setError(e.message);
      } finally {
        loading = false;
      }
      if (!controller.signal.aborted && live && document.visibilityState === 'visible')
        timer = setTimeout(load, POLL_MS);
    }
    function visibility() {
      clearTimeout(timer);
      if (document.visibilityState === 'visible' && live) load();
    }
    setError(null);
    load();
    document.addEventListener('visibilitychange', visibility);
    return () => {
      controller.abort();
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', visibility);
    };
  }, [path, scope, retry]);
  return {
    ...state, summary: state?.scope === scope ? state.summary : null,
    updating: state?.scope === scope && state.path !== path,
    error, refresh: () => setRetry((n) => n + 1),
  };
}

// The same sampled comparisons as the Overview, at full resolution for
// zoom. A continuation during a retry must never join two attempts.
function useDevicePairs(path, revision) {
  return useMemo(() => {
    let pending;
    async function load() {
      for (let attempt = 0; ; attempt++) {
        try {
          const pages = [await fetchJson(path)];
          while (pages.at(-1).next !== null)
            pages.push(await fetchJson(path + '&offset=' + pages.at(-1).next + '&revision=' + pages[0].revision));
          return fullCharts(pages);
        } catch (e) {
          if (e.status !== 503 || attempt >= 2) throw e;
        }
      }
    }
    return () => pending ??= load().catch((e) => {pending = null; throw e;});
  }, [path, revision]);
}

function DeviceDetails({devices}) {
  return (
    <section className="device-details" aria-label="Device details">
      {devices.map(({key, result, latest}) => (
        <div key={key}>
          <strong>{key}</strong>
          {result.state !== 'completed' && <span>Partial results · {result.ended ?? 'running'}</span>}
          <a href={runHref(result.key)}>Benchmarks and CSV</a>
          {latest.key !== result.key && (
            <a href={runHref(latest.key)}>Latest attempt · {latest.ended ?? 'running'}</a>
          )}
        </div>
      ))}
    </section>
  );
}

export function DeviceReport({projectKey, runKey}) {
  const filters = useDeviceQuery();
  const {program, query, change} = filters;
  const {scheme, theme} = useChartTheme();
  const params = new URLSearchParams({project: projectKey});
  for (const key of ['device', 'group'])
    for (const value of query.getAll(key)) params.append(key, value);
  params.set('level', program ? 'program' : 'kernel');
  const path = runPath(runKey);
  const {run, project, summary, updating, error, refresh} = useDeviceSummary(
    path + '/summary?' + params, query.get('baseline'),
  );
  const pairs = path + '/pairs?' + params;
  const loadPairs = useDevicePairs(pairs, summary?.revision);
  const loadSpeedups = useDevicePairs(
    pairs + '&chart=speedup&baseline=' + encodeURIComponent(summary?.speedup?.baseline ?? ''), summary?.revision,
  );
  const [preferences, setPreferences] = useState(() => new Map());
  const [target] = useReportTarget();
  useEffect(() => {
    document.title = (run?.title ?? runKey) + ' · Calibration Report';
  }, [run?.title, runKey]);
  const groups = useMemo(() => Object.fromEntries(
    (summary?.groups ?? []).map(([, key, name, source]) => [key, {name, ...source}]),
  ), [summary]);
  const devices = useMemo(() => run?.devices.filter(({key}) =>
    !query.has('device') || query.getAll('device').includes(key)) ?? [], [run, query]);
  const status = devices.length ? deviceStatus(devices) : run;
  const progress = program ? summary?.program_progress : summary?.point_progress;
  const pointHref = ({point, comparisons}) => {
    const source = groups[point.group];
    const [pair] = comparisons;
    if (!source || pair.speedup) return null;
    const simulated = Object.keys(point.meta.values).find((key) =>
      point.meta.values[key].role === 'simulator_output');
    return runHref(source.key) + '#' + pointAnchor(source.group, point.benchmark,
      pair.plot, point.x, pair.unit, simulated, program);
  };
  const benchmarkHref = ({group, benchmark}) =>
    runHref(groups[group].key) + '#' + benchmarkAnchor(groups[group].group, benchmark);
  return (
    <PointProvider overview groups={groups} pointHref={pointHref} dismiss={target}
      resetKey={JSON.stringify([params.toString(), summary?.speedup?.baseline, summary?.revision, scheme])}>
      <main>
        <ReportBreadcrumb project={project} title={run?.title ?? runKey} />
        {run && (
          <>
            <ReportHeader report={run} run={status} status={run.key}>
              <Button size="compact-xs" variant="default" onClick={refresh}>Refresh</Button>
            </ReportHeader>
            <DeviceFilters runs={[run]} filters={filters} />
            <DeviceDetails devices={devices} />
          </>
        )}
        {error && <p role="alert">{error} <Button onClick={refresh}>Retry</Button></p>}
        {!summary && !error && <p role="status">Loading summary</p>}
        {progress && (
          <RunProgress progress={{...progress, unsuccessful: progress.failed, started_at: run.progress.started_at}}
            live={status.status === 'running'} unit={program ? 'configurations' : 'points'} />
        )}
        {summary && (
          <Summary program={program} summary={summary} loadPairs={loadPairs} scope={null}
            groups={groups} named theme={theme} preferences={preferences}
            setPreference={(key, value) => setPreferences((old) => new Map(old).set(key, value))}
            benchmarkHref={benchmarkHref}
            speedup={{devices: devices.map((d) => d.key), loadPairs: loadSpeedups, updating: updating && !error,
              select: (key) => change('baseline', [key])}} />
        )}
        {summary?.count === 0 && <p className="muted">No paired measurements yet.</p>}
      </main>
    </PointProvider>
  );
}
