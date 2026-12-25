import {ActionIcon, Paper, Portal} from '@mantine/core';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import {createPortal} from 'react-dom';
import {useMediaQuery} from '@mantine/hooks';
import {displayName, displayUnit, ratioUnit} from './model.js';

const PointContext = createContext(null);
export const desktopQuery =
  '(min-width: 821px) and (hover: hover) and (pointer: fine)';
export const landscapeQuery =
  '(max-width: 820px) and (orientation: landscape), (hover: none) and (orientation: landscape), (pointer: coarse) and (orientation: landscape)';
const detailNumber = new Intl.NumberFormat('en-US', {
  maximumSignificantDigits: 7,
});
const parameterNumber = new Intl.NumberFormat('en-US', {
  maximumSignificantDigits: 17,
});
export const wrapIndex = (index, count) => ((index % count) + count) % count;
export const usePoints = () => useContext(PointContext);

const formatValue = (value, unit) =>
  detailNumber.format(unit === 'ns' ? value / 1e6 : value) +
  (unit ? ' ' + displayUnit(unit) : '');

// A table cell of one series of a point: its value, or its status, with its
// reason when `reason` is set.
function seriesCell(row, id, unit, reason = false) {
  const value = Object.hasOwn(row.values, id) ? row.values[id] : undefined;
  if (Number.isFinite(value)) return formatValue(value, unit);
  const status =
    row.statuses && Object.hasOwn(row.statuses, id) ? row.statuses[id] : null;
  if (!status) return '—';
  return displayName(status.state) + (reason && status.reason ? ' · ' + status.reason : '');
}

const shortName = (name) => name.replace(/ kernel time(?: \(median\))?$/i, '');

// A launch page of a later revision than its sum's (Hosted.jsx).
export class LaunchesChanged extends Error {
  constructor() {
    super('The data changed since this chart loaded. Refresh the page to see its launches.');
    this.name = 'LaunchesChanged';
  }
}

// The launches of a launch sum: `row.launches.rows` when kept (file
// source), else read page by page with `load(after, signal)` ({rows, next})
// while mounted. The state belongs to one sum: another sum's rows are never
// shown, even before its first page arrives.
function useLaunchRows(row, load) {
  const kept = row.launches.rows;
  const [state, setState] = useState({row: null, rows: [], done: false, error: null});
  useEffect(() => {
    if (kept || !load) return;
    const controller = new AbortController();
    (async () => {
      const rows = [];
      let after = null;
      try {
        do {
          const page = await load(after, controller.signal);
          if (controller.signal.aborted) return;
          rows.push(...page.rows);
          after = page.next;
          setState({row, rows: [...rows], done: !after, error: null});
        } while (after);
      } catch (error) {
        if (!controller.signal.aborted) setState({row, rows, done: false, error});
      }
    })();
    return () => controller.abort();
  }, [row, kept, load]);
  if (kept) return {rows: kept, done: true, error: null};
  return state.row === row ? state : {rows: [], done: false, error: null};
}

