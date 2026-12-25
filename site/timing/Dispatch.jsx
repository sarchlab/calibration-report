import {Button, Modal} from '@mantine/core';
import {useEffect, useMemo, useRef, useState} from 'react';
import {Summary} from '../Charts.jsx';
import {useChartTheme} from '../Layout.jsx';
import {PageControls, pageWindow} from '../Pagination.jsx';
import {PointProvider} from '../PointDetails.jsx';
import {benchmarkAnchor, runHref} from '../ReportLinks.jsx';
import {csvField} from '../csv.js';
import {API_VERSION, comparisonPairs, displayName, signedError} from '../model.js';
import {download, Scores} from './Scores.jsx';
import {timingStats} from './model.js';
import {supportsReference, readReference, withReference} from './mi300x.js';

const fmt = (v) => v.toLocaleString('en-US');
const us = (v) => Number.isFinite(v) ? Number((v / 1000).toPrecision(6)).toString() : '—';
const pct = (e) => Number.isFinite(e) ? (e > 0 ? '+' : '') + e.toFixed(2) + '%' : '—';
const pageSizes = [10, 25, 50, 100];

async function read(url, signal) {
  const res = await fetch(url, {signal, cache: 'no-cache'});
  if (!res.ok) throw new Error(res.status === 409 ? 'The run changed. Reload to see its replacement.'
    : 'Could not load dispatch data (HTTP ' + res.status + ').');
  return res.json();
}

export function unpack(data, layout) {
  return data.map(([plot, x, calls, hardware, simulation, state]) => {
    const [group, benchmark, scaling, fixed] = layout[plot];
    const error = signedError(hardware, simulation);
    const reason = state ?? (hardware == null ? 'missing reference' : simulation == null ? 'pending'
      : hardware <= 0 || simulation <= 0 || !Number.isFinite(error) ? 'invalid time' : null);
    return {plot, x, calls, hardware, simulation, group, benchmark, scaling, fixed, reason,
      error: reason ? null : error};
  });
}

export async function dispatchSnapshot(run, signal) {
  const base = 'api/' + API_VERSION + '/runs/' + encodeURIComponent(run);
  const manifest = await read(base, signal);
  const endpoint = base + '/dispatch?rid=' + manifest.id;
  const overlay = new URLSearchParams(location.search).get('reference') === 'v1.4';
  if (overlay && !supportsReference(run, manifest))
    throw new Error('This reference belongs to the MI300X v5.8.1 run.');
  const [points, reference] = await Promise.all([read(endpoint, signal), overlay && readReference(signal)]);
  // A live run may append plots. Read the layout last and pin both
  // requests to the same physical run. Parameters never change in place.
  const layout = await read(endpoint + '&layout=1', signal);
  const snapshot = {manifest, endpoint, revision: points.revision, rows: unpack(points.data, layout.data)};
  return reference ? withReference(snapshot, reference) : snapshot;
}

function exportRows(rows) {
  const header = ['group', 'benchmark', 'parameters', 'scaling_param', 'x', 'dispatches',
    'hardware_ns', 'simulation_ns', 'signed_percent', 'absolute_percent', 'status'];
  return [header, ...rows.map((r) => [r.group, r.benchmark, JSON.stringify(r.fixed), r.scaling,
    r.x, r.calls, r.hardware, r.simulation, r.error, r.reason ? null : Math.abs(r.error), r.reason ?? 'paired'])]
    .map((row) => row.map(csvField).join(',') + '\r\n').join('');
}

const bands = [
  ['≤10%', '--completed'], ['10–50%', '--chart-hardware'], ['>50%', '--failed'],
  ['Unscored', '--running'], ['Pending', '--pending'],
];
function band(row) {
  if (row.reason) return ['queued', 'pending', 'running'].includes(row.reason) ? 4 : 3;
  return Math.abs(row.error) <= 10 ? 0 : Math.abs(row.error) <= 50 ? 1 : 2;
}

