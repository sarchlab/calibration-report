// Read API of hosted reports (docs/backend-design.md §5). Platform-free: the
// Netlify Function passes a pg-compatible pool and a Netlify Blobs store, and
// tests pass their own.
import {createHash} from 'node:crypto';
import {appendDevice, appendStats, deviceRun, deviceStats, projectRuns, selectedGroups, speedups} from './devices.js';
import {
  API_VERSION,
  KERNEL_LAUNCH_LIMIT,
  MAX_SELECTABLE_GROUPS,
  PAIRS_FORMAT,
  PLOTS_FORMAT,
  STALE_MS,
  SUMMARY_FORMAT,
  runStatus,
  buildPairs,
  programAccumulator,
  programRows,
  totalStats,
  mergeErrorTotals,
  buildSummary,
  addPointErrors,
  canonicalScope,
  defaultGroups,
  deviceStatus,
  isVisibleRow,
  launchAccumulator,
  mergeUnitTotals,
  seriesComparisons,
  summaryLimits,
} from '../../site/model.js';

// Mirrors programParams in site/model.js for historical MGPUSim data.
const numberedLaunch = `coalesce(params->>'launch' ~ '^#[0-9]+ ', false)`;
const programParamsSQL = `CASE WHEN ${numberedLaunch} THEN params - 'launch' - 'launch_group'
                               ELSE params END`;

const PAGE_BYTES = 4 * 1024 * 1024;
const PAGE_ROWS = 20000;
// Rows read per query of a plot chunk, so a chunk never buffers more than
// this many points beyond its budget.
const PAGE_BATCH = 256;
// Launches read per query and per response of a summed plot page: a
// response stops
// at the first sum after the first that would read past RAW_ROWS, drawn or
// not. A sum is built incrementally (launchAccumulator), so its size and
// memory do not grow with its launches.
const RAW_BATCH = 256;
// Program rows may span many source plots. Batch their point ids before
// collecting observations so only the current batch builds JSON.
const PROGRAM_BATCH = 2048;
const RAW_ROWS = 200000;
// Launches per /launches page, at most; PAGE_BYTES also bounds a page,
// which reads LAUNCH_BATCH launches per query until it is full.
const LAUNCH_PAGE = 1000;
const LAUNCH_BATCH = 250;
const SUMMARY_MAX_BYTES = 2 * 1024 * 1024;
// Total serialized pages of one scope's pairs (§5 Pairs); a larger scope
// keeps its sampled charts. `PAIRS_MAX_BYTES` in the environment lowers it.
const PAIRS_MAX_BYTES = 64 * 1024 * 1024;
const encoder = new TextEncoder();
const MAX_PLOTS_PER_PAGE = 48;
const drawnStates = [
  'failed',
  'verification_failed',
  'timeout',
  'memory_limit',
  'unsupported',
  'running',
];
// The indexReport row filter: a value or a drawn status.
const drawnPoint = `EXISTS (SELECT 1 FROM cr.observations o WHERE o.point_id = p.id
  AND (o.value IS NOT NULL OR o.state = ANY ($DRAWN::text[])))`;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function json(body, {status = 200, immutable = false} = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': immutable
        ? 'public, max-age=31536000, immutable'
        : 'no-cache',
    },
  });
}

