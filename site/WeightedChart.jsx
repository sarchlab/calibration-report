// The weighted benchmark-error chart of an accuracy summary (README,
// "Weighted accuracy"): one column per benchmark, from the largest error to
// the smallest, with a box plot of its launches' errors, a large dot at the
// benchmark's weighted error on top, and a line at the suite's. The
// Overview ranks its selected groups' benchmarks together, as one suite.
import {Button, Paper, SegmentedControl} from '@mantine/core';
import {useElementSize} from '@mantine/hooks';
import {useCallback, useLayoutEffect, useMemo, useRef, useState} from 'react';
import {niceStep, tickLabel} from './ProjectRuns.jsx';
import {benchmarkAnchor, SectionLink, summaryAnchor} from './ReportLinks.jsx';
import {compactError, displayName, orderedMean, preferErrorLog, WEIGHTED_FLOOR} from './model.js';
import {ChartModal, ExpandButton, PlotDetails, useEscapeClose} from './Charts.jsx';

const H = 284,
  AXIS = 46,
  RIGHT = 12,
  // Room above and below the plot for the marks of launches beyond the
  // axis (beyondMark), and below them the slanted labels.
  TOP = 14,
  BOTTOM = 102,
  LABEL_GAP = 22,
  MIN_BAND = 18,
  BIG = 5,
  SMALL = 2.5;

export const formatError = (error) => +error.toPrecision(3) + '%';

// 10^k exactly as its decimal literal reads, and the powers of ten at or
// below, and at or above, a positive value (checked against pow10, as
// Math.log10 may round a value just off a power of ten onto it).
const pow10 = (k) => Number('1e' + k);
const floorPower = (value) => {
  let k = Math.floor(Math.log10(value));
  if (value < pow10(k)) k--;
  else if (value >= pow10(k + 1)) k++;
  return k;
};
const ceilPower = (value) => {
  const k = floorPower(value);
  return value === pow10(k) ? k : k + 1;
};

// Every value the groups `data` plot: weighted errors, boxes, whiskers and
// outliers; their greatest, and their least positive.
function plotted(data) {
  const values = [];
  let max = 0,
    least = Infinity;
  for (const group of data) {
    values.push(group.error);
    for (const column of group.benchmarks)
      values.push(column.error, column.q1, column.median, column.q3, column.lo, column.hi, ...column.outliers);
  }
  for (const value of values) {
    if (value > max) max = value;
    if (value > 0 && value < least) least = value;
  }
  return {values, max, least};
}

// Whether the groups `data` take a log axis by default: when their errors
// spread over orders of magnitude (preferErrorLog), or, as few values may
// not sway that, when the greatest is 100 times the least positive one.
export function autoErrorLog(data) {
  const {values, max, least} = plotted(data);
  return max > 0 && (preferErrorLog(values) || max / least >= 100);
}

// Whether the trimmed axis of the groups `data` (top edge `top`, on a log
// axis also WEIGHTED_FLOOR: see weightedTop) leaves any launch out, so that
// choosing between full and trimmed matters. A summary of an older format
// has no `top` (nor counts): it is only drawn full.
export function weightedTrimmable(data, top, log) {
  if (top == null) return false;
  return data.some((group) =>
    group.benchmarks.some((column) => column.above > 0 || (log && column.below > 0)));
}

// Labels for `ticks` by `format`, or, where they would repeat (as fixed
// decimals do for tiny errors), by three significant digits, which reads
// tiny ones in scientific notation.
const distinctLabels = (ticks, format) => {
  const fixed = ticks.map(format);
  const labels = new Set(fixed).size === fixed.length ? fixed : ticks.map((tick) => String(+tick.toPrecision(3)));
  const of = new Map(ticks.map((tick, i) => [tick, labels[i] + '%']));
  return (tick) => of.get(tick) ?? String(+tick.toPrecision(3)) + '%';
};
// The label of an edge `value` next to the tick label `beside`: three
// significant digits, or as many more as tell them apart.
const edgeLabel = (value, beside) => {
  for (let digits = 3; digits < 12; digits++) {
    const label = String(+value.toPrecision(digits));
    if (label + '%' !== beside) return label;
  }
  return String(value);
};

