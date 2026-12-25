// Timing snapshots are separate from launch points. One document fixes the
// device, measurement protocol and work unit. Times are always nanoseconds.
import {orderedMean, signedError} from '../model.js';
import {csvField} from '../csv.js';

export const metrics = {
  steady: 'Steady cost',
  elapsed: 'Program elapsed',
  first: 'First use',
};
const text = (v) => typeof v === 'string' && v.trim().length > 0;
const positive = (v) => Number.isFinite(v) && v > 0;
const sample = (v) => v === null || Number.isFinite(v);
const series = (a) => Array.isArray(a) && a.every(sample);

export function validateTiming(doc) {
  if (doc?.version !== 1 ||
      !['device', 'protocol', 'reference', 'unit', 'start', 'stop', 'preparation'].every((k) => text(doc[k])) ||
      !Array.isArray(doc.cases) || !doc.cases.length || !Array.isArray(doc.counts) ||
      !doc.counts.length || !doc.counts.every((n, i) => Number.isSafeInteger(n) && n > (doc.counts[i - 1] ?? 0)))
    throw new Error('Expected a version 1 timing report with increasing work counts.');
  if (doc.range != null && (!Array.isArray(doc.range) || doc.range.length !== 2 ||
      !doc.range.every((n) => doc.counts.includes(n)) || doc.range[1] <= doc.range[0]))
    throw new Error('The steady range must name two increasing work counts.');
  const contracts = new Set(), labels = new Set();
  if (doc.counts.length * doc.cases.length > 100000)
    throw new Error('Timing snapshots support up to 100,000 configurations.');
  for (const item of doc.cases) {
    if (![item?.benchmark, item?.label, item?.wait, item?.contract].every(text) ||
        contracts.has(item.contract))
      throw new Error('Each timing case needs a benchmark, label, wait policy and unique contract.');
    contracts.add(item.contract);
    const label = JSON.stringify([item.benchmark, item.label, item.wait]);
    if (labels.has(label)) throw new Error('Duplicate timing case label within a wait policy.');
    labels.add(label);
    for (const side of [item.hardware, item.simulation]) {
      if (side == null) continue;
      if (!text(side.contract) ||
          (side.first != null && !series(side.first)) ||
          (side.batches != null && (!Array.isArray(side.batches) ||
            !side.batches.every((a) => series(a) && a.length === doc.counts.length))) ||
          (side.reason != null && !text(side.reason)) ||
          (side.exclusions != null && (typeof side.exclusions !== 'object' || Array.isArray(side.exclusions) ||
            Object.entries(side.exclusions).some(([k, v]) => !Object.hasOwn(metrics, k) || !text(v)))))
        throw new Error('Invalid timing observations for ' + item.label + '.');
    }
    if (item.markerCosts != null && (!series(item.markerCosts) ||
        !item.markerCosts.every(positive) || item.markerCosts.length !== item.hardware?.batches?.length))
      throw new Error('Marker costs must align with hardware repetitions.');
  }
  return doc;
}

const rank = (sorted, q) => sorted[Math.ceil(q * sorted.length) - 1];
function median(sorted) {
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : sorted[mid - 1] / 2 + sorted[mid] / 2;
}

function estimate(side, metric, low, high) {
  if (!side) return {};
  // Subtract only within an intact process. Taking the difference of two
  // independently aggregated times can produce a different result.
  const samples = metric === 'first' ? side.first : side.batches?.map((a) => {
    if (metric === 'elapsed') return a[high.index];
    const l = a[low.index], h = a[high.index];
    return positive(l) && positive(h) ? (h - l) / (high.count - low.count) : null;
  });
  if (!samples?.length) return {};
  if (samples.some((v) => v === null)) return {reason: 'Missing observation'};
  if (!samples.every(positive)) return {reason: metric === 'steady' ? 'Invalid increment' : 'Invalid duration'};
  const sorted = [...samples].sort((a, b) => a - b);
  return {value: median(sorted), low: rank(sorted, .1), high: rank(sorted, .9), samples};
}

function result(side, expected, metric, lo, hi) {
  if (side && side.contract !== expected) return {reason: 'Incompatible contract'};
  const summary = estimate(side, metric, lo, hi);
  const reason = side?.reason ?? side?.exclusions?.[metric] ?? summary.reason;
  return {...summary, reason};
}

