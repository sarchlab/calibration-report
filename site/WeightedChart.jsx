// The weighted benchmark-error chart of an accuracy summary (README,
// "Weighted accuracy"): one column per benchmark, from the largest error to
// the smallest, with a box plot of its launches' errors, a large dot at the
// benchmark's weighted error on top, and a line at the suite's. The
// Overview ranks its selected groups' benchmarks together, as one suite.
import {Paper} from '@mantine/core';
import {useElementSize} from '@mantine/hooks';
import {useCallback, useLayoutEffect, useMemo, useRef, useState} from 'react';
import {niceStep, tickLabel} from './ProjectRuns.jsx';
import {benchmarkAnchor, SectionLink, summaryAnchor} from './ReportLinks.jsx';
import {displayName, orderedMean, preferErrorLog} from './model.js';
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

// The error axis shared by the groups `data`: linear from 0 over every
// value, or logarithmic by decades when the errors spread over orders of
// magnitude. A log axis spans the values too, but at most a decade below
// the least box (Q1) or dot and 1 above the greatest box (Q3) or dot, so a
// few extreme launches do not squeeze the boxes; `bounds` then holds its
// least and greatest powers of ten, and launches beyond them (exact
// matches always) are beyond the axis (beyondAxis). A dot or box at 0
// sits at the floor.
// Decades a log axis keeps below the least box (Q1) or dot, and above the
// greatest box (Q3), dot or weighted error.
const FLOOR_DECADES = 1;
const TOP_DECADES = 1;
export function errorAxis(data) {
  const values = [];
  let max = 0,
    least = Infinity,
    fitMax = 0,
    fitLeast = Infinity;
  const note = (value) => {
    values.push(value);
    if (value > max) max = value;
    if (value > 0 && value < least) least = value;
  };
  // What the axis always shows: the dots, boxes and weighted error line.
  const fit = (low, high = low) => {
    if (high > fitMax) fitMax = high;
    if (low > 0 && low < fitLeast) fitLeast = low;
  };
  for (const group of data) {
    note(group.error);
    fit(group.error);
    for (const column of group.benchmarks) {
      for (const value of [column.error, column.q1, column.median, column.q3, column.lo, column.hi, ...column.outliers])
        note(value);
      fit(column.error);
      fit(column.q1, column.q3);
    }
  }
  // Few values may not sway preferErrorLog, so errors two orders of
  // magnitude apart also choose log here, lest the least sit on 0.
  if (max > 0 && (preferErrorLog(values) || max / least >= 100)) {
    const decade = (value, round) => round(Math.log10(value));
    let low = decade(least, Math.floor);
    if (fitLeast < Infinity) low = Math.max(low, decade(fitLeast, Math.floor) - FLOOR_DECADES);
    let high = decade(max, Math.ceil);
    if (fitMax > 0) high = Math.min(high, decade(fitMax, Math.ceil) + TOP_DECADES);
    high = Math.max(low + 1, high);
    const ticks = [];
    for (let power = low; power <= high; power++)
      for (const m of high - low === 1 ? [1, 2, 5] : [1])
        if (power + Math.log10(m) <= high) ticks.push(m * 10 ** power);
    return {
      ticks,
      label: (tick) => +tick.toPrecision(3) + '%',
      share: (value) => (Math.log10(Math.min(Math.max(value, 10 ** low), 10 ** high)) - low) / (high - low),
      bounds: {low, high},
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

// How many launches of `column` lie beyond the log `axis`, {below, above}
// (none on a linear one), counted exactly from its `decades`. Without them
// (an older summary) the box and outliers only tell whether any do: the
// counts are then null or 0.
export function beyondAxis(column, axis) {
  if (!axis.bounds) return {below: 0, above: 0};
  const {low, high} = axis.bounds;
  if (column.decades) {
    const [zeros, first, ...counts] = column.decades;
    let below = zeros,
      above = 0;
    counts.forEach((count, i) => {
      if (first + i < 2 * low) below += count;
      else if (first + i > 2 * high) above += count;
    });
    return {below, above};
  }
  const values = [column.lo, column.hi, ...column.outliers];
  return {
    below: values.some((value) => !(value >= 10 ** low)) ? null : 0,
    above: values.some((value) => value > 10 ** high) ? null : 0,
  };
}

// Whether a column of the groups `data` has launches beyond its axis.
const truncates = (data) => {
  const axis = errorAxis(data);
  return data.some((group) => group.benchmarks.some((column) => {
    const {below, above} = beyondAxis(column, axis);
    return below !== 0 || above !== 0;
  }));
};

// A column's mark for launches beyond the axis: a small triangle, its tip
// at the plot's `edge`, pointing down (`direction` 1) or up (-1) past it.
const TRIANGLE = 3;
const beyondMark = (cx, edge, direction) =>
  `M${cx - TRIANGLE},${edge - direction * 1.5 * TRIANGLE}L${cx + TRIANGLE},${edge - direction * 1.5 * TRIANGLE}L${cx},${edge}Z`;

const MAX_CHARS = 16;
// A column's React key: names may hold any character.
const columnKey = (column) => JSON.stringify([column.group, column.benchmark]);

// The groups `data` as one suite: every benchmark (with its `group`) in one
// list by decreasing error, ties by group order and then benchmark, and the
// suite's weighted error, the mean of all its benchmarks' errors (exact, as
// each benchmark's error counts all its series). One group's is its own.
export function weightedSuite(data) {
  const columns = data
    .flatMap(({group, benchmarks}, order) => benchmarks.map((column) => ({...column, group, order})))
    .sort((a, b) => b.error - a.error || a.order - b.order || (a.benchmark < b.benchmark ? -1 : a.benchmark > b.benchmark ? 1 : 0));
  const error = data.length === 1 ? data[0].error : orderedMean(columns.map((column) => column.error));
  return {error, columns};
}

// Where everything of the groups `data` sits in a plot `width` wide (0
// before it is measured) and `height` high: the axis, the suite's columns,
// their labels and centers, and the width of a box.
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
  // Room for the longest tick label (as wide as above), at least AXIS.
  const axisRoom = Math.max(AXIS, Math.max(...axis.ticks.map((tick) => axis.label(tick).length)) * 6.2 + 10);
  const left = Math.max(axisRoom, slant - (widthFor(axisRoom) - axisRoom - RIGHT) / columns.length / 2 + 4);
  const W = widthFor(left);
  const band = (W - left - RIGHT) / columns.length;
  const plotHeight = height - TOP - BOTTOM;
  const y = (value) => TOP + plotHeight * (1 - axis.share(value));
  const centers = columns.map((_, i) => left + band * (i + 0.5));
  const box = Math.min(band - 6, 24);
  const beyond = columns.map((column) => beyondAxis(column, axis));
  return {axis, error, columns, labels, left, W, band, box, plotHeight, y, centers, beyond};
}

// The plot of the weighted chart (WeightedChart): in the card, `H` high
// and scrolling sideways when its columns need more than its width; with
// `fill`, as large as the expanded overlay's plot area. Each column is one
// link to its benchmark; `onNavigate` runs when one is followed. `anchor`
// is the chart's own fragment.
function WeightedPlot({data, groupName, named, theme, anchor, fill = false, onNavigate = null}) {
  const {ref, width, height: room} = useElementSize();
  // The overlay leaves room for a sideways scrollbar.
  const height = fill ? Math.max(H, room - 16) : H;
  // The hovered column, {data, i}. It belongs to the data it was hovered
  // in, so new data (a live update may reorder or drop columns) shows none.
  const [hovered, setHover] = useState(null);
  const {axis, error, columns, labels, left, W, band, box, plotHeight, y, centers, beyond} = useMemo(
    () => layout(data, width, height),
    [data, width, height],
  );
  const hover = hovered?.data === data && hovered.i < columns.length ? hovered.i : null;
  const shown = hover === null ? null : columns[hover];
  const enter = (i) => () => setHover({data, i});
  const leave = () => setHover(null);
  // The tooltip sits beside its column, within the visible part of the
  // scrolled plot: right of the column if it fits, else left, else at the
  // nearer edge. Placed once measured, and again as the plot scrolls.
  const tip = useRef(null);
  const view = useRef(null);
  const measure = useCallback(
    (node) => {
      view.current = node;
      ref(node);
    },
    [ref],
  );
  const [scrolled, setScrolled] = useState(0);
  const [tipLeft, setTipLeft] = useState(null);
  useLayoutEffect(() => {
    if (hover === null || !tip.current || !view.current) return;
    const {scrollLeft, clientWidth} = view.current;
    const tipWidth = tip.current.offsetWidth;
    const low = scrollLeft + 4;
    const high = scrollLeft + clientWidth - tipWidth - 4;
    const cx = centers[hover];
    let x = cx + 14;
    if (x > high) x = cx - 14 - tipWidth;
    setTipLeft(Math.max(low, Math.min(x, high)));
  }, [hover, centers, scrolled]);
  const color = theme.palette[0];
  const prefix = (column) => (named ? groupName(column.group) + ' · ' : '');
  const range = (low, high) => formatError(low) + ' – ' + formatError(high);
  return (
    <div
      className={'weighted-scroll' + (fill ? ' chart-overlay-plot' : '')}
      ref={measure}
      onScroll={(event) => setScrolled(event.currentTarget.scrollLeft)}
    >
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
          {hover !== null && (
            <rect
              x={centers[hover] - band / 2}
              y={TOP}
              width={band}
              height={plotHeight}
              className="weighted-hover"
              pointerEvents="none"
            />
          )}
          {columns.map((column, i) => (
            <text
              key={columnKey(column)}
              transform={`translate(${centers[i] + 3.5},${height - BOTTOM + 8}) rotate(-50)`}
              textAnchor="end"
              className={'weighted-tick' + (hover === i ? ' active' : '')}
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
          {/* Outliers, and the marks of launches beyond the axis (in place
              of those outliers), are not targets of their own. */}
          {columns.map((column, i) => {
            const shownOutlier = (value) =>
              !axis.bounds || (value >= 10 ** axis.bounds.low && value <= 10 ** axis.bounds.high);
            return (
              <g key={columnKey(column)} className="weighted-outliers" pointerEvents="none">
                {column.outliers.filter(shownOutlier).map((value, j) => (
                  <circle key={j} cx={centers[i]} cy={y(value)} r={SMALL} fill="none" stroke={color} strokeOpacity={0.6} />
                ))}
                {beyond[i].below !== 0 && (
                  <path className="weighted-beyond below" d={beyondMark(centers[i], TOP + plotHeight, 1)} fill={color} />
                )}
                {beyond[i].above !== 0 && (
                  <path className="weighted-beyond above" d={beyondMark(centers[i], TOP, -1)} fill={color} />
                )}
              </g>
            );
          })}
          {/* Each column, box and benchmark dot, is one link; a transparent
              rectangle makes its whole band the target. */}
          {columns.map((column, i) => {
            const cx = centers[i];
            const half = box / 2;
            return (
              <a
                key={columnKey(column)}
                className="weighted-column"
                href={'#' + benchmarkAnchor(column.group, column.benchmark)}
                aria-label={
                  prefix(column) + displayName(column.benchmark) + ': ' + formatError(column.error) + ' over ' +
                  column.count + ' series'
                }
                onClick={(event) => {
                  // A modified click opens the link elsewhere: this tab stays.
                  if (event.defaultPrevented || event.button !== 0 || event.metaKey ||
                      event.ctrlKey || event.shiftKey || event.altKey)
                    return;
                  // As "Show in chart": the fragment first names this chart,
                  // so following the column always changes it (and the
                  // report resolves it) even when it already named the
                  // benchmark, and Back returns here. The overlay closes
                  // first, as its links would leave with it.
                  event.preventDefault();
                  window.history.replaceState(window.history.state, '', '#' + anchor);
                  onNavigate?.();
                  window.location.hash = benchmarkAnchor(column.group, column.benchmark);
                }}
                onMouseEnter={enter(i)}
                onMouseLeave={leave}
                onFocus={enter(i)}
                onBlur={leave}
              >
                <rect x={cx - band / 2} y={TOP} width={band} height={plotHeight} fill="transparent" />
                {/* One launch has no box: its dot is the benchmark's. */}
                {column.launches > 1 && (
                  <g className="weighted-box" stroke={color} strokeWidth={1.25}>
                    <line x1={cx} x2={cx} y1={y(column.hi)} y2={y(column.q3)} />
                    <line x1={cx} x2={cx} y1={y(column.q1)} y2={y(column.lo)} />
                    <line x1={cx - half / 2} x2={cx + half / 2} y1={y(column.hi)} y2={y(column.hi)} />
                    <line x1={cx - half / 2} x2={cx + half / 2} y1={y(column.lo)} y2={y(column.lo)} />
                    <rect
                      x={cx - half}
                      y={y(column.q3)}
                      width={box}
                      height={y(column.q1) - y(column.q3)}
                      fill={color}
                      fillOpacity={0.18}
                    />
                    <line x1={cx - half} x2={cx + half} y1={y(column.median)} y2={y(column.median)} strokeWidth={2} />
                  </g>
                )}
                <circle
                  cx={cx}
                  cy={y(column.error)}
                  r={hover === i ? BIG + 1 : BIG}
                  fill={color}
                  stroke="var(--surface)"
                  strokeWidth={2}
                />
              </a>
            );
          })}
        </svg>
        {shown && (
          <div
            ref={tip}
            className="run-trend-tooltip weighted-tooltip"
            style={{left: tipLeft ?? centers[hover]}}
            role="status"
          >
            <strong>{prefix(shown) + displayName(shown.benchmark)}</strong>
            <span>Launches<b>{shown.launches.toLocaleString()}</b></span>
            <span>Series<b>{shown.count.toLocaleString()}</b></span>
            {shown.launches === 1 ? (
              <span>Error<b>{formatError(shown.error)}</b></span>
            ) : (
              <>
                <span>Mean (weighted)<b>{formatError(shown.error)}</b></span>
                <span>Launch median<b>{formatError(shown.median)}</b></span>
                <span>Launch Q1–Q3<b>{range(shown.q1, shown.q3)}</b></span>
                <span>Launch whiskers<b>{range(shown.lo, shown.hi)}</b></span>
              </>
            )}
            {['below', 'above'].map((side) => {
              const count = beyond[hover][side];
              if (count === 0) return null;
              return (
                <span key={side} className="weighted-beyond-count">
                  {count === null
                    ? 'Launches ' + side + ' the axis'
                    : count.toLocaleString() + (count === 1 ? ' launch ' : ' launches ') + side + ' the axis'}
                </span>
              );
            })}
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
// groups may share benchmark names. Like the other summary charts, it
// expands to a full-screen overlay.
export function WeightedChart({data, count, groupName, named = false, scope, theme}) {
  const [expanded, setExpanded] = useState(false);
  const collapse = useCallback(() => setExpanded(false), []);
  const {error} = useMemo(() => weightedSuite(data), [data]);
  const truncated = useMemo(() => truncates(data), [data]);
  const anchor = summaryAnchor(scope, 'weighted');
  const title = 'Benchmark error (weighted)';
  const color = theme.palette[0];
  const legend = (
    <ul className="weighted-legend">
      <li>
        <svg className="key" viewBox="0 0 12 12" aria-hidden="true">
          <circle cx={6} cy={6} r={BIG} fill={color} />
        </svg>
        Benchmark (weighted)
      </li>
      <li>
        <svg className="key" viewBox="0 0 12 12" aria-hidden="true">
          <g stroke={color} strokeWidth={1}>
            <line x1={6} x2={6} y1={0} y2={3} />
            <line x1={6} x2={6} y1={9} y2={12} />
            <rect x={2} y={3} width={8} height={6} fill={color} fillOpacity={0.18} />
            <line x1={2} x2={10} y1={6.5} y2={6.5} strokeWidth={1.5} />
          </g>
        </svg>
        Launches: Q1–Q3, median, whiskers 1.5 IQR
      </li>
      <li>
        <svg className="key" viewBox="0 0 12 12" aria-hidden="true">
          <circle cx={6} cy={6} r={SMALL + 0.5} fill="none" stroke={color} />
        </svg>
        Outlier launches
      </li>
      <li>
        <svg className="key" viewBox="0 0 12 12" aria-hidden="true">
          <line x1={0} x2={12} y1={6} y2={6} stroke={theme.reference} strokeWidth={1.5} strokeDasharray="3 2" />
        </svg>
        Weighted error
      </li>
      {truncated && (
        <li className="weighted-beyond-key">
          <svg className="key wide" viewBox="0 0 22 12" aria-hidden="true">
            <path d={beyondMark(5, 8.25, 1)} fill={color} />
            <path d={beyondMark(17, 3.75, -1)} fill={color} />
          </svg>
          Launches beyond the axis
        </li>
      )}
    </ul>
  );
  const plot = {data, groupName, named, theme, anchor};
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
          equally within its x; errors are absolute. A benchmark's dot is this weighted mean; its box
          shows the errors of all its launches, unweighted, so the dot can sit outside it. The box
          spans their middle half with a line at their median, the whiskers reach the furthest
          launch within 1.5 IQR of the box, and circles mark the launches beyond (a sample of them,
          evenly spaced and always the extremes, when there are many). Click a column to show its
          benchmark.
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