function LaunchTable({row, series, load}) {
  const {rows, done, error} = useLaunchRows(row, load);
  const {count} = row.launches;
  return (
    <>
      {!done && !error && (
        <p className="muted" role="status">
          Loading launches: {rows.length.toLocaleString('en-US')} of {count.toLocaleString('en-US')}
        </p>
      )}
      {error && (
        <p className="muted" role="alert">
          {error instanceof LaunchesChanged
            ? error.message
            : 'Could not load the launches: ' + error.message}
        </p>
      )}
      <table>
        <thead>
          <tr>
            <th scope="col">Launch</th>
            {series.map(([id, info]) => (
              <th scope="col" key={id} title={info.name}>
                {shortName(info.name)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((launch) => (
            <tr key={launch.launch.index}>
              <th scope="row">#{launch.launch.index}</th>
              {series.map(([id, info]) => (
                <td key={id}>{seriesCell(launch, id, info.unit, true)}</td>
              ))}
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <th scope="row">Sum</th>
            {series.map(([id, info]) => (
              <td key={id}>{seriesCell(row, id, info.unit)}</td>
            ))}
          </tr>
        </tfoot>
      </table>
    </>
  );
}

// Details of a launch sum: the launch count, the launches each unavailable
// sum lacks, and, on request, every launch at this X with the sum.
function LaunchDetails({row, meta, load}) {
  const {count, unavailable} = row.launches;
  // The launch table mounts (and loads) only while its disclosure is open.
  const [listed, setListed] = useState(false);
  const series = Object.entries(meta.values).filter(
    ([id]) =>
      Object.hasOwn(row.values, id) || (row.statuses && Object.hasOwn(row.statuses, id)),
  );
  return (
    <div className="point-launches">
      <div className="point-section-label">Sum of launches</div>
      <dl className="point-parameters">
        <div>
          <dt>Launches at this X</dt>
          <dd>{count.toLocaleString('en-US')}</dd>
        </div>
        {series
          .filter(([id]) => Object.hasOwn(unavailable, id))
          .map(([id, info]) => (
            <div key={id}>
              <dt>Unavailable · {shortName(info.name)}</dt>
              <dd>
                {unavailable[id].toLocaleString('en-US')} of {count.toLocaleString('en-US')}
              </dd>
            </div>
          ))}
      </dl>
      <details
        className="point-launch-list"
        onToggle={(event) => setListed(event.currentTarget.open)}
      >
        <summary>Launches ({count.toLocaleString('en-US')})</summary>
        {listed && <LaunchTable row={row} series={series} load={load} />}
      </details>
    </div>
  );
}

// Details of a slope point of a promoted chart: each curve's fit and the
// (summed) points it was fitted to.
function SlopeDetails({row, meta}) {
  const {rows, fits} = row.promoted;
  const scaling = meta.scaling_param;
  const series = Object.entries(meta.values).filter(([id]) => Object.hasOwn(fits, id));
  return (
    <div className="point-launches">
      <div className="point-section-label">
        Linear fit over {displayName(scaling)}
      </div>
      <dl className="point-parameters">
        {series.flatMap(([id, info]) => {
          const {slope, intercept, n} = fits[id];
          return [
            <div key={id} className="point-launch-series">
              <dt>{shortName(info.name)}</dt>
              <dd>{n.toLocaleString('en-US')} points</dd>
            </div>,
            <div key={id + ':slope'}>
              <dt>Slope</dt>
              <dd>{detailNumber.format(slope)}</dd>
            </div>,
            <div key={id + ':intercept'}>
              <dt>Intercept</dt>
              <dd>{detailNumber.format(intercept)}</dd>
            </div>,
          ];
        })}
      </dl>
      <details className="point-launch-list">
        <summary>Points ({rows.length.toLocaleString('en-US')})</summary>
        <table>
          <thead>
            <tr>
              <th scope="col">{displayName(scaling)}</th>
              {series.map(([id, info]) => (
                <th scope="col" key={id} title={info.name}>
                  {shortName(info.name)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((point) => (
              <tr key={point.x}>
                <th scope="row">{parameterNumber.format(point.x)}</th>
                {series.map(([id, info]) => (
                  <td key={id}>{seriesCell(point, id, info.unit)}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </div>
  );
}

// `loadLaunches(point, after, signal)`, when given, reads the launches of a
// launch sum (API source).
export function PointDescription({description, benchmarks, groups, loadLaunches = null}) {
  const {point, comparisons = [], extra = {}, selectedSeries} = description;
  const meta = point.meta ?? benchmarks[point.benchmark];
  const {promoted, rawRow} = point;
  const load = useCallback(
    (after, signal) => loadLaunches(rawRow ?? point, after, signal),
    [loadLaunches, point, rawRow],
  );
  // A slope's unit: its series' unit per the scaling parameter's.
  const scalingUnit = meta.params[meta.scaling_param].unit;
  const unitOf = (unit) =>
    rawRow ? ratioUnit(unit, meta)
      : promoted && scalingUnit ? (displayUnit(unit) || '1') + '/' + scalingUnit : displayUnit(unit);
  const title = displayName(point.benchmark).replace(
    /\b(fp\d+|int\d+)\b/gi,
    (word) => word.toUpperCase(),
  );
  return (
    <div className="point-content">
      <div className="point-header">
        <strong className="point-title">{title}</strong>
        <span className="point-group">{groups[point.group]?.name ?? point.device}</span>
      </div>
      {point.launch && (
        <div className="point-kernel">
          {point.launch.kernel}
          {point.launch.index !== undefined && ' · launch #' + point.launch.index}
        </div>
      )}
      <dl className="point-measurements">
        {Object.entries(meta.values).map(([id, series]) => {
          // Own properties only: series keys are producer-chosen
          // (`constructor`, `__proto__`).
          const measured = Object.hasOwn(point.values, id);
          const value = measured ? point.values[id] : undefined,
            status =
              point.statuses && Object.hasOwn(point.statuses, id)
                ? point.statuses[id]
                : undefined;
          if (!measured && !status) return null;
          const role =
            (series.role === 'hardware_measurement'
              ? 'Measured'
              : series.role === 'simulator_output'
                ? 'Simulated'
                : 'Value') + (promoted ? ' slope' : '');
          return (
            <div
              key={id}
              data-role={series.role ?? 'other'}
              className={
                'point-measurement' +
                (id === selectedSeries ? ' point-measurement-selected' : '')
              }
            >
              <dt
                className="point-measurement-label"
                aria-label={role + ': ' + series.name}
              >
                {role}
                <span className="point-measurement-source" title={series.name}>
                  {shortName(series.name)}
                </span>
              </dt>
              {Number.isFinite(value) ? (
                <dd
                  className="point-measurement-value"
                  title={rawRow ? value + ' ' + unitOf(series.unit) : String(value) + (series.unit ? ' ' + series.unit : '')}
                >
                  <strong>
                    {detailNumber.format(
                      !rawRow && series.unit === 'ns' ? value / 1e6 : value,
                    )}
                  </strong>
                  {unitOf(series.unit) && (
                    <span className="point-unit">{unitOf(series.unit)}</span>
                  )}
                </dd>
              ) : (
                <dd className="point-measurement-value point-measurement-unavailable">
                  {status ? displayName(status.state) : 'Unavailable'}
                </dd>
              )}
              {rawRow && Object.hasOwn(rawRow.values, id) && (
                <dd className="point-original">Original {formatValue(rawRow.values[id], series.unit)}</dd>
              )}
              {status?.reason && !Number.isFinite(value) && (
                <dd className="point-measurement-reason">{status.reason}</dd>
              )}
            </div>
          );
        })}
      </dl>
      {(comparisons.length > 0 || Object.keys(extra).length > 0) && (
        <div className="point-metrics">
          {comparisons.map((pair, i) => (
            <div className="point-error" key={pair.id ?? i}>
              {comparisons.length > 1 && (
                <div className="point-comparison-name">{pair.name}</div>
              )}
              <div className="point-metric-row">
                <span className="point-metric-label">
                  {promoted
                    ? 'Error between slopes'
                    : point.launches
                      ? 'Error between sums'
                      : 'Signed error'}
                </span>
                <span className="point-error-result">
                  <strong className="point-error-value">
                    {pair.signedError > 0
                      ? '+'
                      : pair.signedError < 0
                        ? '−'
                        : ''}
                    {Math.abs(pair.signedError).toFixed(2)}%
                  </strong>
                  <span className="point-direction">
                    {pair.signedError < 0
                      ? 'Underestimate'
                      : pair.signedError > 0
                        ? 'Overestimate'
                        : 'Exact match'}
                  </span>
                </span>
              </div>
            </div>
          ))}
          {Object.entries(extra).map(([label, value]) => (
            <div className="point-metric-row" key={label}>
              <span className="point-metric-label">{label}</span>
              <strong className="point-metric-value">{value}</strong>
            </div>
          ))}
        </div>
      )}
      {point.launches && (
        <LaunchDetails row={rawRow ?? point} meta={meta} load={loadLaunches ? load : null} />
      )}
      {promoted && <SlopeDetails row={point} meta={meta} />}
      <div className="point-configuration">
        <div className="point-section-label">Configuration</div>
        <dl className="point-parameters">
          {/* A slope spans the scaling parameter. */}
          {Object.entries({
            ...(!promoted && {[meta.scaling_param]: point.x}),
            ...point.non_scaling_params,
          }).map(([key, value]) => {
            const label = displayName(key)
              .replace(
                /\b(fmas|mads)\b/gi,
                (word) => word.slice(0, -1).toUpperCase() + 's',
              )
              .replace(/ per /g, ' / ')
              .replace(/^num blocks$/, 'Blocks')
              .replace(/^threads/, 'Threads');
            const unit = meta.params[key].unit;
            return (
              <div key={key}>
                <dt>{label.charAt(0).toUpperCase() + label.slice(1)}</dt>
                <dd>
                  {typeof value === 'number'
                    ? parameterNumber.format(value)
                    : String(value)}
                  {unit ? ' ' + unit : ''}
                </dd>
              </div>
            );
          })}
        </dl>
      </div>
    </div>
  );
}

// `request` ({anchor, matches(row, series), done(found), ...}), when given,
// asks the benchmark chart whose anchor is `anchor` to select its point that
// `matches` and focus its details; `pointHref(description)` gives the
// "Show in chart" link of a point of a `linked` (summary) plot, or null. A
// new non-null `dismiss` (a restored summary target) closes the details.
// `loadLaunches` reads the launches of a launch sum (PointDescription).
export function PointProvider({
  children,
  benchmarks,
  groups,
  overview,
  resetKey,
  request = null,
  pointHref = null,
  dismiss = null,
  loadLaunches = null,
}) {
  const [selection, setSelection] = useState(null);
  const [hover, setHover] = useState(null);
  const selectedRef = useRef(null);
  const contentRef = useRef(null),
    panelRef = useRef(null);
  const pendingScroll = useRef(null),
    pendingFocus = useRef(null),
    focusDetails = useRef(false);
  // Called when a "Show in chart" link is followed in this tab.
  const jumpListeners = useRef(new Set());
  const onJump = useCallback((listener) => {
    jumpListeners.current.add(listener);
    return () => jumpListeners.current.delete(listener);
  }, []);
  // A new reset key (data revision, view or theme) drops the selection
  // before anything renders it against the new data.
  const [shownResetKey, setShownResetKey] = useState(resetKey);
  if (shownResetKey !== resetKey) {
    setShownResetKey(resetKey);
    // Focus inside an expanded chart's details returns to its canvas, so it
    // stays within the chart's dialog once the details close.
    const current = selectedRef.current;
    if (current?.detailsTarget && panelRef.current?.contains(document.activeElement))
      pendingFocus.current = current.canvas.current;
    selectedRef.current = null;
    setSelection(null);
    setHover(null);
  }
  const desktop = useMediaQuery(desktopQuery, false, {
    getInitialValueInEffect: false,
  });
  const landscape = useMediaQuery(landscapeQuery, false, {
    getInitialValueInEffect: false,
  });
  const sourceHidden = selection?.summary && desktop && !overview;
  const attachContent = useCallback(
    (node) => {
      contentRef.current = node;
      if (node && (sourceHidden || focusDetails.current)) {
        focusDetails.current = false;
        node.focus({preventScroll: true});
      }
    },
    [sourceHidden],
  );
  const close = useCallback((restore = false) => {
    const current = selectedRef.current;
    if (restore && current) pendingFocus.current = current.canvas.current;
    selectedRef.current = null;
    setSelection(null);
    setHover(null);
  }, []);
  // Before the summary shows again (the desktop hides it under details).
  useLayoutEffect(() => {
    if (dismiss) close();
  }, [dismiss, close]);
  const removePlot = useCallback(
    (id) => {
      if (selectedRef.current?.id === id) close();
      else setHover((current) => (current?.id === id ? null : current));
    },
    [close],
  );
  // With `focus`, the details take the focus once they show.
  const select = useCallback(
    (plot, index, focus = false) => {
      if (focus) focusDetails.current = true;
      else if (!selectedRef.current && landscape)
        pendingScroll.current = plot.canvas.current;
      const next = {...plot, index};
      selectedRef.current = next;
      setSelection(next);
      setHover(null);
    },
    [landscape],
  );
  const showHover = useCallback((plot, index) => {
    if (!selectedRef.current) setHover(index < 0 ? null : {...plot, index});
  }, []);
  const step = useCallback(
    (delta) => {
      const current = selectedRef.current;
      if (current)
        select(
          current,
          wrapIndex(current.index + delta, current.points.length),
        );
    },
    [select],
  );

  useLayoutEffect(() => {
    document.body.classList.toggle('point-details-open', !!selection);
    document.body.classList.toggle('overview-view', overview);
    if (pendingScroll.current) {
      pendingScroll.current.scrollIntoView({
        block: 'nearest',
        inline: 'nearest',
      });
      pendingScroll.current = null;
    }
    if (pendingFocus.current) {
      if (landscape)
        pendingFocus.current.scrollIntoView({
          block: 'nearest',
          inline: 'nearest',
        });
      pendingFocus.current.focus({preventScroll: true});
      pendingFocus.current = null;
    }
  }, [selection, overview, landscape]);
  useLayoutEffect(() => {
    if (sourceHidden) contentRef.current?.focus({preventScroll: true});
  }, [sourceHidden, selection?.id]);
  // A selection made with `focus` while the details already show.
  useLayoutEffect(() => {
    if (focusDetails.current && contentRef.current) {
      focusDetails.current = false;
      contentRef.current.focus({preventScroll: true});
    }
  }, [selection]);
  useLayoutEffect(
    () => () => {
      document.body.classList.remove('point-details-open', 'overview-view');
    },
    [],
  );
  useEffect(() => {
    const click = (event) => {
      const current = selectedRef.current;
      if (
        current &&
        !current.wrapper.current?.contains(event.target) &&
        !panelRef.current?.contains(event.target)
      )
        close();
    };
    const keydown = (event) => {
      if (event.key === 'Escape') close(true);
    };
    // Click dismissal happens after the activated target handles its click.
    document.addEventListener('click', click);
    document.addEventListener('keydown', keydown);
    return () => {
      document.removeEventListener('click', click);
      document.removeEventListener('keydown', keydown);
    };
  }, [close]);
  const browse = (event, plot) => {
    if (
      ![
        'ArrowLeft',
        'ArrowRight',
        'ArrowUp',
        'ArrowDown',
        'Home',
        'End',
        'Enter',
        ' ',
      ].includes(event.key)
    )
      return;
    event.preventDefault();
    const current =
      selectedRef.current?.id === plot.id ? selectedRef.current.index : -1;
    const index =
      event.key === 'End'
        ? plot.points.length - 1
        : event.key === 'Home' || current < 0
          ? 0
          : ['ArrowLeft', 'ArrowUp'].includes(event.key)
            ? wrapIndex(current - 1, plot.points.length)
            : ['ArrowRight', 'ArrowDown'].includes(event.key)
              ? wrapIndex(current + 1, plot.points.length)
              : current;
    select(plot, index);
  };
  const value = {
    selection,
    hover,
    select,
    close,
    showHover,
    browse,
    contentRef,
    removePlot,
    benchmarks,
    groups,
    request,
    onJump,
  };
  const description = selection?.points[selection.index]?.description;
  const href = selection?.linked && description && pointHref?.(description);
  // A plot with a `detailsTarget` (an expanded chart) shows its pinned
  // details inside that element, within the chart's dialog.
  const detailsTarget = selection?.detailsTarget?.current;
  const panel = selection && (
    <Paper
      ref={panelRef}
      className="point-detail point-detail-pinned"
      role="group"
      aria-label="Point details"
      withBorder
      radius="md"
      shadow="md"
    >
      <div
        id="pinned-point-description"
        className="point-description"
        ref={attachContent}
        tabIndex={0}
        aria-live="polite"
        aria-atomic="true"
        onKeyDown={(event) => {
          if (event.key === 'Tab' && event.shiftKey && !sourceHidden) {
            event.preventDefault();
            selection.canvas.current?.focus({preventScroll: true});
          }
          if (
            ['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)
          )
            browse(event, selection);
        }}
      >
        <PointDescription
          description={description}
          benchmarks={benchmarks}
          groups={groups}
          loadLaunches={loadLaunches}
        />
        {href && (
          <a
            className="point-jump"
            href={href}
            onClick={(event) => {
              // A modified click opens the link elsewhere: this tab stays.
              if (!href.startsWith('#') || event.defaultPrevented || event.button !== 0 || event.metaKey ||
                  event.ctrlKey || event.shiftKey || event.altKey)
                return;
              event.preventDefault();
              // Back then returns to this summary chart, in its view.
              if (selection.anchor)
                window.history.replaceState(window.history.state, '', '#' + selection.anchor);
              // Leaving the summary: its expanded chart and pin close.
              for (const listener of jumpListeners.current) listener();
              close();
              window.location.hash = href;
            }}
          >
            Show in chart
          </a>
        )}
      </div>
      <div className="point-controls">
        {[
          [-10, '<<', 'Previous 10 points'],
          [-1, '<', 'Previous point'],
        ].map(([delta, glyph, label]) => (
          <ActionIcon
            key={delta}
            size={24}
            variant="subtle"
            color="gray"
            title={label}
            aria-label={label}
            onClick={() => step(delta)}
          >
            {glyph}
          </ActionIcon>
        ))}
        <span>
          {selection.index + 1} / {selection.points.length}
        </span>
        {[
          [1, '>', 'Next point'],
          [10, '>>', 'Next 10 points'],
        ].map(([delta, glyph, label]) => (
          <ActionIcon
            key={delta}
            size={24}
            variant="subtle"
            color="gray"
            title={label}
            aria-label={label}
            onClick={() => step(delta)}
          >
            {glyph}
          </ActionIcon>
        ))}
        <ActionIcon
          size={24}
          variant="subtle"
          color="gray"
          title="Close point details"
          aria-label="Close point details"
          onClick={() => close(true)}
        >
          ×
        </ActionIcon>
      </div>
    </Paper>
  );
  return (
    <PointContext.Provider value={value}>
      {children}
      {panel &&
        (detailsTarget ? createPortal(panel, detailsTarget) : <Portal>{panel}</Portal>)}
    </PointContext.Provider>
  );
}