// A cell per configuration, even when many have identical timings. The
// adjacent paged table provides keyboard access and the precise values.
function Coverage({rows, select, scheme}) {
  const canvas = useRef(null);
  const [hover, setHover] = useState(null);
  const cols = Math.ceil(Math.sqrt(rows.length * 4));
  const height = Math.ceil(rows.length / cols);
  const totals = useMemo(() => {
    const ns = bands.map(() => 0);
    for (const r of rows) ns[band(r)]++;
    return ns;
  }, [rows]);
  useEffect(() => {
    const ctx = canvas.current.getContext('2d');
    const style = getComputedStyle(canvas.current);
    const colors = bands.map(([, name]) => style.getPropertyValue(name));
    ctx.clearRect(0, 0, cols * 6, height * 6);
    rows.forEach((r, i) => {
      ctx.fillStyle = colors[band(r)];
      ctx.fillRect(i % cols * 6, Math.floor(i / cols) * 6, 5, 5);
    });
  }, [rows, cols, height, scheme]);
  const hit = (event) => {
    const rect = canvas.current.getBoundingClientRect();
    return rows[Math.floor((event.clientY - rect.top) * height / rect.height) * cols +
      Math.floor((event.clientX - rect.left) * cols / rect.width)];
  };
  return (
    <section className="tm-panel tm-map">
      <h2>Configuration map <small>Absolute error</small></h2>
      <div>{bands.map(([label, color], i) =>
        <span key={label}><b style={{background: 'var(' + color + ')'}}/>{label} · {fmt(totals[i])}</span>)}</div>
      <canvas ref={canvas} role="img" aria-label={fmt(rows.length) + ' configurations, one cell per case'}
        width={cols * 6} height={height * 6} style={{maxWidth: cols * 16}}
        onMouseMove={(event) => setHover(hit(event))} onMouseLeave={() => setHover(null)}
        onClick={(event) => { const r = hit(event); if (r) select(r); }}/>
      <p>{hover ? displayName(hover.benchmark) + ' · ' + hover.scaling + ' = ' + hover.x +
        ' · ' + (hover.reason ?? pct(hover.error)) : 'One cell per configuration in table order. Select a cell or row to inspect its dispatches.'}</p>
    </section>
  );
}

function DispatchDetails({row, snapshot, close}) {
  const [points, setPoints] = useState([]);
  const [error, setError] = useState(null);
  const [page, setPage] = useState();
  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      if (row.reference) {
        const counts = new Map();
        setPoints(row.reference.times.map((hardware, i) => {
          const kernel = snapshot.referenceNames[row.reference.kernels[i]];
          const launch = (counts.get(kernel) ?? 0) + 1;
          counts.set(kernel, launch);
          return {id: i, kernel, launch, hardware};
        }));
        return;
      }
      const all = [];
      const url = snapshot.endpoint + '&plot=' + row.plot + '&x=' + encodeURIComponent(row.x);
      let next = null;
      do {
        const part = await read(url + (next ? '&after=' + next : ''), controller.signal);
        if (part.revision !== snapshot.revision)
          throw new Error('The run has advanced. Reload to inspect the new revision.');
        all.push(...part.data);
        next = part.next;
      } while (next);
      if (all.length !== row.calls) throw new Error('Incomplete dispatch data. Please reload.');
      if (!controller.signal.aborted) setPoints(all);
    }
    load().catch((e) => { if (!controller.signal.aborted) setError(e.message); });
    return () => controller.abort();
  }, [row, snapshot]);
  const w = pageWindow(points.length, page, 10);
  return (
    <Modal opened onClose={close} size="xl" title={displayName(row.benchmark) + ' · ' + row.scaling + ' = ' + row.x}>
      <div className="tm-details">
        <p>{Object.entries(row.fixed).map(([k, v]) => k + ' = ' + v).join(' · ')}</p>
        <strong>Dispatch sum · {us(row.hardware)} µs measured · {us(row.simulation)} µs simulated · {row.reason ?? pct(row.error)}</strong>
        {error ? <p role="alert">{error}</p> : !points.length ? <p role="status">Loading dispatches…</p> : <>
          <p>{fmt(points.length)} dispatches. Index is per kernel. {row.reference
            ? 'Published hardware reference in launch order. Simulation pending.'
            : 'Rows follow stored point order.'}</p>
          <PageControls label="Dispatches" noun="dispatches" count={points.length} window={w} sizes={pageSizes} onChange={setPage}/>
          <div className="tm-scroll"><table>
            <thead><tr><th>Kernel</th><th>Index</th><th>Hardware (µs)</th><th>Simulation (µs)</th><th>Status</th></tr></thead>
            <tbody>{points.slice(w.start, w.end).map((p) => <tr key={p.id}>
              <td>{p.kernel ?? '—'}</td><td>{p.launch ?? '—'}</td><td>{us(p.hardware)}</td><td>{us(p.simulation)}</td>
              <td>{p.reason ?? p.state ?? (p.simulation == null ? 'Pending' : 'Recorded')}</td>
            </tr>)}</tbody>
          </table></div>
        </>}
      </div>
    </Modal>
  );
}

