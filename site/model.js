// The comparisons among `series` ([id, {name, unit, role}] entries): each
// simulator series against the one hardware series of its unit, if exactly
// one exists.
export function seriesComparisons(series) {
  const hardware = series.filter(
    ([, value]) => value.role === 'hardware_measurement',
  );
  const matches = [];
  for (const [id, simulated] of series) {
    if (simulated.role !== 'simulator_output') continue;
    const references = hardware.filter(
      ([, value]) => value.unit === simulated.unit,
    );
    if (references.length !== 1) continue;
    const [reference, measured] = references[0];
    matches.push({
      reference,
      id,
      unit: simulated.unit,
      pairId: JSON.stringify([reference, id]),
      name: simulated.name + ' vs. ' + measured.name,
    });
  }
  return matches;
}

export function comparisonPairs(rows, benchmarks) {
  const pairs = [];
  const comparisons = new Map();
  for (const point of rows) {
    if (!comparisons.has(point.benchmark))
      comparisons.set(
        point.benchmark,
        seriesComparisons(Object.entries(benchmarks[point.benchmark].values)),
      );
    for (const {reference, id, unit, pairId, name} of comparisons.get(
      point.benchmark,
    )) {
      const actual = point.values[reference];
      const prediction = point.values[id];
      if (
        !Number.isFinite(actual) ||
        actual <= 0 ||
        !Number.isFinite(prediction) ||
        prediction <= 0
      )
        continue;
      pairs.push({
        point,
        group: point.group,
        actual,
        prediction,
        signedError: signedError(actual, prediction),
        unit,
        id: pairId,
        name,
      });
    }
  }
  return pairs.filter((p) => Number.isFinite(p.signedError));
}

// The absolute signed errors of `pairs` as mergeable totals: [count, sum,
// max]. errorStats formats them; a chart drawn from several sources (a
// paged plot, a promoted chart) merges theirs with mergeErrorTotals.
export function errorTotals(pairs) {
  let total = 0,
    max = 0;
  for (const pair of pairs) {
    const error = Math.abs(pair.signedError);
    total += error;
    max = Math.max(max, error);
  }
  return [pairs.length, total, max];
}

export function mergeErrorTotals(list) {
  return list.reduce(
    ([count, total, max], [n, sum, most]) => [count + n, total + sum, Math.max(max, most)],
    [0, 0, 0],
  );
}

// Adds the comparison pairs of one point (as comparisonPairs makes them,
// `comparisons` from seriesComparisons) to unitErrorTotals-shaped `totals`.
export function addPointErrors(totals, point, comparisons) {
  for (const {reference, id, unit} of comparisons) {
    const actual = point.values[reference];
    const prediction = point.values[id];
    if (!Number.isFinite(actual) || actual <= 0 || !Number.isFinite(prediction) || prediction <= 0)
      continue;
    const error = signedError(actual, prediction);
    if (!Number.isFinite(error)) continue;
    const [n, sum, max] = totals[unit] ?? [0, 0, 0];
    totals[unit] = [n + 1, sum + Math.abs(error), Math.max(max, Math.abs(error))];
  }
  return totals;
}

// errorTotals of `pairs` by unit, keyed by unit (producer-chosen).
export function unitErrorTotals(pairs) {
  const totals = Object.create(null);
  for (const [unit, unitPairs] of Map.groupBy(pairs, (pair) => pair.unit))
    totals[unit] = errorTotals(unitPairs);
  return totals;
}

// unitErrorTotals merged over `list` (of the same or different plots).
export function mergeUnitTotals(list) {
  const merged = Object.create(null);
  for (const totals of list)
    for (const [unit, value] of Object.entries(totals ?? {}))
      merged[unit] = mergeErrorTotals([merged[unit] ?? [0, 0, 0], value]);
  return merged;
}

export function totalStats([count, total, max]) {
  if (!count) return [];
  return [
    ['Average error', (total / count).toFixed(2) + '%'],
    ['Max error', max.toFixed(2) + '%'],
  ];
}

// The names totalStats gives, which the summary shows under its S-curve
// only, though its per-unit statistics carry them too (for /stats).
export const errorStatNames = new Set(['Average error', 'Max error']);

export function errorStats(pairs) {
  return totalStats(errorTotals(pairs));
}

// The rank of each of `values` among them, 1 for the smallest; tied values
// share their average rank. One sort.
export function averageRanks(values) {
  const count = values.length;
  const order = new Uint32Array(count);
  for (let i = 0; i < count; i++) order[i] = i;
  order.sort((a, b) => values[a] - values[b]);
  const ranks = new Float64Array(count);
  for (let start = 0; start < count;) {
    let end = start + 1;
    while (end < count && values[order[end]] === values[order[start]]) end++;
    const rank = (start + end + 1) / 2;
    for (let i = start; i < end; i++) ranks[order[i]] = rank;
    start = end;
  }
  return ranks;
}

// `pairs` (all of one unit) as new pair objects with the ranks of
// their measured and simulated values among all of them (rank card).
export function rankPairs(pairs) {
  const measured = averageRanks(pairs.map((pair) => pair.actual));
  const simulated = averageRanks(pairs.map((pair) => pair.prediction));
  return pairs.map((pair, i) => ({
    ...pair,
    measuredRank: measured[i],
    simulatedRank: simulated[i],
  }));
}

// Pearson's correlation of `xs` and `ys`, or null for under two values or
// an axis without spread (all its values equal, detected exactly). Each axis
// is first scaled by a power of two near its largest magnitude, which is
// exact, so a huge or tiny scale neither overflows nor underflows, then
// centred on its first value, exact for nearby values, so closely spaced
// values keep their differences; r = cov / (√vx · √vy).
export function pearson(xs, ys) {
  const count = xs.length;
  if (count < 2) return null;
  // The axis scaled to magnitudes below 2 and centred on its first value,
  // or null.
  const prepare = (values) => {
    let min = values[0],
      max = values[0];
    for (let i = 1; i < count; i++) {
      if (values[i] < min) min = values[i];
      if (values[i] > max) max = values[i];
    }
    if (!(max > min) || !Number.isFinite(min) || !Number.isFinite(max)) return null;
    // 2^-k in two factors, each finite even for subnormal or huge values.
    const k = Math.floor(Math.log2(Math.max(Math.abs(min), Math.abs(max))));
    const a = 2 ** -Math.trunc(k / 2);
    const b = 2 ** -(k - Math.trunc(k / 2));
    const reference = values[0] * a * b;
    const centred = new Float64Array(count);
    for (let i = 0; i < count; i++) centred[i] = values[i] * a * b - reference;
    return centred;
  };
  const x = prepare(xs);
  const y = prepare(ys);
  if (!x || !y) return null;
  let xMean = 0,
    yMean = 0;
  for (let i = 0; i < count; i++) {
    xMean += x[i];
    yMean += y[i];
  }
  xMean /= count;
  yMean /= count;
  let covariance = 0,
    xVariance = 0,
    yVariance = 0;
  for (let i = 0; i < count; i++) {
    const dx = x[i] - xMean;
    const dy = y[i] - yMean;
    covariance += dx * dy;
    xVariance += dx * dx;
    yVariance += dy * dy;
  }
  const denominator = Math.sqrt(xVariance) * Math.sqrt(yVariance);
  if (!(denominator > 0) || !Number.isFinite(denominator)) return null;
  // Rounding may carry |r| just past 1.
  return Math.max(-1, Math.min(1, covariance / denominator));
}

// The natural log of positive `value` relative to positive `reference`,
// ln(value / reference), precise when the two are close: Pearson's r is
// the same for any log base and reference, and absolute logs of close
// values could round to one number.
const relativeLog = (value, reference) =>
  Math.abs(value - reference) <= reference / 2
    ? Math.log1p((value - reference) / reference)
    : Math.log(value) - Math.log(reference);

