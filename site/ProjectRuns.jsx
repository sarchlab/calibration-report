// A project's run list: each run's accuracy at a glance, from its overview
// summary, and a chart of how accuracy changes from run to run.
import {Anchor, Badge, Paper} from '@mantine/core';
import {useId, useState} from 'react';
import {useChartTheme} from './Layout.jsx';
import {runHref} from './ReportLinks.jsx';
import {correlationStats} from './model.js';

// The statistics a run card and the trend chart show, from an overview
// summary (docs/backend-design.md §5). Values are the summary's own
// formatted strings; `numbers` holds them parsed for the chart. A run with
// no comparisons yet has `count` 0 and only its points to show. `covers`
// names the groups the statistics cover (not the points, which are the whole
// run's) when some of the manifest's `groupKeys` are not among them, else null.
export function runStats(summary, groupKeys = []) {
  const named = new Map([...(summary.stats ?? []), ...(summary.percentiles ?? [])]);
  const units = Object.entries(summary.scatter ?? {}).map(([unit, {stats, pearson}]) => {
    const ranking = new Map(stats);
    // Pearson's r of log and raw values, as the scatter card formats them;
    // none from a summary without them.
    const [pearsonLog, pearsonRaw] = correlationStats(pearson).map(([, text]) => text);
    return {
      unit,
      spearman: ranking.get('Spearman’s ρ'),
      // "85.23% (1,290,869,593/1,514,595,058)": the share, without counts.
      pairwise: ranking.get('Pairwise ordering accuracy')?.split(' ')[0],
      pearsonLog,
      pearsonRaw,
    };
  });
  const value = (text) => {
    const number = Number.parseFloat(text);
    return Number.isFinite(number) ? number : null;
  };
  const partial =
    summary.groups && groupKeys.some((key) => !summary.groups.some(([, covered]) => covered === key));
  return {
    count: summary.count ?? 0,
    covers: partial ? summary.groups.map(([, , name]) => name).join(', ') : null,
    points: summary.point_progress ?? null,
    computedAt: summary.computed_at ?? null,
    errors: ['P50', 'P90', 'P98', 'Average error'].map((name) => [name, named.get(name)]),
    units,
    numbers: {
      P50: value(named.get('P50')),
      P90: value(named.get('P90')),
      P98: value(named.get('P98')),
      Average: value(named.get('Average error')),
      // One unit's ranking only: several units have no single value.
      Spearman: units.length === 1 ? value(units[0].spearman) : null,
      Pairwise: units.length === 1 ? value(units[0].pairwise) : null,
      Pearson: units.length === 1 ? value(units[0].pearsonLog) : null,
    },
  };
}

const stateColor = (state) => (state === 'running' ? 'teal' : state === 'failed' ? 'red' : 'gray');
const POINT_STATES = ['completed', 'running', 'failed', 'queued'];
const POINT_LEGEND = [
  ['completed', 'Completed'],
  ['running', 'Running'],
  ['failed', 'Unsuccessful'],
  ['queued', 'Queued'],
];
const percent = (part, whole) => (whole ? (100 * part) / whole : 0);

// A stacked bar of a run's points by state, like the run page's progress.
function PointsBar({points}) {
  return (
    <div className="progress-track run-points-track" aria-hidden="true">
      {POINT_STATES.map((state) => (
        <span
          key={state}
          className={'progress-segment ' + (state === 'queued' ? 'pending' : state)}
          style={{flexBasis: percent(points[state] ?? 0, points.total) + '%'}}
        />
      ))}
    </div>
  );
}

// `detail`, when given, follows the value in small muted parentheses.
function Stat({name, value, detail, wide}) {
  return (
    <div className={wide ? 'run-stat wide' : 'run-stat'}>
      <dt>{name}</dt>
      <dd>
        {value ?? '—'}
        {value != null && value !== '—' && detail != null && <small className="run-stat-detail"> ({detail})</small>}
      </dd>
    </div>
  );
}