// Every database read runs in a read-only transaction: the platform
// connection is the owner role.
async function read(pool, fn, isolation = 'READ COMMITTED') {
  const client = await pool.connect();
  try {
    await client.query(`BEGIN ISOLATION LEVEL ${isolation} READ ONLY`);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function rows(client, text, values) {
  return (await client.query(text, values)).rows;
}

// The run named by key, which must still have id rid.
async function currentRun(client, key, rid) {
  const [run] = await rows(
    client,
    'SELECT id, key, state, revision, updated_at FROM cr.runs WHERE key = $1',
    [key],
  );
  if (!run) throw new HttpError(404, 'Unknown run');
  if (rid === null || String(run.id) !== rid)
    throw new HttpError(409, 'The run was replaced; reload its manifest');
  return {...run, id: Number(run.id), revision: Number(run.revision)};
}

// A run's groups in declaration order: [{id, key, name, headline}].
async function runGroups(client, runId) {
  const groups = await rows(
    client,
    'SELECT id, key, name, headline FROM cr.groups WHERE run_id = $1 ORDER BY id',
    [runId],
  );
  return groups.map((g) => ({...g, id: Number(g.id)}));
}

async function listProjects(pool) {
  const projects = await read(pool, (client) =>
    rows(client, `SELECT p.key, p.name, (count(DISTINCT r.logical_run) +
             count(r.id) FILTER (WHERE r.logical_run IS NULL))::int AS runs
      FROM cr.projects p LEFT JOIN cr.runs r ON r.project_key = p.key
      GROUP BY p.key, p.name
      HAVING p.key <> 'unassigned' OR count(r.id) > 0
      ORDER BY p.key = 'unassigned', lower(p.name), p.key`),
  );
  return json(projects);
}

// The flat list remains available to old API consumers and to physical
// attempt links. A project also exposes the corresponding logical runs.
async function attemptRows(client, project, now, logical = null) {
  const attempts = await rows(client,
    `SELECT r.id, r.key, r.title, r.short_label, r.logical_run, r.device_key,
            r.state, r.progress, r.updated_at, r.revision,
            (SELECT json_agg(json_build_object('id', g.id, 'key', g.key,
                'name', g.name, 'headline', g.headline) ORDER BY g.id)
             FROM cr.groups g WHERE g.run_id = r.id) AS groups
     FROM cr.runs r WHERE ($1::text IS NULL OR r.project_key = $1)
       AND ($2::text IS NULL OR r.logical_run = $2)
     ORDER BY r.created_at DESC, r.id DESC`, [project, logical]);
  return attempts.map((run) => ({
    ...run, id: Number(run.id), revision: Number(run.revision),
    groups: run.groups ?? [], ...runStatus(run, now),
  }));
}

async function listRuns(pool, project, now) {
  return read(pool, async (client) => {
    const [item] = project === null ? [] : await rows(
      client, 'SELECT key, name FROM cr.projects WHERE key = $1', [project],
    );
    if (project !== null && !item) throw new HttpError(404, 'Unknown project');
    const timestamp = now();
    const runs = await attemptRows(client, project, timestamp);
    if (!item) return json(runs);
    return json({project: item, runs, project_runs: projectRuns(runs)});
  });
}

async function manifest(pool, key, now) {
  return read(
    pool,
    async (client) => {
      const [run] = await rows(
        client,
        `SELECT r.id, r.title, r.description, r.state, r.progress, r.revision, r.updated_at,
                r.logical_run, r.device_key,
                EXISTS (SELECT FROM cr.run_timings t WHERE t.run_id = r.id) AS has_timing,
                p.key AS project_key, p.name AS project_name
         FROM cr.runs r JOIN cr.projects p ON p.key = r.project_key WHERE r.key = $1`,
        [key],
      );
      if (!run) throw new HttpError(404, 'Unknown run');
      const groups = await runGroups(client, run.id);
      const benchmarks = await rows(
        client,
        `SELECT id, key, scaling_param, promote, promote_breaks, divide_by_x, display_level FROM cr.benchmarks
         WHERE run_id = $1 ORDER BY id`,
        [run.id],
      );
      const params = await rows(
        client,
        `SELECT p.benchmark_id, p.key, p.unit FROM cr.params p
         JOIN cr.benchmarks b ON b.id = p.benchmark_id
         WHERE b.run_id = $1 ORDER BY p.benchmark_id, p.ordinal`,
        [run.id],
      );
      const series = await rows(
        client,
        `SELECT s.benchmark_id, s.key, s.name, s.unit, s.role FROM cr.series s
         JOIN cr.benchmarks b ON b.id = s.benchmark_id
         WHERE b.run_id = $1 ORDER BY s.id`,
        [run.id],
      );
      const counts = await rows(
        client,
        `SELECT group_id, benchmark_id, count(*)::int AS plots, min(id) AS first,
                bool_and(${numberedLaunch}) AS numbered
         FROM cr.plots WHERE run_id = $1 AND visible
         GROUP BY group_id, benchmark_id ORDER BY first`,
        [run.id],
      );
      // Keys are producer-chosen (`constructor`, `__proto__`, "10"): build
      // objects without a prototype and carry order in arrays.
      const record = () => Object.create(null);
      const benchmarkById = new Map();
      const benchmarkMeta = record();
      benchmarks.forEach((benchmark, index) => {
        benchmarkById.set(String(benchmark.id), {key: benchmark.key, index});
        benchmarkMeta[benchmark.key] = {
          scaling_param: benchmark.scaling_param,
          ...(benchmark.promote !== null && {promote: benchmark.promote}),
          ...(benchmark.promote_breaks !== null && {promote_breaks: benchmark.promote_breaks}),
          ...(benchmark.divide_by_x !== null && {divide_by_x: benchmark.divide_by_x}),
          ...(benchmark.display_level !== null && {display_level: benchmark.display_level}),
          params: record(),
          values: record(),
        };
      });
      // Declaration order of each benchmark's parameters, by benchmark index:
      // JSON objects reorder numeric-looking keys.
      const paramKeys = benchmarks.map(() => []);
      for (const param of params) {
        const benchmark = benchmarkById.get(String(param.benchmark_id));
        benchmarkMeta[benchmark.key].params[param.key] = {unit: param.unit};
        paramKeys[benchmark.index].push(param.key);
      }
      for (const {benchmark_id, key, name, unit, role} of series)
        benchmarkMeta[benchmarkById.get(String(benchmark_id)).key].values[key] =
          role ? {name, unit, role} : {name, unit};
      const groupKey = new Map(groups.map((g) => [String(g.id), g.key]));
      const plots = record();
      const groupOrder = [];
      const numberedPlots = [];
      for (const count of counts) {
        const group = groupKey.get(String(count.group_id));
        if (!plots[group]) {
          plots[group] = [];
          groupOrder.push(group);
        }
        const {index, key} = benchmarkById.get(String(count.benchmark_id));
        plots[group].push([index, count.plots]);
        if (count.numbered) numberedPlots.push([group, key]);
      }
      const reportGroups = record();
      const groupIds = record();
      for (const g of groups) {
        reportGroups[g.key] = g.headline ? {name: g.name, headline: true} : {name: g.name};
        groupIds[g.key] = g.id;
      }
      // `state` stays the stored one; `status` and `ended` are what the run
      // shows (runStatus), and `live` follows `status`.
      const shown = runStatus(run, now());
      return json({
        id: Number(run.id),
        revision: Number(run.revision),
        state: run.state,
        ...shown,
        updated_at: run.updated_at,
        project: {key: run.project_key, name: run.project_name},
        ...(run.logical_run && {logical_run: run.logical_run, device_key: run.device_key}),
        report: {
          title: run.title,
          description: run.description,
          live: shown.status === 'running',
          groups: reportGroups,
        },
        ...(run.has_timing && {has_timing: true}),
        group_ids: groupIds,
        group_order: groupOrder,
        benchmark_keys: benchmarks.map((b) => b.key),
        param_keys: paramKeys,
        ...(numberedPlots.length && {numbered_plots: numberedPlots}),
        progress: run.progress,
        benchmarks: benchmarkMeta,
        plots,
      });
    },
    'REPEATABLE READ',
  );
}

// One data.json point per row: values and statuses aggregated from
// observations, and the point's launch index (null without one).
const observations = `
  coalesce(jsonb_object_agg(s.key, o.value) FILTER (WHERE o.in_values), '{}') AS values,
  jsonb_object_agg(s.key, jsonb_strip_nulls(jsonb_build_object(
    'state', o.state, 'reason', o.reason, 'symbol', o.symbol)))
    FILTER (WHERE o.state IS NOT NULL) AS statuses`;
const pointColumns = `p.plot_id, p.x, p.launch, ${observations}`;
const pointJoins = `
  FROM cr.points p
  JOIN cr.observations o ON o.point_id = p.id
  JOIN cr.series s ON s.id = o.series_id`;
// Points in identity order within a plot: x, then launch index.
const pointOrder = 'p.plot_id, p.x, p.launch NULLS FIRST';
// Points after the cursor ($2 plot, $3 x, $4 launch index or 0; $2 null
// for the first page).
const afterCursor = `($2::bigint IS NULL OR (p.plot_id, p.x) > ($2::bigint, $3::float8)
  OR ((p.plot_id, p.x) = ($2::bigint, $3::float8) AND coalesce(p.launch, 0) > $4::integer))`;

function toPoint(row, group, benchmark, params, kernel) {
  const point = {
    group,
    benchmark,
    x: row.x,
    non_scaling_params: params,
    ...(kernel !== null && {launch: {kernel, index: row.launch}}),
    values: row.values,
  };
  if (row.statuses) point.statuses = row.statuses;
  return point;
}

// `plot:x`, or with `launch` `plot:x:index` (index empty for a point
// without a launch), else a 400. A `plot:x` cursor follows every launch at
// its x.
function parseCursor(after, launch = false) {
  if (after === null) return null;
  const parts = after.split(':');
  const [plot, x] = parts;
  const index = launch ? parts[2] : '';
  if (parts.length !== (launch ? 3 : 2) || !/^\d+$/.test(plot) || x === '' ||
      !Number.isFinite(Number(x)) || !/^\d*$/.test(index))
    throw new HttpError(400, 'Invalid cursor');
  return {
    plot,
    x: Number(x),
    launch: !launch ? 2147483647 : index === '' ? 0 : Number(index),
  };
}

function nonNegativeInteger(value, fallback, name) {
  if (value === null) return fallback;
  if (!/^\d+$/.test(value)) throw new HttpError(400, 'Invalid ' + name);
  return Number(value);
}

// The chart token of a plot (jsonb): its parameters, or [parameters,
// kernel] for a launch plot; with a promoted parameter ($3),
// [parameters without it, kernel, parameter]. Numbers drop their scale,
// since JSONB equality ignores it, so equivalent charts have one text
// whichever plot supplies it.
const exactParams = (params) => `coalesce((
    SELECT jsonb_object_agg(key, CASE WHEN jsonb_typeof(value) = 'number'
      THEN to_jsonb(trim_scale(value::numeric)) ELSE value END)
    FROM jsonb_each(${params})
  ), '{}'::jsonb)`;
function chartToken(promote) {
  return promote
    ? `jsonb_build_array(${exactParams('params - $3::text')}, kernel, $3::text)`
    : `CASE WHEN kernel IS NULL THEN ${exactParams('params')}
       ELSE jsonb_build_array(${exactParams('params')}, kernel) END`;
}

// A `point` token: [plot id, x], a non-negative safe integer and a finite
// number, else a 400.
function parsePointToken(token) {
  let point;
  try {
    point = JSON.parse(token);
  } catch {
    point = null;
  }
  if (!Array.isArray(point) || point.length !== 2 || !Number.isSafeInteger(point[0]) ||
      point[0] < 0 || typeof point[1] !== 'number' || !Number.isFinite(point[1]))
    throw new HttpError(400, 'Invalid point');
  return point;
}

// The series of a benchmark as data.json `values` metadata.
async function benchmarkSeries(client, benchmarkId) {
  const values = Object.create(null);
  for (const {key, name, unit, role} of await rows(
    client,
    'SELECT key, name, unit, role FROM cr.series WHERE benchmark_id = $1 ORDER BY id',
    [benchmarkId],
  ))
    values[key] = role ? {name, unit, role} : {name, unit};
  return values;
}

// One page of charts of a (group, benchmark) (docs/backend-design.md §5,
// "Plot pages"). Each visible plot is its own chart, unless `promote` names
// a non-scaling parameter: then the plots that differ only in it share a
// chart. Rows are chart rows, one launchSum (site/model.js) per plot and
// x over all of its points there; with `raw=1`, the drawn points
// themselves, in identity order (the CSV).
async function plotPage(pool, key, query, env = {}) {
  const rid = query.get('rid');
  const groupKey = query.get('group');
  const benchmarkKey = query.get('benchmark');
  if (groupKey === null || benchmarkKey === null)
    throw new HttpError(400, 'group and benchmark are required');
  // A request without the current format comes from an older viewer.
  if (query.get('format') !== String(PLOTS_FORMAT))
    throw new HttpError(400, 'Unsupported plots format; reload the page');
  const offset = nonNegativeInteger(query.get('offset'), 0, 'offset');
  const limit = Math.min(
    MAX_PLOTS_PER_PAGE,
    nonNegativeInteger(query.get('limit'), 6, 'limit'),
  );
  const raw = query.get('raw') === '1';
  const program = !raw && query.get('level') === 'program';
  // `PLOT_RAW_ROWS` and `PLOT_PAGE_BYTES` in the environment lower the read
  // and byte budgets (tests).
  const rawRows = Number(env.PLOT_RAW_ROWS ?? RAW_ROWS);
  const pageBytes = Number(env.PLOT_PAGE_BYTES ?? PAGE_BYTES);
  const promote = query.get('promote') || null;
  if (raw && promote) throw new HttpError(400, 'raw pages are not promoted');
  const cursor = parseCursor(query.get('after'), raw);
  return read(
    pool,
    async (client) => {
      const run = await currentRun(client, key, rid);
      const [ids] = await rows(
        client,
        `SELECT g.id AS group_id, b.id AS benchmark_id, b.scaling_param
         FROM cr.groups g, cr.benchmarks b
         WHERE g.run_id = $1 AND b.run_id = $1 AND g.key = $2 AND b.key = $3`,
        [run.id, groupKey, benchmarkKey],
      );
      if (!ids) throw new HttpError(404, 'Unknown group or benchmark');
      // Inspect only a requested benchmark, never every point on every
      // manifest poll. The viewer opts in with levels=1. Existing clients
      // and raw CSV pages keep their original per-kernel access.
      let programOnly = false;
      if (!raw && !cursor && query.get('levels') === '1') {
        const [large] = await rows(
          client,
          `SELECT 1 FROM (
             SELECT id, min(id) OVER (PARTITION BY ${programParamsSQL}) AS configuration
             FROM cr.plots WHERE group_id = $1 AND benchmark_id = $2
               AND (kernel IS NOT NULL OR ${numberedLaunch})
           ) source JOIN cr.points p ON p.plot_id = source.id
           GROUP BY source.configuration, p.x HAVING count(*) > $3 LIMIT 1`,
          [ids.group_id, ids.benchmark_id, KERNEL_LAUNCH_LIMIT],
        );
        programOnly = Boolean(large);
        if (programOnly && !program)
          return json({revision: run.revision, program_only: true});
      }
      if (promote) {
        const [declared] = await rows(
          client,
          'SELECT 1 FROM cr.params WHERE benchmark_id = $1 AND key = $2',
          [ids.benchmark_id, promote],
        );
        if (!declared || promote === ids.scaling_param)
          throw new HttpError(400, 'Unknown promoted parameter');
      }
      // Charts are paged; each is named by its first plot id and lists its
      // plots, which page together.
      const scope = [ids.group_id, ids.benchmark_id, ...(promote ? [promote] : [])];
      // Collapse before paging, even when calls span thousands of legacy plots.
      // Include invisible siblings so a missing launch cannot yield a partial sum.
      const members = `SELECT id AS source, params,
          min(id) OVER (PARTITION BY params) AS id,
          bool_or(visible) OVER (PARTITION BY params) AS drawn
        FROM (SELECT id, visible,
          ${programParamsSQL} AS params
          FROM cr.plots WHERE group_id = $1 AND benchmark_id = $2) normalized`;
      const visible = program ? `SELECT DISTINCT id, params, NULL::text AS kernel,
          ${promote ? 'min(id) OVER (PARTITION BY params - $3::text)' : 'id'} AS chart
        FROM (${members}) combined WHERE drawn` : `SELECT id, params, kernel,
          ${promote ? 'min(id) OVER (PARTITION BY params - $3::text, kernel)' : 'id'} AS chart
        FROM cr.plots WHERE group_id = $1 AND benchmark_id = $2 AND visible`;
      const token = chartToken(promote);
      // `locate` names a chart by its chart_key; `point` by one of its
      // points, [plot id, x] (the plot that a summary sample names), and also
      // answers the chart_key. Plot ids are run-scoped: `visible` holds only
      // this run's plots.
      const byPoint = !query.has('locate') && query.has('point');
      if (query.has('locate') || byPoint) {
        const point = byPoint && parsePointToken(query.get('point'));
        const at = scope.length + 1;
        let chart;
        try {
          [chart] = await rows(
            client,
            `WITH visible AS (${visible}), ranked AS (
               SELECT chart, (row_number() OVER (ORDER BY chart) - 1)::int AS index
               FROM visible GROUP BY chart),
             found AS (SELECT chart, params, kernel FROM visible
                       WHERE ${byPoint ? `id = $${at}::bigint` : `${token} = $${at}::jsonb`} LIMIT 1)
             SELECT index${byPoint ? `, (${token})::text AS chart_key` : ''}
             FROM ranked JOIN found USING (chart)`,
            [...scope, byPoint ? point[0] : query.get('locate')],
          );
        } catch (error) {
          if (error.code?.startsWith('22')) throw new HttpError(400, 'Invalid chart');
          throw error;
        }
        if (!chart) throw new HttpError(404, 'Unknown chart');
        return json(chart);
      }
      const [{total}] = await rows(
        client,
        `SELECT count(DISTINCT chart)::int AS total FROM (${visible}) v`,
        scope,
      );
      const links = query.get('links') === '1';
      const pageColumns = links ? 'DISTINCT ON (chart) chart, params, kernel' : 'DISTINCT chart';
      const tokens = links ? `, tokens AS MATERIALIZED (
        SELECT chart, (${token})::text AS chart_key FROM page
      )` : '';
      const plots = await rows(
        client,
        `WITH v AS (${visible}),
              page AS (SELECT ${pageColumns} FROM v ORDER BY chart
                       OFFSET $${scope.length + 1} LIMIT $${scope.length + 2})${tokens}
         SELECT v.id, v.params, v.kernel, v.chart${links ? ', chart_key' : ''}
         FROM v JOIN ${links ? 'tokens' : 'page'} USING (chart)
         ORDER BY v.id`,
        [...scope, offset, limit],
      );
      const sources = program ? await rows(client,
        `SELECT source, id FROM (${members}) combined WHERE id = ANY ($3::bigint[])`,
        [ids.group_id, ids.benchmark_id, plots.map((p) => p.id)]) : [];
      const plotOf = new Map(plots.map((p) => [String(p.id), p]));
      const meta = {[benchmarkKey]: {values: await benchmarkSeries(client, ids.benchmark_id)}};
      const comparisons = seriesComparisons(Object.entries(meta[benchmarkKey].values));
      // Rows and (summed pages) error totals per plot of the response.
      const byPlot = new Map();
      // The envelope counts against the budget: the longest cursor, and each
      // plot of the response with its parameters once it has an entry.
      const envelope = encoder.encode(
        JSON.stringify({
          revision: run.revision,
          ...(programOnly && {program_only: true}),
          total,
          plots: [],
          next: '9'.repeat(20) + ':' + '-1.0000000000000000e+308' + (raw ? ':' + '9'.repeat(10) : ''),
        }),
      ).length;
      const plotEntry = (plot, pageRows, totals) => ({
        id: Number(plot.id),
        chart: Number(plot.chart),
        ...(links && {chart_key: plot.chart_key}),
        non_scaling_params: plot.params,
        kernel: plot.kernel,
        rows: pageRows,
        ...(totals && {totals}),
      });
      // A plot entry's size is counted once, with error totals of its own
      // size for each unit (counts and sums of bounded digits).
      const entrySize = (plot) =>
        encoder.encode(JSON.stringify(plotEntry(plot, [], raw ? null : {}))).length + 1 +
        (raw ? 0 : 64 * Object.keys(meta[benchmarkKey].values).length);
      // `position` is the last point read, `last` the last point of the
      // last row (or undrawn sum) consumed: the cursor of a continuation.
      let bytes = envelope,
        emitted = 0,
        scanned = 0,
        next = null,
        position = cursor,
        last = null,
        done = plots.length === 0;
      const newEntry = (id) => (byPlot.has(id) ? 0 : entrySize(plotOf.get(id)));
      const entry = (id) => {
        if (!byPlot.has(id)) byPlot.set(id, {rows: [], totals: Object.create(null)});
        return byPlot.get(id);
      };
      const cursorOf = (point) =>
        point.plot_id + ':' + point.x + (raw ? ':' + (point.launch ?? '') : '');
      // Consumes one chart row (a sum, or a raw point; null for a sum that
      // draws nothing) of plot `id`, made of `reads` points ending at `end`
      // with error totals `totals`, unless the page is full: then `next`
      // names the last consumed and false is returned. Every sum counts
      // against the read budget and moves the cursor past it, drawn or not,
      // and its totals count, so a long undrawn stretch still progresses.
      // The byte budget applies to every row; a row is bounded (a sum lists
      // at most SUM_REASONS reasons per series), so the first always fits.
      const add = (id, row, reads, end, totals) => {
        const counted = row !== null || Object.keys(totals ?? {}).length > 0;
        const size = (row === null ? 0 : encoder.encode(JSON.stringify(row)).length + 1) + // comma
          (counted ? newEntry(id) : 0);
        if (
          bytes + size > pageBytes ||
          (last !== null &&
            ((row !== null && emitted === PAGE_ROWS) || scanned + reads > rawRows))
        ) {
          if (last === null) throw new Error('A chart row exceeds the page budget');
          next = cursorOf(last);
          return false;
        }
        if (counted) {
          const target = entry(id);
          if (totals) target.totals = mergeUnitTotals([target.totals, totals]);
          if (row !== null) {
            target.rows.push(row);
            emitted++;
          }
        }
        bytes += size;
        scanned += reads;
        last = end;
        return true;
      };
      // The sum being read: its plot, x, accumulator, points read, last
      // point, and error totals.
      let current = null;
      const flush = () => {
        if (!current) return true;
        const {id, sum, reads, end, totals} = current;
        current = null;
        const row = sum.row();
        if (program) delete row.launches;
        // A sum that draws nothing (no value, no drawn status) is no row.
        if (program) addPointErrors(totals, row, comparisons);
        return add(id, isVisibleRow(row) ? row : null, reads, end, totals);
      };
      // Bounded batches inside this snapshot. Summed pages read every point
      // (an undrawn launch makes its sum unavailable); raw pages read every
      // launch and the drawn points without one (the CSV).
      const batchSize = program ? PROGRAM_BATCH : raw ? PAGE_BATCH : RAW_BATCH;
      const sourceIds = program ? sources.map((p) => p.source) : plots.map((p) => p.id);
      const destinations = program ? sources.map((p) => p.id) : null;
      while (!done) {
        const batch = await rows(
          client,
          program ? `WITH batch AS MATERIALIZED (
             SELECT m.id AS plot_id, p.id, p.x
             FROM cr.points p
             JOIN unnest($1::bigint[], $5::bigint[]) AS m(source, id) ON m.source = p.plot_id
             WHERE $2::bigint IS NULL OR (m.id, p.x) > ($2::bigint, $3::float8)
               OR ((m.id, p.x) = ($2::bigint, $3::float8) AND p.id > $4::bigint)
             ORDER BY m.id, p.x, p.id LIMIT ${batchSize}
           )
           SELECT b.plot_id, b.x, b.id AS point_id, ${observations}
           FROM batch b LEFT JOIN cr.observations o ON o.point_id = b.id
           LEFT JOIN cr.series s ON s.id = o.series_id
           GROUP BY b.plot_id, b.x, b.id ORDER BY b.plot_id, b.x, b.id` :
          `SELECT ${pointColumns} ${pointJoins}
           WHERE p.plot_id = ANY ($1::bigint[]) AND ${afterCursor}
           GROUP BY p.id
           ${raw ? 'HAVING p.launch IS NOT NULL OR bool_or(o.value IS NOT NULL OR o.state = ANY ($5::text[]))' : ''}
           ORDER BY ${pointOrder}
           LIMIT ${batchSize}`,
          [
            sourceIds,
            position?.plot ?? null,
            position?.x ?? 0,
            // External cursors follow a complete x. An internal batch can
            // end within it, so only those cursors carry a point id.
            program ? position?.pointId ?? null : position?.launch ?? 0,
            ...(program ? [destinations] : []),
            ...(raw ? [drawnStates] : []),
          ],
        );
        for (const row of batch) {
          const id = String(row.plot_id);
          const plot = plotOf.get(id);
          const point = toPoint(row, groupKey, benchmarkKey, plot.params, plot.kernel);
          if (raw) {
            if (!add(id, point, 1, row, null)) {
              done = true;
              break;
            }
            continue;
          }
          if (current && (current.id !== id || current.x !== row.x) && !flush()) {
            done = true;
            break;
          }
          current ??= {id, x: row.x, sum: launchAccumulator(), reads: 0, end: null,
            totals: Object.create(null)};
          current.sum.add(point);
          current.reads++;
          current.end = row;
          if (!program) addPointErrors(current.totals, point, comparisons);
        }
        // The next batch starts after the last point read.
        const end = batch.at(-1);
        if (end) position = {plot: String(end.plot_id), x: end.x, launch: end.launch, pointId: end.point_id};
        if (batch.length < batchSize) {
          if (!done) flush();
          done = true;
        }
      }
      return json(
        {
          revision: run.revision,
          ...(programOnly && {program_only: true}),
          total,
          plots: [...byPlot].map(([id, {rows: pageRows, totals}]) =>
            plotEntry(plotOf.get(id), pageRows, raw ? null : totals),
          ),
          next,
        },
        {immutable: run.state === 'completed'},
      );
    },
    'REPEATABLE READ',
  );
}

// The plot `plot` of the current run with its group and benchmark keys, or
// a 404.
async function runPlot(client, run, plot) {
  const [found] = await rows(
    client,
    `SELECT pl.id, pl.params, pl.kernel, g.key AS group_key, b.key AS benchmark_key
     FROM cr.plots pl
     JOIN cr.groups g ON g.id = pl.group_id
     JOIN cr.benchmarks b ON b.id = pl.benchmark_id
     WHERE pl.run_id = $1 AND pl.id = $2`,
    [run.id, plot],
  );
  if (!found) throw new HttpError(404, 'Unknown point');
  return found;
}

// One point: (plot, x), and for a launch plot its launch index `launch=`.
async function singlePoint(pool, key, query, plot, x) {
  const launch = query.get('launch');
  if (!/^\d+$/.test(plot) || !Number.isFinite(Number(x)) ||
      (launch !== null && !/^[1-9]\d{0,9}$/.test(launch)))
    throw new HttpError(400, 'Invalid point');
  return read(
    pool,
    async (client) => {
      const run = await currentRun(client, key, query.get('rid'));
      const found = await runPlot(client, run, plot);
      if ((found.kernel === null) !== (launch === null)) throw new HttpError(404, 'Unknown point');
      const [row] = await rows(
        client,
        `SELECT ${pointColumns} ${pointJoins}
         WHERE p.plot_id = $1 AND p.x = $2 AND p.launch IS NOT DISTINCT FROM $3::integer
         GROUP BY p.id`,
        [plot, Number(x), launch === null ? null : Number(launch)],
      );
      if (!row) throw new HttpError(404, 'Unknown point');
      return json(
        {
          revision: run.revision,
          point: toPoint(row, found.group_key, found.benchmark_key, found.params, found.kernel),
        },
        {immutable: run.state === 'completed'},
      );
    },
    'REPEATABLE READ',
  );
}

// The launches of a launch plot at one x, in index order, LAUNCH_PAGE at a
// time: `after` is the last index of the previous page, and `next` that of
// this page when more follow.
async function launchPage(pool, key, query, plot, x) {
  const after = query.get('after');
  if (!/^\d+$/.test(plot) || !Number.isFinite(Number(x)) ||
      (after !== null && !/^\d{1,10}$/.test(after)))
    throw new HttpError(400, 'Invalid point');
  return read(
    pool,
    async (client) => {
      const run = await currentRun(client, key, query.get('rid'));
      const found = await runPlot(client, run, plot);
      if (found.kernel === null) throw new HttpError(404, 'Not a launch plot');
      // At most LAUNCH_PAGE launches within PAGE_BYTES, the envelope with
      // the longest cursor included; a launch is bounded, so one always fits.
      // Each query reads one launch beyond the batch, to tell whether more
      // follow.
      let bytes = encoder.encode(
        JSON.stringify({revision: run.revision, rows: [], next: '9'.repeat(10)}),
      ).length;
      const page = [];
      let more = true,
        full = false,
        position = after === null ? 0 : Number(after);
      while (more && !full) {
        const batch = await rows(
          client,
          `SELECT ${pointColumns} ${pointJoins}
           WHERE p.plot_id = $1 AND p.x = $2 AND p.launch > $3::integer
           GROUP BY p.id ORDER BY p.launch LIMIT ${LAUNCH_BATCH + 1}`,
          [plot, Number(x), position],
        );
        more = batch.length > LAUNCH_BATCH;
        for (const row of batch.slice(0, LAUNCH_BATCH)) {
          const point = toPoint(row, found.group_key, found.benchmark_key, found.params, found.kernel);
          const size = encoder.encode(JSON.stringify(point)).length + 1;
          if (page.length === LAUNCH_PAGE || (page.length && bytes + size > PAGE_BYTES)) {
            full = more = true;
            break;
          }
          bytes += size;
          page.push(point);
          position = row.launch;
        }
      }
      return json(
        {
          revision: run.revision,
          rows: page,
          next: more ? String(page.at(-1).launch.index) : null,
        },
        {immutable: run.state === 'completed'},
      );
    },
    'REPEATABLE READ',
  );
}

// Live progress of the whole run, derived from its written points: parallel
// writers cannot maintain runs.progress, which then changes only at open and
// finish (§5). A point counts once,
// by the observations of its benchmark's simulator_output series (a missing
// observation counts as queued): failed if any has a state other than queued
// or running, else running if any is running, else completed if every one
// has a value and no state, else queued. Points of benchmarks without a
// simulator_output series are not counted. When the stored progress
// declares `points`, the expected number of these counted points, those not
// yet written count as queued and `total` is the larger of the declared and
// counted totals. Every
// scope's summary carries the whole run's progress, so the progress card
// does not change with tabs.
async function runProgress(client, run, groups, includeUnwritten = true) {
  const empty = () => ({total: 0, completed: 0, running: 0, failed: 0, queued: 0});
  const point_progress = empty();
  const program_progress = empty();
  // Use the same program identity as readScope. Grouping sets share the
  // observation scan and apply the same state precedence at both levels.
  const counts = await rows(
    client,
    `WITH layout AS (
       SELECT id, min(id) OVER (
         PARTITION BY group_id, benchmark_id, ${programParamsSQL}) AS program_id
       FROM cr.plots WHERE group_id = ANY ($1::bigint[])
     )
     SELECT program, status, count(*)::int AS n FROM (
       SELECT grouping(p.id) AS program, CASE
         WHEN bool_or(o.state NOT IN ('queued', 'running')) THEN 'failed'
         WHEN bool_or(o.state = 'running') THEN 'running'
         WHEN bool_and(o.value IS NOT NULL AND o.state IS NULL) THEN 'completed'
         ELSE 'queued' END AS status
       FROM cr.points p
       JOIN layout l ON l.id = p.plot_id
       JOIN cr.series s ON s.benchmark_id = p.benchmark_id AND s.role = 'simulator_output'
       LEFT JOIN cr.observations o ON o.point_id = p.id AND o.series_id = s.id
       WHERE p.group_id = ANY ($1::bigint[])
       GROUP BY GROUPING SETS ((p.id), (l.program_id, p.x))) per_unit
     GROUP BY program, status`,
    [groups.map(({id}) => id)],
  );
  for (const {program, status, n} of counts) {
    const progress = program ? program_progress : point_progress;
    progress[status] = n;
    progress.total += n;
  }
  if (!includeUnwritten) return {point_progress, program_progress};
  const [{points, total}] = await rows(
    client,
    "SELECT progress -> 'points' AS points, progress -> 'total' AS total FROM cr.runs WHERE id = $1",
    [run.id],
  );
  // A producer declaring separate point and configuration totals may
  // publish only finished cases. Older producers can use arbitrary work units.
  if (Number.isSafeInteger(points)) {
    for (const [progress, expected] of [[point_progress, points], [program_progress, total]]) {
      if (Number.isSafeInteger(expected) && expected > progress.total) {
        progress.queued += expected - progress.total;
        progress.total = expected;
      }
    }
  }
  return {point_progress, program_progress};
}

const halve = (limits) =>
  Object.fromEntries(Object.entries(limits).map(([k, v]) => [k, v >> 1]));

// The group ids a requested scope (scopeQuery) names among a run's `groups`,
// and the canonical scope covering them, which names its cache entry.
function resolveScope(requested, groups) {
  const defaults = defaultGroups(groups).map(({id}) => id);
  const ids =
    requested === 'overview'
      ? defaults
      : requested.slice(requested.indexOf(':') + 1).split(',').map(Number);
  if (!ids.length || !ids.every((id) => groups.some((group) => group.id === id)))
    throw new HttpError(404, 'Unknown scope');
  const scope = canonicalScope(ids, groups);
  // Besides group scopes, a larger run has its default set and all groups
  // (the run page's Overview).
  if (
    scope.startsWith('groups:') &&
    groups.length > MAX_SELECTABLE_GROUPS &&
    scope !== canonicalScope(defaults, groups) &&
    new Set(ids).size !== groups.length
  )
    throw new HttpError(400, `Runs with more than ${MAX_SELECTABLE_GROUPS} groups have no other subset scopes`);
  return {scope, ids: new Set(ids)};
}

// The groups and comparison input of one resolved scope (resolveScope), read
// in the caller's snapshot: `all` is every group of the run, `input` what
// buildSummary and buildPairs take. Returns null when `requested` no longer
// resolves to the same scope.
async function readScope(client, run, requested, scope, program, includeAlternate = false) {
  const all = await runGroups(client, run.id);
  const current = resolveScope(requested, all);
  if (current.scope !== scope) return null;
  const groups = all
    .filter(({id}) => current.ids.has(id))
    .map(({id, key, name}) => [id, key, name]);
  const needPrograms = program || (includeAlternate && groups.length === 1);
  return {all, input: await readInput(client, run, groups, needPrograms)};
}

// Physical attempts own their declarations and launch sums. Device comparisons
// also need the axis units and exact fixed values, before JS rounds numbers.
async function readInput(client, run, groups, needPrograms, mode = 'physical') {
  const device = mode === 'device';
  const series = await rows(
    client,
    `SELECT b.id AS benchmark_id, b.key AS benchmark, s.key, s.name, s.unit, s.role
     FROM cr.series s JOIN cr.benchmarks b ON b.id = s.benchmark_id
     WHERE b.run_id = $1 ORDER BY s.id`,
    [run.id],
  );
  const benchmarks = Object.create(null);
  const benchmarkKey = new Map();
  for (const {benchmark_id, benchmark, key, name, unit, role} of series) {
    benchmarkKey.set(String(benchmark_id), benchmark);
    benchmarks[benchmark] ??= {values: Object.create(null)};
    benchmarks[benchmark].values[key] = role ? {name, unit, role} : {name, unit};
  }
  if (device) {
    for (const {benchmark, scaling_param, params} of await rows(client,
      `SELECT b.key AS benchmark, b.scaling_param,
              jsonb_object_agg(p.key, jsonb_build_object('unit', p.unit)) AS params
       FROM cr.benchmarks b JOIN cr.params p ON p.benchmark_id = b.id
       WHERE b.run_id = $1 GROUP BY b.id`, [run.id]))
      Object.assign(benchmarks[benchmark], {scaling_param, params});
  }
  const groupKey = new Map(groups.map(([id, key]) => [String(id), key]));
  // The kernel of each plot of the scope, and its parameter set: the
  // lowest id among the plots of its group and benchmark with the same
  // parameters, whatever their kernel (a series of weightedAccuracy).
  const plots = new Map(
    (
      await rows(
        client,
        `SELECT id, kernel,
                min(id) OVER (PARTITION BY group_id, benchmark_id, params) AS series
                ${device ? `, ${exactParams(needPrograms ? programParamsSQL : 'params')}::text AS fixed` : ''}
                ${device && !needPrograms ? ', params' : ''}
                ${needPrograms ? `, params, min(id) OVER (
                  PARTITION BY group_id, benchmark_id, ${programParamsSQL}) AS program_id` : ''}
         FROM cr.plots WHERE group_id = ANY ($1::bigint[])`,
        [groups.map(([id]) => id)],
      )
    ).map(({id, kernel, params, series, program_id, fixed}) => [
      String(id), {kernel, params, series: Number(series), programId: Number(program_id), fixed},
    ]),
  );
  // One row per point: the values of its role-tagged series.
  const sql = `SELECT p.group_id, p.benchmark_id, p.plot_id, p.x, p.launch,
            array_agg(s.key ORDER BY s.id) FILTER (WHERE s.role IS NOT NULL) AS keys,
            array_agg(o.value ORDER BY s.id) FILTER (WHERE s.role IS NOT NULL) AS vals
     FROM cr.points p
     LEFT JOIN cr.observations o ON o.point_id = p.id
     LEFT JOIN cr.series s ON s.id = o.series_id
     WHERE p.group_id = ANY ($1::bigint[])
       ${needPrograms ? '' : 'AND s.role IS NOT NULL AND o.value IS NOT NULL'}
     GROUP BY p.id ORDER BY p.id`;
  const ids = [groups.map(([id]) => id)];
  const decode = (point) => {
    const plot = plots.get(String(point.plot_id));
    return {
      ...(device && {fixed: plot.fixed}),
      ...((needPrograms || device) && {non_scaling_params: plot.params, programId: plot.programId}),
      group: groupKey.get(String(point.group_id)),
      benchmark: benchmarkKey.get(String(point.benchmark_id)),
      plot: Number(point.plot_id),
      series: plot.series,
      x: point.x,
      ...(point.launch !== null && {launch: {kernel: plot.kernel, index: point.launch}}),
      values: Object.fromEntries((point.keys ?? []).map((k, i) => [k, point.vals[i]])),
    };
  };
  const input = {benchmarks, groups, overview: groups.length > 1};
  if (mode === 'physical') return {...input, rows: (await rows(client, sql, ids)).map(decode)};

  return {...input, batches: comparisonBatches(client, sql, ids, decode, needPrograms)};
}

// Bound the raw points retained while pooling large attempts. Each
// Kernel batch can be paired immediately. Program waits for every call
// of this device. The transaction closes the cursor on any exception.
async function* comparisonBatches(client, sql, ids, decode, program) {
  const programs = program ? programAccumulator() : null;
  await client.query('DECLARE device_points NO SCROLL CURSOR FOR ' + sql, ids);
  for (;;) {
    const batch = await rows(client, 'FETCH 8192 FROM device_points');
    if (!batch.length) break;
    if (programs) {
      for (const point of batch) programs.add(decode(point));
    } else yield batch.map(decode);
  }
  await client.query('CLOSE device_points');
  if (programs) yield programs.rows();
}

// Fills `plots[id][2]` with each plot's non_scaling_params, reading only the
// ids not in `known` (a Map of params by id, extended in place).
async function fillPlotParams(client, plots, known = new Map()) {
  const missing = Object.keys(plots).filter((id) => !known.has(id));
  for (const {id, params} of await rows(
    client,
    'SELECT id, params FROM cr.plots WHERE id = ANY ($1::bigint[])',
    [missing],
  ))
    known.set(String(id), params);
  for (const id of Object.keys(plots)) plots[id][2] = known.get(id);
}

// The summary of one resolved scope, read and sized in one snapshot. The
// sample is halved until the complete body (envelope and sampled plot
// parameters included) fits the budget; the exact part never changes, and at
// limit 0 only the exact part remains. Returns null when `requested` no
// longer resolves to `resolved`.
async function computeSummary(pool, key, rid, requested, resolved, envelope, program) {
  return read(
    pool,
    async (client) => {
      const run = await currentRun(client, key, rid);
      const scoped = await readScope(client, run, requested, resolved.scope, program, true);
      if (!scoped) return null;
      // Chart-level toggles are independent. Supply only the other level's
      // benchmark totals, from this same snapshot, without a second summary.
      const input = scoped.input;
      const launches = input.rows;
      const sums = program || !input.overview ? programRows(launches) : [];
      const alternate = [];
      if (!input.overview) {
        for (const [name, points] of Map.groupBy(program ? launches : sums, (row) => row.benchmark)) {
          const comparisons = seriesComparisons(Object.entries(input.benchmarks[name].values));
          const totals = Object.create(null);
          for (const point of points) addPointErrors(totals, point, comparisons);
          const stats = mergeErrorTotals(Object.values(totals));
          alternate.push([name, stats[0], totalStats(stats)]);
        }
      }
      input.rows = program ? sums : launches;
      const progress = await runProgress(client, run, scoped.all);
      const sample = buildSummary(scoped.input);
      const plotParams = new Map();
      for (let limits = {...summaryLimits}; ; limits = halve(limits)) {
        const summary = sample(limits);
        if (!program) await fillPlotParams(client, summary.plots, plotParams);
        const body = envelope(run, {
          ...summary, ...progress,
          ...(!input.overview && {alternate_stats: alternate}),
        });
        const exactOnly = !Object.values(limits).some(Boolean);
        if (encoder.encode(JSON.stringify(body)).length <= SUMMARY_MAX_BYTES)
          return body;
        if (exactOnly) {
          console.error('Summary over budget', key, resolved.scope);
          throw new HttpError(500, 'Summary over budget');
        }
      }
    },
    'REPEATABLE READ',
  );
}

const byteLength = (value) => encoder.encode(JSON.stringify(value)).length;

// Splits a buildPairs body into pages of at most PAGE_BYTES serialized, each
// self-contained: `envelope`, the comparison tables, `offset` (index of its
// first comparison), `next` (the next page's offset or null), and the
// `samples` columns of its comparisons with the `plots` they name. There is
// always at least one page. Returns null as soon as the pages exceed `total`
// bytes in all. Exported for tests, which pass small budgets.
export function pairPages(body, envelope, limit = PAGE_BYTES, total = PAIRS_MAX_BYTES) {
  const {plots, samples, ...tables} = body;
  const empty = () => ({plot: [], x: [], launch: [], pair: [], actual: [], prediction: []});
  // Sized with the longest offset and next.
  const base =
    byteLength({
      ...envelope,
      ...tables,
      offset: Number.MAX_SAFE_INTEGER,
      next: Number.MAX_SAFE_INTEGER,
      plots: {},
      samples: empty(),
    });
  // The tables are bounded (§3) far below the budget.
  if (base >= limit) {
    console.error('Pairs header over budget', envelope.key, envelope.scope);
    throw new HttpError(500, 'Pairs over budget');
  }
  const pages = [];
  let page = null,
    bytes = 0,
    done = 0; // bytes of the pages before `page`
  const start = (offset) => {
    done += bytes;
    page = {...envelope, ...tables, offset, next: null, plots: {}, samples: empty()};
    pages.push(page);
    bytes = base;
  };
  start(0);
  const columns = Object.keys(samples);
  for (let i = 0; i < body.count; i++) {
    const plot = samples.plot[i];
    let size = columns.reduce((sum, column) => sum + byteLength(samples[column][i]) + 1, 0);
    const named = plot in page.plots;
    if (!named) size += byteLength(String(plot)) + byteLength(plots[plot]) + 2;
    if (i > page.offset && bytes + size > limit) {
      page.next = i;
      start(i);
      size += named ? byteLength(String(plot)) + byteLength(plots[plot]) + 2 : 0;
    }
    if (!(plot in page.plots)) page.plots[plot] = plots[plot];
    for (const column of columns) page.samples[column].push(samples[column][i]);
    bytes += size;
    if (done + bytes > total) return null;
  }
  return done + bytes > total ? null : pages;
}

// Every comparison of one resolved scope, paged; null when `requested` no
// longer resolves to `resolved`.
async function computePairs(pool, key, rid, requested, resolved, computedAt, interval, maxBytes, program) {
  return read(
    pool,
    async (client) => {
      const run = await currentRun(client, key, rid);
      const scoped = await readScope(client, run, requested, resolved.scope, program);
      if (!scoped) return null;
      if (program) scoped.input.rows = programRows(scoped.input.rows);
      const body = buildPairs(scoped.input);
      if (!program) await fillPlotParams(client, body.plots);
      const envelope = {
        rid: run.id,
        key,
        scope: resolved.scope,
        revision: run.revision,
        state: run.state,
        computed_at: computedAt,
        min_interval: interval,
      };
      // Over the total budget, a small record says so, so that later
      // requests answer 413 from the cache without recomputing.
      const pages = pairPages(body, envelope, PAGE_BYTES, maxBytes);
      return pages ? {...envelope, pages} : {...envelope, too_large: true, pages: []};
    },
    'REPEATABLE READ',
  );
}

// The validated `rid` and `scope` of a summary or pairs request. A subset
// scope is put in order and one that names one group becomes its group scope,
// so different spellings share a cache entry without the database.
function scopeQuery(query) {
  const rid = query.get('rid');
  let requested = query.get('scope') ?? 'overview';
  if (!/^(overview|group:\d+|groups:[1-9]\d{0,14}(,[1-9]\d{0,14}){0,15})$/.test(requested))
    throw new HttpError(400, 'Invalid scope');
  if (requested.startsWith('groups:'))
    requested = canonicalScope(requested.slice(7).split(',').map(Number), []);
  if (rid === null || !/^\d+$/.test(rid)) throw new HttpError(409, 'rid required');
  return {rid, requested};
}

// A background recomputation's claim on one record (§5): a Blobs entry
// `{expires}` next to it. It lasts the synchronous Function limit, so a
// holder cannot outlive its lease, and a crashed one is taken over after it.
export const LEASE_MS = 60 * 1000;
// Background refreshes stop this long before the viewer's STALE_MS cutoff:
// the viewer needs at least one more poll (every 10 s) after the refresh
// (about 10 s) lands, or it would keep the stale answer.
export const POLL_MARGIN_MS = 5 * 60 * 1000;
const leaseKey = (blobKey) => `${API_VERSION}/lease/${blobKey}`;

// Takes the lease of `target` when it is free or expired; returns the lease,
// or null when another holder has it. Conditional writes let one taker win.
async function takeLease(store, target, now) {
  const name = leaseKey(target);
  const current = await store.getWithMetadata(name, {type: 'json'});
  if (current && current.data?.expires > now()) return null;
  const write = await store.setJSON(name, {expires: now() + LEASE_MS}, current
    ? {onlyIfMatch: current.etag}
    : {onlyIfNew: true});
  if (!write.modified) return null;
  // Without its ETag the lease could not be released safely: leave it to
  // expire and do not compute.
  if (!write.etag) {
    console.error('Lease written without an ETag; leaving it to expire', name);
    return null;
  }
  return {name, etag: write.etag};
}

// Frees a lease unless it expired and was taken over meanwhile.
async function releaseLease(store, lease) {
  await store.setJSON(lease.name, {expires: 0}, {onlyIfMatch: lease.etag});
}

// Stores a computed `value` under `target`, conditionally on `cached` (the
// entry the computation saw, or none). Returns the value to answer with.
async function storeScope(store, key, target, value, cached) {
  const final = (entry) =>
    entry?.metadata.state === 'completed' && entry.metadata.key === key;
  const metadata = {
    key,
    revision: value.revision,
    state: value.state,
    computed_at: value.computed_at,
  };
  const write = await store.setJSON(target, value, {
    metadata,
    ...(cached ? {onlyIfMatch: cached.etag} : {onlyIfNew: true}),
  });
  if (!write.modified && value.state === 'completed' && typeof value.revision === 'number') {
    // Another request wrote first: keep a final result, never an older one.
    const stored = await store.getWithMetadata(target, {type: 'json'});
    if (final(stored) && Number(stored.metadata.revision) === value.revision)
      return stored.data;
    if (stored?.metadata.key === key && Number(stored.metadata.revision) < value.revision)
      await store.setJSON(target, value, {metadata, onlyIfMatch: stored.etag});
  }
  return value;
}

// §5 summary cache, shared by summaries and pairs: compute only on request;
// recompute only when the run's revision changed and the cached result is
// older than the interval; a completed run's result is final. Entries are
// stored under the canonical scope only (resolveScope).
// `compute(resolved, computedAt)` returns the value to store, which carries
// its `revision`, `state` and `computed_at`, or null when `requested` no
// longer resolves to `resolved`. Returns `{value, run, groups}`: `run` and
// `groups` are those of the snapshot a record (or no record, null value) was
// answered from, or null when the value comes from another snapshot (a
// completed record answered without the database, or a computed value).
// With `waitUntil` (the platform's way to finish work after the response),
// a running run's record that is due for recomputation is returned at once
// and recomputed in the background by the one holder of its lease; without
// it, and for a run the viewer no longer polls (failed, or running but
// quiet for STALE_MS less POLL_MARGIN_MS), such a record is recomputed before
// answering, since no later request would pick up the refreshed record.
// With `pending` (the stats endpoint) and `waitUntil`, nothing is computed
// before answering: where the record would be computed first (none yet, or
// one the viewer would not poll past), the computation starts in the
// background under the same lease and the result is null, which the caller
// answers as pending; the viewer polls until the record is stored.
async function cachedScope({pool, store, key, rid, requested, interval, now, blobKey, compute, waitUntil = null, pending = false}) {
  const lookup = (scope) => store.getWithMetadata(blobKey(scope), {type: 'json'});
  const final = (entry) =>
    entry?.metadata.state === 'completed' && entry.metadata.key === key;

  // A requested scope that has a completed entry is canonical (`overview`:
  // the run has no headline group), so it is served without the database.
  let cached = await lookup(requested);
  if (final(cached)) return {value: cached.data, run: null, groups: null};

  // Resolve the canonical scope and read its baseline entry before the
  // computing snapshot; if the scope changes meanwhile, start over.
  let scope, value, run, groups;
  const answer = (data) => ({value: data, run, groups});
  for (let attempt = 0; !value; attempt++) {
    if (attempt === 3) throw new HttpError(503, 'The run is changing; retry');
    // One snapshot: the revision must be that of the groups.
    let resolved;
    ({run, groups, resolved} = await read(
      pool,
      async (client) => {
        const current = await currentRun(client, key, rid);
        const all = await runGroups(client, current.id);
        return {run: current, groups: all, resolved: resolveScope(requested, all)};
      },
      'REPEATABLE READ',
    ));
    ({scope} = resolved);
    if (scope !== requested || attempt > 0) cached = await lookup(scope);
    // An entry newer than this snapshot, even a completed one, may cover
    // groups declared since: compute, which resolves the scope again. An
    // older `overview` may cover fewer groups, so it answers only a request
    // for `overview`, not one that names the groups.
    // `cached` was read before the snapshot below, so the conditional write
    // can only replace the entry this computation saw.
    if (cached?.metadata.key === key) {
      const revision = Number(cached.metadata.revision);
      if (revision === run.revision) return answer(cached.data);
      const age = (now() - Date.parse(cached.metadata.computed_at)) / 1000;
      const usable =
        revision < run.revision &&
        run.state !== 'completed' &&
        (scope !== 'overview' || requested === 'overview');
      if (usable && age < interval) return answer(cached.data);
      const polled =
        run.state === 'running' &&
        now() - new Date(run.updated_at).getTime() <= STALE_MS - POLL_MARGIN_MS;
      if (usable && waitUntil && polled) {
        waitUntil(refreshScope(store, key, blobKey(scope), cached, () =>
          compute(resolved, new Date(now()).toISOString()), now));
        return answer(cached.data);
      }
    }
    if (pending && waitUntil) {
      waitUntil(refreshScope(store, key, blobKey(scope), cached, () =>
        compute(resolved, new Date(now()).toISOString()), now));
      return answer(null);
    }
    value = await compute(resolved, new Date(now()).toISOString());
  }
  return {value: await storeScope(store, key, blobKey(scope), value, cached), run: null, groups: null};
}

// One background recomputation of the record `target`, which was `seen`
// (null: there was none): only by the holder of its lease, and only if the
// record has not changed since. Failures are logged; the response has
// already been sent.
async function refreshScope(store, key, target, seen, compute, now) {
  let lease = null;
  try {
    lease = await takeLease(store, target, now);
    if (!lease) return;
    // Another holder may have refreshed it between the read and the lease.
    const cached = await store.getWithMetadata(target, {type: 'json'});
    if (cached?.etag !== seen?.etag) return;
    const value = await compute();
    if (value) await storeScope(store, key, target, value, cached);
  } catch (error) {
    console.error('Background summary refresh failed', target, error);
  } finally {
    if (lease) await releaseLease(store, lease).catch((error) =>
      console.error('Could not release the lease', target, error));
  }
}

async function summaryResponse(pool, store, key, query, env, now, waitUntil) {
  const {rid, requested} = scopeQuery(query);
  // A viewer built for another summary format must reload; one that names
  // none gets the current format.
  const format = query.get('format');
  if (format !== null && format !== String(SUMMARY_FORMAT))
    throw new HttpError(400, 'Unsupported summary format; reload the page');
  const {value: body} = await cachedScope(summaryCache({
    pool, store, key, rid, requested, env, now, waitUntil, program: query.get('level') === 'program',
  }));
  return json(body, {immutable: body.state === 'completed'});
}

// The cachedScope arguments of the summary record of one requested scope,
// shared by the summary and stats endpoints.
function summaryCache({pool, store, key, rid, requested, env, now, waitUntil, program}) {
  const interval = Number(env.SUMMARY_MIN_INTERVAL ?? 60);
  return {
    pool,
    store,
    key,
    rid,
    requested,
    interval,
    now,
    blobKey: (scope) => `${API_VERSION}/summary${SUMMARY_FORMAT}${program ? '-program' : ''}/${rid}/${scope}`,
    waitUntil,
    compute: (resolved, computedAt) =>
      computeSummary(pool, key, rid, requested, resolved, (current, summary) => ({
        rid: current.id,
        key,
        scope: resolved.scope,
        revision: current.revision,
        state: current.state,
        computed_at: computedAt,
        min_interval: interval,
        ...summary,
      }), program),
  };
}

// The part of an overview summary a project page's run card shows
// (runStats): the exact statistics, each unit's ranking statistics and
// Pearson values (when the summary has them) without its sample, the groups
// covered and the point progress.
export function projectStats(summary) {
  return {
    revision: summary.revision,
    computed_at: summary.computed_at,
    count: summary.count,
    stats: summary.stats,
    percentiles: summary.percentiles,
    scatter: Object.fromEntries(
      Object.entries(summary.scatter ?? {}).map(([unit, {stats, pearson}]) => [
        unit,
        pearson ? {stats, pearson} : {stats},
      ]),
    ),
    groups: summary.groups,
    point_progress: summary.point_progress,
    program_progress: summary.program_progress,
  };
}

// A run card's statistics (§5 Stats): the projection of the run's overview
// summary record, or `pending: true` while that record is computed in the
// background, with the run's state, revision and group keys from the
// snapshot the record was judged against, so a trailing record always comes
// with a newer revision. A completed record answers without that snapshot;
// the first query, which names the run id, then gives them. The rid is
// optional; a stale one answers 409 like the summary.
async function statsResponse(pool, store, key, query, env, now, waitUntil) {
  const given = query.get('rid');
  if (given !== null && !/^\d+$/.test(given)) throw new HttpError(400, 'Invalid rid');
  // The run row and its group keys; 409 once the key names another run.
  const runRow = async (rid) => {
    const [row] = await read(pool, (client) =>
      rows(
        client,
        `SELECT r.id, r.state, r.revision, r.updated_at,
                coalesce(array_agg(g.key ORDER BY g.id) FILTER (WHERE g.id IS NOT NULL), '{}')
                  AS group_keys
         FROM cr.runs r LEFT JOIN cr.groups g ON g.run_id = r.id
         WHERE r.key = $1 GROUP BY r.id`,
        [key],
      ),
    );
    if (!row) throw new HttpError(404, 'Unknown run');
    if (rid !== null && String(row.id) !== rid)
      throw new HttpError(409, 'The run was replaced; reload its manifest');
    return {...row, revision: Number(row.revision)};
  };
  const run = await runRow(given);
  const rid = String(run.id);
  if (query.has('group'))
    return filteredStats({pool, store, key, rid, query, env, now, waitUntil});
  const {value: summary, run: judged, groups} = await cachedScope({
    ...summaryCache({pool, store, key, rid, requested: 'overview', env, now, waitUntil, program: query.get('level') === 'program'}),
    pending: true,
  });
  // A value from another snapshot is paired with a run no older than it:
  // the first row if it is that value's, else the run read again.
  let current = judged ? {...judged, group_keys: groups.map((group) => group.key)} : run;
  if (!judged && (run.state !== summary.state || run.revision !== summary.revision))
    current = await runRow(rid);
  const body = {
    rid: Number(run.id),
    key,
    state: current.state,
    ...runStatus(current, now()),
    revision: current.revision,
    updated_at: current.updated_at,
    group_keys: current.group_keys,
  };
  return json(summary ? {...body, summary: projectStats(summary)} : {...body, pending: true});
}

// Every comparison of a scope for zoomed summary charts, paged (§5 Pairs).
// The first request (no `revision`) goes through the summary cache policy
// and returns the page at offset 0, naming the canonical `scope` and the
// `revision` it was computed at. Continuations name both and an `offset`
// from `next`, and are served from that cached record only: if it has moved
// to another revision, they get 503 and the viewer starts over.
async function pairsResponse(pool, store, key, query, env, now) {
  const {rid, requested} = scopeQuery(query);
  if (query.get('format') !== String(PAIRS_FORMAT))
    throw new HttpError(400, 'Unsupported pairs format; reload the page');
  const offset = nonNegativeInteger(query.get('offset'), 0, 'offset');
  const revision = query.get('revision');
  const program = query.get('level') === 'program';
  const blobKey = (scope) => `${API_VERSION}/pairs${PAIRS_FORMAT}${program ? '-program' : ''}/${rid}/${scope}`;
  let value;
  if (revision === null) {
    if (offset !== 0) throw new HttpError(400, 'A continuation needs its revision');
    const interval = Number(env.SUMMARY_MIN_INTERVAL ?? 60);
    ({value} = await cachedScope({
      pool,
      store,
      key,
      rid,
      requested,
      interval,
      now,
      blobKey,
      compute: (resolved, computedAt) =>
        computePairs(
          pool,
          key,
          rid,
          requested,
          resolved,
          computedAt,
          interval,
          Number(env.PAIRS_MAX_BYTES ?? PAIRS_MAX_BYTES),
          program,
        ),
    }));
  } else {
    if (!/^\d+$/.test(revision)) throw new HttpError(400, 'Invalid revision');
    const entry = await store.getWithMetadata(blobKey(requested), {type: 'json'});
    if (entry?.metadata.key !== key || String(entry.metadata.revision) !== revision)
      throw new HttpError(503, 'The run changed; start over');
    value = entry.data;
  }
  if (value.too_large)
    throw new HttpError(413, 'Full data too large; the summary keeps its sample');
  const page = value.pages.find((candidate) => candidate.offset === offset);
  if (!page) throw new HttpError(400, 'Invalid offset');
  return json(page, {immutable: page.state === 'completed'});
}

const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

async function deviceProgress(client, devices, selected) {
  const result = {};
  for (const {progress} of devices) {
    const groups = selectedGroups(progress, selected, false);
    const counts = await runProgress(client, progress, groups, groups.length === progress.groups.length);
    for (const [level, totals] of Object.entries(counts)) {
      result[level] ??= {};
      for (const [state, n] of Object.entries(totals))
        result[level][state] = (result[level][state] ?? 0) + n;
    }
  }
  return result;
}

function deviceSummary(input, speed, envelope) {
  const sample = buildSummary(input);
  for (let limits = summaryLimits; ; limits = halve(limits)) {
    const summary = {...sample(limits), ...envelope};
    if (speed) summary.speedup = {
      ...buildPairs(speed, limits.scatter), baseline: speed.baseline, stats: speed.stats,
    };
    if (byteLength(summary) <= SUMMARY_MAX_BYTES) return summary;
    if (!Object.values(limits).some(Boolean)) throw new HttpError(500, 'Summary over budget');
  }
}

// Use a fixed set of slots per run, resource and level so arbitrary device
// and group combinations never create a power set of Blobs. The complete
// digest is verified on every read. A collision is just a cache miss.
// Resolve again inside any background transaction; never compute from a
// stale set of attempts or store it under a different selection.
async function cachedProjection({pool, store, env, now, waitUntil, owner, resource, select, compute}) {
  const namespace = digest([SUMMARY_FORMAT, PAIRS_FORMAT, owner, resource]);
  const interval = Number(env.SUMMARY_MIN_INTERVAL ?? 60) * 1000;
  const stats = resource === 'stats';
  const pairs = resource === 'pairs';
  const snapshot = await read(pool, select, 'REPEATABLE READ');
  const {status, revision, identity} = snapshot;
  const key = digest(identity);
  const target = API_VERSION + '/projections/' + namespace + '/' + key.slice(0, 2);
  const cached = await store.getWithMetadata(target, {type: 'json'});
  const matches = cached?.metadata.key === key;
  const answer = (value) => ({snapshot, value});
  if (matches && cached.metadata.revision === revision) return answer(cached.data);

  // A new successful attempt, a different selection, and completion
  // always bypass the interval. Zoom requires an exact revision.
  const polled = status.status === 'running' &&
    now() - Date.parse(status.updated_at) <= STALE_MS - POLL_MARGIN_MS;
  const reusable = !pairs && matches && polled;
  if (reusable && now() - Date.parse(cached.metadata.computed_at) < interval)
    return answer(cached.data);

  const build = async (connection, current) => {
    const computed_at = new Date(now()).toISOString();
    return {...await compute(connection, current), computed_at, revision: current.revision,
      state: current.status.state};
  };
  if (waitUntil && (stats || reusable)) {
    waitUntil(refreshScope(store, key, target, cached, () =>
      read(pool, async (connection) => {
        const current = await select(connection);
        if (digest(current.identity) !== key) return null;
        return build(connection, current);
      }, 'REPEATABLE READ'), now));
    return answer(reusable ? cached.data : null);
  }

  // The identity lookup above predates the slot read. Compute only in
  // a snapshot taken after observing the ETag, just like a background
  // refresh. If membership changed, answer without writing the old slot.
  return read(pool, async (client) => {
    const current = await select(client);
    const same = digest(current.identity) === key;
    if (same && matches && cached.metadata.revision === current.revision)
      return {snapshot: current, value: cached.data};
    const value = await build(client, current);
    if (same) await storeScope(store, key, target, value, cached);
    return {snapshot: current, value};
  }, 'REPEATABLE READ');
}

// Explicit project filters can exceed the physical summary's subset
// limit. Read only the card statistics and use the bounded projection
// cache, leaving the physical summary and pairs cache untouched.
async function filteredStats({pool, store, key, rid, query, env, now, waitUntil}) {
  const selected = query.getAll('group');
  const program = query.get('level') === 'program';
  const {snapshot, value} = await cachedProjection({
    pool, store, env, now, waitUntil, owner: ['physical', rid, program], resource: 'stats',
    async select(client) {
      const current = await currentRun(client, key, rid);
      const all = await runGroups(client, current.id);
      const groups = all.filter((group) => selected.includes(group.key));
      if (!groups.length) throw new HttpError(404, 'Unknown group');
      const status = {...current, ...runStatus(current, now())};
      return {
        all, groups, status, revision: current.revision,
        identity: [key, status.state, groups.map((g) => g.id), all.length],
      };
    },
    async compute(client, {status, groups, all}) {
      const input = await readInput(client, status, groups.map((g) => [g.id, g.key, g.name]),
        program, 'stats');
      const comparisons = [];
      await appendStats(comparisons, input);
      const progress = await runProgress(client, status, groups, groups.length === all.length);
      return {...deviceStats({groups: input.groups, comparisons}), ...progress};
    },
  });
  return json({
    rid: snapshot.status.id, ...snapshot.status, group_keys: snapshot.all.map((g) => g.key),
    ...(value ? {summary: value} : {pending: true}),
  });
}

// Physical records can be immutable. A logical URL can gain a new attempt
// even after every device completed, so always re-resolve its membership.
async function deviceResponse(pool, store, key, resource, query, env, now, waitUntil) {
  const project = query.get('project');
  const stats = resource === 'stats';
  const pairs = resource === 'pairs';
  const program = query.get('level') === 'program';
  const requested = query.getAll('device');
  const selected = query.getAll('group');
  const offset = nonNegativeInteger(query.get('offset'), 0, 'offset');
  async function select(client) {
    const attempts = await attemptRows(client, project, now(), key);
    if (!attempts.length) throw new HttpError(404, 'Unknown logical run');
    const run = deviceRun(attempts);
    const devices = run.devices.filter((d) => !requested.length || requested.includes(d.key));
    if (!devices.length) throw new HttpError(404, 'Unknown device');
    const baseline = !stats && devices.length > 1 && (!pairs || query.get('chart') === 'speedup')
      ? (devices.find((d) => d.key === query.get('baseline')) ?? devices[0]).key : null;
    const sources = devices.map(({key: device, result}) => ({
      device, result, key: result.key,
      groups: selectedGroups(result, selected, stats).map(({id, key, name}) => [id, key, name]),
    }));
    const revision = digest(devices.map(({result, progress}) =>
      [result.id, result.revision, progress.id, progress.revision]));
    if (pairs && offset && query.get('revision') !== revision)
      throw new HttpError(503, 'The run changed; start over');
    const identity = [baseline,
      sources.map(({device, result, groups}) => [device, result.id, result.state, groups.map(([id]) => id)]),
      devices.map(({progress}) => [progress.id, progress.state, progress.ended,
        selectedGroups(progress, selected, false).map((g) => g.id)])];
    return {run, devices, sources, baseline, revision, identity, status: deviceStatus(devices)};
  }
  async function compute(client, {devices, sources, baseline, revision}) {
    const input = {overview: true, groups: [], comparisons: []};
    for (const source of sources) {
      const data = await readInput(client, source.result, source.groups, program, stats ? 'stats' : 'device');
      await appendDevice(input, source, data, stats);
    }
    const speed = baseline && speedups(input, baseline);
    if (pairs) {
      const pages = pairPages(buildPairs(speed || input), {revision, key}, PAGE_BYTES,
        Number(env.PAIRS_MAX_BYTES ?? PAIRS_MAX_BYTES));
      return pages ? {pages} : {too_large: true};
    }
    const progress = await deviceProgress(client, devices, selected);
    return stats ? {...deviceStats(input), ...progress} : deviceSummary(input, speed, progress);
  }
  const {snapshot, value} = await cachedProjection({
    pool, store, env, now, waitUntil, owner: ['logical', project, key, program], resource, select, compute,
  });
  if (pairs) {
    if (value.too_large) throw new HttpError(413, 'Full data too large; the summary keeps its sample');
    const page = value.pages.find((page) => page.offset === offset);
    if (!page) throw new HttpError(400, 'Invalid offset');
    return json(page);
  }
  const {run, sources, status, revision} = snapshot;
  if (stats) return json({
    key, rid: run.id, revision, ...status,
    group_keys: sources.flatMap(({device, result}) =>
      result.groups.map((g) => JSON.stringify([device, g.key]))),
    ...(value ? {summary: value} : {pending: true}),
  });
  const [item] = await rows(pool, 'SELECT key, name FROM cr.projects WHERE key = $1', [project]);
  return json({project: item, run, summary: value});
}

// Full-resolution dispatch explorer. Keep the large per-curve parameter
// objects out of the per-X arrays, and both out of the normal manifest.
// Only a benchmark with one ns reference and one ns prediction qualifies.
const timingSources = `
  SELECT b.id AS benchmark_id, b.key AS benchmark, b.scaling_param,
    min(s.id) FILTER (WHERE s.role = 'hardware_measurement') AS hw,
    min(s.id) FILTER (WHERE s.role = 'simulator_output') AS sim
  FROM cr.benchmarks b JOIN cr.series s ON b.id = s.benchmark_id
  WHERE b.run_id = $1 AND s.unit = 'ns'
  GROUP BY b.id
  HAVING count(*) FILTER (WHERE s.role = 'hardware_measurement') = 1
     AND count(*) FILTER (WHERE s.role = 'simulator_output') = 1`;

async function dispatchSnapshot(pool, key, query) {
  return read(pool, async (client) => {
    const run = await currentRun(client, key, query.get('rid'));
    const ids = [run.id];
    const details = query.has('plot');
    let data;
    if (details) {
      // Look up all sibling kernels of this program, including invisible
      // sources. A matching X may contain a different subset of kernels.
      const plot = query.get('plot'), x = query.get('x');
      if (!/^\d{1,18}$/.test(plot) || !x || !Number.isFinite(Number(x)))
        throw new HttpError(400, 'Invalid configuration');
      data = await rows(client, `WITH sources AS (${timingSources}),
        layout AS (SELECT id, group_id, benchmark_id, kernel, ${programParamsSQL} AS fixed
          FROM cr.plots WHERE run_id = $1)
        SELECT p.id, l.kernel, p.launch, h.value AS hardware, s.value AS simulation,
               coalesce(s.state, h.state) AS state, coalesce(s.reason, h.reason) AS reason
        FROM layout q JOIN layout l USING (group_id, benchmark_id, fixed)
        JOIN sources t ON t.benchmark_id = l.benchmark_id
        JOIN cr.points p ON p.plot_id = l.id AND p.x = $3
        LEFT JOIN cr.observations h ON h.point_id = p.id AND h.series_id = t.hw
        LEFT JOIN cr.observations s ON s.point_id = p.id AND s.series_id = t.sim
        WHERE q.id = $2 AND p.id > $4
        ORDER BY p.id LIMIT 1001`, [...ids, plot, Number(x), nonNegativeInteger(query.get('after'), 0, 'after')]);
    } else if (query.has('layout')) {
      data = await rows(client, `WITH sources AS (${timingSources})
        SELECT min(pl.id) AS plot, g.key AS group_key, t.benchmark, t.scaling_param, ${programParamsSQL} AS fixed
        FROM cr.plots pl JOIN sources t USING (benchmark_id) JOIN cr.groups g ON g.id = pl.group_id
        WHERE pl.run_id = $1 GROUP BY g.id, t.benchmark, t.scaling_param, ${programParamsSQL}
        LIMIT 100001`, ids);
      data = Object.fromEntries(data.map((r) => [r.plot, [r.group_key, r.benchmark, r.scaling_param, r.fixed]]));
    } else {
      // Use the same normalized parameter identity as programAccumulator.
      // Incomplete sums stay null. Keep verification failures out of scoring
      // even if a producer preserved their numeric timing for diagnosis.
      const configs = await rows(client, `WITH sources AS (${timingSources}),
        layout AS (SELECT id, benchmark_id, min(id) OVER (
          PARTITION BY group_id, benchmark_id, ${programParamsSQL}) AS program_id
          FROM cr.plots WHERE run_id = $1)
        SELECT l.program_id, p.x, count(*)::int AS calls,
          CASE WHEN count(h.value) = count(*) THEN sum(h.value ORDER BY p.id) END AS hardware,
          CASE WHEN count(s.value) = count(*) THEN sum(s.value ORDER BY p.id) END AS simulation,
          coalesce(max(s.state) FILTER (WHERE s.state NOT IN ('queued','running')),
                   max(h.state) FILTER (WHERE h.state NOT IN ('queued','running')),
                   CASE WHEN bool_or(s.state = 'running' OR h.state = 'running') THEN 'running'
                        WHEN bool_or(s.state = 'queued' OR h.state = 'queued') THEN 'queued' END) AS state
        FROM layout l JOIN sources t USING (benchmark_id)
        JOIN cr.points p ON p.plot_id = l.id
        LEFT JOIN cr.observations h ON h.point_id = p.id AND h.series_id = t.hw
        LEFT JOIN cr.observations s ON s.point_id = p.id AND s.series_id = t.sim
        GROUP BY l.program_id, p.x ORDER BY l.program_id, p.x LIMIT 100001`, ids);
      if (configs.length > 100000) throw new HttpError(413, 'Too many configurations for the dispatch explorer');
      data = configs.map((r) => [Number(r.program_id), r.x, r.calls, r.hardware, r.simulation, r.state]);
    }
    const next = details && data.length > 1000 ? data[999].id : null;
    if (next) data.length = 1000;
    const body = {revision: run.revision, data, next};
    if (encoder.encode(JSON.stringify(body)).length > PAGE_BYTES)
      throw new HttpError(413, 'Dispatch snapshot too large');
    return json(body);
  }, 'REPEATABLE READ');
}

export async function handleApi(
  request,
  {pool, store, env = {}, now = () => Date.now(), waitUntil = null},
) {
  try {
    if (request.method !== 'GET') throw new HttpError(405, 'GET only');
    const url = new URL(request.url);
    if (url.pathname === `/api/${API_VERSION}/projects`) return await listProjects(pool);
    const prefix = `/api/${API_VERSION}/runs`;
    if (url.pathname !== prefix && !url.pathname.startsWith(prefix + '/'))
      throw new HttpError(404, 'Not found');
    const parts = url.pathname
      .slice(prefix.length)
      .split('/')
      .filter(Boolean)
      .map((part) => {
        try {
          return decodeURIComponent(part);
        } catch {
          throw new HttpError(400, 'Invalid path');
        }
      });
    const query = url.searchParams;
    if (parts.length === 0) return await listRuns(pool, query.get('project'), now);
    const [key, resource, ...rest] = parts;
    if (resource === undefined) return await manifest(pool, key, now);
    if (resource === 'dispatch' && rest.length === 0)
      return await dispatchSnapshot(pool, key, query);
    if (resource === 'timing' && rest.length === 0)
      return await read(pool, async (client) => {
        const run = await currentRun(client, key, query.get('rid'));
        const [result] = await rows(client,
          'SELECT document FROM cr.run_timings WHERE run_id = $1', [run.id]);
        if (!result) throw new HttpError(404, 'No timing snapshot');
        return json(result.document);
      }, 'REPEATABLE READ');
    if (query.has('project') && !rest.length && ['summary', 'stats', 'pairs'].includes(resource))
      return await deviceResponse(pool, store, key, resource, query, env, now, waitUntil);
    if (resource === 'summary' && rest.length === 0)
      return await summaryResponse(pool, store, key, query, env, now, waitUntil);
    if (resource === 'stats' && rest.length === 0)
      return await statsResponse(pool, store, key, query, env, now, waitUntil);
    if (resource === 'pairs' && rest.length === 0)
      return await pairsResponse(pool, store, key, query, env, now);
    if (resource === 'plots' && rest.length === 0)
      return await plotPage(pool, key, query, env);
    if (resource === 'points' && rest.length === 2)
      return await singlePoint(pool, key, query, rest[0], rest[1]);
    if (resource === 'launches' && rest.length === 2)
      return await launchPage(pool, key, query, rest[0], rest[1]);
    throw new HttpError(404, 'Not found');
  } catch (error) {
    if (error instanceof HttpError)
      return json({error: error.message}, {status: error.status});
    console.error(error);
    return json({error: 'Internal error'}, {status: 500});
  }
}
