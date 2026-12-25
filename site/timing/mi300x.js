// This published revision is the source consumed by MGPUSim v5.8.1.
// The optional overlay is only offered on the corresponding physical run.
export const release = 'd367d0a07b685a21bd332c6f541d39ab0b70833d';
export const referenceURL = 'https://raw.githubusercontent.com/sarchlab/mgpusim/' + release +
  '/gpu_perf_scripts/calibration/release/mi300x-v1.4.json.gz';

export function supportsReference(run, manifest) {
  return run === 'mgpusim-mi300x-v5.8.1' && manifest.project?.key === 'mgpusim' &&
    manifest.device_key === 'MI300X' && manifest.report.description.includes(release);
}

export function readReference(signal) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./reference-worker.js', import.meta.url), {type: 'module'});
    const stop = () => {
      worker.terminate();
      signal.removeEventListener('abort', abort);
    };
    const abort = () => { stop(); reject(signal.reason); };
    signal.addEventListener('abort', abort, {once: true});
    worker.onerror = () => { stop(); reject(new Error('Could not read the hardware reference.')); };
    worker.onmessage = ({data}) => {
      stop();
      if (data.error) reject(new Error(data.error));
      else resolve(data);
    };
    if (signal.aborted) abort();
    else worker.postMessage(referenceURL);
  });
}

// Canonical names and defaults follow the release writer's case_points.
// Numbers use their numeric identity (e.g. 80.0 and 80 match).
const canonical = new Map([
  ['cache_latency', 'pointer_chasing_scalar'], ['cache_latency_vector', 'pointer_chasing_vector'],
  ['strided_access', 'strided_read'], ['strided_store', 'strided_write'], ['vmem_group', 'grouped_memory_access'],
]);
const identity = (group, name, fixed, x) =>
  JSON.stringify([group, name, Object.keys(fixed).sort().map((k) => [k, fixed[k]]), x]);

export function withReference(snapshot, reference) {
  const {rows, manifest} = snapshot;
  const written = new Map(rows.map((r) => [identity(r.group, r.benchmark, r.fixed, r.x), r]));
  const seen = new Set(), planned = [];
  let calls = 0;
  const mismatch = () => { throw new Error('Hardware plan and recorded run disagree. Open recorded cases only.'); };
  if (written.size !== rows.length) mismatch();
  for (const series of reference.series) {
    const name = canonical.get(series.benchmark) ?? series.benchmark;
    const group = series.kind === 'micro' ? 'micro' : 'full';
    const meta = manifest.benchmarks[name];
    if (meta?.scaling_param !== series.axis) mismatch();
    const defaults = Object.fromEntries(Object.keys(meta.params).filter((k) => k !== series.axis)
      .map((k) => [k, '(unspecified)']));
    for (const [x, params, times, kernels] of series.cases) {
      const fixed = {...defaults, ...series.parameters, ...params};
      const key = identity(group, name, fixed, x);
      if (seen.has(key)) mismatch();
      seen.add(key);
      const actual = written.get(key);
      const hardware = times.reduce((s, t) => s + t, 0);
      calls += times.length;
      if (actual) {
        if (actual.hardware !== hardware || actual.calls !== times.length) mismatch();
        planned.push(actual);
        written.delete(key);
      } else {
        planned.push({group, benchmark: name, scaling: series.axis, fixed, x, calls: times.length,
          hardware, simulation: null, reason: 'pending', error: null, plot: 'ref-' + planned.length,
          reference: {times, kernels}});
      }
    }
  }
  if (written.size || planned.length !== manifest.progress.total || calls !== manifest.progress.points) mismatch();
  return {...snapshot, rows: planned, referenceNames: reference.names, written: rows.length};
}
