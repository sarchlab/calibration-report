// The weighted benchmark-error chart of an accuracy summary (README,
// "Weighted accuracy"): one column per benchmark, ordered by its error, with
// a large dot for the benchmark and a strip of small dots for its parameter
// series, and a line at the group's weighted error. The Overview draws its
// selected groups in one chart, a section per group.
import {Paper} from '@mantine/core';
import {useElementSize} from '@mantine/hooks';
import {useEffect, useMemo, useRef, useState} from 'react';
import {niceStep, tickLabel} from './ProjectRuns.jsx';
import {benchmarkAnchor, chartAnchor, SectionLink, summaryAnchor} from './ReportLinks.jsx';
import {displayName, plotKey, preferErrorLog, promotedParam} from './model.js';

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
// Height of the group names under a chart that names its groups.
const GROUP_ROW = 18;

// Where everything of the groups `data` sits in a plot `width` wide (0
// before it is measured): the axis, the columns (each benchmark with its
// `group`) and their labels, the groups' sections of columns, and the dots'
// centers.
function layout(data, width, named) {
  const axis = errorAxis(data);
  const columns = [];
  const sections = data.map(({group, error, benchmarks}) => {
    const start = columns.length;
    for (const column of benchmarks) columns.push({...column, group});
    return {group, error, start, end: columns.length};
  });
  const height = H + (named ? GROUP_ROW : 0);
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
  const plotHeight = H - TOP - BOTTOM;
  const y = (value) => TOP + plotHeight * (1 - axis.share(value));
  // Series dots sit beside their benchmark's dot, alternately left and
  // right, spread by the golden ratio so a strip sorted by error scatters
  // evenly; the inner edge clears the benchmark dot, so even a lone series
  // in the narrowest column can be pointed at.
  const inner = BIG + 1;
  const outer = Math.max(inner, Math.min(band / 2 - SMALL, 14));
  const offset = (j) => (j % 2 ? 1 : -1) * (inner + ((j * 0.6180339887) % 1) * (outer - inner));
  const marks = columns.map((column, i) => {
    const cx = left + band * (i + 0.5);
    return {
      cx,
      cy: y(column.error),
      series: column.series.map((series, j) => ({cx: cx + offset(j), cy: y(series.error)})),
    };
  });
  return {axis, columns, sections, labels, left, W, height, band, plotHeight, y, marks};
}

// The weighted chart of the groups `data` ([{group, error, benchmarks}],
// see weightedCharts), in sections in that order when there are several;
// `groupName(key)` names a group, and `named` (an Overview of several
// selected groups, even when only one of them has comparisons) names the
// groups in the caption, under their sections and in tooltips.
// `benchmarks` holds the declarations. The
// hosted viewer passes `locateSeries(group, benchmark, series, signal)`,
// which resolves to the key of the chart of the series' plot (only the
// server knows it); without it a series links by its file-viewer chart key.
export function WeightedChart({data, groupName, named = false, scope, benchmarks, theme, locateSeries = null}) {
  const {ref, width} = useElementSize();
  // The hovered mark, {data, i, j}: column i, and its series j or null for
  // the benchmark. It belongs to the data it was hovered in, so new data
  // (a live update may reorder or drop columns) shows none.
  const [hovered, setHover] = useState(null);
  const {axis, columns, sections, labels, left, W, height, band, plotHeight, y, marks} = useMemo(
    () => layout(data, width, named),
    [data, width, named],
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
  const anchor = summaryAnchor(scope, 'weighted');
  const sampled = columns.some((column) => column.series.length < column.count);
  const color = theme.palette[0];
  // Each group's weighted error, named in an Overview of several groups.
  const values = sections.map(({group, error}) => (named ? groupName(group) + ' ' : '') + formatError(error));
  return (
    <Paper component="figure" className="card report-anchor weighted-chart" id={anchor} withBorder radius="md" p="md">
      <figcaption className="linked-heading">
        <span>Benchmark error (weighted)</span>
        <span className="weighted-value" title="Mean of the benchmark errors">
          {values.join(' · ')}
        </span>
        <SectionLink id={anchor} title="Benchmark error (weighted)" />
      </figcaption>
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
      <div className="weighted-scroll" ref={ref}>
        <div className="weighted-plot" style={{width: W}}>
          <svg
            width={W}
            height={height}
            viewBox={`0 0 ${W} ${height}`}
            role="img"
            aria-label={
              'Benchmark error (weighted) ' +
              sections
                .map(({group, start, end}, k) =>
                  values[k] + ': ' +
                  columns.slice(start, end).map((b) => displayName(b.benchmark) + ' ' + formatError(b.error)).join(', '))
                .join('; ')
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
                transform={`translate(${marks[i].cx + 3.5},${H - BOTTOM + 8}) rotate(-50)`}
                textAnchor="end"
                className={'weighted-tick' + (hover?.i === i ? ' active' : '')}
                fill={theme.label}
              >
                {labels[i]}
              </text>
            ))}
            {/* Each group's weighted error across its own columns; between
                groups, a divider, and each group's name under its section. */}
            {sections.map(({group, error, start, end}, k) => {
              const from = left + band * start;
              const to = left + band * end;
              const chars = Math.max(3, Math.floor((to - from) / 6.5));
              const name = groupName(group);
              return (
                <g key={group} pointerEvents="none">
                  <line x1={from} x2={to} y1={y(error)} y2={y(error)} stroke={theme.reference} strokeWidth={1.5} strokeDasharray="5 3" />
                  {/* Over the plot and the names, not the slanted labels. */}
                  {k > 0 && (
                    <path
                      className="weighted-divider"
                      d={`M${from},${TOP}V${TOP + plotHeight}M${from},${H}V${height - 2}`}
                      stroke={theme.reference}
                      strokeWidth={1}
                    />
                  )}
                  {named && (
                    <text x={(from + to) / 2} y={height - 5} textAnchor="middle" className="weighted-group" fill={theme.label}>
                      {name.length > chars ? name.slice(0, chars - 1) + '…' : name}
                    </text>
                  )}
                </g>
              );
            })}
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
                  (named ? groupName(column.group) + ' · ' : '') +
                  displayName(column.benchmark) + ': ' + formatError(column.error) + ' over ' +
                  column.count + ' series'
                }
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
                {(named ? groupName(shown.group) + ' · ' : '') + displayName(shown.benchmark)}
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
      <p className="summary-note">
        Each benchmark counts equally, each parameter series equally within its benchmark, each x
        equally within its series and each launch equally within its x; errors are absolute.
        {sampled &&
          ' A benchmark with many series draws a sample of them, evenly spaced by error from the least to the most; its error counts them all.'}
        {' '}Click a dot to show its benchmark or series.
      </p>
    </Paper>
  );
}
