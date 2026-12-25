import {Button, Modal} from '@mantine/core';
import {useEffect, useMemo, useState} from 'react';
import {Benchmark, Summary} from '../Charts.jsx';
import {useChartTheme} from '../Layout.jsx';
import {PointProvider} from '../PointDetails.jsx';
import {API_VERSION, groupCharts, indexReport} from '../model.js';
import {runHref} from '../ReportLinks.jsx';
import {compareTimings, metrics, timingCsv, timingRows, timingStats, validateTiming} from './model.js';
import {example} from './example.js';
import pilot from './pilot.json';
import {download, missing, number, percent, Scores, sign} from './Scores.jsx';
import Dispatch, {dispatchSnapshot} from './Dispatch.jsx';
import './timing.css';

const units = (doc, metric) => metric === 'steady' ? 'µs/' + doc.unit : 'µs';
const time = (ns) => number(ns / 1000);
const keyOf = (row) => row.item.label + ' · ' + row.item.wait;
const link = (params) => '?' + new URLSearchParams(params);

function CaseDetails({row, doc, metric, onClose}) {
  const {item, hw, sim, n, error, delta, reason} = row;
  const unit = units(doc, metric);
  const first = metric === 'first';
  const steady = metric === 'steady';
  return (
    <Modal opened onClose={onClose} size="lg" title={item.benchmark + ' · ' + keyOf(row)}>
      <div className="tm-details">
        <strong>{metrics[metric]} · {unit}</strong>
        {steady && <p>Median of (T({n}) − T({doc.range[0]})) / {n - doc.range[0]} within each process.</p>}
        <dl>
          <div><dt>Hardware median</dt><dd>{time(hw.value)}</dd></div>
          <div><dt>Hardware P10 – P90</dt><dd>{time(hw.low)} – {time(hw.high)}</dd></div>
          <div><dt>Prediction</dt><dd>{time(sim.value)}</dd></div>
          <div><dt>Difference</dt><dd>{delta == null ? missing : sign(delta) + time(delta)}</dd></div>
          <div><dt>Signed error</dt><dd>{percent(error, true)}</dd></div>
        </dl>
        {reason && <p>Unscored · {reason}</p>}
        {row.markerDifference != null && <p>Hardware cross-check · {percent(row.markerDifference)} median paired difference
          from GPU markers. This measures agreement between two hardware methods.</p>}
        {row.rangeDifference != null && <p>Shorter range · {percent(row.rangeDifference)} median paired difference.</p>}
        <small>{doc.start} → {doc.stop}. {doc.preparation}</small>
        {['hardware', 'simulation'].map((key) => {
          const side = item[key];
          const samples = first ? side?.first : side?.batches;
          if (!samples?.length) return null;
          const costs = (key === 'hardware' ? hw : sim).samples;
          return (
            <div className="tm-scroll" key={key}>
              <table>
                <caption>{key === 'hardware' ? 'Hardware' : 'Simulation'} · {samples.length} {samples.length === 1 ? 'repetition' : 'repetitions'} · ns</caption>
                <thead><tr><th>#</th>{first ? <th>Fresh</th> : doc.counts.map((count) => <th key={count}>T({count})</th>)}
                  {steady && <th>ns/{doc.unit}</th>}</tr></thead>
                <tbody>{samples.map((a, i) => <tr key={i}>
                  <td>{i + 1}</td>{(first ? [a] : a).map((v, j) => <td key={j}>{v ?? missing}</td>)}
                  {steady && <td>{number(costs?.[i])}</td>}
                </tr>)}</tbody>
              </table>
            </div>
          );
        })}
      </div>
    </Modal>
  );
}

