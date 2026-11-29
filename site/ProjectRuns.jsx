// A project's run list: each run's accuracy at a glance, from its overview
// summary, and a chart of how accuracy changes from run to run.
import {Anchor, Badge, Paper} from '@mantine/core';
import {useChartTheme} from './Layout.jsx';
import {runHref} from './ReportLinks.jsx';

// The statistics a run card and the trend chart show, from an overview
// summary (docs/backend-design.md §5). Values are the summary's own
// formatted strings; `numbers` holds them parsed for the chart. Null when
// the run has no comparisons yet.
export function runStats(summary) {
  if (!summary?.count) return null;
  const named = new Map([...summary.stats, ...summary.percentiles]);
  const units = Object.entries(summary.scatter ?? {}).map(([unit, {stats}]) => {
    const ranking = new Map(stats);
    return {
      unit,
      spearman: ranking.get('Spearman’s ρ'),
      // "85.23% (1,290,869,593/1,514,595,058)": the share, without counts.
      pairwise: ranking.get('Pairwise ordering accuracy')?.split(' ')[0],
    };
  });
  const value = (text) => {
    const number = Number.parseFloat(text);
    return Number.isFinite(number) ? number : null;
  };
  return {
    count: summary.count,
    points: summary.point_progress ?? null,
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
    },
  };
}

const stateColor = (state) => (state === 'running' ? 'teal' : state === 'failed' ? 'red' : 'gray');