// Pearson's r of the measured and simulated values of `pairs`: [of their
// logs, of the raw values]. The log one skips non-positive values, which
// comparisonPairs never pairs anyway.
export function pearsonCorrelations(pairs) {
  const positive = pairs.filter((pair) => pair.actual > 0 && pair.prediction > 0);
  const logs = (key) => positive.map((pair) => relativeLog(pair[key], positive[0][key]));
  return [
    pearson(logs('actual'), logs('prediction')),
    pearson(
      pairs.map((pair) => pair.actual),
      pairs.map((pair) => pair.prediction),
    ),
  ];
}

// The scatter card's statistics from pearsonCorrelations (a summary's
// `scatter[unit].pearson`); none when a summary lacks them.
export function correlationStats(pearsonValues) {
  if (!Array.isArray(pearsonValues)) return [];
  const [log, raw] = pearsonValues;
  return [
    ['Pearson r (log)', Number.isFinite(log) ? log.toFixed(4) : '—'],
    ['Pearson r (raw)', Number.isFinite(raw) ? raw.toFixed(4) : '—'],
  ];
}

export function rankStatistics(pairs) {
  const count = pairs.length;
  const total = count < 2 ? 0 : (count * (count - 1)) / 2;
  let concordant = 0,
    discordant = 0;
  let measuredUnequal = total,
    simulatedUnequal = total;
  const measuredRanks = new Float64Array(count);
  const simulatedRanks = averageRanks(pairs.map((pair) => pair.prediction));
  const ordered = Array.from({length: count}, (_, i) => i).sort(
    (a, b) => pairs[a].actual - pairs[b].actual,
  );
  // Distinct tie blocks have distinct ceil(average rank) indices in [1, n].
  const frequencies = new Uint32Array(count + 1);
  for (const rank of simulatedRanks) {
    const index = Math.ceil(rank);
    simulatedUnequal -= frequencies[index];
    frequencies[index]++;
  }
  // A Fenwick tree counts earlier predictions below / at each average rank.
  // Query an entire measured-value tie block before inserting any of it, so
  // pairs tied on either axis never enter the concordant/discordant counts.
  const tree = new Float64Array(count + 1);
  const prefix = (index) => {
    let sum = 0;
    for (; index > 0; index -= index & -index) sum += tree[index];
    return sum;
  };
  for (let start = 0; start < count;) {
    let end = start + 1;
    while (
      end < count &&
      pairs[ordered[end]].actual === pairs[ordered[start]].actual
    )
      end++;
    measuredUnequal -= ((end - start) * (end - start - 1)) / 2;
    for (let i = start; i < end; i++) {
      const original = ordered[i];
      measuredRanks[original] = (start + end + 1) / 2;
      const rank = Math.ceil(simulatedRanks[original]);
      concordant += prefix(rank - 1);
      discordant += start - prefix(rank);
    }
    for (let i = start; i < end; i++)
      for (
        let rank = Math.ceil(simulatedRanks[ordered[i]]);
        rank <= count;
        rank += rank & -rank
      )
        tree[rank]++;
    start = end;
  }
  const tauDenominator = Math.sqrt(measuredUnequal * simulatedUnequal);
  const mean = (pairs.length + 1) / 2;
  let covariance = 0,
    measuredVariance = 0,
    simulatedVariance = 0;
  for (let i = 0; i < pairs.length; i++) {
    const x = measuredRanks[i] - mean;
    const y = simulatedRanks[i] - mean;
    covariance += x * y;
    measuredVariance += x * x;
    simulatedVariance += y * y;
  }
  const rhoDenominator = Math.sqrt(measuredVariance * simulatedVariance);
  return {
    tau: tauDenominator ? (concordant - discordant) / tauDenominator : null,
    concordant,
    measuredUnequal,
    rho: rhoDenominator ? covariance / rhoDenominator : null,
  };
}

export function rankingStats(pairs) {
  const stats = rankStatistics(pairs);
  const probability = stats.measuredUnequal
    ? ((100 * stats.concordant) / stats.measuredUnequal).toFixed(2) +
      '% (' +
      stats.concordant.toLocaleString() +
      '/' +
      stats.measuredUnequal.toLocaleString() +
      ')'
    : '—';
  return [
    ['Kendall’s τ-b', stats.tau?.toFixed(4) ?? '—'],
    ['Pairwise ordering accuracy', probability],
    ['Spearman’s ρ', stats.rho?.toFixed(4) ?? '—'],
  ];
}

export function displayName(key) {
  return key.replaceAll('_', ' ');
}

// Divide after summing launches. Keep raw rows for signed errors and the
// original launch breakdown. Gaps stay in the series so lines break at X=0.
export function divideRowsByX(rows) {
  return rows.map((row) => {
    const values = Object.create(null);
    for (const [id, value] of Object.entries(row.values)) {
      if (row.x === 0 || !Number.isFinite(value)) continue;
      const ratio = value / row.x;
      if (Number.isFinite(ratio)) values[id] = ratio;
    }
    return {...row, values, rawRow: row};
  });
}

// Use the producer's numerator unit (e.g. ns/B, not ms/B). For a count
// without a physical unit, name the denominator explicitly.
export function ratioUnit(unit, meta) {
  const axis = meta.scaling_param;
  return (unit || '1') + '/' + (meta.params[axis].unit || displayName(axis));
}

export function displayUnit(unit) {
  return unit === 'ns' ? 'ms' : unit;
}

export function preferLogScale(values) {
  const sorted = [...new Set(values.filter(Number.isFinite))].sort(
    (a, b) => a - b,
  );
  if (sorted.length < 3 || sorted[0] <= 0) return false;

  function spacingVariance(points) {
    const span = points.at(-1) - points[0];
    if (span === 0) return Infinity;
    const meanGap = 1 / (points.length - 1);
    let squaredDeviation = 0;
    for (let i = 1; i < points.length; i++) {
      const gap = (points[i] - points[i - 1]) / span;
      squaredDeviation += (gap - meanGap) ** 2;
    }
    return squaredDeviation / (points.length - 1);
  }

  const linear = spacingVariance(sorted);
  const log = spacingVariance(sorted.map(Math.log10));
  return log + 1e-12 < linear;
}

// A CDF's log error axis is chosen by the nonzero errors: exact matches sit
// at the axis's left edge (cdfAxis in site/drawing.js) and need no room.
export function preferErrorLog(errors) {
  return preferLogScale(errors.filter((error) => error > 0));
}

// `order` lists parameter names in display order; names the point lacks are
// skipped.
export function parameterLabel(params, metadata, order = Object.keys(params)) {
  return (
    order
      .filter((id) => Object.hasOwn(params, id))
      .map((id) => {
        const unit = metadata[id].unit;
        return displayName(id) + '=' + params[id] + (unit ? ' ' + unit : '');
      })
      .join(' · ') || 'Default parameters'
  );
}

export const visibleStates = new Map([
  ['failed', {label: 'Failed', symbol: '×'}],
  ['verification_failed', {label: 'Verification failed', symbol: '⚠️'}],
  ['timeout', {label: 'Timed out', symbol: '⏱️'}],
  ['memory_limit', {label: 'Memory limit', symbol: '×'}],
  ['unsupported', {label: 'Unsupported', symbol: '×'}],
  ['running', {label: 'Running', symbol: '▶️'}],
  // Never stored: a launch sum's launches that lack a value without a drawn
  // status (launchSum).
  ['unavailable', {label: 'Unavailable', symbol: '?'}],
]);

export function isMarked(row, id) {
  return (
    !Number.isFinite(row.values[id]) &&
    visibleStates.has(row.statuses?.[id]?.state)
  );
}

export function pointDescription(
  point,
  comparisons = [],
  extra = {},
  selectedSeries,
) {
  return {point, comparisons, extra, selectedSeries};
}
export function pairDescription(pair, extra = {}) {
  return pointDescription(pair.point, [pair], extra);
}

// Linearly interpolated quantile of ascending values.
export function quantile(sorted, q) {
  const position = q * (sorted.length - 1);
  const low = Math.floor(position);
  const high = Math.min(low + 1, sorted.length - 1);
  return sorted[low] + (sorted[high] - sorted[low]) * (position - low);
}

const own = (object, key) => (object && Object.hasOwn(object, key) ? object[key] : undefined);