function Cases({rows, doc, metric, select}) {
  const [limit, setLimit] = useState(24);
  const [worst, setWorst] = useState(false);
  const ranked = worst ? [...rows].sort((a, b) => (Math.abs(b.error) || 0) - (Math.abs(a.error) || 0)) : rows;
  const max = rows.reduce((m, r) => Math.max(m, r.hw.high ?? 0, r.sim.value ?? 0), 0);
  const width = (v) => (v / max) * 100 + '%';
  const elapsed = metric === 'elapsed';
  const unit = units(doc, metric);
  return (
    <section className="tm-panel tm-cases" aria-label="Timing comparisons">
      <div className="tm-heading">
        <h2>{metrics[metric]} <small>{unit}</small></h2>
        <div className="tm-key"><span>Hardware</span><span>Simulation</span></div>
        {rows.some((r) => r.error !== null) &&
          <button type="button" aria-pressed={worst} onClick={() => setWorst(!worst)}>Largest errors first</button>}
      </div>
      <div className="tm-row tm-colheads" aria-hidden="true">
        <span>Case {elapsed && '· count'}</span><span>Duration ({unit})</span>
        <span>Hardware</span><span>Simulation</span><span>Signed error</span>
      </div>
      {ranked.slice(0, limit).map((row) => {
        const {item, n, hw, sim, error, reason} = row;
        return (
          <button type="button" className="tm-row tm-case" key={row.key} onClick={() => select(row)}>
            <span><strong>{item.label}{elapsed && ' · ' + n}</strong>
              <small>{item.benchmark} · {item.wait}</small></span>
            <span className="tm-bars" aria-hidden="true">
              <span>{hw.value && <i style={{width: width(hw.value)}}/>}
                {hw.high > hw.low && <b style={{left: width(hw.low), width: width(hw.high - hw.low)}}/>}</span>
              <span>{sim.value && <i style={{width: width(sim.value)}}/>}</span>
            </span>
            <span><small>Hardware</small>{time(hw.value)}</span>
            <span><small>Simulation</small>{time(sim.value)}</span>
            <span><small>Signed error</small>{percent(error, true)}</span>
            {reason && <span className="tm-reason">{reason}</span>}
          </button>
        );
      })}
      {limit < rows.length && <Button variant="subtle" size="xs" onClick={() => setLimit(limit + 24)}>Show more</Button>}
      <p className="tm-caption">Select a case for repetitions and timing boundaries. Whiskers show hardware P10–P90.
        Positive errors mean the simulation took longer.</p>
    </section>
  );
}

// Reuse the report's distribution, scatter, rank and weighted charts on
// the same eligible population. Never send timing samples to programRows.
function TimingCharts({rows, doc, metric}) {
  const {theme} = useChartTheme();
  const [preferences, setPreferences] = useState(new Map());
  const [pages, setPages] = useState(new Map());
  const setPreference = (key, value) => setPreferences((prev) => new Map(prev).set(key, value));
  const model = useMemo(() => {
    const groups = {timing: {name: metrics[metric]}};
    const unit = units(doc, metric);
    const meta = {
      scaling_param: 'count', params: {count: {unit: doc.unit}, condition: {unit: ''}, wait: {unit: ''}},
      values: {
        hw: {name: 'Hardware', role: 'hardware_measurement', unit},
        sim: {name: 'Simulation', role: 'simulator_output', unit},
      },
    };
    const points = rows.map(({item, n, hw, sim, reason}) => ({
      group: 'timing', benchmark: item.benchmark, x: n, meta,
      non_scaling_params: {condition: item.label, wait: item.wait},
      values: {hw: hw.value ? hw.value / 1000 : null, sim: reason ? null : sim.value / 1000},
    }));
    const benchmarks = Object.fromEntries(points.map((p) => [p.benchmark, meta]));
    const index = indexReport(points, benchmarks);
    return {groups, benchmarks, pairs: index.pairs, curves: index.groups.get('timing')?.benchmarks ?? []};
  }, [rows, doc, metric]);
  return (
    <PointProvider benchmarks={model.benchmarks} groups={model.groups} overview>
      {metric === 'elapsed' && doc.counts.length > 1 && model.curves.map(({id, plots, pairs}) =>
        <Benchmark key={id} id={id} groupId="timing" program meta={model.benchmarks[id]}
          pairs={pairs} charts={groupCharts(plots)} theme={theme}
          preferences={preferences} setPreference={setPreference} pagination={pages.get(id)}
          setPagination={(value) => setPages((prev) => new Map(prev).set(id, value))}/>)}
      <Summary program pairs={model.pairs} groups={model.groups} scope="timing" theme={theme}
        benchmarkHref={() => '#timing-cases'} preferences={preferences} setPreference={setPreference}/>
    </PointProvider>
  );
}

