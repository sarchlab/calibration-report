import {
  Anchor,
  Badge,
  Button,
  Menu,
  Paper,
  Progress,
  Skeleton,
  VisuallyHidden,
  useComputedColorScheme,
  useMantineColorScheme,
} from '@mantine/core';
import {useId, useMemo} from 'react';
import {projectHref} from './ReportLinks.jsx';
import {runStatusTitle} from './model.js';

const chartColors = {
  light: {
    grid: '#e5ecee',
    label: '#526a75',
    reference: '#69808a',
    hardware: '#b57e14',
    simulator: '#16815d',
    palette: ['#2b7884', '#ad6b19', '#7d54aa', '#a2404b', '#4e782e'],
  },
  dark: {
    grid: '#364850',
    label: '#adbec7',
    reference: '#8da2ad',
    hardware: '#e9b64e',
    simulator: '#55cc9d',
    palette: ['#69c5d4', '#f0ac66', '#c0a2eb', '#ed939a', '#a1c87e'],
  },
};

export function useChartTheme() {
  const scheme = useComputedColorScheme('light', {
    getInitialValueInEffect: false,
  });
  const theme = useMemo(() => {
    const colors = chartColors[scheme];
    return {
      ...colors,
      roles: new Map([
        ['hardware_measurement', {color: colors.hardware, layer: 0}],
        ['simulator_output', {color: colors.simulator, layer: 2}],
      ]),
    };
  }, [scheme]);
  return {scheme, theme};
}
export function SiteHeader() {
  const {colorScheme, setColorScheme} = useMantineColorScheme();
  const themes = [['auto', 'System'], ['light', 'Light'], ['dark', 'Dark']];
  return (
    <header className="site-header">
      <div className="site-header-content">
        <a className="site-home" href="./">Calibration Report</a>
        {import.meta.env.VITE_HOSTED === '1' && (
          <Anchor href="?admin" size="sm" fw={600} ml="auto">Admin</Anchor>
        )}
        <Menu position="bottom-end" withinPortal>
          <Menu.Target>
            <Button size="compact-sm" variant="default" rightSection={<span aria-hidden="true">▾</span>}>
              Settings
            </Button>
          </Menu.Target>
          <Menu.Dropdown>
            <Menu.Label>Theme</Menu.Label>
            <Menu.RadioGroup value={colorScheme} onChange={setColorScheme}>
              {themes.map(([value, label]) => (
                <Menu.RadioItem key={value} value={value}>{label}</Menu.RadioItem>
              ))}
            </Menu.RadioGroup>
          </Menu.Dropdown>
        </Menu>
      </div>
    </header>
  );
}

export function ReportBreadcrumb({project, title}) {
  if (!project && !title) return null;
  return (
    <nav className="report-breadcrumb" aria-label="Breadcrumb">
      <ol>
        <li><a href="./">Projects</a></li>
        {project && (
          <li>{title
            ? <a href={projectHref(project.key)}>{project.name}</a>
            : <span aria-current="page">{project.name}</span>}</li>
        )}
        {title && <li><span aria-current="page">{title}</span></li>}
      </ol>
    </nav>
  );
}

// A run's status badge, `running` or `finished` (runStatus in model.js),
// its tooltip saying how a finished run ended or when a running one last
// wrote. `run` is {status, ended, updated_at}; a data.json report only
// knows whether it is live. The tooltip is a CSS bubble shown on hover and
// on focus, so keyboard and touch (a tap focuses the badge) reach it too.
export function RunStatusBadge({run}) {
  const running = run.status === 'running';
  const reason = runStatusTitle(run);
  const id = useId();
  return (
    <span className="run-status-anchor">
      <Badge
        className={running ? 'live-badge run-status' : 'run-status'}
        color={running ? 'teal' : 'gray'}
        variant="light"
        leftSection={running ? <span className="live-dot" aria-hidden="true" /> : undefined}
        {...(reason && {
          tabIndex: 0,
          'aria-label': run.status + ': ' + reason,
          'aria-describedby': id,
        })}
      >
        {run.status}
      </Badge>
      {reason && (
        <span className="run-status-tip" role="tooltip" id={id}>
          {reason}
        </span>
      )}
    </span>
  );
}