// One run: its title, state and key, then its statistics in three groups
// (`stats` is {loading}, {error}, or runStats' result).
export function RunCard({run, stats}) {
  const started = run.progress?.started_at;
  const points = stats?.points;
  const ready = stats && !stats.loading && !stats.error;
  const compared = ready && stats.count > 0;
  return (
    <Paper withBorder radius="md" p="md" className="run-card">
      <div className="run-card-head">
        <div className="run-item">
          <Anchor href={runHref(run.key)} className="run-title">{run.title}</Anchor>
          <Badge variant="light" color={stateColor(run.state)}>{run.state}</Badge>
        </div>
        <span className="muted run-meta">
          {run.key} · started {started ? new Date(started).toLocaleString() : '—'} · updated{' '}
          {new Date(run.updated_at).toLocaleString()}
        </span>
      </div>
      {ready && (
        <div className="run-groups">
          {points && (
            <section className="run-group">
              <h3>Points</h3>
              <p className="run-points">
                <strong>{points.completed.toLocaleString()}</strong>
                <span className="muted"> / {points.total.toLocaleString()}</span>
                <span className="run-points-share">
                  {completedShare(points.completed, points.total)}
                </span>
              </p>
              <PointsBar points={points} />
              <p className="run-points-legend">
                {POINT_LEGEND.filter(([state]) => points[state] > 0).map(([state, name]) => (
                  <span key={state} title={state === 'failed' ? 'Unsuccessful or unavailable' : undefined}>
                    <span className={'progress-key ' + (state === 'queued' ? 'pending' : state)} />
                    {name} {points[state].toLocaleString()}
                  </span>
                ))}
              </p>
            </section>
          )}
          {compared && (
            <>
              <section className="run-group">
                <h3>Error</h3>
                <dl className="run-stats">
                  {stats.errors.map(([name, value]) => (
                    <Stat key={name} name={name === 'Average error' ? 'Average' : name} value={value} />
                  ))}
                </dl>
              </section>
              <section className="run-group">
                <h3>Ranking</h3>
                <dl className="run-stats ranking">
                  {stats.units.flatMap(({unit, spearman, pairwise, pearsonLog, pearsonRaw}) => {
                    const suffix = stats.units.length > 1 ? ' · ' + unit : '';
                    return [
                      <Stat key={unit + 's'} name={'Spearman’s ρ' + suffix} value={spearman} />,
                      <Stat key={unit + 'p'} name={'Pairwise' + suffix} value={pairwise} />,
                      <Stat
                        key={unit + 'r'}
                        name={'Pearson r (log)' + suffix}
                        value={pearsonLog}
                        detail={pearsonRaw}
                      />,
                    ];
                  })}
                </dl>
              </section>
            </>
          )}
        </div>
      )}
      {stats?.loading && <p className="muted run-stats-note">Loading statistics…</p>}
      {stats?.error && <p className="muted run-stats-note">Statistics unavailable: {stats.error}</p>}
      {ready && !compared && <p className="muted run-stats-note">No comparisons yet{stats.covers && ' in ' + stats.covers}.</p>}
      {compared && stats.covers && (
        <p className="muted run-stats-note">Error and ranking cover {stats.covers} only.</p>
      )}
      {ready && run.state !== 'completed' && stats.computedAt && (
        <p className="muted run-stats-note">Statistics as of {new Date(stats.computedAt).toLocaleString()}</p>
      )}
    </Paper>
  );
}

// Run labels without the prefix every key shares ("mgpusim-mi300x-v5.3.4"
// → "v5.3.4"), cut at a separator so a label never starts mid-word.
export function shortLabels(keys) {
  if (keys.length < 2) return keys;
  let prefix = keys[0];
  for (const key of keys) while (!key.startsWith(prefix)) prefix = prefix.slice(0, -1);
  const cut = Math.max(prefix.lastIndexOf('-'), prefix.lastIndexOf('_'), prefix.lastIndexOf('/')) + 1;
  return keys.map((key) => key.slice(cut) || key);
}

const NO_NUMBERS = {P50: null, P90: null, P98: null, Average: null, Spearman: null, Pairwise: null, Pearson: null};

// The trend chart's runs, oldest first, from a project's runs (newest
// first) and their statistics by key (useRunStats). Only a run whose
// summary confirms no comparisons is left out: one still loading or whose
// statistics failed keeps its column, empty, so its lines break there.
export function trendRuns(runs, stats) {
  return runs
    .filter((run) => stats.get(run.key)?.count !== 0)
    .map((run) => ({
      key: run.key,
      title: run.title,
      shortLabel: run.short_label,
      started: run.progress?.started_at ?? null,
      numbers: stats.get(run.key)?.numbers ?? NO_NUMBERS,
      points: stats.get(run.key)?.points ?? null,
    }))
    .reverse()
    // Runs without a valid start time first, in creation order.
    .sort((a, b) => (Date.parse(a.started) || 0) - (Date.parse(b.started) || 0));
}