// The name of a plot within its benchmark and group: its parameters, and its
// kernel when its points are launches. Points without `launch` keep the key
// of their parameters alone, so their chart links stay as they were.
export function plotKey(params, kernel = null) {
  const entries = Object.entries(params).sort();
  return JSON.stringify(kernel === null ? entries : [entries, kernel]);
}

// The distinct reasons a launch sum lists per series, over all its states;
// launches with other reasons are counted per state.
export const SUM_REASONS = 3;

// The chart row of one plot at one x, built from its points there one at a
// time (`add`, in launch order) without keeping them; `row()` returns it. A
// point without `launch` is its own row. Launches are summed: each series
// is the sum over the launches at this x, or null (unavailable) when any
// launch lacks a finite value for it; a series no launch mentions is left
// out. An unavailable sum is marked like a point: `launches` gives the
// launch count, the unavailable launches per series and, per series, the
// marks [state, symbol, launches, reasons, others]: each drawn state with
// its exact launch count, its reasons (reason or null, launches) among the
// series' first SUM_REASONS distinct (state, reason) pairs, and the number
// of launches with other reasons. Launches without
// a value or a drawn status are counted under the state `unavailable` when
// the series has a value or a drawn status at this x, so that a missing
// sum is never left unexplained. The sum's status is that of one mark (not
// `running` if any). With `keep`, `launches.rows` keeps the points.
export function launchAccumulator(keep = false) {
  let first = null,
    single = null,
    count = 0;
  const kept = [];
  // Per series: {sum, finite, listed reasons, states: Map(state -> mark)};
  // producer-chosen keys (`__proto__`) need a Map.
  const series = new Map();
  const of = (id) => {
    if (!series.has(id)) series.set(id, {sum: 0, finite: 0, listed: 0, states: new Map()});
    return series.get(id);
  };
  return {
    add(point) {
      if (count === 0 && !point.launch) single = point;
      first ??= point;
      count++;
      if (keep) kept.push(point);
      for (const id of Object.keys(point.values)) of(id);
      for (const id of Object.keys(point.statuses ?? {})) of(id);
      for (const [id, entry] of series) {
        const value = own(point.values, id);
        if (Number.isFinite(value)) {
          entry.sum += value;
          entry.finite++;
          continue;
        }
        const status = own(point.statuses, id);
        if (!status || !visibleStates.has(status.state)) continue;
        if (!entry.states.has(status.state))
          entry.states.set(status.state, {
            symbol: status.symbol ?? null,
            launches: 0,
            reasons: new Map(),
            others: 0,
          });
        const mark = entry.states.get(status.state);
        mark.launches++;
        const reason = status.reason ?? null;
        if (mark.reasons.has(reason)) mark.reasons.set(reason, mark.reasons.get(reason) + 1);
        else if (entry.listed < SUM_REASONS) {
          mark.reasons.set(reason, 1);
          entry.listed++;
        } else mark.others++;
      }
    },
    // Series first seen at a later launch lack a value at the earlier ones.
    row() {
      if (count === 1 && single) return single;
      const values = Object.create(null);
      const statuses = Object.create(null);
      const unavailable = Object.create(null);
      const marks = Object.create(null);
      // The sum draws when any series has a value or a drawn status here.
      const drawable = [...series.values()].some(({finite, states}) => finite > 0 || states.size > 0);
      for (const [id, {sum, finite, states}] of series) {
        if (finite === count) {
          values[id] = sum;
          continue;
        }
        values[id] = null;
        unavailable[id] = count - finite;
        const list = Array.from(states, ([state, mark]) => [
          state,
          mark.symbol,
          mark.launches,
          [...mark.reasons],
          mark.others,
        ]);
        const unmarked = count - finite - list.reduce((n, mark) => n + mark[2], 0);
        if (unmarked > 0 && drawable)
          list.push(['unavailable', null, unmarked, [[null, unmarked]], 0]);
        if (!list.length) continue;
        marks[id] = list;
        const [state, symbol, , reasons] = list.find(([state]) => state !== 'running') ?? list[0];
        const reason = reasons[0]?.[0] ?? null;
        statuses[id] = {state, ...(reason !== null && {reason}), ...(symbol !== null && {symbol})};
      }
      const rows = keep
        ? [...kept].sort((a, b) => (a.launch?.index ?? 0) - (b.launch?.index ?? 0))
        : null;
      return {
        group: first.group,
        benchmark: first.benchmark,
        x: first.x,
        non_scaling_params: first.non_scaling_params,
        ...(first.launch && {launch: {kernel: first.launch.kernel}}),
        values,
        ...(Object.keys(statuses).length > 0 && {statuses}),
        launches: {count, unavailable, marks, ...(keep && {rows})},
      };
    },
  };
}

// launchAccumulator's row of `points`, added in launch order.
export function launchSum(points, keep = false) {
  const sum = launchAccumulator(keep);
  for (const point of [...points].sort((a, b) => (a.launch?.index ?? 0) - (b.launch?.index ?? 0)))
    sum.add(point);
  return sum.row();
}

// The chart rows of one plot's points: one launchSum per x, in x order,
// without rows that draw nothing (isVisibleRow).
export function summedRows(points, keep = false) {
  return Array.from(Map.groupBy(points, (point) => point.x), ([, atX]) => launchSum(atX, keep))
    .filter(isVisibleRow)
    .sort((a, b) => a.x - b.x);
}

// The unavailable results to mark for curve `id` of a chart row: each drawn
// status (state and reason) with the number of launches (1 for a point) that
// have it, and per state the launches with other reasons.
export function rowMarks(row, id) {
  if (!isMarked(row, id)) return [];
  if (!row.launches) return [{status: row.statuses[id], launches: 1}];
  return (own(row.launches.marks, id) ?? []).flatMap(([state, symbol, , reasons, others]) => {
    const status = (reason) => ({
      state,
      ...(reason !== null && {reason}),
      ...(symbol !== null && {symbol}),
    });
    return [
      ...reasons.map(([reason, launches]) => ({status: status(reason), launches})),
      ...(others > 0 ? [{status: status('other reasons'), launches: others}] : []),
    ];
  });
}

// Ordinary least squares of y on x over `points` ([x, y], finite): {slope,
// intercept, n}, or null with fewer than 2 points or a single distinct x.
export function linearFit(points) {
  const n = points.length;
  if (n < 2) return null;
  // Centered on the first x, so that large nearby x values (2^53 and
  // 2^53 + 2) keep their differences.
  const x0 = points[0][0];
  let sx = 0,
    sy = 0;
  for (const [x, y] of points) {
    sx += x - x0;
    sy += y;
  }
  const mx = sx / n,
    my = sy / n;
  let sxx = 0,
    sxy = 0;
  for (const [x, y] of points) {
    sxx += (x - x0 - mx) * (x - x0 - mx);
    sxy += (x - x0 - mx) * (y - my);
  }
  if (sxx === 0) return null;
  const slope = sxy / sxx;
  return {slope, intercept: my - slope * mx - slope * x0, n};
}