// `run`, when given ({status, ended, updated_at}), names the run's status;
// otherwise a live data.json report shows as running.
export function ReportHeader({report, run = null, status, dataLink, actions, children}) {
  const shown = run ?? (report.live === true ? {status: 'running'} : null);
  return (
    <header className="report-header">
      <h1 id="title">{report.title || 'Calibration report'}</h1>
      {report.description && (
        <p className="muted report-description">{report.description}</p>
      )}
      <div className="report-meta">
        <div className="report-status">
          {shown && <RunStatusBadge run={shown} />}
          <span className="muted" aria-live="polite">
            {status}
          </span>
          {children}
        </div>
        <div className="report-actions">
          {dataLink && (
            <Anchor className="report-data-link" href={dataLink} size="xs">
              Results JSON
            </Anchor>
          )}
          {actions}
        </div>
      </div>
    </header>
  );
}
// `unit` names what the counts count: data.json progress counts
// configurations; the hosted viewer's derived progress counts points.
// `loading` draws the same card with placeholders for the counts, which only
// give them their widths.
export function RunProgress({progress, live, unit = 'configurations', loading = false}) {
  if (!progress) return null;
  const hidden = loading || undefined;
  const shown = (value) =>
    loading
      ? <Skeleton component="span" className="progress-placeholder" width={Math.max(3, value.length) + 'ch'} />
      : value;
  const remaining = Math.max(
    0,
    progress.total - progress.completed - progress.running,
  );
  const failed =
    progress.unsuccessful ??
    Math.max(0, remaining - (progress.queued ?? remaining));
  const states = [
    ['completed', 'Completed', progress.completed],
    ['running', 'Running', progress.running],
    ['failed', 'Failed', failed],
    [
      'pending',
      'Not started',
      progress.queued ?? Math.max(0, remaining - failed),
    ],
  ];
  const stats = [
    [
      'Completed',
      progress.completed.toLocaleString() +
        ' / ' +
        progress.total.toLocaleString() +
        ' ' +
        unit,
    ],
    ['Running', progress.running.toLocaleString()],
  ];
  if (progress.queued !== undefined)
    stats.push(['Queued', progress.queued.toLocaleString()]);
  if (progress.unsuccessful !== undefined)
    stats.push([
      'Unsuccessful or unavailable',
      progress.unsuccessful.toLocaleString(),
    ]);
  if (progress.started_at)
    stats.push(['Started', new Date(progress.started_at).toLocaleString()]);
  return (
    <ProgressCard aria-busy={hidden}>
      {live ? (
        <div className="live-progress">
          <div className="progress-caption">
            <h2>Run progress</h2>
            <span aria-hidden={hidden}>
              {shown(progress.total.toLocaleString() + ' ' + unit)}
            </span>
          </div>
          {loading ? (
            <Skeleton height={8} radius="sm" aria-hidden="true" />
          ) : (
            <Progress.Root size={8} aria-hidden="true">
              {states.map(([state, , count]) => (
                <Progress.Section
                  key={state}
                  value={progress.total ? (100 * count) / progress.total : 0}
                  color={
                    'var(--' + (state === 'pending' ? 'pending' : state) + ')'
                  }
                />
              ))}
            </Progress.Root>
          )}
          <ul className="progress-legend" aria-hidden={hidden}>
            {states.map(([state, label, count]) => (
              <li
                key={state}
                className={'progress-count ' + state}
                title={
                  state === 'failed'
                    ? 'Includes timeouts and unavailable configurations'
                    : undefined
                }
              >
                <i className="progress-key" aria-hidden="true" />
                <span>{label}</span>
                <strong>{shown(count.toLocaleString())}</strong>
              </li>
            ))}
          </ul>
          {progress.started_at && (
            <p className="progress-started">
              Started {new Date(progress.started_at).toLocaleString()}
            </p>
          )}
        </div>
      ) : (
        stats.map(([label, value]) => {
          const known = label === 'Started';
          return (
            <div className="progress-item" key={label} aria-hidden={known ? undefined : hidden}>
              <strong>{known ? value : shown(value)}</strong>
              <span>{label}</span>
            </div>
          );
        })
      )}
    </ProgressCard>
  );
}
function ProgressCard(props) {
  return (
    <Paper
      component="section"
      id="progress"
      className="progress"
      aria-label="Run progress"
      withBorder
      radius="md"
      p="md"
      {...props}
    />
  );
}
// The card until the counts arrive: placeholders while they load, otherwise a
// static message. The status is outside the card, whose `aria-busy` would
// silence it.
export function PendingProgress({loading, total, startedAt, live, retry}) {
  if (!loading)
    return (
      <ProgressCard>
        <span className="muted">Run progress unavailable</span>
        {retry && (
          <Button size="compact-xs" variant="default" aria-label="Retry run progress" onClick={retry}>
            Retry
          </Button>
        )}
      </ProgressCard>
    );
  return (
    <>
      <VisuallyHidden role="status">Loading run progress</VisuallyHidden>
      <RunProgress
        progress={{total, completed: total, running: 0, queued: 0, unsuccessful: 0, started_at: startedAt}}
        live={live}
        unit="points"
        loading
      />
    </>
  );
}