// The error axis shared by the groups `data`, `log` or linear. Full, it
// covers every value: linear from 0, log from the decade of the least
// positive value (exact matches sit at its floor). With `clip` (Trimmed)
// it ends at the top edge `top`, and a log one starts at WEIGHTED_FLOOR:
// values beyond are clamped to the edge, and `top` and `floor` name the
// edges that cut (null otherwise). A top edge at or under the floor (every
// launch at most 1%: weightedTop never cuts under the greatest launch
// below 100%) collapses the trimmed log axis onto the floor.
export function errorAxis(data, {log = false, clip = false, top = null} = {}) {
  const {max, least} = plotted(data);
  const trim = clip && top != null;
  // Even with every error 0 (a log axis then has nothing else to show).
  if (log && trim && !(top > WEIGHTED_FLOOR)) {
    return {
      ticks: [WEIGHTED_FLOOR],
      label: () => WEIGHTED_FLOOR + '%',
      share: () => 0,
      top: null,
      floor: WEIGHTED_FLOOR,
    };
  }
  if (log && max > 0) {
    // The least decade whose power of ten is a positive double.
    const low = trim ? Math.log10(WEIGHTED_FLOOR) : Math.max(floorPower(least), -323);
    const bottom = pow10(low);
    // Trimmed, the axis spans exactly the floor to the top edge, however
    // narrow; full, whole decades, unless the next one would overflow.
    const decade = pow10(Math.max(low + 1, ceilPower(max)));
    const topValue = trim ? top : Number.isFinite(decade) ? decade : max;
    const high = Math.log10(topValue);
    const ticks = [];
    for (let power = low; power <= Math.min(Math.floor(high), 308); power++)
      for (const m of high - low <= 1.5 ? [1, 2, 5] : [1]) {
        const tick = m * pow10(power);
        if (Number.isFinite(tick) && tick <= topValue * (1 + 1e-9)) ticks.push(tick);
      }
    // A trimmed top edge is labeled too, unless a tick sits close below it.
    let edge = null;
    if (trim && ticks.at(-1) !== topValue && Math.log10(topValue / ticks.at(-1)) / (high - low) > 0.15) {
      edge = edgeLabel(topValue, +ticks.at(-1).toPrecision(3) + '%');
      ticks.push(topValue);
    }
    return {
      ticks,
      label: (tick) => (edge !== null && tick === topValue ? edge : +tick.toPrecision(3)) + '%',
      share: (value) => (Math.log10(Math.min(Math.max(value, bottom), topValue)) - low) / (high - low),
      top: trim ? top : null,
      floor: trim ? bottom : null,
    };
  }
  const end = trim ? top : max;
  const step = niceStep(end / 4);
  const last = trim ? end : step * Math.max(1, Math.ceil(max / step));
  const count = Math.floor(last / step + 1e-9) + 1;
  const ticks = Array.from({length: count}, (_, i) => step * i);
  // A trimmed top edge is labeled too, unless a tick is close below it.
  if (trim && last - ticks.at(-1) > step * 0.4) ticks.push(last);
  return {
    ticks,
    label: distinctLabels(ticks, (tick) =>
      trim && tick === last && Math.abs(tick / step - Math.round(tick / step)) > 1e-9
        ? String(+tick.toPrecision(3))
        : tickLabel(tick, step)),
    share: (value) => Math.min(value, last) / last,
    top: trim ? top : null,
    floor: null,
  };
}

// How many launches of `column` lie beyond the edges that cut `axis`,
// {below, above}: its exact counts (weightedAccuracy), or 0 for an edge
// that does not cut.
export const beyondAxis = (column, axis) => ({
  below: axis.floor != null ? column.below ?? 0 : 0,
  above: axis.top != null ? column.above ?? 0 : 0,
});

// Whether `axis` draws an outlier at `value`: not when an edge cuts it off.
const drawn = (value, axis) => (axis.top == null || value <= axis.top) && (axis.floor == null || value >= axis.floor);

// A column's mark for launches beyond the axis: a small triangle in the
// margin past the plot's `edge`, pointing down (`direction` 1) or up (-1)
// away from it, `gap` beyond the edge so that a dot on the edge (even
// hovered, with its outline) never covers it.
const TRIANGLE = 3;
const MARK_GAP = BIG + 3;
const beyondMark = (cx, edge, direction, gap = MARK_GAP) => {
  const base = edge + direction * gap;
  return `M${cx - TRIANGLE},${base}L${cx + TRIANGLE},${base}L${cx},${base + direction * 1.5 * TRIANGLE}Z`;
};

const MAX_CHARS = 16;
// A column's React key: names may hold any character.
const columnKey = (column) => JSON.stringify([column.group, column.benchmark]);