function Comparison({doc, metric, select}) {
  const [older, setOlder] = useState(null);
  const [error, setError] = useState('');
  async function read(event) {
    const file = event.target.files[0];
    if (!file) return;
    setOlder(null);
    setError('');
    try { setOlder(validateTiming(JSON.parse(await file.text()))); }
    catch { setError('Choose a valid timing JSON file.'); }
  }
  let delta, issue;
  if (older) {
    try { delta = compareTimings(doc, older, metric, select); }
    catch (e) { issue = e.message; }
  }
  return (
    <details className="tm-panel tm-compare">
      <summary>Compare with an earlier report</summary>
      <p>Choose a timing JSON from the same protocol and reference. Comparison is local to this browser.</p>
      <input type="file" aria-label="Earlier timing JSON" accept=".json" onChange={read}/>
      {(issue || error) && <p role="alert">{issue || error}</p>}
      {delta && <>
        <p>{delta.after.paired} shared pairs · {delta.onlyBefore} earlier only · {delta.onlyNow} current only · {delta.excluded} excluded</p>
        {delta.after.paired > 0 &&
          <p>Average {percent(delta.before.average)} → {percent(delta.after.average)} · P50 {percent(delta.before.p50)} → {percent(delta.after.p50)}</p>}
      </>}
    </details>
  );
}

export function TimingReport({doc, source, run}) {
  const search = new URLSearchParams(window.location.search);
  const [metric, setMetric] = useState(() => Object.hasOwn(metrics, search.get('metric'))
    ? search.get('metric') : doc.range ? 'steady' : 'elapsed');
  const [wait, setWait] = useState(search.get('wait') || '');
  const [benchmark, setBenchmark] = useState(search.get('benchmark') || '');
  const [caseKey, setCaseKey] = useState(search.get('case'));
  const isPilot = source === 'pilot', isExample = source === 'example';
  const select = (r) => (!wait || r.item.wait === wait) && (!benchmark || r.item.benchmark === benchmark);
  const rows = useMemo(() => timingRows(doc, metric).filter(select), [doc, metric, wait, benchmark]);
  const stats = useMemo(() => timingStats(rows), [rows]);
  const chosen = caseKey && rows.find((r) => r.key === caseKey);
  const waits = [...new Set(doc.cases.map((r) => r.wait))];
  const benchmarks = [...new Set(doc.cases.map((r) => r.benchmark))];
  useEffect(() => {
    document.title = 'Timing accuracy · ' + doc.device;
    const url = new URL(window.location.href);
    for (const [name, value] of Object.entries({metric, wait, benchmark, case: caseKey}))
      if (value) url.searchParams.set(name, value);
      else url.searchParams.delete(name);
    window.history.replaceState(null, '', url);
  }, [metric, wait, benchmark, caseKey, doc]);
  const info = {
    steady: doc.range ? 'One estimate per curve · ' + doc.unit + ' count ' + doc.range.join(' to ') + '.' : '',
    elapsed: 'One elapsed interval per configuration, including the original waits.',
    first: 'One measurement per fresh-start condition. Only direct first-use trials qualify.',
  };
  return (
    <main className="timing">
      <nav className="tm-top">
        {isPilot || isExample ? <div className="tm-switch">
          <a href={link({timing: 'pilot', metric})} aria-current={isPilot ? 'page' : undefined}>Hardware pilot</a>
          <a href={link({timing: 'example', metric})} aria-current={isExample ? 'page' : undefined}>Worked example</a>
        </div> : <a href={run ? runHref(run) : './'}>← Dispatch report</a>}
        <div className="tm-exports">
          <Button variant="default" size="compact-sm" onClick={() =>
            download('timing-' + source + '.json', 'application/json', JSON.stringify(doc, null, 2))}>Timing JSON</Button>
          <Button variant="default" size="compact-sm" onClick={() =>
            download('timing-' + source + '-' + metric + '.csv', 'text/csv', timingCsv(doc, metric, rows))}>Export CSV</Button>
        </div>
      </nav>
      <h1>Timing accuracy</h1>
      <p className="tm-sub">{[run, doc.device, doc.protocol, doc.reference].filter(Boolean).join('   /   ')}</p>
      {isExample && <p className="tm-alert">Synthetic example · All hardware and simulation values are illustrative.</p>}
      {isPilot && <p className="tm-alert">Hardware only · The pilot measured warm batches. Matching simulator intervals and fresh launches are unavailable.</p>}
      <div className="tm-controls">
        <div role="group" aria-label="Timing metric">
          {Object.entries(metrics).map(([id, name]) => <button type="button" key={id}
            aria-pressed={metric === id} onClick={() => { setCaseKey(null); setMetric(id); }}>{name}</button>)}
        </div>
        {benchmarks.length > 1 && <select aria-label="Benchmark" value={benchmark}
          onChange={(e) => setBenchmark(e.target.value)}>
          <option value="">All benchmarks</option>
          {benchmarks.map((name) => <option key={name}>{name}</option>)}
        </select>}
        <select aria-label="Wait policy" value={wait} onChange={(e) => setWait(e.target.value)}>
          <option value="">All wait policies</option>
          {waits.map((name) => <option key={name}>{name}</option>)}
        </select>
      </div>
      <p className="tm-sub">{info[metric]} {stats.paired > 0 && stats.paired < stats.planned && 'Provisional scores.'}</p>
      <Scores rows={rows} metric={metric} stats={stats}/>
      {rows.length > 0 && <div id="timing-cases">
        <Cases key={JSON.stringify([metric, wait, benchmark])} rows={rows} doc={doc} metric={metric}
          select={(r) => setCaseKey(r.key)}/>
      </div>}
      {rows.length === 0 && <p role="status">No matching cases in this view.</p>}
      {chosen && <CaseDetails doc={doc} row={chosen} metric={metric} onClose={() => setCaseKey(null)}/>}
      <Comparison doc={doc} metric={metric} select={select}/>
      {(stats.paired > 0 || metric === 'elapsed') && <TimingCharts key={JSON.stringify([metric, wait, benchmark])} doc={doc} rows={rows} metric={metric}/>}
    </main>
  );
}