function DispatchCharts({rows, manifest, theme, run}) {
  const [preferences, setPreferences] = useState(new Map([
    [JSON.stringify(['scurve-range', null]), false], [JSON.stringify(['cdf-range', null]), false],
  ]));
  const pairs = useMemo(() => {
    const meta = Object.fromEntries(Object.entries(manifest.benchmarks).map(([name, b]) => [name, {
      ...b, values: {
        hardware: {name: 'Hardware sum', unit: 'ns', role: 'hardware_measurement'},
        simulation: {name: 'Simulation sum', unit: 'ns', role: 'simulator_output'},
      },
    }]));
    return comparisonPairs(rows.filter((r) => !r.reason).map((r) => ({
      group: r.group, benchmark: r.benchmark, non_scaling_params: r.fixed, x: r.x,
      meta: meta[r.benchmark], values: {hardware: r.hardware, simulation: r.simulation},
    })), meta);
  }, [rows, manifest]);
  const groups = manifest.report.groups;
  return <PointProvider groups={groups} benchmarks={manifest.benchmarks} overview>
    <Summary program scope={null} pairs={pairs} groups={groups} theme={theme}
      benchmarkHref={(b) => runHref(run) + '#' + benchmarkAnchor(b.group, b.benchmark)}
      preferences={preferences} setPreference={(k, v) => setPreferences((p) => new Map(p).set(k, v))}/>
  </PointProvider>;
}