// The groups `data` as one suite: every benchmark (with its `group`) in one
// list by decreasing error to four significant digits (as a summary encodes
// it), ties by group order and then in each group's own order (by exact
// error and then benchmark: weightedAccuracy), so that the hosted and file
// viewers rank alike; and the suite's weighted error, the mean of all its
// benchmarks' errors (exact, as each benchmark's error counts all its
// series). One group's is its own.
export function weightedSuite(data) {
  const columns = data
    .flatMap(({group, benchmarks}, order) => benchmarks.map((column) => ({...column, group, order})))
    // Array sort is stable: ties keep each group's order.
    .sort((a, b) => compactError(b.error) - compactError(a.error) || a.order - b.order);
  const error = data.length === 1 ? data[0].error : orderedMean(columns.map((column) => column.error));
  return {error, columns};
}

// Where everything of the groups `data` sits in a plot `width` wide (0
// before it is measured) and `height` high, on the axis `scale` ({log,
// clip, top}: errorAxis): the axis, the suite's columns,
// their labels and centers, and the width of a box.
function layout(data, width, height, scale) {
  const axis = errorAxis(data, scale);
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
// is the chart's own fragment, `scale` the axis (errorAxis).
function WeightedPlot({program, data, benchmarkHref, groupName, named, theme, anchor, scale, fill = false, onNavigate = null}) {
  const {ref, width, height: room} = useElementSize();
  // The overlay leaves room for a sideways scrollbar.
  const height = fill ? Math.max(H, room - 16) : H;
  // The hovered column, {data, i}. It belongs to the data it was hovered
  // in, so new data (a live update may reorder or drop columns) shows none.
  const [hovered, setHover] = useState(null);
  const {axis, error, columns, labels, left, W, band, box, plotHeight, y, centers, beyond} = useMemo(
    () => layout(data, width, height, scale),
    [data, width, height, scale],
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
              transform={`translate(${centers[i] + 3.5},${height - BOTTOM + LABEL_GAP}) rotate(-50)`}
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
            return (
              <g key={columnKey(column)} className="weighted-outliers" pointerEvents="none">
                {column.outliers.filter((value) => drawn(value, axis)).map((value, j) => (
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
                href={benchmarkHref?.(column) ?? '#' + benchmarkAnchor(column.group, column.benchmark)}
                aria-label={
                  prefix(column) + displayName(column.benchmark) + ': ' + formatError(column.error) + ' over ' +
                  column.count + ' series'
                }
                onClick={(event) => {
                  // A modified click opens the link elsewhere: this tab stays.
                  if (benchmarkHref || event.defaultPrevented || event.button !== 0 || event.metaKey ||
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
            <span>{program ? 'Configurations' : 'Launches'}<b>{shown.launches.toLocaleString()}</b></span>
            <span>Series<b>{shown.count.toLocaleString()}</b></span>
            {shown.launches === 1 ? (
              <span>Error<b>{formatError(shown.error)}</b></span>
            ) : (
              <>
                <span>Mean (weighted)<b>{formatError(shown.error)}</b></span>
                <span>{program ? 'Configuration' : 'Launch'} median<b>{formatError(shown.median)}</b></span>
                <span>{program ? 'Configuration' : 'Launch'} Q1–Q3<b>{range(shown.q1, shown.q3)}</b></span>
                <span>{program ? 'Configuration' : 'Launch'} whiskers<b>{range(shown.lo, shown.hi)}</b></span>
              </>
            )}
            {['below', 'above'].map((side) => {
              const count = beyond[hover][side];
              if (count === 0) return null;
              return (
                <span key={side} className="weighted-beyond-count">
                  {count.toLocaleString() + (program ? (count === 1 ? ' configuration ' : ' configurations ') : (count === 1 ? ' launch ' : ' launches ')) + side + ' the axis'}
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
// see weightedCharts), drawn as one suite (weightedSuite), with `top` the
// top edge of its trimmed axis (weightedTop); `count` is the comparisons it
// covers. `groupName(key)` names a group, and `named` (an Overview of
// several selected groups, even when only one of them has comparisons)
// names each benchmark's group in its tooltip and label, as groups may
// share benchmark names. Like the CDF, its axis is log or linear (the
// automatic choice unless toggled) and trimmed unless "Full" is chosen,
// both remembered per scope in `preferences` (a Map; without one, the
// chart keeps its own); like the other summary charts, it expands to a
// full-screen overlay.
export function WeightedChart({
  program = false,
  data,
  top = null,
  count,
  groupName,
  benchmarkHref,
  named = false,
  scope,
  theme,
  preferences = null,
  setPreference = null,
}) {
  const [expanded, setExpanded] = useState(false);
  const collapse = useCallback(() => setExpanded(false), []);
  const [own, setOwn] = useState(() => new Map());
  const choices = preferences ?? own;
  const choose = setPreference ?? ((key, value) => setOwn((map) => new Map(map).set(key, value)));
  const {error} = useMemo(() => weightedSuite(data), [data]);
  const logKey = JSON.stringify(['weighted-log', scope]);
  const autoLog = useMemo(() => autoErrorLog(data), [data]);
  const log = choices.get(logKey) ?? autoLog;
  const rangeKey = JSON.stringify(['weighted-range', scope]);
  const trims = useMemo(() => weightedTrimmable(data, top, log), [data, top, log]);
  const clip = trims && (choices.get(rangeKey) ?? true);
  const scale = useMemo(() => ({log, clip, top}), [log, clip, top]);
  const truncated = useMemo(() => {
    const axis = errorAxis(data, scale);
    return data.some((group) => group.benchmarks.some((column) => {
      const {below, above} = beyondAxis(column, axis);
      return below > 0 || above > 0;
    }));
  }, [data, scale]);
  const controls = (
    <>
      {trims && (
        <SegmentedControl
          size="xs"
          aria-label="Axis range"
          value={clip ? 'trimmed' : 'full'}
          data={[
            {value: 'full', label: 'Full'},
            {value: 'trimmed', label: 'Trimmed'},
          ]}
          onChange={(value) => choose(rangeKey, value === 'trimmed')}
        />
      )}
      <Button
        size="compact-xs"
        variant={log ? 'filled' : 'default'}
        aria-pressed={log}
        onClick={() => choose(logKey, !log)}
      >
        Y log
      </Button>
    </>
  );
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
        {program ? 'Configurations' : 'Launches'}: Q1–Q3, median, whiskers 1.5 IQR
      </li>
      <li>
        <svg className="key" viewBox="0 0 12 12" aria-hidden="true">
          <circle cx={6} cy={6} r={SMALL + 0.5} fill="none" stroke={color} />
        </svg>
        Outlier {program ? 'configurations' : 'launches'}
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
            <path d={beyondMark(5, 3.75, 1, 0)} fill={color} />
            <path d={beyondMark(17, 8.25, -1, 0)} fill={color} />
          </svg>
          {program ? 'Configurations' : 'Launches'} beyond the axis
        </li>
      )}
    </ul>
  );
  const plot = {program, data, benchmarkHref, groupName, named, theme, anchor, scale};
  return (
    <Paper component="figure" className="card report-anchor weighted-chart" id={anchor} withBorder radius="md" p="md">
      <figcaption className="linked-heading">
        {title}
        <SectionLink id={anchor} title={title} />
      </figcaption>
      <div className="scale-controls" role="group" aria-label="Chart controls">
        {controls}
        <ExpandButton title={title} onClick={() => setExpanded(true)} />
      </div>
      {legend}
      <WeightedPlot {...plot} />
      <ChartModal opened={expanded} onClose={collapse} title={title}>
        <WeightedOverlay legend={legend} controls={controls} onClose={collapse}>
          <WeightedPlot {...plot} fill onNavigate={collapse} />
        </WeightedOverlay>
      </ChartModal>
      <PlotDetails entries={[['Weighted error', formatError(error)]]} count={count}>
        <p className="summary-note">
          {program ? 'Each benchmark counts equally. Within it each series counts equally, and each configuration within a series counts equally. Dots show weighted means. Boxes show the middle half of configuration errors and the median. Whiskers extend to the furthest values within 1.5 IQR. Click a column to open its benchmark.' : <>
          Each benchmark counts equally{named ? ', across the selected groups' : ''}, each parameter
          series equally within its benchmark, each x equally within its series and each launch
          equally within its x; errors are absolute. A benchmark's dot is this weighted mean; its box
          shows the errors of all its launches, unweighted, so the dot can sit outside it. The box
          spans their middle half with a line at their median, the whiskers reach the furthest
          launch within 1.5 IQR of the box, and circles mark the launches beyond (a sample of them,
          evenly spaced and always the extremes, when there are many). Trimmed, the axis ends where
          the CDF's trimmed range does (but never below a box or dot) and a log axis starts at 1%;
          triangles mark columns with launches beyond. Click a column to show its benchmark.</>}
        </p>
      </PlotDetails>
    </Paper>
  );
}

// The expanded weighted chart: its controls, legend and plot; Escape
// closes it.
function WeightedOverlay({legend, controls, onClose, children}) {
  useEscapeClose(onClose);
  return (
    <>
      <div className="scale-controls chart-overlay-controls" role="group" aria-label="Chart controls">
        {controls}
      </div>
      {legend}
      {children}
    </>
  );
}
