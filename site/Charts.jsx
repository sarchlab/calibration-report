import {Level} from './Level.jsx';
import {ActionIcon, Button, Modal, NativeSelect, Paper, SegmentedControl, VisuallyHidden} from '@mantine/core';
import {useElementSize} from '@mantine/hooks';
import {useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState} from 'react';
import {cdfAxis, drawChart, promotedRanges, scatterErrorBands, scatterBandOpacity, trimmable, zoomAxes} from './drawing.js';
import {panView, pinchView, wheelFactor, zoomView} from './zoom.js';
import {visibleCDF, visibleRank, visibleRanked, visibleScatter} from './resample.js';
import {
  correlationStats,
  decodeSamples,
  displayName,
  displayUnit,
  divideRowsByX,
  errorPercentiles,
  errorStatNames,
  errorStats,
  isMarked,
  mergeErrorTotals,
  parameterLabel,
  pearsonCorrelations,
  rankPairs,
  ratioUnit,
  pointDescription,
  preferErrorLog,
  preferLogScale,
  promotedAxis,
  promotedRows,
  rankingStats,
  relabelPairs,
  rowMarks,
  summaryCharts,
  weightedCharts,
  weightedFromPairs,
  summaryLimits,
  summedRows,
  totalStats,
  unitErrorTotals,
  usesDisplayDefaults,
  visibleStates,
  valueBounds,
} from './model.js';
import {PointDescription, usePoints} from './PointDetails.jsx';
import {PageControls, pageWindow} from './Pagination.jsx';
import {benchmarkAnchor, chartAnchor, SectionLink, summaryAnchor} from './ReportLinks.jsx';
import {WeightedChart} from './WeightedChart.jsx';

const seriesPageSizes = [6, 12, 24, 48];