async function load(source, run, rid, signal) {
  if (source === 'pilot') return pilot;
  if (source === 'example') return example;
  if (source === 'file') {
    const response = await fetch('./data.json', {cache: 'no-store', signal});
    if (response.ok) return (await response.json()).timing;
  }
  if (source === 'run' && run && rid) {
    const response = await fetch('api/' + API_VERSION + '/runs/' + encodeURIComponent(run) +
      '/timing?rid=' + encodeURIComponent(rid), {cache: 'no-cache', signal});
    if (response.ok) return response.json();
    if (response.status === 409) throw new Error('This run was replaced. Reopen the dispatch report.');
  }
  throw new Error('Timing report unavailable.');
}

export default function TimingPage({source, run, rid}) {
  const [doc, setDoc] = useState(null);
  const [error, setError] = useState(null);
  useEffect(() => {
    const controller = new AbortController();
    const request = source === 'dispatch' && run
      ? dispatchSnapshot(run, controller.signal)
      : load(source, run, rid, controller.signal).then(validateTiming);
    request.then((result) => {
      if (!controller.signal.aborted) setDoc(result);
    }).catch((e) => {
      if (!controller.signal.aborted) setError(e.message);
    });
    return () => controller.abort();
  }, [source, run, rid]);
  if (doc && source === 'dispatch') return <Dispatch run={run} snapshot={doc}/>;
  const message = source === 'dispatch' ? 'Loading all configurations and checking dispatch sums…' : 'Loading timing data…';
  return doc ? <TimingReport doc={doc} source={source} run={source === 'run' ? run : null}/> :
    <main><p role={error ? 'alert' : 'status'}>{error ?? message}</p>
      {error && <a href={run ? runHref(run) + (source === 'dispatch' && location.search.includes('reference=') ? '&timing=dispatch' : '') : './'}>Return to report</a>}</main>;
}