const ERROR_SERIES = ['P50', 'P90', 'P98', 'Average'];
// Ranking series: the legend name and the key of runStats' `numbers`.
const RANKING_SERIES = [
  ['Spearman', 'Spearman'],
  ['Pairwise', 'Pairwise'],
  ['Pearson r (log)', 'Pearson'],
];
const RANKING_KEYS = new Map(RANKING_SERIES);
const POINT_KEYS = {Completed: 'completed', Running: 'running', Unsuccessful: 'failed', Queued: 'queued'};
// The completed share of a run's points, as the cards show it.
export const completedShare = (completed, total) =>
  !total ? '—' : ((100 * completed) / total).toFixed(completed === total ? 0 : 1) + '%';
const compact = (n) =>
  n >= 1e6 ? +(n / 1e6).toPrecision(3) + 'M' : n >= 1e3 ? +(n / 1e3).toPrecision(3) + 'k' : String(Math.round(n));

// The ranking axis around its values (ρ, the pairwise share and r), padded a
// little and snapped to round ticks, within −1–1: [low, high, step].
export function rankingDomain(values) {
  if (!values.length) return [0, 1, 0.25];
  const min = Math.min(...values),
    max = Math.max(...values);
  const pad = Math.max((max - min) * 0.15, 0.02);
  const step = niceStep((max - min + 2 * pad) / 4);
  // Every nice step divides 1, so the clamped ends stay on ticks.
  const low = Math.max(-1, Math.floor((min - pad) / step) * step);
  const high = Math.min(1, Math.ceil((max + pad) / step) * step);
  return [low, high, step];
}

// A round tick step at least `raw`: 1, 2, 2.5 or 5 times a power of ten.
export function niceStep(raw) {
  if (!(raw > 0)) return 1;
  const power = 10 ** Math.floor(Math.log10(raw));
  return [1, 2, 2.5, 5, 10].find((m) => m * power >= raw * (1 - 1e-9)) * power;
}

// Accuracy and progress across runs, oldest first: errors (%), ranking
// quality (Spearman's ρ, pairwise accuracy and Pearson's r of logs, all as
// 0–1), and completed
// points. Hovering a run shows its values in every panel. `runs` are
// {key, title, started, numbers, points}.
export function RunTrend({runs}) {
  const {theme} = useChartTheme();
  const [hover, setHover] = useState(null);
  if (runs.length < 2) return null;
  const labels = shortLabels(runs.map((run) => run.key))
    .map((fallback, i) => runs[i].shortLabel || fallback);
  const colors = theme.palette;
  const panels = [
    {
      title: 'Error',
      kind: 'line',
      // Percentiles share one hue, lighter for the lower ones; the average
      // stands apart in another hue with a diamond marker.
      series: [
        {name: 'P50', color: shade(colors[0], 45)},
        {name: 'P90', color: shade(colors[0], 72)},
        {name: 'P98', color: colors[0]},
        {name: 'Average', color: colors[1], symbol: 'diamond'},
      ],
      value: (run, name) => run.numbers[name],
      format: (n) => +n.toPrecision(3) + '%',
      tick: (n, step) => tickLabel(n, step) + '%',
    },
    {
      title: 'Ranking',
      kind: 'line',
      series: RANKING_SERIES.map(([name], i) => ({name, color: colors[i]})),
      // Pairwise accuracy is a percentage: plot it as a share like ρ. A run
      // whose statistics lack a value (Pearson before format 10) is a gap.
      value: (run, name) => {
        const n = run.numbers[RANKING_KEYS.get(name)] ?? null;
        return name === 'Pairwise' && n !== null ? n / 100 : n;
      },
      format: (n, name) => (name === 'Pairwise' ? (100 * n).toFixed(2) + '%' : n.toFixed(3)),
      tick: (n) => n.toFixed(2),
      domain: rankingDomain,
    },
    {
      title: 'Completed points',
      kind: 'bar',
      series: [
        {name: 'Completed', key: 'completed', color: 'var(--completed)'},
        {name: 'Running', key: 'running', color: 'var(--running)'},
        {name: 'Unsuccessful', key: 'failed', color: 'var(--failed)'},
        {name: 'Queued', key: 'queued', color: 'var(--pending)'},
      ],
      // Bars stack the states up to the run's total.
      value: (run, name) => run.points?.[POINT_KEYS[name]] ?? null,
      total: (run) => run.points?.total ?? null,
      format: (n) => n.toLocaleString(),
      tick: compact,
      integer: true,
    },
  ];
  return (
    <Paper withBorder radius="md" p="md" className="run-trend" component="figure">
      <figcaption>
        Across runs <span className="muted">· oldest first · hover a run for its values</span>
      </figcaption>
      <div className="run-trend-panels" onMouseLeave={() => setHover(null)}>
        {panels.map((panel) => (
          <TrendPanel
            key={panel.title}
            panel={panel}
            runs={runs}
            labels={labels}
            theme={theme}
            hover={hover}
            setHover={setHover}
          />
        ))}
      </div>
    </Paper>
  );
}

