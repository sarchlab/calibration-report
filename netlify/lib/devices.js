import {
  comparisonPairs, defaultGroups, deviceStatus, errorTotals, signedError,
  errorStats, errorPercentiles, rankingStats, pearsonCorrelations,
} from '../../site/model.js';

// Choose by attempt creation, never by the last heartbeat or finish time.
// A retry contributes progress immediately. Its measurements replace a
// successful attempt only once it too succeeds.
export function deviceRun(attempts) {
  const byDevice = Map.groupBy(attempts, (a) => a.device_key);
  const devices = Array.from(byDevice, ([key, all]) => {
    all.sort((a, b) => b.id - a.id);
    const latest = all[0];
    const success = all.find((a) => a.state === 'completed');
    const active = latest.status === 'running';
    const result = success ?? latest;
    const progress = active ? latest : success ?? latest;
    return {key, latest, result, progress};
  }).sort((a, b) => a.key.localeCompare(b.key));
  const first = attempts.reduce((earlier, a) => earlier.id < a.id ? earlier : a);
  return {
    key: first.logical_run, title: first.title, short_label: first.short_label, id: first.id,
    progress: {started_at: first.progress.started_at}, ...deviceStatus(devices), devices,
  };
}

export function projectRuns(attempts) {
  const seen = new Set();
  const grouped = Map.groupBy(attempts, (a) => a.logical_run);
  const runs = [];
  for (const attempt of attempts) {
    if (!attempt.logical_run) runs.push(attempt);
    else if (!seen.has(attempt.logical_run)) {
      seen.add(attempt.logical_run);
      runs.push(deviceRun(grouped.get(attempt.logical_run)));
    }
  }
  return runs;
}

// A projected card only needs these four fields per observation. Both
// physical and logical cards use this projection on their streamed batches.
export async function appendStats(comparisons, input) {
  for await (const batch of input.batches) {
    for (const {actual, prediction, signedError, unit} of comparisonPairs(batch, input.benchmarks))
      comparisons.push({actual, prediction, signedError, unit});
  }
}

// Reuse the existing chart encoding. Each device/group is a distinct
// series and weighted column, retaining the physical route for drill-down.
export async function appendDevice(target, {device, key}, input, statsOnly = false) {
  const groupIds = new Map();
  for (const [id, group, name] of input.groups) {
    const qualified = JSON.stringify([device, group]);
    groupIds.set(group, qualified);
    target.groups.push([id, qualified, device + ' · ' + name, {device, group, key}]);
  }
  if (statsOnly) return appendStats(target.comparisons, input);
  for await (const batch of input.batches) {
    for (const pair of comparisonPairs(batch, input.benchmarks)) {
      const {group, benchmark, fixed, x, plot, series, launch, non_scaling_params} = pair.point;
      pair.group = groupIds.get(group);
      pair.point = {device, sourceGroup: group, group: pair.group, meta: input.benchmarks[benchmark],
        benchmark, fixed, x, plot, series, launch, non_scaling_params};
      target.comparisons.push(pair);
    }
  }
}

// Project cards require the exact population, but no chart samples, ranks
// for individual dots, weighted distributions or plot/series lookup tables.
export function deviceStats({groups, comparisons}) {
  const units = Map.groupBy(comparisons, (pair) => pair.unit);
  return {
    groups, count: comparisons.length, stats: errorStats(comparisons), percentiles: errorPercentiles(comparisons),
    scatter: Object.fromEntries(Array.from(units, ([unit, pairs]) => [unit, {
      stats: [...rankingStats(pairs), ...errorStats(pairs)], pearson: pearsonCorrelations(pairs),
    }])),
  };
}

// Fixed values are normalized by Postgres, so numeric scale is immaterial
// and distinct integers above 2^53 do not collapse. Include parameter units
// as well as names. A launch is identified by kernel AND occurrence index.
function workload({point, unit}) {
  const {scaling_param, params} = point.meta;
  const axes = [scaling_param, ...Object.keys(point.non_scaling_params).sort()];
  return JSON.stringify([
    unit, point.sourceGroup, point.benchmark, axes.map((key) => [key, params[key].unit]),
    point.fixed, point.x, point.launch?.kernel, point.launch?.index,
  ]);
}

// Match a single simulator output of the unit, even when producers use
// device-specific keys. If a benchmark declares several, require the same
// output key and never form a Cartesian product or guess from missing data.
function output(pair) {
  const key = JSON.parse(pair.id)[1];
  const many = Object.values(pair.point.meta.values)
    .filter((s) => s.role === 'simulator_output' && s.unit === pair.unit).length > 1;
  return {key, many};
}

export function speedups(input, baseline) {
  const references = Map.groupBy(
    input.comparisons.filter((pair) => pair.point.device === baseline), workload,
  );
  const comparisons = [];
  let correct = 0;
  for (const pair of input.comparisons) {
    const {point} = pair;
    if (point.device === baseline) continue;
    const matches = references.get(workload(pair));
    if (!matches) continue;
    const target = output(pair);
    const ref = matches.find((candidate) => {
      const source = output(candidate);
      return (!target.many && !source.many) || source.key === target.key;
    });
    if (!ref) continue;
    const actual = ref.actual / pair.actual;
    const prediction = ref.prediction / pair.prediction;
    const error = signedError(actual, prediction);
    if (!(actual > 0 && prediction > 0 && Number.isFinite(error))) continue;
    if (Math.sign(actual - 1) === Math.sign(prediction - 1)) correct++;
    comparisons.push({
      point, group: point.group, id: '["measured","simulated"]', unit: '×',
      actual, prediction, signedError: error,
    });
  }
  const [count, sum, max] = errorTotals(comparisons);
  const stats = count ? [
    ['Mean symmetric error', (sum / count).toFixed(2) + '%'],
    ['Max symmetric error', max.toFixed(2) + '%'],
    ['Direction accuracy', (100 * correct / count).toFixed(2) + '% (' + correct + '/' + count + ')'],
  ] : [];
  const series = {
    measured: {name: 'Measured speedup', unit: '×'},
    simulated: {name: 'Simulated speedup', unit: '×'},
  };
  return {groups: input.groups, comparisons, stats, baseline, series};
}

export function selectedGroups(attempt, keys, headline) {
  if (keys.length) return attempt.groups.filter((group) => keys.includes(group.key));
  return headline ? defaultGroups(attempt.groups) : attempt.groups;
}