export default function Dispatch({run, snapshot}) {
  const {manifest, rows, revision} = snapshot;
  const {scheme, theme} = useChartTheme();
  const query = new URLSearchParams(window.location.search);
  const [benchmark, setBenchmark] = useState(query.get('benchmark') ?? '');
  const [group, setGroup] = useState(query.get('group') ?? '');
  const [status, setStatus] = useState(query.get('status') ?? '');
  const [worst, setWorst] = useState(false);
  const [page, setPage] = useState();
  const [selected, setSelected] = useState(null);
  const filters = JSON.stringify([benchmark, group, status, worst]);
  const included = useMemo(() => {
    const matches = rows.filter((r) => (!benchmark || r.benchmark === benchmark) && (!group || r.group === group)
      && (!status || (status === 'paired' ? !r.reason : !!r.reason)));
    if (worst) matches.sort((a, b) => Math.abs(b.error) - Math.abs(a.error));
    return matches;
  }, [rows, benchmark, group, status, worst]);
  const stats = useMemo(() => timingStats(included), [included]);
  const names = useMemo(() => [...new Set(rows.filter((r) => !group || r.group === group)
    .map((r) => r.benchmark))].sort(), [rows, group]);
  const w = pageWindow(included.length, page, 10);
  useEffect(() => {
    const url = new URL(location.href);
    for (const [k, v] of Object.entries({group, benchmark, status})) {
      if (v) url.searchParams.set(k, v);
      else url.searchParams.delete(k);
    }
    history.replaceState(null, '', url);
    document.title = 'Dispatch sums · ' + manifest.report.title;
    setPage(undefined);
  }, [group, benchmark, status, worst, manifest]);
  const source = new URLSearchParams({run, timing: 'dispatch'});
  if (group) source.set('group', group);
  if (benchmark) source.set('benchmark', benchmark);
  if (status) source.set('status', status);
  if (!snapshot.referenceNames) source.set('reference', 'v1.4');
  const calls = included.reduce((sum, r) => sum + r.calls, 0);
  return (
    <main className="timing">
      <nav className="tm-top">
        <a href={runHref(run)}>← {manifest.report.title}</a>
        {supportsReference(run, manifest) && <a href={'?' + source}>
          {snapshot.referenceNames ? 'Recorded cases only' : 'Include v1.4 hardware for pending cases'}</a>}
        <Button variant="default" size="compact-sm" onClick={() =>
          download('dispatch-' + run + '.csv', 'text/csv', exportRows(included))}>Export CSV</Button>
      </nav>
      <h1>Dispatch sums</h1>
      <p className="tm-sub">{run} · Revision {revision} · {new Date(manifest.updated_at).toLocaleString()}</p>
      <p className="tm-alert">{snapshot.referenceNames && <>Hardware from the published v1.4 plan · {fmt(snapshot.written)} configurations written to this run. </>}
        Dispatch sums exclude host gaps and count overlaps twice. Native elapsed time, first use and steady cost require separate measurements.</p>
      <div className="tm-controls">
        <div role="group" aria-label="Benchmark group">
          {[['', 'All'], ...Object.entries(manifest.report.groups).map(([k, v]) => [k, v.name])].map(([k, label]) =>
            <button key={k} type="button" aria-pressed={k === group} onClick={() => {
              setGroup(k); setBenchmark('');
            }}>{label}</button>)}
        </div>
        <select aria-label="Benchmark" value={benchmark} onChange={(e) => setBenchmark(e.target.value)}>
          <option value="">All benchmarks ({names.length})</option>
          {names.map((b) => <option value={b} key={b}>{displayName(b)}</option>)}
        </select>
        <select aria-label="Coverage" value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="">All cases</option><option value="paired">Paired</option><option value="unpaired">Unscored</option>
        </select>
      </div>
      <p className="tm-sub">{fmt(included.length)} configurations · {fmt(calls)} dispatches · {stats.paired < stats.planned && 'Provisional · '}One vote per paired configuration</p>
      <Scores stats={stats} rows={included} metric="dispatch"/>
      {included.length ? <>
        <Coverage key={'coverage-' + filters} rows={included} select={setSelected} scheme={scheme}/>
        <section className="tm-panel tm-list">
          <div className="tm-heading"><h2>Configurations</h2>
            <button type="button" aria-pressed={worst} onClick={() => setWorst(!worst)}>Largest errors first</button>
          </div>
          <PageControls label="Configurations" noun="configurations" count={included.length} window={w} sizes={pageSizes} onChange={setPage}/>
          <div className="tm-scroll"><table>
            <thead><tr><th>Benchmark</th><th>Scaling value</th><th>Dispatches</th><th>Hardware (µs)</th><th>Simulation (µs)</th><th>Signed error</th></tr></thead>
            <tbody>{included.slice(w.start, w.end).map((r) => (
              <tr key={r.plot + '/' + r.x} onClick={() => setSelected(r)}>
                <td><button type="button">{displayName(r.benchmark)}</button></td>
                <td>{r.scaling} = {r.x}</td><td>{r.calls}</td>
                <td>{us(r.hardware)}</td><td>{us(r.simulation)}</td><td>{r.reason ?? pct(r.error)}</td>
              </tr>
            ))}</tbody>
          </table></div>
        </section>
        {!!stats.paired && <DispatchCharts key={'charts-' + filters} rows={included} manifest={manifest} theme={theme} run={run}/>}
      </> : <p role="status">No matching dispatches.</p>}
      {selected && <DispatchDetails row={selected} snapshot={snapshot} close={() => setSelected(null)}/>}
    </main>
  );
}