// `color` mixed with the chart surface, `percent` of it kept.
const shade = (color, percent) => `color-mix(in oklab, ${color} ${percent}%, var(--surface))`;

// A line series' marker: a circle, or a diamond of about the same area.
function Marker({symbol, x, y, r, color, ring = true}) {
  if (symbol === 'diamond') {
    const d = r * 1.35;
    return (
      <path
        d={`M${x},${y - d}L${x + d},${y}L${x},${y + d}L${x - d},${y}Z`}
        fill={color}
        stroke={ring ? 'var(--surface)' : 'none'}
        strokeWidth={1.5}
      />
    );
  }
  return <circle cx={x} cy={y} r={r} fill={color} stroke={ring ? 'var(--surface)' : 'none'} strokeWidth={2} />;
}

// A series' key in the legend and tooltip: a swatch for bars, a line with
// its marker for lines.
function SeriesKey({kind, color, swatch, symbol}) {
  if (kind === 'bar') return <span className="key bar" style={{background: swatch ?? color}} />;
  return (
    <svg className="key line" viewBox="0 0 12 8" aria-hidden="true">
      <line x1={0} x2={12} y1={4} y2={4} stroke={color} strokeWidth={2} />
      <Marker symbol={symbol} x={6} y={4} r={2.4} color={color} ring={false} />
    </svg>
  );
}

const W = 400,
  H = 190,
  LEFT = 42,
  RIGHT = 10,
  TOP = 10,
  BOTTOM = 26;

// A tick value with only the decimals its step needs (no float noise).
export function tickLabel(n, step) {
  let decimals = 0;
  while (decimals < 6 && Math.abs(step * 10 ** decimals - Math.round(step * 10 ** decimals)) > 1e-9) decimals++;
  return String(+n.toFixed(decimals));
}

// The tick step for an axis from 0 to `max`: a whole number for counts.
export const axisStep = (max, integer = false) =>
  integer ? Math.max(1, Math.ceil(niceStep(max / 4))) : niceStep(max / 4);