export function Stats({entries, count}) {
  if (!entries.length) return null;
  return (
    <dl
      className="stats"
      title={'Based on ' + count.toLocaleString() + ' paired measurements'}
    >
      {entries.map(([name, value]) => (
        <div key={name}>
          <dt>{name}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}
export function PlotDetails({children, entries, count}) {
  return (
    <footer className="plot-details">
      <div className="description">{children}</div>
      <Stats entries={entries} count={count} />
    </footer>
  );
}
function Legend({curves}) {
  return (
    <div className="legend">
      {curves.map((curve, i) => (
        <span key={curve.id ?? i}>
          <i className="key" style={{backgroundColor: curve.color}} />
          {curve.name}
        </span>
      ))}
    </div>
  );
}
// Drawing units per CSS pixel of a canvas drawn at `size` (drawing units;
// the default layout draws at 2 canvas pixels per unit).
function drawingScale(canvas, size) {
  const rect = canvas.getBoundingClientRect();
  return {
    rect,
    x: (size?.width ?? canvas.width / 2) / rect.width,
    y: (size?.height ?? canvas.height / 2) / rect.height,
  };
}
// The index of the point nearest the event within the pointer's radius, or -1.
export function nearestPoint(event, canvas, points, pointerType, size) {
  const {rect, x, y} = drawingScale(canvas, size);
  const radius = pointerType === 'touch' || pointerType === 'pen' ? 28 : 14;
  let best = -1,
    distance = radius * radius;
  points.forEach((point, index) => {
    const dx = event.clientX - rect.left - point.x / x;
    const dy = event.clientY - rect.top - point.y / y;
    const d = dx * dx + dy * dy;
    if (d < distance) {
      best = index;
      distance = d;
    }
  });
  return best;
}
// A summary chart whose sample is empty (the byte budget left none) is
// replaced by a note.
function SummaryChart(props) {
  if (!props.spec.pairs.length)
    return <p className="summary-note empty-sample">No sample available</p>;
  return <ChartFrame {...props} summary />;
}
function ExpandIcon() {
  return (
    <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
      <path
        d="M2 6V2h4M10 2h4v4M14 10v4h-4M6 14H2v-4"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
      />
    </svg>
  );
}
// The button that expands the chart `title` (ChartFrame, WeightedChart).
export function ExpandButton({title, onClick}) {
  return (
    <ActionIcon
      size={22}
      variant="default"
      aria-label={'Expand ' + title}
      title="Expand chart"
      onClick={onClick}
    >
      <ExpandIcon />
    </ActionIcon>
  );
}
// The full-screen overlay of an expanded chart `title`. Its content handles
// Escape (so that pinned point details close first); the page scroll lock
// is CSS, so the pinned point panel (z-index 10, outside the modal) still
// scrolls.
export function ChartModal({opened, onClose, title, children}) {
  return (
    <Modal
      opened={opened}
      onClose={onClose}
      title={title}
      fullScreen
      zIndex={9}
      lockScroll={false}
      closeOnEscape={false}
      transitionProps={{transition: 'fade'}}
      className="chart-overlay"
      classNames={{content: 'chart-overlay-content', body: 'chart-overlay-body'}}
      closeButtonProps={{'aria-label': 'Close expanded chart'}}
    >
      {children}
    </Modal>
  );
}
// Calls `onClose` on Escape, unless point details are pinned (PointProvider
// dismisses those first).
export function useEscapeClose(onClose) {
  const {selection} = usePoints();
  const pinned = useRef(selection);
  pinned.current = selection;
  useEffect(() => {
    const keydown = (event) => {
      if (event.key === 'Escape' && !event.isComposing && !pinned.current) onClose();
    };
    window.addEventListener('keydown', keydown, true);
    return () => window.removeEventListener('keydown', keydown, true);
  }, [onClose]);
}
// A chart with its `controls`, plus an expand button that opens the same
// spec in a full-screen overlay, where it can be zoomed and panned. The
// overlay repeats the controls and shows `legend` below the chart. A hosted
// summary chart passes `fullData` ({load, specFor}): see ChartOverlay.
function ChartFrame({
  spec,
  theme,
  title,
  anchor,
  controls = null,
  legend = null,
  summary = false,
  fullData = null,
  // The id of the element holding a chart without its own link (`anchor`).
  holder = null,
}) {
  const [expanded, setExpanded] = useState(false);
  const collapse = useCallback(() => setExpanded(false), []);
  // Following "Show in chart" from the overlay leaves it.
  const {onJump} = usePoints();
  useEffect(() => (expanded && onJump ? onJump(collapse) : undefined), [expanded, onJump, collapse]);
  return (
    <>
      <div className="scale-controls" role="group" aria-label="Chart controls">
        {controls}
        {anchor && <SectionLink id={anchor} title={title} />}
        <ExpandButton title={title} onClick={() => setExpanded(true)} />
      </div>
      <PlotCanvas spec={spec} theme={theme} summary={summary} linked={summary}
        anchor={anchor ?? holder} />
      <ChartModal opened={expanded} onClose={collapse} title={title}>
        <ChartOverlay
          spec={spec}
          theme={theme}
          controls={controls}
          legend={legend}
          fullData={fullData}
          onClose={collapse}
          linked={summary}
          anchor={summary ? anchor ?? holder : null}
        />
      </ChartModal>
    </>
  );
}
// Two taps this close in time (ms) make a double tap.
const DOUBLE_TAP_MS = 350;
// Overlay drawing units are this many CSS pixels, so its text reads at a
// comfortable size on a window-sized chart.
const OVERLAY_TEXT_SCALE = 1.25;
// Room under the overlay canvas for its hint line.
const OVERLAY_HINT_HEIGHT = 24;
// The same drawn row: the same object, or a summary comparison of the same
// plot (its exact id, where decoded parameters may round), point, values and
// rank (the sample and the full data decode their own objects) and launch,
// so a pin survives full data that draws the same points, but not an
// equal-valued sibling launch.
export function sameRow(a, b) {
  if (a === b) return true;
  if (!a?.point || !b?.point || a.id !== b.id || a.plot !== b.plot) return false;
  return (
    a.actual === b.actual &&
    a.prediction === b.prediction &&
    a.rank === b.rank &&
    a.point.group === b.point.group &&
    a.point.benchmark === b.point.benchmark &&
    a.point.x === b.point.x &&
    a.point.launch?.index === b.point.launch?.index &&
    JSON.stringify(a.point.non_scaling_params) === JSON.stringify(b.point.non_scaling_params)
  );
}
// `rangeChoice` is the stored Full | Trimmed choice (undefined until the user
// picks one), not `clip`: live data that first becomes trimmable turns `clip`
// on without discarding the zoom.
const scaleKey = (spec) => JSON.stringify([spec.scales, !!spec.ranges, spec.log, spec.factor, spec.rangeChoice, spec.yLabel]);
const fullStatus = {
  loading: 'Loading full data…',
  failed: 'Full data unavailable; showing the sample',
  tooLarge: 'Full data too large; showing the sample',
};
// Reloads of pairs older than the summary while zoomed, and their delays.
const STALE_PAIRS_RETRIES = [2000, 4000, 8000];
// A summary chart drawn from a sample can pass `fullData`: `load()` resolves
// to every comparison of the scope (fullCharts in site/resample.js),
// `revision` is the revision of the summary drawn, and `specFor(full, view)`
// gives the spec that draws a view from the full data. Whenever the chart is
// zoomed and the current `load` has not run, it runs: on the first zoom or
// pan, and again when a live summary update brings a new `load` while
// zoomed. Superseded results are ignored. The full data is drawn only when
// its revision equals `revision`; otherwise, meanwhile, after a failure, and
// at the reset view, the overlay draws `spec` (the sample).
// `linked` and `anchor`: those of the summary chart it expands, if any.
function ChartOverlay({spec, theme, controls, legend, fullData, onClose, linked, anchor}) {
  const {close} = usePoints();
  // A zoom belongs to the axis scales it was made on: changing a scale
  // discards it. Changing the view dismisses point details, as scales do.
  const scales = scaleKey(spec);
  const [view, setView] = useState(null);
  const [zoomedScales, setZoomedScales] = useState(scales);
  if (zoomedScales !== scales) {
    setZoomedScales(scales);
    setView(null);
  }
  // The full data of the current `fullData.load` only.
  const [full, setFull] = useState({load: null, status: null, data: null});
  const fullState = fullData && full.load === fullData.load ? full : null;
  const started = useRef(null);
  const zoomed = view !== null;
  // Runs `load` (attempt `retry`, 0 first) unless superseded meanwhile.
  const run = useCallback((load, retry) => {
    const token = {};
    started.current = token;
    setFull((current) => ({load, status: 'loading', data: current.load === load ? current.data : null, retry}));
    load().then(
      // A zoomed canvas whose drawn pairs change drops its own details
      // (PlotCanvas); nothing else is closed.
      (data) => {
        if (started.current === token) setFull({load, status: 'loaded', data, retry});
      },
      (error) => {
        if (started.current === token)
          setFull({load, status: error?.status === 413 ? 'tooLarge' : 'failed', data: null, retry});
      },
    );
  }, []);
  useEffect(() => {
    if (zoomed && fullData && !fullState) run(fullData.load, 0);
  }, [zoomed, fullData, fullState, run]);
  // Pairs older than the summary (the server's record trails it) are
  // reloaded a few times while the overlay stays zoomed on this summary.
  const stale =
    zoomed &&
    fullState?.status === 'loaded' &&
    fullState.data.revision < fullData.revision &&
    fullState.retry < STALE_PAIRS_RETRIES.length;
  useEffect(() => {
    if (!stale) return;
    const {load, retry} = fullState;
    const timer = setTimeout(() => run(load, retry + 1), STALE_PAIRS_RETRIES[retry]);
    return () => clearTimeout(timer);
  }, [stale, fullState, run]);
  // Leaving the overlay or the summary supersedes any request.
  useEffect(
    () => () => {
      started.current = null;
    },
    [],
  );
  const changeView = useCallback(
    (next) => {
      close();
      setView(next);
    },
    [close],
  );
  // Pairs of another revision than the summary may name comparisons,
  // benchmarks or groups that the summary and manifest do not.
  const usable =
    fullState?.data && fullState.data.revision === fullData.revision ? fullState.data : null;
  const drawn = useMemo(
    () => (view && usable ? fullData.specFor(usable, view) : spec),
    [view, usable, fullData, spec],
  );
  const detailsTarget = useRef(null);
  // Escape dismisses pinned point details first, then the overlay.
  useEscapeClose(onClose);
  const {ref, width, height} = useElementSize();
  const size = useMemo(
    () =>
      width > 0 && height > OVERLAY_HINT_HEIGHT
        ? {
            width: width / OVERLAY_TEXT_SCALE,
            height: (height - OVERLAY_HINT_HEIGHT) / OVERLAY_TEXT_SCALE,
          }
        : null,
    [width, height],
  );
  const pixelRatio = OVERLAY_TEXT_SCALE * Math.max(2, globalThis.devicePixelRatio || 1);
  return (
    <>
      <div className="scale-controls chart-overlay-controls" role="group" aria-label="Chart controls">
        <p className="zoom-hint">Scroll or pinch to zoom · Drag to pan · Double-click or double-tap to reset</p>
        {fullStatus[fullState?.status] && (
          <span role="status" className="zoom-status">
            {fullStatus[fullState.status]}
          </span>
        )}
        {controls}
        <Button
          size="compact-xs"
          variant="default"
          disabled={!view}
          onClick={() => changeView(null)}
        >
          Reset zoom
        </Button>
      </div>
      <div className="chart-overlay-plot" ref={ref}>
        <PlotCanvas
          spec={drawn}
          theme={theme}
          view={view}
          onViewChange={changeView}
          size={size}
          pixelRatio={pixelRatio}
          detailsTarget={detailsTarget}
          linked={linked}
          anchor={anchor}
        />
      </div>
      {legend}
      <div ref={detailsTarget} />
    </>
  );
}
// With `onViewChange`, the wheel or a two-finger pinch zooms the chart's view
// around the pointer or pinch, a one-pointer drag pans it, and a double click
// or double tap resets it (calls it with null),
// changing only the axes zoomAxes allows for the chart's kind. `size` and
// `pixelRatio` replace the default layout (see drawChart). With
// `detailsTarget` (a ref), pinned point details render inside that element.
export function PlotCanvas({
  spec,
  theme,
  summary = false,
  // Whether its points link to their benchmark charts ("Show in chart").
  linked = false,
  view = null,
  onViewChange,
  size = null,
  pixelRatio = 2,
  detailsTarget,
  anchor = null,
}) {
  const interaction = usePoints();
  const {
    benchmarks,
    groups,
    selection,
    hover,
    select,
    close,
    showHover,
    browse,
    contentRef,
    removePlot,
    request,
  } = interaction;
  const canvas = useRef(null),
    wrapper = useRef(null),
    pointer = useRef();
  const id = useId();
  useLayoutEffect(() => () => removePlot(id), [id, removePlot]);
  // Refreshed rows replace what a hover or pinned selection pointed at.
  // Rebuilt arrays of the same row objects (new metadata) are not a refresh.
  // A summary chart compares its drawn pairs (`shown`, from full data when
  // zoomed).
  const sourceRows = spec.rows ?? spec.shown ?? spec.pairs;
  const shownRows = useRef(sourceRows);
  useLayoutEffect(() => {
    const previous = shownRows.current;
    shownRows.current = sourceRows;
    if (
      previous === sourceRows ||
      (previous?.length === sourceRows?.length &&
        previous.every((row, i) => sameRow(row, sourceRows[i])))
    )
      return;
    removePlot(id);
  }, [sourceRows, id, removePlot]);
  const [drawing, setDrawing] = useState(null);
  const [statusDetail, setStatusDetail] = useState('');
  useLayoutEffect(() => {
    setDrawing(drawChart(canvas.current, spec, theme, benchmarks, {view, size, pixelRatio}));
  }, [spec, theme, benchmarks, view, size, pixelRatio]);
  useLayoutEffect(() => setStatusDetail(''), [spec, theme, benchmarks]);
  const points = drawing?.hitPoints ?? [];
  const drawnSize = drawing && {width: drawing.width, height: drawing.height};
  // Zoom gestures read the latest drawing; a drag pans from where it began.
  const zoomable = Boolean(onViewChange);
  const allowed = zoomAxes[spec.kind];
  const latest = useRef();
  latest.current = {drawing, view, onViewChange};
  // Pointers down on a zoomable chart, and the drawing, view and pointer
  // positions where the current drag or pinch began.
  const gesture = useRef({pointers: new Map(), start: null});
  const dragged = useRef(false);
  const lastTap = useRef(null);
  // A click or tap on a zoomed chart waits out the double-click window
  // before selecting, so the details panel cannot cover the chart before a
  // second click or tap. A view or data change, or unmount, drops it along
  // with the double-tap history.
  const pendingTap = useRef(null);
  const cancelTap = () => {
    clearTimeout(pendingTap.current);
    pendingTap.current = null;
  };
  useEffect(
    () => () => {
      cancelTap();
      lastTap.current = null;
    },
    [view, spec],
  );
  const beginGesture = () => {
    const {pointers} = gesture.current;
    const {drawing, view} = latest.current;
    gesture.current.start =
      pointers.size && drawing?.axes ? {drawing, view, pointers: new Map(pointers)} : null;
  };
  // A pointer's position in the drawing units of `drawing`.
  const drawingPoint = ({clientX, clientY}, drawing) => {
    const {rect, x, y} = drawingScale(canvas.current, drawing);
    return {x: (clientX - rect.left) * x, y: (clientY - rect.top) * y};
  };
  const moveGesture = (event) => {
    const {pointers, start} = gesture.current;
    pointers.set(event.pointerId, {clientX: event.clientX, clientY: event.clientY});
    if (!start) return;
    const ids = [...start.pointers.keys()];
    let next;
    if (ids.length >= 2 && pointers.has(ids[0]) && pointers.has(ids[1])) {
      const at = (positions) => ids.slice(0, 2).map((id) => drawingPoint(positions.get(id), start.drawing));
      dragged.current = true;
      next = pinchView(start.view, start.drawing.axes, allowed, at(start.pointers), at(pointers));
    } else {
      const from = start.pointers.get(event.pointerId);
      if (!from) return;
      const dx = event.clientX - from.clientX,
        dy = event.clientY - from.clientY;
      // A touch may wobble a little and still be a tap.
      const slop = event.pointerType === 'mouse' ? 3 : 8;
      if (!dragged.current && Math.hypot(dx, dy) < slop) return;
      dragged.current = true;
      const {x, y} = drawingScale(canvas.current, start.drawing);
      next = panView(start.view, start.drawing.axes, allowed, {x: dx * x, y: dy * y});
    }
    // A gesture along locked axes only changes nothing.
    if (next !== latest.current.view) onViewChange(next);
  };
  const endPointer = (event) => {
    const {pointers} = gesture.current;
    if (!pointers.delete(event.pointerId)) return;
    // A finger left after a pinch pans on from the current view.
    beginGesture();
  };
  useEffect(() => {
    if (!zoomable) return;
    const node = canvas.current;
    // A non-passive listener, so the page does not scroll as the chart zooms.
    const wheel = (event) => {
      const {drawing, view, onViewChange} = latest.current;
      if (!drawing?.axes) return;
      event.preventDefault();
      const {rect, x, y} = drawingScale(node, drawing);
      const point = {
        x: (event.clientX - rect.left) * x,
        y: (event.clientY - rect.top) * y,
      };
      const next = zoomView(view, drawing.axes, allowed, point, wheelFactor(event));
      if (next !== view) onViewChange(next);
    };
    node.addEventListener('wheel', wheel, {passive: false});
    return () => node.removeEventListener('wheel', wheel);
  }, [zoomable, allowed]);
  const plot = {id, canvas, wrapper, points, summary, linked, detailsTarget, anchor};
  // A requested point of this chart (PointProvider `request`): scroll to the
  // chart, select the point and focus its details, or, for a launch sum
  // without that point (`request.matchesSum`), the sum's details as its
  // status marker opens them; else report it missing.
  const latestPlot = useRef(plot);
  latestPlot.current = plot;
  useEffect(() => {
    if (!request || !anchor || request.anchor !== anchor || !drawing) return;
    const current = latestPlot.current;
    const index = current.points.findIndex(({description}) =>
      request.matches(description.point, description.selectedSeries),
    );
    document.getElementById(anchor)?.scrollIntoView?.({block: 'start'});
    if (index >= 0) select(current, index, true);
    const sum = index < 0 && request.matchesSum && spec.rows?.find(request.matchesSum);
    if (sum)
      select(
        {...current, points: [...current.points,
          {description: pointDescription(sum, [], {}, request.series)}]},
        current.points.length,
        true,
      );
    request.done(index >= 0 || Boolean(sum));
  }, [request, anchor, drawing, select, spec.rows]);
  const pinned = selection?.id === id;
  const active = pinned
    ? selection
    : !selection && hover?.id === id
      ? hover
      : null;
  const point = active && points[active.index];
  // One marker per X with unavailable results; a launch sum lists each
  // status of its launches once, with the number of launches that have it.
  // A zoomed view drops the markers it leaves out.
  const markers = drawing?.xPosition
    ? Array.from(
        Map.groupBy(sourceRows, (row) => row.x),
        ([x, rows]) => {
          const marked = rows.flatMap((row) =>
            spec.series.flatMap((curve) =>
              rowMarks(row, curve.id).map((mark) => ({curve, row, ...mark})),
            ),
          );
          const xFraction = drawing.xPosition(x);
          if (!marked.length || xFraction === null) return null;
          const main =
            marked.find(({status}) => status.state !== 'running') ?? marked[0];
          const {state, symbol} = main.status;
          const lines = new Map();
          for (const {curve, row, status, launches} of marked) {
            const line =
              curve.name +
              ' · ' +
              visibleStates.get(status.state).label +
              (status.reason ? ' · ' + status.reason : '');
            const entry = lines.get(line) ?? {launches: 0, of: 0};
            entry.launches += launches;
            entry.of += row.launches?.count ?? 0;
            lines.set(line, entry);
          }
          const message = [
            spec.xLabel + ' = ' + (spec.categories ? spec.categories[x] : x),
            ...Array.from(lines, ([line, {launches, of}]) =>
              of ? line + ' · ' + launches + ' of ' + of + ' launches' : line,
            ),
          ].join('\n');
          // A launch sum that draws no point opens its details from the marker.
          const unpointed = marked.find(({row}) => row.launches &&
            !spec.series.some((curve) => Number.isFinite(row.values[curve.id])));
          return {
            xFraction,
            state,
            symbol: symbol ?? visibleStates.get(state).symbol,
            message,
            detail: unpointed && pointDescription(unpointed.row, [], {}, unpointed.curve.id),
          };
        },
      ).filter(Boolean)
    : [];
  return (
    <div
      className="interactive-plot"
      ref={wrapper}
      onPointerLeave={() => {
        if (!pinned) showHover(plot, -1);
      }}
      onBlur={(event) => {
        if (
          !pinned &&
          event.relatedTarget &&
          !event.currentTarget.contains(event.relatedTarget)
        )
          showHover(plot, -1);
      }}
    >
      <div className="point-surface">
        <canvas
          className="curve"
          ref={canvas}
          tabIndex={points.length ? 0 : undefined}
          aria-describedby={
            [
              points.length ? id + '-hint' : null,
              active
                ? pinned
                  ? 'pinned-point-description'
                  : id + '-preview'
                : null,
            ]
              .filter(Boolean)
              .join(' ') || undefined
          }
          data-zoomable={zoomable || undefined}
          // The overlay handles pinch, pan and double tap itself.
          style={zoomable ? {touchAction: 'none'} : undefined}
          onPointerMove={(event) => {
            if (gesture.current.pointers.has(event.pointerId)) {
              moveGesture(event);
              return;
            }
            if (event.pointerType !== 'mouse' || pinned || selection) return;
            const index = nearestPoint(
              event,
              canvas.current,
              points,
              event.pointerType,
              drawnSize,
            );
            canvas.current.style.cursor = index < 0 ? '' : 'pointer';
            showHover(plot, index);
          }}
          onPointerDown={(event) => {
            pointer.current = event.pointerType;
            if (!zoomable || (event.pointerType === 'mouse' && event.button !== 0)) return;
            const {pointers} = gesture.current;
            // A second pointer makes a pinch, never a tap.
            dragged.current = pointers.size > 0;
            pointers.set(event.pointerId, {clientX: event.clientX, clientY: event.clientY});
            beginGesture();
            // Capture fails for a pointer that is no longer active.
            try {
              canvas.current.setPointerCapture?.(event.pointerId);
            } catch {
              // The gesture still follows events on the canvas.
            }
          }}
          onPointerUp={endPointer}
          onPointerCancel={(event) => {
            pointer.current = undefined;
            endPointer(event);
          }}
          onDoubleClick={() => {
            cancelTap();
            if (zoomable && view) onViewChange(null);
          }}
          onClick={(event) => {
            // The click that ends a drag or pinch, or the second click of a
            // double click or tap on a zoomable chart, selects nothing; a
            // double tap resets a zoomed view as a double click does.
            if (dragged.current) {
              dragged.current = false;
              pointer.current = undefined;
              return;
            }
            const touchTap =
              zoomable && (event.nativeEvent.pointerType || pointer.current) === 'touch';
            if (touchTap) {
              const tap = {time: event.timeStamp, x: event.clientX, y: event.clientY};
              const last = lastTap.current;
              lastTap.current = tap;
              if (
                last &&
                tap.time - last.time < DOUBLE_TAP_MS &&
                Math.hypot(tap.x - last.x, tap.y - last.y) < 30
              ) {
                lastTap.current = null;
                pointer.current = undefined;
                cancelTap();
                if (view) onViewChange(null);
                return;
              }
            }
            if (zoomable && event.detail > 1) {
              cancelTap();
              pointer.current = undefined;
              return;
            }
            const index = nearestPoint(
              event,
              canvas.current,
              points,
              event.nativeEvent.pointerType || pointer.current,
              drawnSize,
            );
            pointer.current = undefined;
            const apply = () => {
              if (index < 0 || (pinned && selection.index === index)) close();
              else select(plot, index);
            };
            cancelTap();
            if (zoomable && view)
              pendingTap.current = setTimeout(() => {
                pendingTap.current = null;
                apply();
              }, DOUBLE_TAP_MS);
            else apply();
          }}
          onKeyDown={(event) => {
            if (!points.length) return;
            if (pinned && event.key === 'Tab' && !event.shiftKey) {
              event.preventDefault();
              contentRef.current?.focus({preventScroll: true});
            } else browse(event, plot);
          }}
        />
        {point && (
          <span
            className="point-highlight"
            aria-hidden="true"
            style={{
              left: (100 * point.x) / drawing.width + '%',
              top: (100 * point.y) / drawing.height + '%',
            }}
          />
        )}
        {markers.length > 0 && (
          <div
            className="plot-status-track"
            role="group"
            aria-label="Unavailable results"
            style={{top: 100 * drawing.statusPosition + '%'}}
          >
            {markers.map(({xFraction, state, symbol, message, detail}, i) => (
              <button
                type="button"
                className="plot-status-marker"
                data-state={state}
                data-emoji={
                  /\p{Emoji_Presentation}|\uFE0F/u.test(symbol) || undefined
                }
                key={i}
                style={{left: 100 * xFraction + '%'}}
                title={message}
                aria-label={message}
                onClick={() => {
                  setStatusDetail(message);
                  // Selected past the drawn points, so no point is highlighted.
                  if (detail)
                    select({...plot, points: [...points, {description: detail}]}, points.length);
                }}
              >
                {symbol}
              </button>
            ))}
          </div>
        )}
      </div>
      {statusDetail && (
        <p className="plot-status-detail" aria-live="polite">
          {statusDetail}
        </p>
      )}
      {point && !pinned && (
        <Paper
          className="point-detail"
          id={id + '-preview'}
          role="tooltip"
          withBorder
          radius="md"
          shadow="md"
        >
          <PointDescription
            description={point.description}
            benchmarks={benchmarks}
            groups={groups}
          />
          <p className="point-preview-hint">Click for full details</p>
        </Paper>
      )}
      {points.length > 0 && (
        <p className="point-hint" id={id + '-hint'}>
          Hover or tap a point · Arrow keys browse
          <VisuallyHidden>. Escape closes details.</VisuallyHidden>
        </p>
      )}
    </div>
  );
}
function CurvePlot({
  plotKey,
  rows,
  curves,
  series,
  xLabel,
  yLabel,
  categories,
  promoteBreaks,
  unit,
  title,
  anchor,
  theme,
  preferences,
  setPreference,
}) {
  const {close} = usePoints();
  const spec = useMemo(() => {
    const measures = curves
      .flatMap((curve) => rows.map((row) => row.values[curve.id]))
      .filter(Number.isFinite);
    const bounds = valueBounds(measures);
    const available = categories ? null : promotedRanges(rows, promoteBreaks);
    const ranges = preferences?.split === false ? null : available;
    const canLog = {x: !categories && !ranges && rows[0].x > 0, y: bounds !== null && bounds.min > 0};
    // A sparse live sweep can otherwise compress all early transitions
    // against the origin. Respect a viewer's explicit scale in either mode.
    const wideRatio = rows[0].rawRow && rows.at(-1).x >= 100 * rows[0].x;
    const scales = {
      x: canLog.x && (preferences?.x ?? (wideRatio || preferLogScale(rows.map((row) => row.x)))),
      y: canLog.y && (preferences?.y ?? preferLogScale(measures)),
    };
    return {
      kind: 'curve',
      rows,
      curves,
      series,
      xLabel,
      yLabel,
      categories,
      canSplit: !!available,
      ranges,
      unit,
      bounds,
      scales,
      canLog,
    };
  }, [rows, curves, series, xLabel, yLabel, categories, promoteBreaks, unit, preferences]);
  const controls = (
    <div className="scale-group" role="group" aria-label="Axis scales">
      {spec.canSplit && (
        <Button
          size="compact-xs"
          variant={spec.ranges ? 'filled' : 'default'}
          aria-pressed={!!spec.ranges}
          title={spec.ranges ? 'Show the continuous X axis' : 'Split X into linear ranges'}
          onClick={() => {
            close();
            setPreference(plotKey, {...preferences, split: !spec.ranges});
          }}
        >
          Split X
        </Button>
      )}
      {['x', 'y'].map((axis) => (
          <Button
            key={axis}
            size="compact-xs"
            variant={spec.scales[axis] ? 'filled' : 'default'}
            disabled={!spec.canLog[axis]}
            aria-pressed={spec.scales[axis]}
            title={
              axis === 'x' && spec.ranges && rows[0].x > 0
                ? 'Turn off Split X to use a log scale'
                : !spec.canLog[axis]
                  ? axis === 'x' && categories
                    ? 'Log scale requires a numeric X axis'
                    : 'Log scale requires positive ' + axis.toUpperCase() + ' values'
                  : undefined
            }
            onClick={() => {
              close();
              setPreference(plotKey, {
                ...preferences,
                [axis]: !spec.scales[axis],
              });
            }}
          >
            {axis.toUpperCase()} log
          </Button>
        ))}
    </div>
  );
  return (
    <div className="plot">
      <ChartFrame
        spec={spec}
        theme={theme}
        title={title}
        anchor={anchor}
        controls={controls}
        legend={<Legend curves={curves} />}
      />
    </div>
  );
}

const unitLabel = (name, unit) => displayName(name) + (unit ? ' (' + unit + ')' : '');

// The heading of a chart: its kernel, if its points are launches, and the
// parameters its plots share.
function chartLabel(chart, meta, order) {
  const label = parameterLabel(chart.params, meta.params, order);
  if (chart.kernel === null) return label;
  return Object.keys(chart.params).length ? chart.kernel + ' · ' + label : chart.kernel;
}

// The promotion selector of a benchmark: none, or one of its non-scaling
// parameters, which becomes the X axis of its charts.
function PromoteSelect({benchmark, scaling, params, promote, onPromote}) {
  return (
    <div className="benchmark-axis">
      <span>X axis</span>
      {params.length && onPromote ? (
        <NativeSelect
          className="promote-select"
          size="xs"
          aria-label={'X axis of ' + displayName(benchmark)}
          value={promote ?? ''}
          onChange={(event) => onPromote(event.currentTarget.value)}
          data={[
            {value: '', label: displayName(scaling)},
            ...params.map((key) => ({value: key, label: 'Slope by ' + displayName(key)})),
          ]}
        />
      ) : <strong>{displayName(scaling)}</strong>}
    </div>
  );
}

// `charts` (groupCharts) are every chart of the benchmark (in-memory snapshot), or
// with `paged` (API source) only the current page of `count` charts; `wide`
// is the server's benchmark-wide {count, stats} (absent until it loads).
// A chart's plots carry either their raw `points` and comparison `pairs`
// (in-memory snapshot) or their chart `rows` and error `totals` by unit (API
// source). `parameterOrder` is the declaration order of the parameters.
// `promote` is the promoted parameter or null, and `onPromote(choice)`
// records a choice of the selector ('' for none).
export function Benchmark({
  id,
  groupId,
  charts: sourceCharts,
  program = false,
  programOnly = false,
  onLevel,
  count = sourceCharts.length,
  meta,
  pairs,
  paged = false,
  wide,
  parameterOrder,
  promote = null,
  onPromote,
  theme,
  preferences,
  setPreference,
  pagination,
  setPagination,
}) {
  const window = pageWindow(count, pagination, 6);
  const {request, close} = usePoints();
  const benchmarkWide = useMemo(
    () =>
      paged
        ? (wide ?? {count: 0, stats: []})
        : {count: pairs.length, stats: errorStats(pairs)},
    [paged, wide, pairs],
  );
  const scaling = meta.scaling_param;
  const ratioKey = JSON.stringify(['divide-by-x', id]);
  const defaultDivide = meta.divide_by_x === true && usesDisplayDefaults(meta, program);
  const divide = !promote && (preferences.get(ratioKey) ?? defaultDivide);
  const promotable = (parameterOrder ?? Object.keys(meta.params)).filter((key) => key !== scaling);
  const charts = useMemo(() => {
    // Reserve the two role colors regardless of value declaration order.
    const otherColors = theme.palette.filter((c) => c !== theme.hardware && c !== theme.simulator);
    let nextOther = 0;
    const curves = Object.entries(meta.values)
      .map(([id, info]) => ({
        id,
        ...info,
        ...(theme.roles.get(info.role) ?? {
          color: curveColor(otherColors, nextOther++),
          layer: 1,
        }),
      }))
      .sort((a, b) => a.layer - b.layer);
    const units = Map.groupBy(curves, (curve) => curve.unit);
    const visible = paged
      ? sourceCharts
      : sourceCharts.slice(window.start, window.end);
    return visible.map((chart) => {
      // Sums and error totals of the visible charts only (in-memory snapshot).
      const sources = chart.plots.map((plot) => ({
        ...plot,
        rows: plot.rows ?? summedRows(plot.points, true),
        totals: plot.totals ?? unitErrorTotals(plot.pairs),
      }));
      const axis = promote ? promotedAxis(sources, promote) : null;
      return {
        parameters: chart.parameters,
        label: chartLabel(chart, meta, parameterOrder),
        categories: axis?.categories ?? null,
        plots: Array.from(units, ([unit, comparable]) => {
          const rawRows = promote
            ? promotedRows(sources, promote, comparable, axis)
            : sources[0].rows.filter((row) =>
                comparable.some(
                  (curve) => Number.isFinite(row.values[curve.id]) || isMarked(row, curve.id),
                ),
              );
          const rows = divide ? divideRowsByX(rawRows) : rawRows;
          // Statistics use the selected level before either display transform.
          const totals = mergeErrorTotals(
            sources.map(({totals}) => (Object.hasOwn(totals, unit) ? totals[unit] : [0, 0, 0])),
          );
          return {
            unit,
            comparable,
            active: comparable.filter((curve) =>
              rows.some((row) => Number.isFinite(row.values[curve.id])),
            ),
            rows,
            totals,
            key: JSON.stringify([groupId, id, chart.parameters, unit]),
          };
        }).filter((plot) => plot.rows.length),
      };
    });
  }, [sourceCharts, paged, window.start, window.end, meta, theme, id, groupId, parameterOrder, promote, divide]);
  // A requested point whose chart this loaded page lacks, or draws without
  // the requested unit (its plot gone): the request falls back.
  useEffect(() => {
    if (!paged || !request || request.group !== groupId || request.benchmark !== id) return;
    const chart = charts.find((chart) => chart.parameters === request.chartKey);
    if (!chart?.plots.some((plot) => plot.unit === request.unit)) request.missing();
  }, [paged, request, groupId, id, charts]);
  const anchor = benchmarkAnchor(groupId, id);
  const scalingUnit = meta.params[scaling].unit;
  const xLabel = promote
    ? unitLabel(promote, meta.params[promote].unit)
    : unitLabel(scaling, scalingUnit);
  // Ratios use the native value unit. Slopes retain the existing display unit.
  const yLabel = (plot) => {
    if (divide) return 'Y ÷ X · ' + ratioUnit(plot.unit, meta);
    if (!promote) return undefined;
    const value = displayUnit(plot.unit);
    const unit = scalingUnit ? (value || '1') + '/' + scalingUnit : value;
    const of = plot.active.length === 1 ? plot.active[0].name : 'values';
    return 'slope of ' + of + ' vs ' + displayName(scaling) + (unit ? ' (' + unit + ')' : '');
  };
  return (
    <Paper
      component="article"
      className="chart card report-anchor"
      id={anchor}
      withBorder
      radius="md"
      p="md"
    >
      <header className="benchmark-header">
        <div className="benchmark-heading">
          <h2 className="linked-heading">
            {displayName(id).replace(/\b(cfd|fft|shoc|gpu|cpu|aes|gemm|atax|srad|nw|lbm|lds|h2d|fp\d+)\b/g, (word) => word.toUpperCase())}
            <SectionLink id={anchor} title={displayName(id)} />
          </h2>
          {benchmarkWide.count > 0 && (
            <div className="benchmark-error" role="group" aria-label="Benchmark-wide error">
              <VisuallyHidden>Benchmark-wide error</VisuallyHidden>
              <Stats entries={benchmarkWide.stats.map(([name, value]) => [
                name === 'Average error' ? 'Mean error' : name, value,
              ])} count={benchmarkWide.count} />
            </div>
          )}
        </div>
        <div className="benchmark-toolbar">
          {onLevel && (
            <Level compact programOnly={programOnly} label={id + ' curve level'}
              program={program} onChange={(value) => { close(); onLevel(value); }} />
          )}
          <PromoteSelect
            benchmark={id}
            scaling={scaling}
            params={promotable}
            promote={promote}
            onPromote={onPromote && ((choice) => {
              close();
              onPromote(choice);
            })}
          />
          <Button
            size="compact-xs"
            variant={divide ? 'filled' : 'default'}
            aria-pressed={divide}
            aria-label={'Y ÷ X for ' + displayName(id)}
            disabled={!!promote}
            title={promote ? 'Select the scaling parameter to use Y ÷ X'
              : 'Divide each value by ' + displayName(scaling) + ' before plotting'}
            onClick={() => {
              close();
              setPreference(ratioKey, !divide);
            }}
          >
            Y ÷ X
          </Button>
          {count <= seriesPageSizes[0] ? (
            <span className="series-count">{count} series</span>
          ) : (
            <PageControls
              label={'Series for ' + displayName(id)}
              noun="series"
              count={count}
              window={window}
              sizes={seriesPageSizes}
              onChange={setPagination}
            />
          )}
        </div>
      </header>
      {divide && charts.some((chart) => chart.plots.some((plot) =>
        plot.rows.some((row) => row.x === 0))) && (
        <p className="ratio-note">Y ÷ X is undefined at X = 0. Turn it off to see the original values.</p>
      )}
      <div className="series-grid">
        {charts.map((chart) => (
          <Paper
            component="section"
            withBorder
            className="series"
            key={chart.parameters}
          >
            <h3>{chart.label}</h3>
            {chart.plots.map((plot) => {
              const anchor = chartAnchor(groupId, id, chart.parameters, plot.unit, program);
              const title = displayName(id) + ' · ' + chart.label +
                (chart.plots.length > 1 ? ' · ' + displayUnit(plot.unit) : '');
              return (
                <div className="series-plot report-anchor" id={anchor} key={plot.unit}>
                  <CurvePlot
                    plotKey={plot.key}
                    rows={plot.rows}
                    curves={plot.active}
                    series={plot.comparable}
                    xLabel={xLabel}
                    yLabel={yLabel(plot)}
                    categories={chart.categories}
                    promoteBreaks={promote && promote === meta.promote ? meta.promote_breaks : undefined}
                    unit={plot.unit}
                    title={title}
                    anchor={anchor}
                    theme={theme}
                    preferences={preferences.get(plot.key)}
                    setPreference={setPreference}
                  />
                  <PlotDetails entries={totalStats(plot.totals)} count={plot.totals[0]}>
                    <Legend curves={plot.active} />
                  </PlotDetails>
                </div>
              );
            })}
          </Paper>
        ))}
      </div>
    </Paper>
  );
}

function Scatter({
  scope,
  pairs,
  unit,
  colors,
  theme,
  preferences,
  setPreference,
  exact,
  legend,
  loadPairs,
  revision,
}) {
  const {close} = usePoints();
  const key = JSON.stringify(['scatter', scope, unit]);
  const computedLog = useMemo(
    () =>
      exact?.log ??
      preferLogScale(pairs.flatMap((pair) => [pair.actual, pair.prediction])),
    [pairs, exact],
  );
  const log = preferences.get(key) ?? computedLog;
  const spec = useMemo(
    () => ({kind: 'scatter', pairs, unit, colors, log}),
    [pairs, unit, colors, log],
  );
  const fullData = useFullData(loadPairs, revision, spec, scatterShown);
  // Linear correlation, over every comparison of the unit; the ranking
  // statistics show under the rank card.
  const stats = useMemo(
    () => correlationStats(exact ? exact.pearson : pearsonCorrelations(pairs)),
    [pairs, exact],
  );
  const count = exact?.count ?? pairs.length;
  const anchor = summaryAnchor(scope, 'scatter', unit);
  const bandLegend = (
    <Legend
      curves={scatterErrorBands.map((error, i) => ({
        id: error,
        name: `≤${error}% error`,
        color: `color-mix(in srgb, ${theme.reference} ${100 * (1 - (1 - scatterBandOpacity) ** (i + 1))}%, transparent)`,
      })).reverse()}
    />
  );
  return (
    <div className="plot report-anchor" id={anchor}>
      <SummaryChart
        spec={spec}
        theme={theme}
        anchor={anchor}
        title={'Measured vs. simulated' + (unit ? ' · ' + displayUnit(unit) : '')}
        legend={<>{legend}{bandLegend}</>}
        fullData={fullData}
        controls={
          <Button
            size="compact-xs"
            variant={log ? 'filled' : 'default'}
            aria-pressed={log}
            onClick={() => {
              close();
              setPreference(key, !log);
            }}
          >
            X/Y log
          </Button>
        }
      />
      <SampleNote shown={pairs.length} count={count} />
      <PlotDetails entries={stats} count={count}>
        {bandLegend}
        <p>Dashed line indicates equal values.</p>
        <p>Pearson r (log) correlates log10 values.</p>
      </PlotDetails>
    </div>
  );
}
// One unit of the rank card: each comparison at the ranks of its
// measured and simulated values among all comparisons of the unit (`pairs`
// carry them: rankPairs, or the summary's ranks of its sample).
function RankScatter({scope, pairs, unit, colors, theme, exact, legend, loadPairs, revision}) {
  const count = exact?.count ?? pairs.length;
  const spec = useMemo(() => ({kind: 'rank', pairs, unit, colors, count}), [pairs, unit, colors, count]);
  const fullData = useFullData(loadPairs, revision, spec, rankShown);
  // The ranking statistics of a summary's unit, without the average and
  // maximum error (those show under the S-curve).
  const stats = useMemo(
    () => (exact ? exact.stats.filter(([name]) => !errorStatNames.has(name)) : rankingStats(pairs)),
    [pairs, exact],
  );
  const anchor = summaryAnchor(scope, 'rank', unit);
  return (
    <div className="plot report-anchor" id={anchor}>
      <SummaryChart
        spec={spec}
        theme={theme}
        anchor={anchor}
        title={'Rank: measured vs. simulated' + (unit ? ' · ' + displayUnit(unit) : '')}
        legend={legend}
        fullData={fullData}
      />
      <SampleNote shown={pairs.length} count={count} />
      <PlotDetails entries={stats} count={count}>
        <p>Rank 1 is the smallest value. The dashed line indicates equal ranks. Ties share their average rank.</p>
        <p>Pairwise accuracy uses pairs with distinct measured values.</p>
      </PlotDetails>
    </div>
  );
}
// Additional devices use shades of the same palette in plots and legends.
function curveColor(palette, index) {
  const base = palette[index % palette.length];
  if (index < palette.length) return base;
  const other = palette[(index + 1) % palette.length];
  const percent = 25 + (Math.floor(index / palette.length) * 31) % 50;
  return `color-mix(in srgb, ${base} ${percent}%, ${other})`;
}

function Speedup({chart, theme, devices, select, loadPairs, revision, updating}) {
  const anchor = summaryAnchor(null, 'speedup');
  const {close} = usePoints();
  const colors = useMemo(() => new Map(
    devices.filter((key) => key !== chart.baseline).map((key, i) => [key, {
      name: key, color: curveColor(theme.palette, i),
    }]),
  ), [devices, chart.baseline, theme]);
  const spec = useMemo(() => ({
    kind: 'scatter', speedup: true, baseline: chart.baseline, colors, unit: '×', log: true,
    pairs: decodeSamples(chart).pairs,
  }), [chart, colors]);
  const full = useFullData(loadPairs, revision, spec, scatterShown);
  const legend = <Legend curves={[...colors.values()]} />;
  const controls = (
    <label className="baseline">{updating ? 'Updating…' : 'Baseline'}
      <NativeSelect aria-label="Baseline" size="xs" value={chart.baseline} data={devices}
        onChange={(event) => {close(); select(event.currentTarget.value);}} />
    </label>
  );
  return (
    <Paper component="figure" className="card report-anchor" id={anchor} withBorder radius="md" p="md">
      <figcaption>Cross-device speedup</figcaption>
      {chart.count ? (
        <>
          <SummaryChart spec={spec} theme={theme} anchor={anchor} title="Cross-device speedup"
            legend={legend} controls={controls} fullData={full} />
          {legend}
          <SampleNote shown={spec.pairs.length} count={chart.count} />
          <PlotDetails entries={chart.stats} count={chart.count}>
            <p>{chart.count.toLocaleString()} matched comparisons · baseline / target on both axes.</p>
            <p>The dashed line marks equal speedups. A tie at 1× agrees only with another tie.</p>
          </PlotDetails>
        </>
      ) : (
        <>
          {controls}
          <p className="muted">No shared, complete measurements for this baseline.</p>
        </>
      )}
    </Paper>
  );
}

function SampleNote({shown, count}) {
  if (shown >= count) return null;
  return (
    <p className="summary-note sample-note">
      {shown.toLocaleString()} of {count.toLocaleString()} comparisons shown
    </p>
  );
}
// What a zoomed hosted summary chart draws from the full data: at most the
// server sample's per-chart limit (site/resample.js).
const rankedShown = (full, view) => visibleRanked(full, view, summaryLimits.scurve);
// Selected where the CDF draws them: sub-floor errors at the log floor.
const cdfShown = (full, view, spec) =>
  visibleCDF(full, view, summaryLimits.cdf, cdfAxis(spec.pairs, spec.log).left);
const scatterShown = (full, view, spec) =>
  visibleScatter(full, spec.unit, view, summaryLimits.scatter);
// The rank card draws the scatter's sample, so at most its limit.
const rankShown = (full, view, spec) => visibleRank(full, spec.unit, view, summaryLimits.scatter);
// The `fullData` of a hosted summary chart (ChartOverlay) for the summary
// at `revision`: `spec` with the comparisons `shown(full, view, spec)` drawn
// over it, ranks and cumulative shares counted among all comparisons of the
// full data (of the same revision, so as many as the summary counts). Null
// without `loadPairs` (the in-memory snapshot draws every pair already).
function useFullData(loadPairs, revision, spec, shown) {
  return useMemo(
    () =>
      loadPairs
        ? {
            load: loadPairs,
            revision,
            specFor: (full, view) => ({
              ...spec,
              ...((spec.kind === 'ranked' || spec.kind === 'cdf') && {total: full.count}),
              shown: shown(full, view, spec),
            }),
          }
        : null,
    [loadPairs, revision, spec, shown],
  );
}
// Summary of one scope, from the full pair list (in-memory snapshot) or from a
// server summary with exact statistics and sampled charts (API source). With
// a server summary, `loadPairs()` resolves to every comparison of the
// summary's scope and revision (fullCharts), which expanded charts draw
// zoomed views from.
export function Summary({
  program = false,
  pairs: sourcePairs,
  summary,
  speedup,
  benchmarkHref,
  loadPairs,
  scope,
  groups,
  named = false,
  theme,
  preferences,
  setPreference,
}) {
  const model = useMemo(() => {
    const colorsFor = (curves) => {
      const colors = new Map();
      for (const curve of curves)
        if (!colors.has(curve.id))
          colors.set(curve.id, {
            color: curveColor(theme.palette, colors.size),
            name: curve.name,
          });
      return colors;
    };
    if (summary) {
      const charts = summaryCharts(summary);
      const colors = colorsFor(charts.legend);
      // Both curves split by the same cutoffs, taken from all sampled pairs.
      const bands = charts.sampled;
      return {
        count: charts.count,
        colors,
        stats: charts.stats,
        percentiles: charts.percentiles,
        ranked: {kind: 'ranked', pairs: charts.scurve, colors, total: charts.count, bands},
        cdf: {kind: 'cdf', pairs: charts.cdf.pairs, total: charts.count, log: charts.cdf.log, bands},
        scatter: charts.scatter.map((unit) => ({
          unit: unit.unit,
          pairs: unit.pairs,
          ranked: unit.ranked,
          exact: unit,
        })),
        weighted: weightedCharts(summary),
      };
    }
    const pairs = relabelPairs(
      sourcePairs,
      scope === null,
      (group) => groups[group].name,
    );
    const colors = colorsFor(pairs);
    return {
      count: pairs.length,
      colors,
      stats: errorStats(pairs),
      percentiles: errorPercentiles(pairs),
      ranked: {kind: 'ranked', pairs, colors, bands: pairs},
      // The scale is resolved here, so the overlay sees when data flips it.
      cdf: {
        kind: 'cdf',
        pairs,
        bands: pairs,
        log: preferErrorLog(pairs.map((pair) => Math.abs(pair.signedError))),
      },
      scatter: Array.from(
        Map.groupBy(pairs, (pair) => pair.unit),
        ([unit, values]) => ({unit, pairs: values, ranked: rankPairs(values)}),
      ),
      weighted: weightedFromPairs(sourcePairs, Object.keys(groups)),
    };
  }, [sourcePairs, summary, scope, groups, theme]);
  const {count, colors, stats, percentiles, ranked, cdf} = model;
  // The S-curve's log-factor Y axis, remembered per scope like scatter scales.
  const factorKey = JSON.stringify(['scurve-factor', scope]);
  const factor = preferences.get(factorKey) ?? false;
  // Each chart shows its full range or, by default, its trimmed range
  // (drawing.js scurveTrim / cdfTrim). The choice is remembered per scope.
  const rankedRangeKey = JSON.stringify(['scurve-range', scope]);
  // Memoized: hovering re-renders the summary, and trimming sorts every pair.
  const rankedTrims = useMemo(() => trimmable(ranked), [ranked]);
  const rankedChoice = preferences.get(rankedRangeKey);
  const rankedClip = rankedTrims && (rankedChoice ?? true);
  const rankedSpec = useMemo(
    () => ({...ranked, factor, clip: rankedClip, rangeChoice: rankedChoice}),
    [ranked, factor, rankedClip, rankedChoice],
  );
  // The CDF's log X axis: the automatic choice unless toggled, per scope.
  const cdfKey = JSON.stringify(['cdf-log', scope]);
  const autoLog = useMemo(
    () => cdf.log ?? preferErrorLog(cdf.pairs.map((pair) => Math.abs(pair.signedError))),
    [cdf],
  );
  const cdfLog = preferences.get(cdfKey) ?? autoLog;
  const cdfRangeKey = JSON.stringify(['cdf-range', scope]);
  const cdfTrims = useMemo(() => trimmable({...cdf, log: cdfLog}), [cdf, cdfLog]);
  const cdfChoice = preferences.get(cdfRangeKey);
  const cdfClip = cdfTrims && (cdfChoice ?? true);
  const cdfSpec = useMemo(
    () => ({...cdf, log: cdfLog, clip: cdfClip, rangeChoice: cdfChoice}),
    [cdf, cdfLog, cdfClip, cdfChoice],
  );
  const rangeControl = (key, clip) => (
    <SegmentedControl
      size="xs"
      aria-label="Axis range"
      value={clip ? 'trimmed' : 'full'}
      data={[
        {value: 'full', label: 'Full'},
        {value: 'trimmed', label: 'Trimmed'},
      ]}
      onChange={(value) => {
        close();
        setPreference(key, value === 'trimmed');
      }}
    />
  );
  const rankedFull = useFullData(loadPairs, summary?.revision, rankedSpec, rankedShown);
  const cdfFull = useFullData(loadPairs, summary?.revision, cdfSpec, cdfShown);
  const {close} = usePoints();
  const groupName = useCallback((key) => groups[key]?.name ?? key, [groups]);
  const speedupChart = speedup && summary?.speedup && (
    <Speedup {...speedup} chart={summary.speedup} theme={theme} revision={summary.revision} />
  );
  if (!count) return speedupChart || null;
  const legend = <Legend curves={[...colors.values()]} />;
  const rankedAnchor = summaryAnchor(scope, 'scurve');
  const cdfAnchor = summaryAnchor(scope, 'cdf');
  return (
    <section id="summary" aria-label="Accuracy summary">
      <h2>
        {scope === null
          ? 'Overview · Accuracy summary'
          : groups[scope].name + ' accuracy summary'}
      </h2>
      <div className="summary-context">
        <p className="summary-note">
          {count.toLocaleString()} paired measurements
        </p>
        {legend}
      </div>
      <div className="charts summary-charts">
        <Paper
          component="figure"
          className="card report-anchor"
          id={rankedAnchor}
          withBorder
          radius="md"
          p="md"
        >
          <figcaption className="linked-heading">S-curve <SectionLink id={rankedAnchor} title="S-curve" /></figcaption>
          <SummaryChart
            spec={rankedSpec}
            theme={theme}
            title="S-curve"
            holder={rankedAnchor}
            legend={legend}
            fullData={rankedFull}
            controls={
              <>
              {rankedTrims && rangeControl(rankedRangeKey, rankedClip)}
              <Button
                size="compact-xs"
                variant={factor ? 'filled' : 'default'}
                aria-pressed={factor}
                title="Plot simulated / measured as a factor on a log scale"
                onClick={() => {
                  close();
                  setPreference(factorKey, !factor);
                }}
              >
                Y log factor
              </Button>
              </>
            }
          />
          <SampleNote shown={ranked.pairs.length} count={count} />
          <PlotDetails entries={stats} count={count}>
            <p>
              {factor
                ? 'Above 1× the simulator is slower than hardware; below, faster.'
                : 'Negative values are underestimates. Positive values are overestimates.'}
            </p>
          </PlotDetails>
        </Paper>
        <Paper
          component="figure"
          className="card report-anchor"
          id={cdfAnchor}
          withBorder
          radius="md"
          p="md"
        >
          <figcaption className="linked-heading">Absolute error distribution (CDF) <SectionLink id={cdfAnchor} title="Absolute error distribution (CDF)" /></figcaption>
          <SummaryChart
            spec={cdfSpec}
            theme={theme}
            holder={cdfAnchor}
            title="Absolute error distribution (CDF)"
            fullData={cdfFull}
            controls={
              <>
              {cdfTrims && rangeControl(cdfRangeKey, cdfClip)}
              <Button
                size="compact-xs"
                variant={cdfLog ? 'filled' : 'default'}
                aria-pressed={cdfLog}
                onClick={() => {
                  close();
                  setPreference(cdfKey, !cdfLog);
                }}
              >
                X log
              </Button>
              </>
            }
          />
          <SampleNote shown={cdf.pairs.length} count={count} />
          <PlotDetails entries={percentiles} count={count}>
            <p>|simulated − measured| / min(simulated, measured)</p>
          </PlotDetails>
        </Paper>
        <Paper
          component="figure"
          className="card"
          withBorder
          radius="md"
          p="md"
        >
          <figcaption>Measured vs. simulated</figcaption>
          {model.scatter.map(({unit, pairs, exact}) => (
            <Scatter
              key={unit}
              scope={scope}
              pairs={pairs}
              unit={unit}
              colors={colors}
              theme={theme}
              preferences={preferences}
              setPreference={setPreference}
              exact={exact}
              legend={legend}
              loadPairs={loadPairs}
              revision={summary?.revision}
            />
          ))}
        </Paper>
        <Paper
          component="figure"
          className="card"
          withBorder
          radius="md"
          p="md"
        >
          <figcaption>Rank: measured vs. simulated</figcaption>
          {model.scatter.map(({unit, ranked, exact}) => (
            <RankScatter
              key={unit}
              scope={scope}
              pairs={ranked}
              unit={unit}
              colors={colors}
              theme={theme}
              exact={exact}
              legend={legend}
              loadPairs={loadPairs}
              revision={summary?.revision}
            />
          ))}
        </Paper>
        {speedupChart}
        {model.weighted.groups.length > 0 && (
          <WeightedChart program={program} benchmarkHref={benchmarkHref}
            data={model.weighted.groups}
            top={model.weighted.top}
            preferences={preferences}
            setPreference={setPreference}
            count={count}
            groupName={groupName}
            named={named}
            scope={scope}
            theme={theme}
          />
        )}
      </div>
    </section>
  );
}
