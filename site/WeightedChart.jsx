// The weighted benchmark-error chart of an accuracy summary (README,
// "Weighted accuracy"): one column per benchmark, from the largest error to
// the smallest, with a box plot of its launches' errors, a large dot at the
// benchmark's weighted error on top, and a line at the suite's. The
// Overview ranks its selected groups' benchmarks together, as one suite.
import {Paper} from '@mantine/core';
import {useElementSize} from '@mantine/hooks';
import {useCallback, useMemo, useState} from 'react';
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
      for (const value of [column.error, column.q1, column.median, column.q3, column.lo, column.hi, ...column.outliers])
        note(value);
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
  return {axis, error, columns, labels, left, W, band, box, plotHeight, y, centers};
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
  const {axis, error, columns, labels, left, W, band, box, plotHeight, y, centers} = useMemo(
    () => layout(data, width, height),
    [data, width, height],
  );
  const hover = hovered?.data === data && hovered.i < columns.length ? hovered.i : null;
  const shown = hover === null ? null : columns[hover];
  const enter = (i) => () => setHover({data, i});
  const leave = () => setHover(null);
  const color = theme.palette[0];
  const prefix = (column) => (named ? groupName(column.group) + ' · ' : '');
  const range = (low, high) => formatError(low) + ' – ' + formatError(high);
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
              key={column.group + ' ' + column.benchmark}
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
          {/* Outliers are not targets of their own. */}
          {columns.map((column, i) => (
            <g key={column.group + ' ' + column.benchmark} className="weighted-outliers" pointerEvents="none">
              {column.outliers.map((value, j) => (
                <circle key={j} cx={centers[i]} cy={y(value)} r={SMALL} fill="none" stroke={color} strokeOpacity={0.6} />
              ))}
            </g>
          ))}
          {/* Each column, box and benchmark dot, is one link; a transparent
              rectangle makes its whole band the target. */}
          {columns.map((column, i) => {
            const cx = centers[i];
            const half = box / 2;
            return (
              <a
                key={column.group + ' ' + column.benchmark}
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
            className={'run-trend-tooltip weighted-tooltip' + (centers[hover] > W / 2 ? ' left' : '')}
            style={{left: centers[hover]}}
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