export function timingRows(doc, metric) {
  if (metric === 'steady' && !doc.range) return [];
  const endpoint = (count) => ({index: doc.counts.indexOf(count), count});
  const low = metric === 'steady' && endpoint(doc.range[0]);
  const counts = metric === 'elapsed' ? doc.counts : [metric === 'first' ? 1 : doc.range[1]];
  return doc.cases.flatMap((item) => counts.map((n) => {
    const high = endpoint(n);
    const hw = result(item.hardware, item.contract, metric, low, high);
    const sim = result(item.simulation, item.contract, metric, low, high);
    const e = signedError(hw.value, sim.value);
    const reason = hw.reason ?? (!hw.value ? 'No hardware measurement' :
      sim.reason ?? (!sim.value ? 'No prediction' : !Number.isFinite(e) ? 'Invalid error' : null));
    const row = {item, n, hw, sim, reason, key: JSON.stringify([item.contract, n]),
      error: reason ? null : e, delta: reason ? null : sim.value - hw.value};
    if (metric === 'steady' && hw.samples) {
      const difference = (control) => median(control.map((v, i) =>
        Math.abs(signedError(hw.samples[i], v))).sort((a, b) => a - b));
      if (item.markerCosts) row.markerDifference = difference(item.markerCosts);
      if (low.index > 0) {
        const check = estimate(item.hardware, metric, endpoint(doc.counts[low.index - 1]), low);
        if (check.samples) row.rangeDifference = difference(check.samples);
      }
    }
    return row;
  }));
}

// Average, P50 and P90 all give one vote to each eligible comparison.
// Nearest rank matches errorPercentiles in the original summary.
export function timingStats(rows) {
  const errors = rows.map((r) => r.error).filter(Number.isFinite).sort((a, b) => a - b);
  const abs = errors.map(Math.abs).sort((a, b) => a - b);
  const counts = {planned: rows.length, paired: errors.length};
  if (!errors.length) return counts;
  return {...counts, average: orderedMean(abs), p50: rank(abs, .5), p90: rank(abs, .9),
    bias: median(errors), over15: abs.filter((v) => v > 50).length, over2: abs.filter((v) => v > 100).length};
}

export function compareTimings(current, prior, metric, select) {
  for (const key of ['protocol', 'device', 'unit', 'reference', 'start', 'stop', 'preparation',
    ...(metric === 'steady' ? ['range'] : [])])
    if (JSON.stringify(current[key]) !== JSON.stringify(prior[key]))
      throw new Error('Cannot compare different ' + key + ' values.');
  const index = (doc) => new Map(timingRows(doc, metric).filter(select).map((r) =>
    [JSON.stringify([r.item.benchmark, r.item.wait, r.key]), r]));
  const now = index(current), before = index(prior);
  const a = [], b = [];
  let onlyNow = 0, excluded = 0;
  for (const [key, row] of now) {
    const old = before.get(key);
    if (!old) onlyNow++;
    else if (row.reason || old.reason || old.hw.value !== row.hw.value) excluded++;
    else {
      a.push(old);
      b.push(row);
    }
  }
  return {before: timingStats(a), after: timingStats(b), onlyNow, onlyBefore: before.size - a.length - excluded, excluded};
}

export function timingCsv(doc, metric, rows) {
  const header = ['device', 'protocol', 'reference', 'work_unit', 'start', 'stop', 'preparation', 'metric',
    'benchmark', 'case', 'wait', 'contract', 'hardware_contract', 'simulation_contract', 'from', 'to',
    'hardware_ns', 'p10_ns', 'p90_ns', 'prediction_ns', 'delta_ns', 'signed_percent', 'absolute_percent',
    'status', 'reason', 'counts', 'hardware_samples_ns', 'simulation_samples_ns', 'marker_costs_ns'];
  return [header, ...rows.map(({item, n, hw, sim, delta, error, reason}) => [
    doc.device, doc.protocol, doc.reference, doc.unit, doc.start, doc.stop, doc.preparation, metric,
    item.benchmark, item.label, item.wait, item.contract, item.hardware?.contract, item.simulation?.contract,
    metric === 'steady' ? doc.range[0] : null, n, hw.value, hw.low, hw.high, sim.value, delta,
    error, error === null ? null : Math.abs(error), reason ? 'unscored' : 'paired', reason,
    JSON.stringify(doc.counts), ...[item.hardware, item.simulation].map((s) =>
      JSON.stringify(metric === 'first' ? s?.first : s?.batches)), JSON.stringify(item.markerCosts),
  ])].map((line) => line.map(csvField).join(',') + '\r\n').join('');
}
