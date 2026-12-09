// The weighted benchmark-error chart of an accuracy summary (README,
// "Weighted accuracy"): one column per benchmark, from the largest error to
// the smallest, with a large dot for the benchmark and a swarm of small dots
// for its parameter series, and a line at the weighted error. The Overview
// ranks its selected groups' benchmarks together, as one suite.
import {Paper} from '@mantine/core';
import {useElementSize} from '@mantine/hooks';
import {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {niceStep, tickLabel} from './ProjectRuns.jsx';
import {benchmarkAnchor, chartAnchor, SectionLink, summaryAnchor} from './ReportLinks.jsx';
import {displayName, orderedMean, plotKey, preferErrorLog, promotedParam} from './model.js';
import {ChartModal, ExpandButton, PlotDetails, useEscapeClose} from './Charts.jsx';

const H = 284,
  AXIS = 46,
  RIGHT = 12,
  TOP = 12,
  BOTTOM = 92,
  MIN_BAND = 18,
  BIG = 5,
  SMALL = 2.5;

export const formatError = (error) => +error.toPrecision(3) + '%';

// A parameter set as `name=value unit` pairs; `meta` (the benchmark's
// declaration) gives units where it declares the parameter.
export function seriesLabel(params, meta) {
  if (params === null) return 'Parameters not included in this summary';
  const entries = Object.entries(params);
  if (!entries.length) return 'Default parameters';
  return entries
    .map(([key, value]) => {
      const unit = meta?.params?.[key]?.unit;
      return displayName(key) + '=' + value + (unit ? ' ' + unit : '');
    })
    .join(' · ');
}

// The file viewer's key of the chart a series' dot opens: the first chart
// of its parameter set as the benchmark shows it by default (promoted when
// it declares `promote`), or null for the benchmark itself.
function seriesChartKey(series, meta) {
  if (series.params === null || !meta) return null;
  const promote = promotedParam(undefined, meta);
  if (!promote || !Object.hasOwn(series.params, promote)) return plotKey(series.params, series.kernel);
  const {[promote]: _promoted, ...rest} = series.params;
  return JSON.stringify([Object.entries(rest).sort(), series.kernel, promote]);
}

// How long a series' chart may take to show (a hosted page loads first)
// before its dot stops waiting to fall back.
const FOLLOW_MS = 15_000;

// Opens the chart `chartKey` of a benchmark at `unit`, or the benchmark's
// card when that chart, once shown, draws no plot of the unit (a promoted
// chart whose series have one x each has no slope to draw). The fallback
// is dropped when the reader navigates elsewhere first.
function openChart(group, benchmark, chartKey, unit) {
  const fallback = benchmarkAnchor(group, benchmark);
  if (chartKey === null) {
    window.location.hash = fallback;
    return;
  }
  const target = chartAnchor(group, benchmark, chartKey, unit);
  window.location.hash = target;
  const stop = () => {
    observer.disconnect();
    clearTimeout(timer);
    window.removeEventListener('hashchange', moved);
  };
  const moved = () => {
    if (window.location.hash !== '#' + target) stop();
  };
  const check = () => {
    if (document.getElementById(target)) return stop();
    const card = document.getElementById(fallback);
    const chart = card && [...card.querySelectorAll('[data-chart]')].find((node) => node.dataset.chart === chartKey);
    if (chart) {
      stop();
      window.location.hash = fallback;
    }
  };
  const observer = new MutationObserver(check);
  observer.observe(document.body, {childList: true, subtree: true});
  const timer = setTimeout(stop, FOLLOW_MS);
  window.addEventListener('hashchange', moved);
  check();
}

// The error axis shared by the groups `data`: linear from 0, or
// logarithmic by decades when the errors spread over orders of magnitude
// (preferErrorLog); exact matches sit at a log axis's floor.
function errorAxis(data) {
  const values = [];
  let max = 0,
    least = Infinity;
  const note = (value) => {
    values.push(value);
    if (value > max) max = value;
    if (value > 0 && value < least) least = value;
  };
  for (const group of data) {
    note(group.error);
    for (const column of group.benchmarks) {
      note(column.error);
      for (const series of column.series) note(series.error);
    }
  }
  if (max > 0 && preferErrorLog(values)) {
    const low = Math.floor(Math.log10(least));
    const high = Math.max(low + 1, Math.ceil(Math.log10(max)));
    const ticks = [];
    for (let power = low; power <= high; power++)
      for (const m of high - low === 1 ? [1, 2, 5] : [1])
        if (power + Math.log10(m) <= high) ticks.push(m * 10 ** power);
    return {
      ticks,
      label: (tick) => +tick.toPrecision(3) + '%',
      share: (value) => (Math.log10(Math.max(value, 10 ** low)) - low) / (high - low),
    };
  }
  const step = niceStep(max / 4);
  const top = step * Math.max(1, Math.ceil(max / step));
  return {
    ticks: Array.from({length: Math.round(top / step) + 1}, (_, i) => step * i),
    label: (tick) => tickLabel(tick, step) + '%',
    share: (value) => value / top,
  };
}

const MAX_CHARS = 16;
// Least distance between the centers of two series dots in a swarm.
const SPACING = 2 * SMALL + 0.5;

// The horizontal offsets, from the column's center, of dots at heights `ys`
// (pixels) in a swarm, as seaborn's swarmplot lays them out (its Beeswarm):
// from the top down, each dot goes at the center if it overlaps no placed
// dot, else at the free position nearest the center among those touching a
// placed dot it could overlap, on either side. So the swarm is as wide as
// its dots are dense at each height, like a violin. A dot that finds no
// free position within `half` of the center goes to an edge, alternately
// right and left (seaborn's gutters), where it may overlap others; such
// dots are not avoided. Deterministic: ties keep their order.
export function swarm(ys, half) {
  const order = ys.map((_, j) => j).sort((a, b) => ys[a] - ys[b] || a - b);
  const offsets = new Array(ys.length);
  // Placed dots inside the gutters, by height.
  const placed = [];
  let near = 0;
  let edge = 0;
  const limit = SPACING * SPACING - 1e-6;
  for (const j of order) {
    const y = ys[j];
    // Only dots within SPACING above can overlap.
    while (near < placed.length && y - placed[near].y >= SPACING) near++;
    // Candidates: the center, then each nearby dot's touching positions,
    // nearest dot first, alternately left and right first.
    const candidates = [0];
    let leftFirst = true;
    for (let k = placed.length - 1; k >= near; k--) {
      const other = placed[k];
      const dx = Math.sqrt(Math.max(SPACING * SPACING - (y - other.y) ** 2, 0));
      if (leftFirst) candidates.push(other.x - dx, other.x + dx);
      else candidates.push(other.x + dx, other.x - dx);
      leftFirst = !leftFirst;
    }
    // Array sort is stable: equal distances keep candidate order.
    candidates.sort((a, b) => Math.abs(a) - Math.abs(b));
    let x = null;
    for (const candidate of candidates) {
      if (Math.abs(candidate) > half + 1e-9) break;
      let free = true;
      for (let k = near; k < placed.length && free; k++)
        if ((candidate - placed[k].x) ** 2 + (y - placed[k].y) ** 2 < limit) free = false;
      if (free) {
        x = candidate;
        break;
      }
    }
    if (x === null) {
      offsets[j] = edge++ % 2 ? -half : half;
      continue;
    }
    offsets[j] = x;
    placed.push({x, y});
  }
  return offsets;
}

// The groups `data` as one suite: every benchmark (with its `group`) in one
// list by decreasing error, ties by group order and then benchmark, and the suite's
// weighted error, the mean of all its benchmarks' errors (exact, as each
// benchmark's error counts all its series, drawn or not). One group's is
// its own.
export function weightedSuite(data) {
  const columns = data
    .flatMap(({group, benchmarks}, order) => benchmarks.map((column) => ({...column, group, order})))
    .sort((a, b) => b.error - a.error || a.order - b.order || (a.benchmark < b.benchmark ? -1 : a.benchmark > b.benchmark ? 1 : 0));
  const error = data.length === 1 ? data[0].error : orderedMean(columns.map((column) => column.error));
  return {error, columns};
}

// Where everything of the groups `data` sits in a plot `width` wide (0
// before it is measured) and `height` high: the axis, the suite's columns
// and their labels, and the dots' centers.
function layout(data, width, height) {
  const axis = errorAxis(data);
  const {error, columns} = weightedSuite(data);
  const labels = columns.map(({benchmark}) => {
    const label = displayName(benchmark);
    return label.length > MAX_CHARS ? label.slice(0, MAX_CHARS - 1) + '…' : label;
  });
  // Room on the left for the first column's slanted label: about 6.2 units
  // per character of 11px text, at 50°.
  const slant = (labels[0]?.length ?? 0) * 6.2 * Math.cos((50 * Math.PI) / 180);
  const widthFor = (left) => Math.max(width || 360, left + RIGHT + columns.length * MIN_BAND);
  const left = Math.max(AXIS, slant - (widthFor(AXIS) - AXIS - RIGHT) / columns.length / 2 + 4);
  const W = widthFor(left);
  const band = (W - left - RIGHT) / columns.length;
  const plotHeight = height - TOP - BOTTOM;
  const y = (value) => TOP + plotHeight * (1 - axis.share(value));
  // Each column's series dots form a swarm around its center (swarm), as
  // wide as they are dense; the benchmark's dot sits on top at the center.
  const half = band / 2 - SMALL;
  const marks = columns.map((column, i) => {
    const cx = left + band * (i + 0.5);
    const ys = column.series.map((series) => y(series.error));
    const offsets = swarm(ys, half);
    return {
      cx,
      cy: y(column.error),
      series: ys.map((cy, j) => ({cx: cx + offsets[j], cy})),
    };
  });
  return {axis, error, columns, labels, left, W, band, plotHeight, y, marks};
}

// The plot of the weighted chart (WeightedChart): in the card, `H` high
// and scrolling sideways when its columns need more than its width; with
// `fill`, as large as the expanded overlay's plot area. `onNavigate` runs
// when a click shows a benchmark or series.
function WeightedPlot({data, groupName, named, benchmarks, theme, locateSeries, fill = false, onNavigate = null}) {
  const {ref, width, height: room} = useElementSize();
  // The overlay leaves room for a sideways scrollbar.
  const height = fill ? Math.max(H, room - 16) : H;
  // The hovered mark, {data, i, j}: column i, and its series j or null for
  // the benchmark. It belongs to the data it was hovered in, so new data
  // (a live update may reorder or drop columns) shows none.
  const [hovered, setHover] = useState(null);
  const {axis, error, columns, labels, left, W, band, plotHeight, y, marks} = useMemo(
    () => layout(data, width, height),
    [data, width, height],
  );
  const live = hovered?.data === data ? hovered : null;
  const shown = live && columns[live.i];
  const hover = shown && (live.j === null || live.j < shown.series.length) ? live : null;
  const hoverMark = hover && (hover.j === null ? marks[hover.i] : marks[hover.i].series[hover.j]);
  const enter = (i, j) => () => setHover({data, i, j});
  // The pending hosted lookup: a newer click aborts it, and navigating
  // elsewhere meanwhile leaves its answer unused.
  const pending = useRef(null);
  useEffect(() => () => pending.current?.abort(), []);
  const open = async (column, series) => {
    pending.current?.abort();
    pending.current = null;
    if (!locateSeries) {
      onNavigate?.();
      openChart(column.group, column.benchmark, seriesChartKey(series, meta(column)), series.unit);
      return;
    }
    let chartKey = null;
    if (series.plot !== null) {
      const controller = new AbortController();
      pending.current = controller;
      const hash = window.location.hash;
      try {
        chartKey = await locateSeries(column.group, column.benchmark, series, controller.signal);
      } catch {
        // The benchmark, as for a series without its plot.
      }
      if (pending.current !== controller || controller.signal.aborted || window.location.hash !== hash) return;
      pending.current = null;
    }
    onNavigate?.();
    openChart(column.group, column.benchmark, chartKey, series.unit);
  };
  const leave = () => setHover(null);
  const meta = (column) => benchmarks?.[column.benchmark];
  // Other drawn series of the hovered one's column with the same error,
  // whose dots hide each other.
  let tied = 0;
  if (hover && hover.j !== null)
    for (const [j, other] of shown.series.entries())
      if (j !== hover.j && other.error === shown.series[hover.j].error) tied++;
  const color = theme.palette[0];
  const prefix = (column) => (named ? groupName(column.group) + ' · ' : '');
  return (
    <div className={'weighted-scroll' + (fill ? ' chart-overlay-plot' : '')} ref={ref}>
      <div className="weighted-plot" style={{width: W}}>
        <svg
          width={W}
          height={height}
          viewBox={`0 0 ${W} ${height}`}
          role="img"
          aria-label={
            'Benchmark error (weighted) ' + formatError(error) + ': ' +
            columns.map((b) => prefix(b) + displayName(b.benchmark) + ' ' + formatError(b.error)).join(', ')
          }
          onMouseLeave={leave}
        >
          {axis.ticks.map((tick) => (
            <g key={tick}>
              <line x1={left} x2={W - RIGHT} y1={y(tick)} y2={y(tick)} stroke={theme.grid} />
              <text x={left - 6} y={y(tick) + 3.5} textAnchor="end" className="weighted-tick" fill={theme.label}>
                {axis.label(tick)}
              </text>
            </g>
          ))}
          {hover && (
            <rect
              x={marks[hover.i].cx - band / 2}
              y={TOP}
              width={band}
              height={plotHeight}
              className="weighted-hover"
              pointerEvents="none"
            />
          )}
          {columns.map((column, i) => (
            <text
              key={column.group + ' ' + column.benchmark}
              transform={`translate(${marks[i].cx + 3.5},${height - BOTTOM + 8}) rotate(-50)`}
              textAnchor="end"
              className={'weighted-tick' + (hover?.i === i ? ' active' : '')}
              fill={theme.label}
            >
              {labels[i]}
            </text>
          ))}
          <line
            x1={left}
            x2={W - RIGHT}
            y1={y(error)}
            y2={y(error)}
            stroke={theme.reference}
            strokeWidth={1.5}
            strokeDasharray="5 3"
            pointerEvents="none"
          />
          {/* Series dots under benchmark dots: where they overlap, the
              benchmark dot, painted last, takes the pointer. A
              transparent stroke widens each dot's target. */}
          {columns.map((column, i) => (
            <g key={column.group + ' ' + column.benchmark}>
              {column.series.map((series, j) => (
                <circle
                  key={j}
                  className="weighted-series"
                  cx={marks[i].series[j].cx}
                  cy={marks[i].series[j].cy}
                  r={SMALL}
                  fill={color}
                  fillOpacity={0.35}
                  stroke="transparent"
                  strokeWidth={3}
                  onMouseEnter={enter(i, j)}
                  onMouseLeave={leave}
                  onClick={() => open(column, series)}
                />
              ))}
            </g>
          ))}
          {columns.map((column, i) => (
            <a
              key={column.group + ' ' + column.benchmark}
              href={'#' + benchmarkAnchor(column.group, column.benchmark)}
              aria-label={
                prefix(column) +
                displayName(column.benchmark) + ': ' + formatError(column.error) + ' over ' +
                column.count + ' series'
              }
              onClick={(event) => {
                // Leaving the overlay unmounts the link before it would be
                // followed, so the overlay follows it here.
                if (!onNavigate) return;
                event.preventDefault();
                window.location.hash = '#' + benchmarkAnchor(column.group, column.benchmark);
                onNavigate();
              }}
              onMouseEnter={enter(i, null)}
              onMouseLeave={leave}
              onFocus={enter(i, null)}
              onBlur={leave}
            >
              <circle
                cx={marks[i].cx}
                cy={marks[i].cy}
                r={hover?.i === i && hover.j === null ? BIG + 1 : BIG}
                fill={color}
                stroke="var(--surface)"
                strokeWidth={2}
              />
            </a>
          ))}
          {hover && hover.j !== null && (
            <circle
              cx={hoverMark.cx}
              cy={hoverMark.cy}
              r={SMALL + 1.5}
              fill={color}
              stroke="var(--surface)"
              strokeWidth={1.5}
              pointerEvents="none"
            />
          )}
        </svg>
        {hover && (
          <div
            className={'run-trend-tooltip weighted-tooltip' + (hoverMark.cx > W / 2 ? ' left' : '')}
            style={{left: hoverMark.cx}}
            role="status"
          >
            <strong>
              {prefix(shown) + displayName(shown.benchmark)}
            </strong>
            {hover.j === null ? (
              <>
                <span>Series<b>{shown.count.toLocaleString()}</b></span>
                {shown.series.length < shown.count && (
                  <span>
                    Drawn<b>{shown.series.length.toLocaleString()} of {shown.count.toLocaleString()}</b>
                  </span>
                )}
                <span>Error<b>{formatError(shown.error)}</b></span>
              </>
            ) : (
              <>
                <span>{seriesLabel(shown.series[hover.j].params, meta(shown))}</span>
                <span>Error<b>{formatError(shown.series[hover.j].error)}</b></span>
                {tied > 0 && <span>+{tied.toLocaleString()} more series with the same error</span>}
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

// The weighted chart of the groups `data` ([{group, error, benchmarks}],
// see weightedCharts), drawn as one suite (weightedSuite); `count` is the
// comparisons it covers. `groupName(key)` names a group, and `named` (an
// Overview of several selected groups, even when only one of them has
// comparisons) names each benchmark's group in its tooltip and label, as
// groups may share benchmark names. `benchmarks` holds the declarations. The
// hosted viewer passes `locateSeries(group, benchmark, series, signal)`,
// which resolves to the key of the chart of the series' plot (only the
// server knows it); without it a series links by its file-viewer chart key.
// Like the other summary charts, it expands to a full-screen overlay.
export function WeightedChart({data, count, groupName, named = false, scope, benchmarks, theme, locateSeries = null}) {
  const [expanded, setExpanded] = useState(false);
  const collapse = useCallback(() => setExpanded(false), []);
  const {error, columns} = useMemo(() => weightedSuite(data), [data]);
  const anchor = summaryAnchor(scope, 'weighted');
  const title = 'Benchmark error (weighted)';
  const sampled = columns.some((column) => column.series.length < column.count);
  const color = theme.palette[0];
  const legend = (
    <ul className="weighted-legend">
        <li>
          <svg className="key" viewBox="0 0 12 12" aria-hidden="true">
            <circle cx={6} cy={6} r={BIG} fill={color} />
          </svg>
          Benchmark
        </li>
        <li>
          <svg className="key" viewBox="0 0 12 12" aria-hidden="true">
            <circle cx={6} cy={6} r={SMALL + 0.5} fill={color} fillOpacity={0.4} />
          </svg>
          Parameter series
        </li>
        <li>
          <svg className="key" viewBox="0 0 12 12" aria-hidden="true">
            <line x1={0} x2={12} y1={6} y2={6} stroke={theme.reference} strokeWidth={1.5} strokeDasharray="3 2" />
          </svg>
          Weighted error
        </li>
    </ul>
  );
  const plot = {data, groupName, named, benchmarks, theme, locateSeries};
  return (
    <Paper component="figure" className="card report-anchor weighted-chart" id={anchor} withBorder radius="md" p="md">
      <figcaption className="linked-heading">
        {title}
        <SectionLink id={anchor} title={title} />
      </figcaption>
      <div className="scale-controls" role="group" aria-label="Chart controls">
        <ExpandButton title={title} onClick={() => setExpanded(true)} />
      </div>
      {legend}
      <WeightedPlot {...plot} />
      <ChartModal opened={expanded} onClose={collapse} title={title}>
        <WeightedOverlay legend={legend} onClose={collapse}>
          <WeightedPlot {...plot} fill onNavigate={collapse} />
        </WeightedOverlay>
      </ChartModal>
      <PlotDetails entries={[['Weighted error', formatError(error)]]} count={count}>
        <p className="summary-note">
          Each benchmark counts equally{named ? ', across the selected groups' : ''}, each parameter
          series equally within its benchmark, each x equally within its series and each launch
          equally within its x; errors are absolute.
          {sampled &&
            ' A benchmark with many series draws a sample of them, evenly spaced by error from the least to the most; its error counts them all.'}
          {' '}A benchmark's series dots spread sideways where many have similar errors. Click a dot
          to show its benchmark or series.
        </p>
      </PlotDetails>
    </Paper>
  );
}

// The expanded weighted chart: its legend and plot; Escape closes it.
function WeightedOverlay({legend, onClose, children}) {
  useEscapeClose(onClose);
  return (
    <>
      {legend}
      {children}
    </>
  );
}