// Every promoted value of a promoted chart's plots, and the axis they make:
// numeric when every value is a finite number (`position(value)` is the
// value), else categorical: each distinct typed value (true and "true", 1
// and "1" differ) is a category, `position(value)` its index among the
// `categories` labels, sorted by text. A label is the value's text, or its
// JSON when another value has the same text.
export function promotedAxis(plots, promote) {
  const values = plots.map((plot) => own(plot.params, promote));
  if (values.every((value) => typeof value === 'number' && Number.isFinite(value)))
    return {categories: null, position: (value) => value};
  const typed = (value) => JSON.stringify(value) ?? 'undefined';
  const distinct = new Map(values.map((value) => [typed(value), value]));
  const texts = Map.groupBy(distinct.values(), String);
  // Sorted by text, values of the same text by their JSON.
  const entries = Array.from(distinct, ([key, value]) => ({
    key,
    text: String(value),
    label: texts.get(String(value)).length > 1 ? key : String(value),
  })).sort((a, b) => a.text.localeCompare(b.text, 'en', {numeric: true}) ||
    (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const index = new Map(entries.map(({key}, i) => [key, i]));
  return {
    categories: entries.map(({label}) => label),
    position: (value) => index.get(typed(value)),
  };
}

// The rows of a promoted chart: one per plot (`plots`, each {params, rows}
// with its chart rows from summedRows), at X = the plot's value of
// `promote` (promotedAxis), whose value of each curve in `curves` is the
// slope of the linearFit of that curve's finite values over the scaling
// value x. A plot without a slope for any curve gives no row. `promoted`
// keeps the parameter, the plot's rows and each curve's fit.
export function promotedRows(plots, promote, curves, axis = promotedAxis(plots, promote)) {
  const rows = [];
  for (const plot of plots) {
    const values = Object.create(null);
    const fits = Object.create(null);
    for (const {id} of curves) {
      const fit = linearFit(
        plot.rows
          .map((row) => [row.x, own(row.values, id)])
          .filter(([, value]) => Number.isFinite(value)),
      );
      if (!fit) continue;
      values[id] = fit.slope;
      fits[id] = fit;
    }
    if (!Object.keys(values).length) continue;
    const [first] = plot.rows;
    const value = own(plot.params, promote);
    rows.push({
      group: first.group,
      benchmark: first.benchmark,
      x: axis.position(value),
      non_scaling_params: plot.params,
      ...(first.launch && {launch: {kernel: first.launch.kernel}}),
      values,
      promoted: {param: promote, value, rows: plot.rows, fits},
    });
  }
  return rows.sort((a, b) => a.x - b.x);
}

// Each benchmark chart has its own level, independent of the summary.
// The level limits the declared defaults only. Explicit choices still win.
export function usesDisplayDefaults(meta, program) {
  return meta.display_level === undefined || meta.display_level === (program ? 'program' : 'kernel');
}

// The promoted parameter of a benchmark (`meta`): the viewer's `choice`
// when one was made (a parameter, or '' for none), else the benchmark's
// declared default `promote`, else none (null). Only a declared parameter
// other than the scaling parameter can be promoted.
export function promotedParam(choice, meta, program) {
  const chosen = choice === undefined && usesDisplayDefaults(meta, program) ? meta.promote : choice;
  return chosen && Object.hasOwn(meta.params, chosen) && chosen !== meta.scaling_param
    ? chosen
    : null;
}

// The promoted parameter that a chart name (groupCharts `parameters`, or a
// hosted chart_key) carries, or null: promoted names are [parameters,
// kernel, parameter].
export function chartPromote(parameters) {
  let name;
  try {
    name = JSON.parse(parameters);
  } catch {
    return null;
  }
  return Array.isArray(name) && name.length === 3 && typeof name[2] === 'string'
    ? name[2]
    : null;
}

// The charts of one benchmark's plots ({params, kernel, ...}, in display
// order): each plot is its own chart, named by its plotKey, unless
// `promote` names a parameter; then the plots that differ only in it share
// a chart, named by the other parameters, the kernel and the parameter.
// Each chart has `parameters` (its name), `params` (the parameters its
// plots share), `kernel` and `plots`, in first-appearance order.
export function groupCharts(plots, promote = null) {
  const charts = new Map();
  for (const plot of plots) {
    const kernel = plot.kernel ?? null;
    let params = plot.params,
      key;
    if (promote) {
      const {[promote]: _promoted, ...rest} = plot.params;
      params = rest;
      key = JSON.stringify([Object.entries(rest).sort(), kernel, promote]);
    } else key = plotKey(plot.params, kernel);
    if (!charts.has(key)) charts.set(key, {parameters: key, params, kernel, plots: []});
    charts.get(key).plots.push(plot);
  }
  return [...charts.values()];
}

// Build once per data revision. Each group lists its benchmarks, and each
// benchmark its plots (one per non_scaling_params and launch kernel) with
// their points and comparison pairs; charts, sums and slopes are built for
// the visible page only (groupCharts, summedRows, promotedRows). A plot is
// listed when one of its points draws something (isVisibleRow), with every
// point, since an undrawn launch makes its sum unavailable.
export function indexReport(data, benchmarks) {
  const pairs = comparisonPairs(data.filter(isVisibleRow), benchmarks);
  const groups = new Map();
  const keyOf = (point) => plotKey(point.non_scaling_params, point.launch?.kernel ?? null);
  // Plots and groups in the order of their first drawn point.
  const drawn = new Set(
    data.filter(isVisibleRow).map((point) => JSON.stringify([point.group, point.benchmark, keyOf(point)])),
  );
  const rows = [
    ...data.filter(isVisibleRow),
    ...data.filter(
      (point) =>
        !isVisibleRow(point) && drawn.has(JSON.stringify([point.group, point.benchmark, keyOf(point)])),
    ),
  ];
  for (const point of rows) {
    if (!groups.has(point.group))
      groups.set(point.group, {pairs: [], benchmarks: new Map()});
    const group = groups.get(point.group);
    if (!group.benchmarks.has(point.benchmark))
      group.benchmarks.set(point.benchmark, {
        id: point.benchmark,
        pairs: [],
        plots: new Map(),
      });
    const benchmark = group.benchmarks.get(point.benchmark);
    const key = keyOf(point);
    if (!benchmark.plots.has(key))
      benchmark.plots.set(key, {
        key,
        params: point.non_scaling_params,
        kernel: point.launch?.kernel ?? null,
        points: [],
        pairs: [],
      });
    benchmark.plots.get(key).points.push(point);
  }
  for (const pair of pairs) {
    const group = groups.get(pair.group);
    const benchmark = group.benchmarks.get(pair.point.benchmark);
    group.pairs.push(pair);
    benchmark.pairs.push(pair);
    benchmark.plots.get(keyOf(pair.point)).pairs.push(pair);
  }
  for (const group of groups.values()) {
    for (const benchmark of group.benchmarks.values())
      benchmark.plots = [...benchmark.plots.values()];
    group.benchmarks = [...group.benchmarks.values()];
  }
  return {pairs, groups};
}

export function valueBounds(values) {
  let min = Infinity,
    max = -Infinity;
  for (const value of values) {
    min = Math.min(min, value);
    max = Math.max(max, value);
  }
  return values.length ? {min, max} : null;
}

// Version of every hosted API response shape and of buildSummary's output
// (a summary-only change bumps SUMMARY_FORMAT instead); part of the API path
// and of summary cache keys.
export const API_VERSION = 'v1';
// A running run whose manifest `updated_at` is older than this looks stale:
// the hosted viewer stops polling it (site/Hosted.jsx), so the API refreshes
// its summary before answering rather than in the background.
export const STALE_MS = 30 * 60_000;
// A run stored as running shows as finished once its last write (cr.runs
// `updated_at`: every point write, a heartbeat, a reopened or changed run)
// is this old (README, "Run status").
export const RUN_IDLE_MS = 24 * 60 * 60_000;
// The status a run shows, worked out when it is read from its stored
// `state` and `updated_at` (ms, a Date or an ISO string) at time `now` (ms):
// {status: 'running' | 'finished', ended}, `ended` being null while running,
// else 'completed' or 'failed' (as stored) or 'stale' (stored running, no
// write for RUN_IDLE_MS or more). The API adds it to every run it returns.
export function runStatus({state, updated_at}, now = Date.now()) {
  if (state === 'completed' || state === 'failed') return {status: 'finished', ended: state};
  const idle = now - new Date(updated_at).getTime();
  return idle < RUN_IDLE_MS ? {status: 'running', ended: null} : {status: 'finished', ended: 'stale'};
}
// Show the status of the selected progress attempts. A recently finished
// device cannot make an idle sibling look live.
export function deviceStatus(devices) {
  const attempts = devices.map((d) => d.progress);
  const active = attempts.filter((a) => a.status === 'running');
  const failed = attempts.filter((a) => a.ended === 'failed');
  const idle = attempts.filter((a) => a.ended === 'stale');
  const relevant = [active, failed, idle, attempts].find((list) => list.length);
  const {state, status, ended, updated_at} = relevant.reduce((a, b) =>
    new Date(a.updated_at) > new Date(b.updated_at) ? a : b);
  return {state, status, ended, updated_at};
}

// The tooltip of a run's status badge: how a finished run ended, or when a
// running one last wrote; null without the fields to say.
export function runStatusTitle({status, ended, updated_at}) {
  const time = updated_at ? new Date(updated_at).toLocaleString() : null;
  if (ended === 'completed') return 'Workflow finished normally';
  if (ended === 'failed') return 'Workflow reported a failed job';
  if (!time) return null;
  if (ended === 'stale') return 'No new data since ' + time;
  return status === 'running' ? 'Last data ' + time : null;
}
// `run` with its status, as the API sends it, or worked out here when absent.
export const withRunStatus = (run, now = Date.now()) =>
  run.status ? run : {...run, ...runStatus(run, now)};
// Version of the summary response within API_VERSION, bumped when only the
// summary changes (2: point_progress; 3: the CDF's log choice ignores exact
// matches; 4: samples name a launch, plots their kernel; 5: `weighted`;
// 6: benchmarks of `weighted` by decreasing error; 7:
// `weighted` benchmarks carry a box plot instead of series dots; 8: the box
// is over launches, with their count; 9: `weighted_top` and each
// benchmark's counts beyond the trimmed axis; 10: each unit's `pearson`
// and its sample's `measured_rank` and `simulated_rank`; 11: per-benchmark
// statistics for the alternate level; 12: program_progress);
// part of the summary URL (`format=`) and of its cache key, so cached
// old-format summaries are never served.
export const SUMMARY_FORMAT = 12;
// Version of the plots response within API_VERSION (2: pages charts, plots
// carry `chart`; 3: launch-ordinal charts; 4: plots carry `kernel` and
// error totals, rows are launch sums unless `raw=1`, charts may be
// promoted, and launch-group and launch-ordinal charts are gone); the
// viewer sends it as `format=` on every plots request, so a cached
// immutable response of an older format is never reused, and the Function
// rejects any other format.
export const PLOTS_FORMAT = 4;
// Version of the pairs response within API_VERSION (`format=` on every
// /pairs request, required, and part of its cache key; 2: samples name a
// launch, plots their kernel).
export const PAIRS_FORMAT = 2;

// The groups the default Overview summary covers: those marked `headline`, or
// every group when none is.
export function defaultGroups(groups) {
  const headline = groups.filter((group) => group.headline);
  return headline.length ? headline : groups;
}

// Most groups a run may have for its Overview to cover a chosen subset. Every
// subset is a separate cached summary and pairs record, so this bounds them
// to 2^6 - 1 per run; larger runs have only the default set, all groups and
// group scopes.
export const MAX_SELECTABLE_GROUPS = 6;

// The one canonical name of the summary scope covering the groups `ids` of a
// run whose groups are `groups` ({id, headline}): `group:<id>` for one group,
// else `overview` for all groups of a run without headline groups, else
// `groups:<id>,<id>,...` by id. Only `overview` can cover more groups later.
export function canonicalScope(ids, groups) {
  const list = [...new Set(ids)].sort((a, b) => a - b);
  if (list.length === 1) return 'group:' + list[0];
  return list.length === groups.length && !groups.some(({headline}) => headline)
    ? 'overview'
    : 'groups:' + list.join(',');
}

// The row filter of indexReport: a finite value or a drawn status.
export function isVisibleRow(point) {
  return (
    Object.values(point.values).some(Number.isFinite) ||
    Object.keys(point.statuses ?? {}).some((id) => isMarked(point, id))
  );
}

// In a multi-group Overview, the same comparison in different groups is a
// different curve.
export function relabelPairs(pairs, overview, groupName) {
  if (!overview || new Set(pairs.map((pair) => pair.group)).size <= 1)
    return pairs;
  return pairs.map((pair) => ({
    ...pair,
    id: JSON.stringify([pair.group, pair.id]),
    name: groupName(pair.group) + ' · ' + pair.name,
  }));
}

export function errorPercentiles(pairs) {
  const errors = pairs
    .map((pair) => Math.abs(pair.signedError))
    .sort((a, b) => a - b);
  return errors.length
    ? [50, 90, 95, 98].map((p) => [
        'P' + p,
        errors[Math.ceil((p / 100) * errors.length) - 1].toPrecision(3) + '%',
      ])
    : [];
}

// The mean of `values`, summed in ascending order so that it does not depend
// on their order: the in-memory snapshot and the server meet comparisons in
// different orders and must agree exactly.
export function orderedMean(values) {
  const sorted = Float64Array.from(values).sort();
  let sum = 0;
  for (const value of sorted) sum += value;
  return sum / sorted.length;
}

// The weighted error of each group (README, "Weighted accuracy"): the mean
// of its benchmarks' errors, each benchmark's the mean of its series',
// each series' the mean of its x errors, and each x error the mean absolute
// error of the series' comparisons at that x, one per launch (a point
// without `launch` is one). A series is one comparison (reference and
// simulated series) of one parameter set, all kernels' launches pooled;
// `seriesOf(pair)` names the parameter set within its group and benchmark.
// Only valid comparisons (comparisonPairs) count, so an x, series or
// benchmark without one is left out. Returns {top, groups}: for each group
// of `groupOrder` that has comparisons, {group, error, benchmarks}, each
// benchmark, by decreasing error and then name, {benchmark, error, count,
// launches, ...box, above, below}: its `count` series, the box plot
// (boxStats) of the absolute errors of its `launches`, every comparison of
// each launch (a point without `launch` is one), and how many of them lie
// above `top` (weightedTop, the trimmed axis's top edge, over every launch
// of every group) and below WEIGHTED_FLOOR (exact matches included). The box
// shows the spread the weighting evens out, so the weighted error may lie
// outside it. Everything is exact over all launches, but a benchmark lists
// at most outlierDots(columns) of its outliers (evenly spaced by rank,
// always the least and the most), `columns` being the benchmarks of all
// groups. `top` is null without comparisons.
export function weightedAccuracy(pairs, seriesOf, groupOrder) {
  const groups = new Map();
  const child = (map, key, make) => {
    if (!map.has(key)) map.set(key, make());
    return map.get(key);
  };
  for (const pair of pairs) {
    const {benchmark, x} = pair.point;
    const benchmarks = child(groups, pair.group, () => new Map());
    const series = child(benchmarks, benchmark, () => new Map());
    const one = child(series, JSON.stringify([seriesOf(pair), pair.id]), () => new Map());
    child(one, x, () => []).push(Math.abs(pair.signedError));
  }
  const kept = groupOrder.filter((group) => groups.has(group));
  let columns = 0;
  for (const group of kept) columns += groups.get(group).size;
  const dots = outlierDots(columns);
  // Each benchmark's launch errors, ascending, until the counts are taken.
  const launchesOf = new Map();
  const result = kept.map((group) => {
    const benchmarks = Array.from(groups.get(group), ([benchmark, series]) => {
      const errors = Array.from(series.values(), (xs) => orderedMean(Array.from(xs.values(), orderedMean)));
      let launches = 0;
      for (const xs of series.values()) for (const list of xs.values()) launches += list.length;
      const all = new Float64Array(launches);
      let next = 0;
      for (const xs of series.values()) for (const list of xs.values()) for (const value of list) all[next++] = value;
      all.sort();
      const box = boxStats(all);
      const column = {
        benchmark,
        error: orderedMean(errors),
        count: errors.length,
        launches,
        ...box,
        outliers: spaced(box.outliers.length, dots).map((i) => box.outliers[i]),
      };
      launchesOf.set(column, all);
      return column;
    }).sort((a, b) => b.error - a.error || (a.benchmark < b.benchmark ? -1 : 1));
    return {group, error: orderedMean(benchmarks.map((b) => b.error)), benchmarks};
  });
  if (!result.length) return {top: null, groups: result};
  const every = new Float64Array([...launchesOf.values()].reduce((n, all) => n + all.length, 0));
  let next = 0;
  for (const all of launchesOf.values()) every.set(all, (next += all.length) - all.length);
  every.sort();
  const top = weightedTop(every, result);
  for (const [column, all] of launchesOf) Object.assign(column, launchesBeyond(all, top));
  return {top, groups: result};
}

// Quantiles and counts from `sorted` comparisons (ascending by `value`): a
// sampled pair carries its `rank` among all `total` comparisons (the count
// of comparisons up to it), an unsampled one is ranked by position. A
// sample keeps the smallest and largest comparison (ranks 1 and total).
export const rankAt = (sorted, i) => sorted[i].rank ?? i + 1;
// The value at quantile `q`: the value where the rank reaches q·total,
// interpolated linearly between neighbouring pairs.
export function rankQuantile(sorted, value, q, total = sorted.length) {
  const target = q * total;
  const i = sorted.findIndex((pair, j) => rankAt(sorted, j) >= target);
  if (i < 0) return value(sorted.at(-1));
  // A known rank gives its own value: interpolation could round it off.
  if (i === 0 || rankAt(sorted, i) === target) return value(sorted[i]);
  const [r0, r1] = [rankAt(sorted, i - 1), rankAt(sorted, i)];
  const [v0, v1] = [value(sorted[i - 1]), value(sorted[i])];
  return v0 + ((target - r0) / (r1 - r0)) * (v1 - v0);
}
// The trimmed ranges' constants (drawing.js scurveTrim and cdfTrim, and
// weightedTop): the CDF's percentile, and the least trimmed edge.
export const CDF_SHARE = 0.98;
export const TRIM_FLOOR = 100;

// The weighted chart's trimmed axis, in percent error: its log axis starts
// at 1%, as smaller errors are all good enough to tell apart, and its top
// edge (both scales) is the CDF's trimmed edge (cdfTrim: the farther of
// 100% and the 98th percentile of every launch error, but never past the
// data), raised to the highest box (Q3), benchmark dot or weighted error so
// that it never cuts one. `sorted` is every launch error of the scope,
// ascending; `groups` the weighted groups. The edge is rounded up to four
// significant digits, as the summary encodes it.
export const WEIGHTED_FLOOR = 1;
export function weightedTop(sorted, groups) {
  let top = Math.min(sorted.at(-1), Math.max(TRIM_FLOOR, rankQuantile(sorted, (value) => value, CDF_SHARE)));
  for (const group of groups) {
    top = Math.max(top, group.error);
    for (const column of group.benchmarks) top = Math.max(top, column.q3, column.error);
  }
  return roundUp4(top);
}

// How many of the ascending launch errors `sorted` lie beyond the trimmed
// axis: {above: those over `top`, below: those under WEIGHTED_FLOOR}.
export function launchesBeyond(sorted, top) {
  const firstWhere = (inside) => {
    let low = 0,
      high = sorted.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (inside(sorted[middle])) low = middle + 1;
      else high = middle;
    }
    return low;
  };
  return {
    above: sorted.length - firstWhere((value) => value <= top),
    below: firstWhere((value) => value < WEIGHTED_FLOOR),
  };
}

// The box plot of `values` as seaborn and matplotlib draw it: the quartiles
// q1, median and q3 by linear interpolation (numpy's default), the whiskers
// `lo` and `hi` at the least and most values within 1.5 IQR of the box (but
// not inside it), and the `outliers` beyond those fences, ascending.
export function boxStats(values) {
  // One sort; `values` may be a Float64Array of every launch of a benchmark.
  const sorted = Float64Array.from(values).sort();
  const quantile = (p) => {
    const position = (sorted.length - 1) * p;
    const below = Math.floor(position);
    const above = Math.min(below + 1, sorted.length - 1);
    return sorted[below] + (sorted[above] - sorted[below]) * (position - below);
  };
  const q1 = quantile(0.25);
  const q3 = quantile(0.75);
  const reach = 1.5 * (q3 - q1);
  // Sorted: the whiskers are the first and last values inside the fences.
  let low = 0,
    high = sorted.length - 1;
  while (sorted[low] < q1 - reach) low++;
  while (sorted[high] > q3 + reach) high--;
  // Sparse values may leave the furthest one inside the fences within the
  // box: the whisker then has no length rather than pointing into it.
  // Outliers stay those beyond the fences.
  const lo = Math.min(sorted[low], q1);
  const hi = Math.max(sorted[high], q3);
  return {
    q1,
    median: quantile(0.5),
    q3,
    lo,
    hi,
    outliers: [...sorted.subarray(0, low), ...sorted.subarray(high + 1)],
  };
}

// Most outlier dots a benchmark's column draws, and most in a whole
// summary. The second bounds a scope of many benchmarks: each then draws
// fewer, but at least its two extremes.
export const OUTLIER_DOTS = 200;
export const OUTLIER_DOTS_TOTAL = 20_000;
export const outlierDots = (columns) =>
  Math.max(2, Math.min(OUTLIER_DOTS, Math.floor(OUTLIER_DOTS_TOTAL / Math.max(1, columns))));

// Errors in a summary's `weighted` field, to four significant digits.
export const compactError = (error) => Number(error.toPrecision(4));
// The unit of the fourth significant digit of `value` > 0, and `value`
// rounded up to four significant digits.
const digit4 = (value) => Number('1e' + (Number(value.toExponential().split('e')[1]) - 3));
const roundUp4 = (value) => {
  const compact = compactError(value);
  return compact >= value ? compact : compactError(compact + digit4(compact));
};
// A launch error of a box or an outlier, to four significant digits but on
// the same side of the trimmed axis's edges (weightedTop, WEIGHTED_FLOOR,
// both of four digits) as the error itself, so that the chart draws a launch
// exactly when its counts leave it inside: rounding past an edge gives the
// nearest four-digit value on the error's side instead.
const compactLaunch = (error, top) => {
  const compact = compactError(error);
  if (error > top && compact <= top) return compactError(top + digit4(top));
  if (error <= top && compact > top) return top;
  if (error < WEIGHTED_FLOOR && compact >= WEIGHTED_FLOOR) return compactError(WEIGHTED_FLOOR - digit4(WEIGHTED_FLOOR) / 10);
  return compact;
};

export const summaryLimits = {scurve: 1500, cdf: 1500, scatter: 3000};

// Indices 0 and n - 1 plus evenly spaced ones, at most `limit` in total.
function spaced(n, limit) {
  if (limit >= n) return Array.from({length: n}, (_, i) => i);
  if (limit <= 0) return [];
  if (limit === 1) return [0];
  const picked = new Set();
  for (let k = 0; k < limit; k++)
    picked.add(Math.round((k * (n - 1)) / (limit - 1)));
  return [...picked];
}

function sampleSummary(pairs, units, limits) {
  // No sample at all (the size checks at limit 0): nothing to sort.
  if (!Object.values(limits).some(Boolean))
    return {
      samples: [],
      scurve: {sample: [], rank: []},
      cdf: {sample: [], rank: []},
      scatter: Object.fromEntries(Array.from(units.keys(), (unit) => [unit, []])),
    };
  const samples = new Map();
  const add = (pair) => {
    if (!samples.has(pair)) samples.set(pair, samples.size);
    return samples.get(pair);
  };
  const byError = limits.scurve ? [...pairs].sort((a, b) => a.signedError - b.signedError) : [];
  const scurve = {sample: [], rank: []};
  for (const i of spaced(byError.length, limits.scurve)) {
    scurve.sample.push(add(byError[i]));
    scurve.rank.push(i + 1);
  }
  const byAbsolute = limits.cdf ? [...pairs].sort(
    (a, b) => Math.abs(a.signedError) - Math.abs(b.signedError),
  ) : [];
  const cdf = {sample: [], rank: []};
  for (const i of spaced(byAbsolute.length, limits.cdf)) {
    cdf.sample.push(add(byAbsolute[i]));
    cdf.rank.push(i + 1);
  }
  const scatter = {};
  for (const [unit, unitPairs] of units) {
    const limit = limits.scatter;
    const chosen = new Set();
    if (limit < unitPairs.length) {
      const take = (pair) => {
        if (chosen.size < limit) chosen.add(pair);
      };
      const largest = [...unitPairs]
        .sort((a, b) => Math.abs(b.signedError) - Math.abs(a.signedError))
        .slice(0, Math.floor(limit / 3));
      for (const pair of largest) take(pair);
      // Extrema in a fixed order while capacity remains.
      for (const key of ['actual', 'prediction']) {
        let low = unitPairs[0],
          high = unitPairs[0];
        for (const pair of unitPairs) {
          if (pair[key] < low[key]) low = pair;
          if (pair[key] > high[key]) high = pair;
        }
        take(low);
        take(high);
      }
      // The rest evenly spaced by measured value.
      const rest = [...unitPairs]
        .filter((pair) => !chosen.has(pair))
        .sort((a, b) => a.actual - b.actual);
      for (const i of spaced(rest.length, limit - chosen.size)) take(rest[i]);
    } else for (const pair of unitPairs) chosen.add(pair);
    scatter[unit] = [...chosen].map(add);
  }
  return {samples: [...samples.keys()], scurve, cdf, scatter};
}

// The comparisons of one scope with the summary format's indices: `pairs`
// (comparisonPairs, relabeled in a multi-group Overview), `pairOf(pair)` (its
// index into `pairList.list`), and the series, benchmark and group tables.
// buildSummary and buildPairs share it, so both define "paired" once.
function scopePairs({rows, benchmarks, groups, overview, comparisons, series}) {
  const groupIndex = new Map(groups.map(([, key], i) => [key, i]));
  const pairs = comparisons ?? comparisonPairs(rows, benchmarks);
  // The decoder builds the relabeled legend from this table. Keep one
  // entry per curve instead of copying and relabeling every observation.
  const relabeled = !!overview && pairs.some((pair) => pair.group !== pairs[0].group);
  const indexer = (make) => {
    const keys = new Map();
    const list = [];
    return {
      list,
      of(key, ...args) {
        if (!keys.has(key)) {
          keys.set(key, list.length);
          list.push(make(key, ...args));
        }
        return keys.get(key);
      },
    };
  };
  const benchmarkList = indexer((key) => key);
  // Role-tagged series keys are unique within a physical attempt. The same
  // key on a second device may have a different unit or display name.
  const seriesList = indexer((_, key, point) => {
    const {name, unit} = (series ?? (point.meta ?? benchmarks[point.benchmark]).values)[key];
    return [key, name, unit];
  });
  const pairList = indexer((key, pair) => {
    const [reference, simulated] = JSON.parse(pair.id);
    const point = pair.point;
    const index = (id) => seriesList.of(JSON.stringify([point.device, id]), id, point);
    return [
      relabeled ? groupIndex.get(pair.group) : null,
      index(reference),
      index(simulated),
    ];
  });
  const pairOf = (pair) => pairList.of(
    relabeled ? groupIndex.get(pair.group) + '/' + pair.id : pair.id, pair,
  );
  pairs.forEach(pairOf);
  // Columns of `chosen` comparisons, with each one's plot in `plots`: its
  // group and benchmark indices, parameters and launch kernel (null for
  // points without `launch`). `launch` is each comparison's launch index.
  const columns = (chosen) => {
    const plots = {};
    const samples = {plot: [], x: [], launch: [], pair: [], actual: [], prediction: []};
    for (const pair of chosen) {
      const {point} = pair;
      if (!(point.plot in plots))
        plots[point.plot] = [
          groupIndex.get(point.group),
          benchmarkList.of(point.benchmark),
          point.non_scaling_params ?? null,
          point.launch?.kernel ?? null,
          // Device summaries carry the axes of the sampled plot. Its
          // originating attempt may use a different benchmark declaration.
          ...(point.meta ? [{scaling_param: point.meta.scaling_param, params: point.meta.params}] : []),
        ];
      samples.plot.push(point.plot);
      samples.x.push(point.x);
      samples.launch.push(point.launch?.index ?? null);
      samples.pair.push(pairOf(pair));
      samples.actual.push(pair.actual);
      samples.prediction.push(pair.prediction);
    }
    return {plots, samples};
  };
  return {pairs, relabeled, seriesList, benchmarkList, pairList, columns, groupIndex};
}

// Comparison columns for /pairs and, with a limit, a scatter-only sample
// for the cross-device chart. The same encoder preserves zoom identity.
export function buildPairs(input, scatterLimit = null) {
  const {pairs, relabeled, seriesList, benchmarkList, pairList, columns} =
    scopePairs(input);
  const chosen = scatterLimit === null ? pairs : sampleSummary(
    pairs, Map.groupBy(pairs, (pair) => pair.unit), {scurve: 0, cdf: 0, scatter: scatterLimit},
  ).samples;
  const {plots, samples} = columns(chosen);
  return {
    count: pairs.length,
    relabeled,
    groups: input.groups,
    series: seriesList.list,
    pairs: pairList.list,
    benchmarks: benchmarkList.list,
    plots,
    samples,
  };
}

// The summary of one scope in the hosted format: exact statistics over every
// comparison, charts from a deterministic sample. `rows` are data.json points
// of the scope, each with a `plot` id; `groups` is [[id, key, name]] of the
// scope's groups. Returns `sample(limits)`, which assembles the summary with
// at most `limits` sampled comparisons per chart; the exact part is computed
// once and is the same for every limit. `plots[id][2]` holds the row's
// non_scaling_params, or null when the rows carry none (the API fills them in),
// and `plots[id][3]` its launch kernel, or null for points without `launch`.
export function buildSummary(input) {
  const {groups, overview} = input;
  const {pairs, relabeled, seriesList, benchmarkList, pairList, columns, groupIndex} =
    scopePairs(input);
  // The weighted error of each group (weightedAccuracy): [group index,
  // error, benchmarks], each benchmark [benchmark index, error, series
  // count, launch count, q1, median, q3, lo, hi, outliers, above, below],
  // and the trimmed axis's top edge, `weighted_top`. A row's `series` (the
  // server's id of its parameter set) groups its plots, else its plot alone.
  const {top: weightedTopEdge, groups: weightedGroups} = weightedAccuracy(
    pairs,
    (pair) => pair.point.series ?? pair.point.plot,
    groups.map(([, key]) => key),
  );
  const launch = (error) => compactLaunch(error, weightedTopEdge);
  const weighted = weightedGroups.map(({group, error, benchmarks}) => [
    groupIndex.get(group),
    compactError(error),
    benchmarks.map((one) => [
      benchmarkList.of(one.benchmark),
      ...[one.error].map(compactError),
      one.count,
      one.launches,
      ...[one.q1, one.median, one.q3, one.lo, one.hi].map(launch),
      one.outliers.map(launch),
      one.above,
      one.below,
    ]),
  ]);
  const units = Map.groupBy(pairs, (pair) => pair.unit);
  const scatterStats = Array.from(units, ([unit, unitPairs]) => [
    unit,
    {
      log: preferLogScale(
        unitPairs.flatMap((pair) => [pair.actual, pair.prediction]),
      ),
      count: unitPairs.length,
      stats: [...rankingStats(unitPairs), ...errorStats(unitPairs)],
      pearson: pearsonCorrelations(unitPairs),
    },
  ]);
  // The average ranks of each comparison's measured and simulated values
  // among all comparisons of its unit, for the rank card's sampled points.
  const ranks = new Map();
  for (const unitPairs of units.values()) {
    const measured = averageRanks(unitPairs.map((pair) => pair.actual));
    const simulated = averageRanks(unitPairs.map((pair) => pair.prediction));
    unitPairs.forEach((pair, i) => ranks.set(pair, [measured[i], simulated[i]]));
  }
  const benchmarkStats = overview
    ? []
    : Array.from(
        Map.groupBy(pairs, (pair) => pair.point.benchmark),
        ([benchmark, benchmarkPairs]) => [
          benchmarkList.of(benchmark),
          benchmarkPairs.length,
          errorStats(benchmarkPairs),
        ],
      );
  const exact = {
    count: pairs.length,
    relabeled,
    stats: errorStats(pairs),
    percentiles: errorPercentiles(pairs),
    cdfLog: preferErrorLog(pairs.map((pair) => Math.abs(pair.signedError))),
  };
  const assemble = (current) => {
    const sampled = sampleSummary(pairs, units, current);
    const {plots, samples} = columns(sampled.samples);
    return {
      count: exact.count,
      relabeled,
      groups,
      stats: exact.stats,
      percentiles: exact.percentiles,
      series: seriesList.list,
      pairs: pairList.list,
      benchmarks: benchmarkList.list,
      plots,
      samples,
      scurve: sampled.scurve,
      cdf: {log: exact.cdfLog, ...sampled.cdf},
      scatter: Object.fromEntries(
        scatterStats.map(([unit, stats]) => {
          const sample = sampled.scatter[unit];
          const of = (side) => sample.map((i) => ranks.get(sampled.samples[i])[side]);
          return [
            unit,
            {...stats, sample, measured_rank: of(0), simulated_rank: of(1)},
          ];
        }),
      ),
      benchmark_stats: benchmarkStats,
      weighted,
      weighted_top: weightedTopEdge,
    };
  };
  return assemble;
}

// Decoder of a summary's (or a /pairs page's) `samples` columns: `legend`
// has the entry of each `pairs` index, and `pair(i)` builds the pair-like
// object of sample i that the summary charts and point details consume.
export function sampleDecoder(summary) {
  const {series, groups, benchmarks, plots, samples} = summary;
  const legend = summary.pairs.map(([group, reference, simulated]) => {
    const [referenceKey, referenceName] = series[reference];
    const [simulatedKey, simulatedName, unit] = series[simulated];
    const id = JSON.stringify([referenceKey, simulatedKey]);
    const name = simulatedName + ' vs. ' + referenceName;
    return group === null
      ? {id, name, unit, referenceKey, simulatedKey}
      : {
          id: JSON.stringify([groups[group][1], id]),
          name: groups[group][2] + ' · ' + name,
          unit,
          referenceKey,
          simulatedKey,
        };
  });
  const pair = (i) => {
    const info = legend[samples.pair[i]];
    const [group, benchmark, params, kernel, axes] = plots[samples.plot[i]];
    const actual = samples.actual[i];
    const prediction = samples.prediction[i];
    const point = {
      group: groups[group][1],
      benchmark: benchmarks[benchmark],
      x: samples.x[i],
      non_scaling_params: params ?? {},
      ...(kernel !== null && {launch: {kernel, index: samples.launch[i]}}),
      values: {[info.referenceKey]: actual, [info.simulatedKey]: prediction},
    };
    if (axes) {
      const [, reference, simulated] = summary.pairs[samples.pair[i]];
      point.device = groups[group][3].device;
      point.meta = {...axes, values: {
        [info.referenceKey]: {name: series[reference][1], unit: info.unit, role: 'hardware_measurement'},
        [info.simulatedKey]: {name: series[simulated][1], unit: info.unit, role: 'simulator_output'},
      }};
    }
    return {
      point,
      // The id of the point's plot, exact where decoded parameters are not.
      plot: samples.plot[i],
      group: point.group,
      actual,
      prediction,
      signedError: signedError(actual, prediction),
      unit: info.unit,
      id: info.id,
      name: info.name,
    };
  };
  return {legend, pair};
}

// The signed relative error of comparisonPairs, in percent.
export const signedError = (actual, prediction) =>
  (100 * (prediction - actual)) / Math.min(prediction, actual);

// Every sample of a summary (or a /pairs page) decoded, and the legend.
export function decodeSamples(summary) {
  const {legend, pair} = sampleDecoder(summary);
  return {legend, pairs: summary.samples.plot.map((_, i) => pair(i))};
}

// Inverse of buildSummary for drawing: pair-like objects that the summary
// charts and point details consume.
export function summaryCharts(summary) {
  const {legend: pairInfo, pairs} = decodeSamples(summary);
  const ranked = (chart) =>
    chart.sample.map((sample, i) => ({...pairs[sample], rank: chart.rank[i]}));
  return {
    count: summary.count,
    legend: pairInfo,
    stats: summary.stats,
    percentiles: summary.percentiles,
    scurve: ranked(summary.scurve),
    cdf: {log: summary.cdf.log, pairs: ranked(summary.cdf)},
    // Every distinct sampled comparison, for statistics shared by both curves.
    sampled: [...new Set([...summary.scurve.sample, ...summary.cdf.sample])].map(
      (sample) => pairs[sample],
    ),
    scatter: Object.entries(summary.scatter).map(([unit, chart]) => ({
      unit,
      log: chart.log,
      count: chart.count,
      stats: chart.stats,
      pearson: chart.pearson ?? null,
      pairs: chart.sample.map((sample) => pairs[sample]),
      // The rank card's points: the same sample, with ranks among
      // all `count` comparisons of the unit. None from a summary without them.
      ranked:
        chart.measured_rank && chart.simulated_rank
          ? chart.sample.map((sample, i) => ({
              ...pairs[sample],
              measuredRank: chart.measured_rank[i],
              simulatedRank: chart.simulated_rank[i],
            }))
          : [],
    })),
  };
}

// The weighted errors of a summary, or of comparisons in the in-memory snapshot
// (weightedFromPairs), for the weighted chart: for each group {group (its
// key), error, benchmarks}, each benchmark {benchmark, error, count,
// launches, q1, median, q3, lo, hi, outliers, above, below}, and `top`,
// the trimmed axis's top edge (weightedAccuracy).
export function weightedCharts(summary) {
  const {groups, benchmarks} = summary;
  return {
    top: summary.weighted_top ?? null,
    groups: (summary.weighted ?? []).map(([group, error, list]) => ({
      group: groups[group][1],
      error,
      benchmarks: list.map(
        ([benchmark, benchmarkError, count, launches, q1, median, q3, lo, hi, outliers, above, below]) => ({
          benchmark: benchmarks[benchmark],
          error: benchmarkError,
          count,
          launches,
          q1,
          median,
          q3,
          lo,
          hi,
          outliers,
          above,
          below,
        }),
      ),
    })),
  };
}

export function weightedFromPairs(pairs, groupOrder) {
  return weightedAccuracy(pairs, (pair) => plotKey(pair.point.non_scaling_params ?? {}), groupOrder);
}

// Earlier MGPUSim releases stored "#N kernel" and its group as parameters.
// A genuine workload parameter named launch must remain part of the case.
export const KERNEL_LAUNCH_LIMIT = 100;
export const launchLabels = ['launch', 'launch_group'];

export function programParams(params) {
  if (typeof params?.launch !== 'string' || !/^#[0-9]+ /.test(params.launch)) return params;
  const {launch, launch_group, ...fixed} = params;
  return fixed;
}

// Sum before pairing. A missing result invalidates only the affected series.
// Keep one actual plot id per configuration for the hosted viewer.
export function programRows(rows) {
  const sums = programAccumulator();
  for (const row of rows) sums.add(row);
  return sums.rows();
}

// Also consumed a batch at a time by the hosted device reader.
export function programAccumulator() {
  const cases = new Map();
  function add(row) {
    const params = programParams(row.non_scaling_params);
    // Hosted rows have an exact PostgreSQL parameter-set id. Preserve it
    // even for distinct integer parameters that round to the same JS number.
    const key = JSON.stringify([row.group, row.benchmark, row.programId ?? plotKey(params), row.x]);
    if (!cases.has(key))
      cases.set(key, {first: row, params, sum: launchAccumulator(), launchCount: 0});
    const one = cases.get(key);
    if (row.launch || params !== row.non_scaling_params) one.launchCount++;
    one.sum.add(row);
  }
  const rows = () => Array.from(cases.values(), ({first, params, sum, launchCount}) => {
    const {values, statuses} = sum.row();
    return {
      group: first.group, benchmark: first.benchmark, x: first.x, launchCount,
      non_scaling_params: params, values, ...(statuses && {statuses}),
      ...(first.fixed !== undefined && {fixed: first.fixed}),
      ...(first.plot != null && {plot: first.programId ?? first.plot, series: first.programId ?? plotKey(params)}),
    };
  });
  return {add, rows};
}