function TrendPanel({panel, runs, labels, theme, hover: hovered, setHover}) {
  // Every panel marks the hovered run; only the panel under the pointer
  // shows its tooltip.
  const hover = hovered?.run ?? null;
  const tooltip = hovered?.panel === panel.title;
  // useId's punctuation is not valid in a url(#…) reference.
  const clipId = 'bar' + useId().replace(/[^\w-]/g, '') + '-';
  const values = panel.total
    ? runs.map(panel.total).filter((n) => n !== null)
    : runs.flatMap((run) =>
        panel.series.map(({name}) => panel.value(run, name)).filter((n) => n !== null),
      );
  const max = values.length ? Math.max(...values) : 0;
  const fixed = panel.domain?.(values);
  const step = fixed ? fixed[2] : axisStep(max, panel.integer);
  const [low, high] = fixed ?? [0, step * Math.max(1, Math.ceil(max / step))];
  const band = (W - LEFT - RIGHT) / runs.length;
  const x = (i) => LEFT + band * (i + 0.5);
  // Bars carry two label lines above them.
  const top = panel.kind === 'bar' ? TOP + 26 : TOP;
  const y = (n) => top + (H - top - BOTTOM) * (1 - (n - low) / (high - low));
  const ticks = Array.from({length: Math.round((high - low) / step) + 1}, (_, i) => low + step * i);
  const barWidth = Math.min(28, band * 0.5);
  // About 7 units per character of the 11px tick labels.
  const maxChars = Math.max(4, Math.floor(band / 7));
  const shown = (run, name) => {
    const n = panel.value(run, name);
    return n === null ? '—' : panel.format(n, name);
  };
  return (
    <div className="run-trend-panel">
      <div className="run-trend-head">
        <span className="run-trend-title">{panel.title}</span>
        <ul className="run-trend-legend">
          {panel.series.map(({name, color, swatch, symbol}) => (
            <li key={name}>
              <SeriesKey kind={panel.kind} color={color} swatch={swatch} symbol={symbol} />
              {name}
            </li>
          ))}
        </ul>
      </div>
      <div className="run-trend-plot">
        <svg
          viewBox={`0 0 ${W} ${H}`}
          role="img"
          aria-label={
            panel.title +
            ' by run: ' +
            runs
              .map(
                (run, i) =>
                  labels[i] + ' ' + panel.series.map(({name}) => name + ' ' + shown(run, name)).join(', '),
              )
              .join('; ')
          }
        >
          {ticks.map((tick) => (
            <g key={tick}>
              <line x1={LEFT} x2={W - RIGHT} y1={y(tick)} y2={y(tick)} stroke={theme.grid} />
              <text x={LEFT - 6} y={y(tick) + 3.5} textAnchor="end" className="run-trend-tick" fill={theme.label}>
                {panel.tick(tick, step)}
              </text>
            </g>
          ))}
          {hover !== null && (
            <rect
              x={x(hover) - band / 2}
              y={TOP}
              width={band}
              height={H - TOP - BOTTOM}
              className="run-trend-hover"
            />
          )}
          {runs.map((run, i) => (
            <text
              key={run.key}
              x={x(i)}
              y={H - 8}
              textAnchor="middle"
              className={'run-trend-tick' + (hover === i ? ' active' : '')}
              fill={theme.label}
            >
              {labels[i].length > maxChars ? labels[i].slice(0, maxChars - 1) + '…' : labels[i]}
            </text>
          ))}
          {panel.kind === 'bar'
            ? runs.map((run, i) => {
                if (panel.total(run) === null) return null;
                let base = 0;
                const segments = panel.series
                  .map(({name, color}) => {
                    const n = panel.value(run, name) ?? 0;
                    const segment = {name, color, from: base, to: base + n};
                    base += n;
                    return segment;
                  })
                  .filter(({from, to}) => to > from);
                return (
                  <g key={run.key}>
                    <clipPath id={clipId + i}>
                      <rect x={x(i) - barWidth / 2} y={y(base)} width={barWidth} height={Math.max(0, y(0) - y(base))} rx={4} />
                    </clipPath>
                    <g clipPath={`url(#${clipId}${i})`}>
                      {segments.map(({name, color, from, to}) => (
                        <rect key={name} x={x(i) - barWidth / 2} y={y(to)} width={barWidth} height={y(from) - y(to)} fill={color} />
                      ))}
                    </g>
                    <text x={x(i)} y={y(base) - 18} textAnchor="middle" className="run-trend-bar-value" fill="var(--text)">
                      {(panel.value(run, 'Completed') ?? 0).toLocaleString()}
                    </text>
                    <text x={x(i)} y={y(base) - 6} textAnchor="middle" className="run-trend-tick" fill={theme.label}>
                      {completedShare(panel.value(run, 'Completed') ?? 0, panel.total(run))}
                    </text>
                  </g>
                );
              })
            : panel.series.map(({name, color, symbol}) => {
                const points = runs.map((run, i) => [i, panel.value(run, name)]).filter(([, n]) => n !== null);
                // A run without a value breaks the line instead of being bridged.
                const segments = [];
                points.forEach((point, k) => {
                  if (k === 0 || point[0] !== points[k - 1][0] + 1) segments.push([]);
                  segments.at(-1).push(point);
                });
                return (
                  <g key={name}>
                    {segments.map((segment) => (
                      <polyline
                        key={segment[0][0]}
                        points={segment.map(([i, n]) => x(i) + ',' + y(n)).join(' ')}
                        fill="none"
                        stroke={color}
                        strokeWidth={2}
                        strokeLinejoin="round"
                      />
                    ))}
                    {points.map(([i, n]) => (
                      <Marker key={i} symbol={symbol} x={x(i)} y={y(n)} r={hover === i ? 5 : 4} color={color} />
                    ))}
                  </g>
                );
              })}
          {runs.map((run, i) => (
            <rect
              key={run.key}
              x={x(i) - band / 2}
              y={0}
              width={band}
              height={H}
              fill="transparent"
              onMouseEnter={() => setHover({run: i, panel: panel.title})}
            />
          ))}
        </svg>
        {hover !== null && tooltip && (
          <div
            className={'run-trend-tooltip' + (x(hover) > W / 2 ? ' left' : '')}
            style={{left: (100 * x(hover)) / W + '%'}}
            role="status"
          >
            <strong>{runs[hover].title}</strong>
            {panel.total && panel.total(runs[hover]) !== null && (
              <span>
                Total<b>{panel.total(runs[hover]).toLocaleString()}</b>
              </span>
            )}
            {panel.series
              .filter(
                ({name}) =>
                  panel.kind !== 'bar' || panel.total(runs[hover]) === null || panel.value(runs[hover], name),
              )
              .map(({name, color, swatch, symbol}) => (
              <span key={name}>
                <SeriesKey kind={panel.kind} color={color} swatch={swatch} symbol={symbol} />
                {name}
                <b>{shown(runs[hover], name)}</b>
              </span>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