// One run: its title, state and key, then its statistics (`stats` is
// {loading}, {error}, or runStats' result, null for no comparisons).
export function RunCard({run, stats}) {
  const started = run.progress?.started_at;
  return (
    <Paper withBorder radius="md" p="md" className="run-card">
      <div className="run-item">
        <Anchor href={runHref(run.key)}>{run.title}</Anchor>
        <Badge variant="light" color={stateColor(run.state)}>{run.state}</Badge>
        <span className="muted">
          {run.key} · updated {new Date(run.updated_at).toLocaleString()}
        </span>
      </div>
      <dl className="run-stats">
        <div>
          <dt>Started</dt>
          <dd>{started ? new Date(started).toLocaleString() : '—'}</dd>
        </div>
        {stats?.points && (
          <div>
            <dt>Completed points</dt>
            <dd>
              {stats.points.completed.toLocaleString()}
              <span className="muted"> / {stats.points.total.toLocaleString()}</span>
            </dd>
          </div>
        )}
        {stats?.errors?.map(([name, value]) => (
          <div key={name}>
            <dt>{name}</dt>
            <dd>{value ?? '—'}</dd>
          </div>
        ))}
        {stats?.units?.flatMap(({unit, spearman, pairwise}) => {
          const suffix = stats.units.length > 1 ? ' (' + unit + ')' : '';
          return [
            <div key={unit + 's'}>
              <dt>Spearman’s ρ{suffix}</dt>
              <dd>{spearman ?? '—'}</dd>
            </div>,
            <div key={unit + 'p'}>
              <dt>Pairwise accuracy{suffix}</dt>
              <dd>{pairwise ?? '—'}</dd>
            </div>,
          ];
        })}
      </dl>
      {stats?.loading && <p className="muted run-stats-note">Loading statistics…</p>}
      {stats?.error && <p className="muted run-stats-note">Statistics unavailable: {stats.error}</p>}
      {stats === null && <p className="muted run-stats-note">No comparisons yet.</p>}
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

const ERROR_SERIES = ['P50', 'P90', 'P98', 'Average'];
const RANKING_SERIES = ['Spearman', 'Pairwise'];

// Accuracy across runs, oldest first: errors (%) on the left, ranking
// quality (Spearman's ρ and pairwise accuracy, both as 0–1) on the right.
// `runs` are {key, title, started, numbers}.
export function RunTrend({runs}) {
  const {theme} = useChartTheme();
  if (runs.length < 2) return null;
  const labels = shortLabels(runs.map((run) => run.key));
  const colors = theme.palette;
  const panels = [
    {
      title: 'Error (%)',
      series: ERROR_SERIES,
      value: (run, name) => run.numbers[name],
      format: (n) => n.toFixed(0) + '%',
    },
    {
      title: 'Ranking',
      series: RANKING_SERIES,
      // Pairwise accuracy is a percentage: plot it as a share like ρ.
      value: (run, name) =>
        name === 'Pairwise' && run.numbers.Pairwise !== null
          ? run.numbers.Pairwise / 100
          : run.numbers[name],
      format: (n) => n.toFixed(2),
      fixed: [0, 1],
    },
  ];
  return (
    <Paper withBorder radius="md" p="md" className="run-trend" component="figure">
      <figcaption>Accuracy across runs</figcaption>
      <div className="run-trend-panels">
        {panels.map((panel) => (
          <TrendPanel key={panel.title} panel={panel} runs={runs} labels={labels} colors={colors} theme={theme} />
        ))}
      </div>
    </Paper>
  );
}

// A round tick step at least `raw`: 1, 2, 2.5 or 5 times a power of ten.
export function niceStep(raw) {
  if (!(raw > 0)) return 1;
  const power = 10 ** Math.floor(Math.log10(raw));
  return [1, 2, 2.5, 5, 10].find((m) => m * power >= raw * (1 - 1e-9)) * power;
}

function TrendPanel({panel, runs, labels, colors, theme}) {
  const width = 420,
    height = 190,
    left = 44,
    right = 12,
    top = 26,
    bottom = 34;
  const values = runs.flatMap((run) =>
    panel.series.map((name) => panel.value(run, name)).filter((n) => n !== null),
  );
  if (!values.length) return null;
  const step = panel.fixed ? (panel.fixed[1] - panel.fixed[0]) / 4 : niceStep(Math.max(...values) / 4);
  const [low, high] = panel.fixed ?? [0, step * Math.max(1, Math.ceil(Math.max(...values) / step))];
  // Inset the first and last run so their labels fit.
  const inset = 36;
  const x = (i) => left + inset + ((width - left - right - 2 * inset) * i) / (runs.length - 1);
  const y = (n) => top + (height - top - bottom) * (1 - (n - low) / (high - low));
  const ticks = Array.from({length: Math.round((high - low) / step) + 1}, (_, i) => low + step * i);
  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      className="run-trend-panel"
      role="img"
      aria-label={
        panel.title +
        ' by run: ' +
        runs
          .map((run, i) => labels[i] + ' ' + panel.series.map((name) => {
            const n = panel.value(run, name);
            return name + ' ' + (n === null ? '—' : panel.format(n));
          }).join(', '))
          .join('; ')
      }
    >
      <text x={left} y={12} className="run-trend-title" fill={theme.label}>{panel.title}</text>
      {panel.series.map((name, s) => (
        <g key={name} transform={`translate(${left + 110 + s * 70}, 8)`}>
          <line x1={0} x2={12} y1={0} y2={0} stroke={colors[s % colors.length]} strokeWidth={2} />
          <text x={16} y={3.5} className="run-trend-legend" fill={theme.label}>{name}</text>
        </g>
      ))}
      {ticks.map((tick) => (
        <g key={tick}>
          <line x1={left} x2={width - right} y1={y(tick)} y2={y(tick)} stroke={theme.grid} />
          <text x={left - 6} y={y(tick) + 3.5} textAnchor="end" className="run-trend-tick" fill={theme.label}>
            {panel.format(tick)}
          </text>
        </g>
      ))}
      {runs.map((run, i) => (
        <text key={run.key} x={x(i)} y={height - 14} textAnchor="middle" className="run-trend-tick" fill={theme.label}>
          <title>{run.title}</title>
          {labels[i].length > 14 ? labels[i].slice(0, 13) + '…' : labels[i]}
        </text>
      ))}
      {panel.series.map((name, s) => {
        const color = colors[s % colors.length];
        const points = runs
          .map((run, i) => [i, panel.value(run, name)])
          .filter(([, n]) => n !== null);
        return (
          <g key={name}>
            <polyline
              points={points.map(([i, n]) => x(i) + ',' + y(n)).join(' ')}
              fill="none"
              stroke={color}
              strokeWidth={2}
            />
            {points.map(([i, n]) => (
              <circle key={i} cx={x(i)} cy={y(n)} r={3.2} fill={color}>
                <title>{runs[i].title + ' · ' + name + ' ' + panel.format(n)}</title>
              </circle>
            ))}
          </g>
        );
      })}
    </svg>
  );
}
