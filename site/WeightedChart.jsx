// The weighted benchmark-error chart of a group's accuracy summary (README,
// "Weighted accuracy"): one column per benchmark, ordered by its error, with
// a large dot for the benchmark and a strip of small dots for its parameter
// series, and a line at the group's weighted error.
import {Paper} from '@mantine/core';
import {useElementSize} from '@mantine/hooks';
import {useState} from 'react';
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

// The anchor a series' dot links to: the first chart of its parameter set
// as the benchmark shows it by default (promoted when it declares
// `promote`), else the benchmark.
function seriesAnchor(group, benchmark, series, meta) {
  if (series.params === null || !meta) return benchmarkAnchor(group, benchmark);
  const promote = promotedParam(undefined, meta);
  if (!promote || !Object.hasOwn(series.params, promote))
    return chartAnchor(group, benchmark, plotKey(series.params, series.kernel), series.unit);
  const {[promote]: _promoted, ...rest} = series.params;
  return chartAnchor(
    group,
    benchmark,
    JSON.stringify([Object.entries(rest).sort(), series.kernel, promote]),
    series.unit,
  );
}

// The error axis: linear from 0, or logarithmic by decades when the errors
// spread over orders of magnitude (preferErrorLog); exact matches sit at a
// log axis's floor.
function errorAxis(values) {
  const max = Math.max(...values);
  if (preferErrorLog(values)) {
    const positive = values.filter((value) => value > 0);
    const low = Math.floor(Math.log10(Math.min(...positive)));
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

// The weighted chart of one group: `data` ({group, error, benchmarks}, see
// weightedCharts) named `name`; `benchmarks` holds the declarations.
export function WeightedChart({data, name, scope, benchmarks, theme}) {
  const {ref, width} = useElementSize();
  const [hover, setHover] = useState(null);
  const {group, error, benchmarks: columns} = data;
  const values = [error, ...columns.flatMap((b) => [b.error, ...b.series.map((s) => s.error)])];
  const axis = errorAxis(values);
  const maxChars = 16;
  const labels = columns.map(({benchmark}) => {
    const label = displayName(benchmark);
    return label.length > maxChars ? label.slice(0, maxChars - 1) + '…' : label;
  });
  // Room on the left for the first column's slanted label: about 6.2 units
  // per character of 11px text, at 50°.
  const slant = (labels[0]?.length ?? 0) * 6.2 * Math.cos((50 * Math.PI) / 180);
  const fit = (left) => (Math.max(width || 360, left + RIGHT + columns.length * MIN_BAND) - left - RIGHT) / columns.length;
  const LEFT = Math.max(AXIS, slant - fit(AXIS) / 2 + 4);
  const W = Math.max(width || 360, LEFT + RIGHT + columns.length * MIN_BAND);
  const band = (W - LEFT - RIGHT) / columns.length;
  const x = (i) => LEFT + band * (i + 0.5);
  const plotHeight = H - TOP - BOTTOM;
  const y = (value) => TOP + plotHeight * (1 - axis.share(value));
  // Small dots spread across their column by the golden ratio, so a strip
  // sorted by error still scatters evenly.
  const spread = Math.min(band * 0.32, 12);
  const offset = (j) => (((j * 0.6180339887) % 1) - 0.5) * 2 * spread;
  const point = (event) => {
    const box = event.currentTarget.getBoundingClientRect();
    return [
      ((event.clientX - box.left) * W) / box.width,
      ((event.clientY - box.top) * H) / box.height,
    ];
  };
  const locate = (event) => {
    const [px, py] = point(event);
    const i = Math.floor((px - LEFT) / band);
    if (i < 0 || i >= columns.length || py > H - BOTTOM + 8) return null;
    const column = columns[i];
    const big = Math.hypot(px - x(i), py - y(column.error));
    let nearest = null,
      distance = Infinity;
    column.series.forEach((series, j) => {
      const d = Math.hypot(px - x(i) - offset(j), py - y(series.error));
      if (d < distance) [nearest, distance] = [j, d];
    });
    return big <= 10 || distance > 8 ? {i, series: null} : {i, series: nearest};
  };
  const anchorOf = ({i, series}) =>
    series === null
      ? benchmarkAnchor(group, columns[i].benchmark)
      : seriesAnchor(group, columns[i].benchmark, columns[i].series[series], benchmarks?.[columns[i].benchmark]);
  const anchor = summaryAnchor(scope, 'weighted', scope === null ? group : null);
  const shown = hover && columns[hover.i];
  const hoverX = hover && x(hover.i) + (hover.series === null ? 0 : offset(hover.series));
  const color = theme.palette[0];
  return (
    <Paper component="figure" className="card report-anchor weighted-chart" id={anchor} withBorder radius="md" p="md">
      <figcaption className="linked-heading">
        {scope === null ? name + ' · ' : ''}Benchmark error (weighted)
        <span className="weighted-value" title="Mean of the benchmark errors">
          {formatError(error)}
        </span>
        <SectionLink id={anchor} title={(scope === null ? name + ' ' : '') + 'benchmark error (weighted)'} />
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
            height={H}
            viewBox={`0 0 ${W} ${H}`}
            role="img"
            aria-label={
              'Benchmark error (weighted) ' + formatError(error) + ': ' +
              columns.map((b) => displayName(b.benchmark) + ' ' + formatError(b.error)).join(', ')
            }
            onMouseMove={(event) => setHover(locate(event))}
            onMouseLeave={() => setHover(null)}
            onClick={(event) => {
              if (event.target.closest?.('a')) return;
              const found = locate(event);
              if (found) window.location.hash = anchorOf(found);
            }}
            style={{cursor: hover ? 'pointer' : undefined}}
          >
            {axis.ticks.map((tick) => (
              <g key={tick}>
                <line x1={LEFT} x2={W - RIGHT} y1={y(tick)} y2={y(tick)} stroke={theme.grid} />
                <text x={LEFT - 6} y={y(tick) + 3.5} textAnchor="end" className="weighted-tick" fill={theme.label}>
                  {axis.label(tick)}
                </text>
              </g>
            ))}
            {hover && (
              <rect x={x(hover.i) - band / 2} y={TOP} width={band} height={plotHeight} className="weighted-hover" />
            )}
            {columns.map((column, i) => (
              <text
                key={column.benchmark}
                transform={`translate(${x(i) + 3.5},${H - BOTTOM + 8}) rotate(-50)`}
                textAnchor="end"
                className={'weighted-tick' + (hover?.i === i ? ' active' : '')}
                fill={theme.label}
              >
                {labels[i]}
              </text>
            ))}
            <line
              x1={LEFT}
              x2={W - RIGHT}
              y1={y(error)}
              y2={y(error)}
              stroke={theme.reference}
              strokeWidth={1.5}
              strokeDasharray="5 3"
            />
            {columns.map((column, i) => (
              <g key={column.benchmark}>
                {column.series.map((series, j) => (
                  <circle key={j} cx={x(i) + offset(j)} cy={y(series.error)} r={SMALL} fill={color} fillOpacity={0.35} />
                ))}
              </g>
            ))}
            {columns.map((column, i) => (
              <a
                key={column.benchmark}
                href={'#' + benchmarkAnchor(group, column.benchmark)}
                aria-label={
                  displayName(column.benchmark) + ': ' + formatError(column.error) + ' over ' +
                  column.series.length + ' series'
                }
              >
                <circle
                  cx={x(i)}
                  cy={y(column.error)}
                  r={hover?.i === i && hover.series === null ? BIG + 1 : BIG}
                  fill={color}
                  stroke="var(--surface)"
                  strokeWidth={2}
                />
              </a>
            ))}
            {hover?.series != null && (
              <circle
                cx={hoverX}
                cy={y(shown.series[hover.series].error)}
                r={SMALL + 1.5}
                fill={color}
                stroke="var(--surface)"
                strokeWidth={1.5}
              />
            )}
          </svg>
          {shown && (
            <div
              className={'run-trend-tooltip weighted-tooltip' + (hoverX > W / 2 ? ' left' : '')}
              style={{left: hoverX}}
              role="status"
            >
              <strong>{displayName(shown.benchmark)}</strong>
              {hover.series === null ? (
                <>
                  <span>Series<b>{shown.series.length.toLocaleString()}</b></span>
                  <span>Error<b>{formatError(shown.error)}</b></span>
                </>
              ) : (
                <>
                  <span>{seriesLabel(shown.series[hover.series].params, benchmarks?.[shown.benchmark])}</span>
                  <span>Error<b>{formatError(shown.series[hover.series].error)}</b></span>
                </>
              )}
            </div>
          )}
        </div>
      </div>
      <p className="summary-note">
        Each benchmark counts equally, each parameter series equally within its benchmark, each x
        equally within its series and each launch equally within its x; errors are absolute. Click a
        dot to show its benchmark or series.
      </p>
    </Paper>
  );
}
