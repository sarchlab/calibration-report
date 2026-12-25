// @vitest-environment node
// Database and read-API tests. They need a disposable Postgres 17 database:
// CR_TEST_DSN=postgresql://... npm test   (the schema cr is dropped and recreated)
// CR_PYTHON names a Python with psycopg 3 for the import tests (default python3).
import {execFileSync} from 'node:child_process';
import {mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import pg from 'pg';
import {afterAll, beforeAll, describe, expect, it, vi} from 'vitest';
import {handleApi, LEASE_MS, POLL_MARGIN_MS} from '../netlify/lib/api.js';
import {runCsv} from '../site/csv.js';
import {
  gaussianPoints,
  hwOf,
  launchReport,
  nwBenchmark,
  nwPoints,
  simOf,
  sradPoints,
} from './launch-fixture.js';
import {
  comparisonPairs,
  groupCharts,
  promotedRows,
  summedRows,
  errorPercentiles,
  errorStats,
  decodeSamples,
  indexReport,
  PAIRS_FORMAT,
  pearsonCorrelations,
  rankPairs,
  rankingStats,
  relabelPairs,
  RUN_IDLE_MS,
  summaryCharts,
  mergeUnitTotals,
  rowMarks,
  STALE_MS,
  SUM_REASONS,
  SUMMARY_FORMAT,
  unitErrorTotals,
  weightedCharts,
  weightedFromPairs,
  OUTLIER_DOTS,
} from '../site/model.js';

const dsn = process.env.CR_TEST_DSN;
const migration = readFileSync(
  new URL(
    '../netlify/database/migrations/0001_calibration_reports.sql',
    import.meta.url,
  ),
  'utf8',
);
const projectMigration = readFileSync(
  new URL('../netlify/database/migrations/0002_projects.sql', import.meta.url),
  'utf8',
);
const pointsMigration = readFileSync(
  new URL('../netlify/database/migrations/0003_declared_points.sql', import.meta.url),
  'utf8',
);
const headlineMigration = readFileSync(
  new URL('../netlify/database/migrations/0004_headline_groups.sql', import.meta.url),
  'utf8',
);
const launchMigration = readFileSync(
  new URL('../netlify/database/migrations/0006_launches.sql', import.meta.url),
  'utf8',
);
const example = JSON.parse(
  readFileSync(new URL('../examples/data.json', import.meta.url), 'utf8'),
);

// Netlify Blobs stand-in with the conditional writes the summary cache uses.
function memoryStore() {
  const entries = new Map();
  let version = 0;
  return {
    entries,
    async getWithMetadata(key) {
      const entry = entries.get(key);
      return entry ? structuredClone(entry) : null;
    },
    async setJSON(key, data, {metadata, onlyIfMatch, onlyIfNew} = {}) {
      const current = entries.get(key);
      if ((onlyIfNew && current) || (onlyIfMatch && current?.etag !== onlyIfMatch))
        return {modified: false};
      const etag = String(++version);
      entries.set(key, {data: structuredClone(data), metadata, etag});
      return {modified: true, etag};
    },
  };
}

// A report with two groups, three benchmarks, untagged series, statuses and
// enough comparisons that summary charts are sampled.
function syntheticReport(points = 4800) {
  const benchmarks = {
    gemm: {
      scaling_param: 'size',
      params: {size: {unit: 'elements'}, launch: {unit: ''}},
      values: {
        hw: {name: 'GPU time', unit: 'ns', role: 'hardware_measurement'},
        sim: {name: 'Simulated time', unit: 'ns', role: 'simulator_output'},
        note: {name: 'Other metric', unit: 'ops'},
      },
    },
    fft: {
      scaling_param: 'n',
      params: {n: {unit: ''}},
      values: {
        hw: {name: 'GPU time', unit: 'ns', role: 'hardware_measurement'},
        sim: {name: 'Simulated time', unit: 'ns', role: 'simulator_output'},
      },
    },
    bw: {
      scaling_param: 'bytes',
      params: {bytes: {unit: 'B'}, stride: {unit: 'B'}},
      values: {
        hwbw: {name: 'GPU bandwidth', unit: 'GB/s', role: 'hardware_measurement'},
        simbw: {name: 'Simulated bandwidth', unit: 'GB/s', role: 'simulator_output'},
      },
    },
  };
  let seed = 7;
  const random = () => ((seed = (seed * 48271) % 2147483647) / 2147483647);
  const data = [];
  for (let i = 0; i < points; i++) {
    const group = i % 2 === 0 ? 'a' : 'b';
    const benchmark = ['gemm', 'fft', 'bw'][i % 3];
    const x = 2 ** (1 + Math.floor(i / 9) % 20) + Math.floor(i / 180);
    const actual = Math.round(1000 + random() * 1e6);
    const prediction = Math.round(actual * (0.5 + random()));
    const point = {group, benchmark, x, non_scaling_params: {}, values: {}};
    if (benchmark === 'gemm') {
      point.non_scaling_params = {launch: 'k' + (i % 5)};
      point.values = {hw: actual, sim: i % 17 === 0 ? null : prediction, note: i};
      if (i % 17 === 0)
        point.statuses = {sim: {state: 'timeout', reason: 'took too long'}};
    } else if (benchmark === 'fft') {
      point.values = {hw: actual, sim: prediction};
    } else {
      point.non_scaling_params = {stride: (i % 4) * 64};
      point.values = {hwbw: actual / 1000, simbw: prediction / 1000};
      if (i % 29 === 0) {
        point.values = {hwbw: null};
        point.statuses = {hwbw: {state: 'queued'}};
      }
    }
    data.push(point);
  }
  // Disambiguate repeated (group, benchmark, params, x).
  const seen = new Set();
  const unique = data.filter((point) => {
    const key = JSON.stringify([
      point.group,
      point.benchmark,
      point.non_scaling_params,
      point.x,
    ]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return {
    report: {
      title: 'Synthetic calibration',
      description: 'Generated for tests.',
      live: false,
      groups: {a: {name: 'Device A'}, b: {name: 'Device B'}},
    },
    progress: {total: unique.length, completed: unique.length, running: 0},
    benchmarks,
    data: unique,
  };
}

function importReport(report, key, live = false) {
  const dir = mkdtempSync(join(tmpdir(), 'cr-'));
  const file = join(dir, 'data.json');
  writeFileSync(file, JSON.stringify(report));
  execFileSync(
    process.env.CR_PYTHON ?? 'python3',
    [
      'clients/python/calibration_report_writer.py',
      'import',
      file,
      '--run',
      key,
      '--dsn',
      dsn,
      ...(live ? ['--live'] : []),
    ],
    {stdio: 'pipe'},
  );
}

const timing0006 = {
  hw: {name: 'GPU time', unit: 'ns', role: 'hardware_measurement'},
  sim: {name: 'Simulated time', unit: 'ns', role: 'simulator_output'},
};

describe.skipIf(!dsn)('hosted backend', () => {
  let pool;
  const sql = (text, values) => pool.query(text, values);
  const call = (fn, ...args) =>
    sql(
      `SELECT cr.${fn}(${args.map((_, i) => '$' + (i + 1)).join(', ')})`,
      args.map((arg) =>
        arg === null || typeof arg === 'string' ? arg : JSON.stringify(arg),
      ),
    );
  const open = (key, report = example.report, benchmarks = example.benchmarks, progress = example.progress) =>
    call('open_run', key, report, benchmarks, progress);
  const put = (key, points, progress = null) =>
    call('put_points', key, points, progress);
  const runOf = async (key) =>
    (await sql('SELECT * FROM cr.runs WHERE key = $1', [key])).rows[0];

  beforeAll(async () => {
    // The tables start nearly empty: once migration 0006 rewrites them (with
    // the pre-launch run in them), their statistics say so, and a pooled
    // connection would keep the generic sequential-scan plans it caches then
    // (foreign-key checks, put_points lookups) while the tests grow the
    // tables by thousands of rows, making each write slower than the last.
    // Production tables are large, and an empty table is planned as before.
    pool = new pg.Pool({connectionString: dsn, options: '-c plan_cache_mode=force_custom_plan'});
    await sql('DROP SCHEMA IF EXISTS cr CASCADE');
    await sql(migration);
    await open('mgpusim.pre-migration');
    await sql(projectMigration);
    await sql(pointsMigration);
    await open('mgpusim.pre-headline');
    await sql(headlineMigration);
    await sql(readFileSync(new URL('../netlify/database/migrations/0005_run_short_label.sql', import.meta.url), 'utf8'));
    // A run written before launches were a point property keeps `launch` as
    // a parameter.
    await open('mgpusim.pre-launch');
    await put('mgpusim.pre-launch', example.data.slice(0, 3));
    await sql(launchMigration);
    await sql(readFileSync(new URL('../netlify/database/migrations/0007_device_attempts.sql', import.meta.url), 'utf8'));
    await call('open_run', 'before-0008', example.report, example.benchmarks,
      example.progress, 'unassigned', 'study', 'Atlas');
    await sql(readFileSync(new URL('../netlify/database/migrations/0008_validate_device_attempts.sql', import.meta.url), 'utf8'));
    await sql(readFileSync(new URL('../netlify/database/migrations/20261225131000_divide_by_x.sql', import.meta.url), 'utf8'));
    await sql(readFileSync(new URL('../netlify/database/migrations/20261225144500_display_level.sql', import.meta.url), 'utf8'));
    await sql(readFileSync(new URL('../netlify/database/migrations/20261225171500_run_timings.sql', import.meta.url), 'utf8'));
  });
  afterAll(() => pool?.end());

  it('lists every configuration and its individual launches, including incomplete sums', async () => {
    const unavailable = (n, k) => n === 48 && k === 2 ? {state: 'timeout'} : null;
    const input = launchReport([...nwPoints({unavailable}), ...sradPoints({sizes: [128], iterations: [501]})]);
    const key = 'dispatch-index';
    await open(key, input.report, input.benchmarks);
    await put(key, input.data);
    const run = await runOf(key);
    const get = async (query = '') => {
      const result = await handleApi(new Request('http://localhost/api/v1/runs/' + key +
        '/dispatch?rid=' + run.id + query), {pool});
      expect(result.status).toBe(200);
      return result.json();
    };
    const {data: layout} = await get('&layout=1');
    const {data, revision} = await get();
    expect(revision).toBe(Number(run.revision));
    expect(data).toHaveLength(7);
    expect(data.reduce((n, row) => n + row[2], 0)).toBe(input.data.length);
    expect(data.filter((r) => r[5] === 'timeout')).toHaveLength(2);
    for (const [plot, x, calls, hw, sim, state] of data) {
      const [group, benchmark, scaling, params] = layout[plot];
      const raw = input.data.filter((r) => r.benchmark === benchmark && r.group === group && r.x === x &&
        r.non_scaling_params.penalty === params.penalty);
      expect(scaling).toBe(input.benchmarks[benchmark].scaling_param);
      expect(hw).toBe(raw.reduce((s, r) => s + r.values.hw, 0));
      expect(sim).toBe(x === 48 ? null : raw.reduce((s, r) => s + r.values.sim, 0));
      expect(state).toBe(x === 48 ? 'timeout' : null);
      const path = '&plot=' + plot + '&x=' + x;
      const details = await get(path);
      if (calls > 1000) {
        const tail = await get(path + '&after=' + details.next);
        expect(tail.next).toBeNull();
        details.data.push(...tail.data);
      }
      expect(details.data.map((r) => [r.kernel, r.launch, r.hardware]))
        .toEqual(raw.map((r) => [r.launch.kernel, r.launch.index, r.values.hw]));
    }
    await sql('DELETE FROM cr.runs WHERE key = $1', [key]);
  });

  it('round-trips a timing snapshot without changing progress or launch data', async () => {
    const timing = JSON.parse(readFileSync(new URL('../site/timing/pilot.json', import.meta.url), 'utf8'));
    const key = 'timing-snapshot';
    const get = (suffix = '') => handleApi(new Request('http://localhost/api/v1/runs/' + key + suffix), {pool});
    await open(key);
    const before = await runOf(key);
    const path = '/timing?rid=' + before.id;
    expect((await get(path)).status).toBe(404);
    expect(await (await get()).json()).not.toHaveProperty('has_timing');
    const client = await pool.connect();
    try {
      await client.query('SET ROLE cr_ingest');
      for (let i = 0; i < 2; i++)
        await client.query('SELECT cr.put_timing($1, $2)', [key, timing]);
    } finally {
      await client.query('RESET ROLE');
      client.release();
    }
    expect(await runOf(key)).toEqual(before);
    expect(await (await get()).json()).toMatchObject({has_timing: true});
    expect(await (await get(path)).json()).toEqual(timing);
    expect((await get('/timing?rid=0')).status).toBe(409);
    await expect(call('put_timing', key, {...timing, version: 2})).rejects.toThrow();
    await call('finish_run', key, 'completed');
    await expect(call('put_timing', key, timing)).rejects.toThrow(/completed/);
    await sql('DELETE FROM cr.runs WHERE key = $1', [key]);
    expect((await sql('SELECT 1 FROM cr.run_timings WHERE run_id = $1', [before.id])).rows).toEqual([]);
    importReport({...example, timing}, key);
    expect((await get(path)).status).toBe(409);
    expect(await (await get('/timing?rid=' + (await runOf(key)).id)).json()).toEqual(timing);
    await sql('DELETE FROM cr.runs WHERE key = $1', [key]);
  });

  describe('project catalog', () => {
    it('preserves 0007 identities and both writer grants while allowing legacy assignment', async () => {
      const client = await pool.connect();
      const args = [example.report, example.benchmarks, example.progress].map((v) => JSON.stringify(v));
      await open('unassigned-legacy');
      const before = await runOf('before-0008');
      try {
        await client.query('SET ROLE cr_ingest');
        const query = (key, rest) => client.query(
          `SELECT cr.open_run($1, $2, $3, $4, ${rest})`, [key, ...args],
        );
        await query('before-0008', "'unassigned', 'study', 'Atlas'");
        await expect(query('before-0008', "'mgpusim'")).rejects.toThrow(/belongs to another project/);
        await query('unassigned-legacy', "'mgpusim'");
      } finally {
        await client.query('RESET ROLE');
        client.release();
      }
      expect(await runOf('before-0008')).toEqual(before);
      expect((await runOf('unassigned-legacy')).project_key).toBe('mgpusim');
      const functions = await sql(`SELECT pronargs, proacl::text AS grants FROM pg_proc
        WHERE pronamespace = 'cr'::regnamespace AND proname = 'open_run' AND pronargs IN (5,7)`);
      expect(functions.rows).toHaveLength(2);
      for (const {grants} of functions.rows) {
        expect(grants).toContain('cr_ingest=X');
        expect(grants).not.toMatch(/[{,]=X/);
      }
    });

    it('backfills known runs, keeps four-argument clients working and enforces project ownership', async () => {
      expect((await runOf('mgpusim.pre-migration')).project_key).toBe('mgpusim');
      await open('old-project-client');
      expect((await runOf('old-project-client')).project_key).toBe('unassigned');
      const openProject = (project) =>
        call('open_run', 'explicit-project', example.report, example.benchmarks, example.progress, project);
      await openProject('poros');
      await openProject('poros');
      await expect(openProject('mgpusim')).rejects.toThrow(/belongs to another project/);
      await expect(openProject('unknown')).rejects.toThrow(/unknown project/);

      const get = async (path) => {
        const result = await handleApi(new Request('http://localhost/api/v1/' + path), {pool});
        return result.json();
      };
      expect(await get('projects')).toContainEqual({key: 'poros', name: 'Poros', runs: 1});
      expect(await get('runs?project=poros')).toMatchObject({
        project: {key: 'poros', name: 'Poros'}, runs: [{key: 'explicit-project'}],
      });
      expect(await get('runs/explicit-project')).toMatchObject({project: {key: 'poros', name: 'Poros'}});
    });
  });

  describe('logical device runs', () => {
    const store = memoryStore();
    const get = async (path) => {
      const res = await handleApi(new Request('http://localhost/api/v1/' + path), {pool, store});
      const value = await res.json();
      expect(res.status, value.error).toBe(200);
      return value;
    };
    const report = {
      title: 'Trial', description: '', live: true,
      groups: {core: {name: 'Core', headline: true}, extra: {name: 'Extra'}},
    };
    const openAttempt = (key, device, logical = 'trial', bench = nwBenchmark) =>
      call('open_run', key, report, {work: bench}, {total: 1, completed: 0, running: 1},
        'devices', logical, device);
    const finish = (key, state = 'completed') => call('finish_run', key, state, null);
    const point = (hw, sim, index = 1, group = 'core') => ({
      group, benchmark: 'work', x: 100, non_scaling_params: {penalty: 2},
      launch: {kernel: 'main', index}, values: {hw, sim},
    });
    const read = (options = '', endpoint = 'summary', key = 'trial') =>
      get('runs/' + key + '/' + endpoint + '?project=devices&level=program' + options);

    beforeAll(async () => {
      await sql("INSERT INTO cr.projects VALUES ('devices', 'Devices')");
      for (const [device, hw, sim] of [['A', 6, 8], ['B', 3, 2], ['C', 6, 4]]) {
        const key = 'attempt-' + device;
        await openAttempt(key, device);
        await openAttempt(key, device);
        await expect(openAttempt(key, 'wrong')).rejects.toThrow(/different project/);
        await expect(openAttempt(key, device, 'wrong')).rejects.toThrow(/different project/);
        await put(key, [point(hw, sim), point(hw, sim, 2), point(hw, sim, 1, 'extra')]);
        await finish(key);
      }
    });

    it('keeps physical URLs, resolves one project run, and aggregates all selected observations', async () => {
      expect(await get('projects')).toContainEqual({key: 'devices', name: 'Devices', runs: 1});
      const page = await get('runs?project=devices');
      expect(page.runs).toHaveLength(3);
      expect(page.project_runs.map((r) => r.key)).toEqual(['trial']);
      expect(await get('runs/attempt-A')).toMatchObject({logical_run: 'trial', device_key: 'A'});
      expect((await read('', 'stats')).summary).toMatchObject({
        count: 3, program_progress: {completed: 6}, point_progress: {completed: 9},
      });
      const {summary} = await read();
      expect(summary.count).toBe(6);
      expect(summary.speedup.count).toBe(4);
      expect(decodeSamples(summary).pairs.map((p) => p.point.device)).toEqual(
        expect.arrayContaining(['A', 'B', 'C']));
      const selected = (await read('&device=A&group=core')).summary;
      expect(selected.count).toBe(1);
      expect(selected.speedup).toBeUndefined();
      expect(selected.program_progress.completed).toBe(1);
      expect(decodeSamples(selected).pairs[0]).toMatchObject({actual: 12, prediction: 16});
    });

    it('matches complete workloads, reverses ratios, and keeps full zoom data at the same revision', async () => {
      const {summary} = await read('&group=core');
      expect(summary.speedup.stats).toEqual([
        ['Mean symmetric error', '100.00%'], ['Max symmetric error', '100.00%'], ['Direction accuracy', '50.00% (1/2)'],
      ]);
      expect(decodeSamples(summary.speedup).pairs).toMatchObject([
        {actual: 2, prediction: 4, point: {device: 'B'}},
        {actual: 1, prediction: 2, point: {device: 'C'}},
      ]);
      const zoom = await read('&group=core&chart=speedup', 'pairs');
      expect(zoom.revision).toBe(summary.revision);
      expect(decodeSamples(zoom)).toEqual(decodeSamples(summary.speedup));
      const reversed = (await read('&device=A&device=B&baseline=B&group=core')).summary.speedup;
      expect(decodeSamples(reversed).pairs[0]).toMatchObject({actual: 0.5, prediction: 0.25});
      const kernel = await get('runs/trial/summary?project=devices&group=core');
      expect(kernel.summary).toMatchObject({count: 6, speedup: {count: 4}});
    });

    it('keeps a successful result through a new live, stale and failed attempt, then replaces it on success', async () => {
      const current = async () => (await read('&device=A&group=core')).summary;
      await openAttempt('retry', 'A');
      await put('retry', [point(30, null)]);
      const live = await current();
      expect(live.count).toBe(1);
      expect(live.program_progress.queued).toBe(1);
      await sql("UPDATE cr.runs SET updated_at = now() - interval '25 hours' WHERE key = 'retry'");
      expect((await current()).program_progress.completed).toBe(1);
      await finish('retry', 'failed');
      expect((await current()).count).toBe(1);
      await openAttempt('retry-old', 'A');
      await openAttempt('retry-new', 'A');
      await put('retry-old', [point(100, 400)]);
      await put('retry-new', [point(50, 60)]);
      await finish('retry-new');
      await finish('retry-old');
      expect(decodeSamples(await current()).pairs[0]).toMatchObject({actual: 50, prediction: 60});
      expect((await get('runs/attempt-A')).state).toBe('completed');
    });

    it('retains the latest partial data for failed-only and stale-only devices at both levels', async () => {
      for (const [key, device] of [['partial-failed', 'A'], ['partial-stale', 'B']]) {
        await openAttempt(key, device, 'partial');
        await put(key, [point(10, 20), point(15, 15, 2), point(20, null, 1, 'extra')]);
      }
      await finish('partial-failed', 'failed');
      await sql("UPDATE cr.runs SET updated_at = now() - interval '25 hours' WHERE key = 'partial-stale'");
      const {run, summary} = await read('', 'summary', 'partial');
      expect(run.devices.map((d) => d.result.ended)).toEqual(['failed', 'stale']);
      expect(summary).toMatchObject({count: 2, speedup: {count: 1}, program_progress: {completed: 2}});
      expect((await read('', 'stats', 'partial')).summary.count).toBe(2);
      const kernel = await get('runs/partial/summary?project=devices');
      expect(kernel.summary).toMatchObject({count: 4, speedup: {count: 2}});
      expect(decodeSamples((await read('', 'pairs', 'partial'))).pairs).toHaveLength(2);
    });

    it('pairs a reported numeric value consistently with the physical charts and counts the status in progress', async () => {
      const key = 'status-bearing';
      await openAttempt(key, 'A', 'status-bearing');
      await put(key, [{...point(10, 15), statuses: {sim: {state: 'failed'}}}, point(5, 6, 2)]);
      await finish(key);
      const {id} = await get('runs/' + key);
      for (const level of ['program', 'kernel']) {
        const single = await get('runs/' + key + '/summary?rid=' + id + '&level=' + level);
        const logical = await get('runs/' + key + '/summary?project=devices&level=' + level);
        const filtered = await get('runs/' + key + '/stats?group=core&level=' + level);
        expect(single.count).toBe(level === 'program' ? 1 : 2);
        for (const view of [logical, filtered]) {
          expect(view.summary.count).toBe(single.count);
          expect(view.summary.stats).toEqual(single.stats);
          expect(view.summary.point_progress.failed).toBe(1);
        }
      }
    });

    it('rejects malformed device identities with field-specific ingest errors', async () => {
      for (const [project, logical, device, message] of [
        ['unknown', 'valid', 'Atlas', 'unknown project'],
        ['devices', 'valid', null, 'logical_run and device'],
        ['devices', null, 'Atlas', 'logical_run and device'],
        ['devices', '../invalid', 'Atlas', 'logical_run must'],
        ['devices', 'x'.repeat(201), 'Atlas', 'logical_run must'],
        ['devices', 'valid', '  ', 'device must'],
        ['devices', 'valid', 'é'.repeat(101), 'device must'],
        ['devices', 'valid', 'A\nB', 'device must'],
      ]) {
        const opened = call('open_run', 'invalid-identity', report, {work: nwBenchmark},
          example.progress, project, logical, device);
        await expect(opened).rejects.toMatchObject({code: '22023', message: expect.stringContaining(message)});
      }
      expect(await runOf('invalid-identity')).toBeUndefined();
    });

    it('validates before binding an attempt with malformed report or progress', async () => {
      const open = (metadata, progress) => call('open_run', 'invalid-attempt', metadata,
        {work: nwBenchmark}, progress, 'devices', 'invalid', 'A');
      await expect(open({...report, title: undefined}, {})).rejects.toMatchObject({code: '22023'});
      await expect(open(report, [])).rejects.toMatchObject({code: '22023'});
      expect(await runOf('invalid-attempt')).toBeUndefined();
    });

    it('does not publish an older snapshot over a newer synchronous projection', async () => {
      await openAttempt('racing-A', 'A', 'racing');
      await put('racing-A', [point(10, 12)]);
      const blobs = memoryStore();
      const load = async (store) => {
        const request = new Request('http://localhost/api/v1/runs/racing/summary?project=devices');
        const res = await handleApi(request, {pool, store, env: {SUMMARY_MIN_INTERVAL: 0}});
        expect(res.status).toBe(200);
        return (await res.json()).summary;
      };
      // Interleave a second write and read between the original reader's
      // membership lookup and its first Blob read.
      const interleaved = {
        ...blobs,
        async getWithMetadata(...args) {
          await put('racing-A', [{...point(25, 27), x: 101}]);
          expect((await load(blobs)).count).toBe(2);
          return blobs.getWithMetadata(...args);
        },
      };
      const result = await load(interleaved);
      expect(Array.from(blobs.entries.values())[0].data.count).toBe(2);
      expect(result.count).toBe(2);
    });

    it('drops a queued projection when its device membership changes before the lease', async () => {
      await openAttempt('queued-A', 'A', 'queued');
      await put('queued-A', [point(10, 12)]);
      const blobs = memoryStore();
      const store = {
        ...blobs,
        async getWithMetadata(key, options) {
          if (key.includes('/lease/')) await openAttempt('queued-B', 'B', 'queued');
          return blobs.getWithMetadata(key, options);
        },
      };
      const work = [];
      const request = new Request('http://localhost/api/v1/runs/queued/stats?project=devices');
      const res = await handleApi(request, {pool, store, waitUntil: (p) => work.push(p)});
      expect((await res.json()).pending).toBe(true);
      await Promise.all(work);
      expect(Array.from(blobs.entries.keys()).filter((key) => !key.includes('/lease/'))).toEqual([]);
      expect((await runOf('queued-B')).device_key).toBe('B');
    });

    it('keeps one Program sum across two cursor batches and all Kernel observations', async () => {
      const key = 'long-case';
      await openAttempt(key, 'A', key);
      await put(key, [point(2, 3)]);
      const attempt = await runOf(key);
      // Bulk-load 8,192 more calls of the same launch series.
      await sql(`WITH added AS (
          INSERT INTO cr.points (plot_id, group_id, benchmark_id, x, launch)
          SELECT id, group_id, benchmark_id, 100, idx FROM cr.plots
          CROSS JOIN generate_series(2, 8193) idx WHERE run_id = $1
          RETURNING id, benchmark_id
        )
        INSERT INTO cr.observations (point_id, benchmark_id, series_id, in_values, value)
        SELECT added.id, added.benchmark_id, s.id, true, CASE WHEN s.key = 'hw' THEN 2 ELSE 3 END
        FROM added JOIN cr.series s ON s.benchmark_id = added.benchmark_id`, [attempt.id]);
      await finish(key);
      const {summary} = await read('', 'summary', key);
      const physical = await get('runs/' + key + '/summary?level=program&rid=' + attempt.id);
      expect(summary.count).toBe(1);
      expect(summary.stats).toEqual(physical.stats);
      expect(decodeSamples(summary).pairs[0]).toMatchObject({actual: 8193 * 2, prediction: 8193 * 3});
      expect((await get('runs/' + key + '/stats?project=devices')).summary.count).toBe(8193);
    });

    it('leases cold cards, throttles active snapshots, and bypasses the throttle at completion', async () => {
      await openAttempt('refresh-A', 'A', 'refresh');
      await put('refresh-A', [point(10, 20)]);
      let time = Date.now();
      const work = [];
      const blobs = memoryStore();
      const load = async (resource) => {
        const request = new Request('http://localhost/api/v1/runs/refresh/' + resource +
          '?project=devices&level=program');
        const res = await handleApi(request, {
          pool, store: blobs, now: () => time, waitUntil: (p) => work.push(p),
        });
        expect(res.status).toBe(200);
        return res.json();
      };
      expect((await load('stats')).pending).toBe(true);
      await Promise.all(work.splice(0));
      const card = (await load('stats')).summary;
      const first = (await load('summary')).summary;
      expect(card.count).toBe(1);
      await put('refresh-A', [{...point(12, 14), x: 200}]);
      time += 15_000;
      expect((await load('stats')).summary.revision).toBe(card.revision);
      expect((await load('summary')).summary.revision).toBe(first.revision);
      expect(work).toHaveLength(0);
      time += 60_000;
      expect((await load('summary')).summary.count).toBe(1);
      await Promise.all(work.splice(0));
      expect((await load('summary')).summary.count).toBe(2);
      await put('refresh-A', [{...point(20, 40), x: 300}]);
      await finish('refresh-A');
      expect((await load('summary')).summary.count).toBe(3);
      expect((await load('stats')).pending).toBe(true);
      await Promise.all(work.splice(0));
      expect((await load('stats')).summary.count).toBe(3);
    });

    it('projects explicit legacy group subsets without growing the physical summary cache', async () => {
      const key = 'legacy-filtered';
      const groups = Object.fromEntries(['core', 'extra', 'a', 'b', 'c', 'd', 'e']
        .map((name) => [name, {name}]));
      await call('open_run', key, {...report, groups}, {work: nwBenchmark},
        {total: 2, completed: 0, running: 1}, 'devices');
      await put(key, [point(12, 14), point(18, 40, 1, 'extra')]);
      const before = store.entries.size;
      const stats = await get('runs/' + key + '/stats?level=program&group=core&group=a');
      expect(stats.summary).toMatchObject({count: 1, program_progress: {completed: 1}});
      expect(store.entries.size).toBe(before + 1);
      const [slot, record] = Array.from(store.entries).at(-1);
      expect(slot).toMatch(/^v1\/projections\/[a-f0-9]{64}\/[a-f0-9]{2}$/);
      // Same revision but a different selection evicted this slot.
      record.metadata.key = 'other selection';
      record.data.count = 0;
      const again = await get('runs/' + key + '/stats?level=program&group=core&group=a');
      expect(again.summary.count).toBe(1);
      expect(store.entries.size).toBe(before + 1);
    });

    it('opts in legacy keys only through explicit owner mapping while preserving old clients', async () => {
      const key = 'legacy-attempt';
      const openLegacy = () => call('open_run', key, report, {work: nwBenchmark},
        {total: 1, completed: 0, running: 1}, 'devices');
      await openLegacy();
      const before = await get('runs/' + key);
      await expect(openAttempt(key, 'board', 'mapped')).rejects.toThrow(/different project/);
      await sql(`UPDATE cr.runs SET logical_run = 'mapped', device_key = 'board'
        WHERE project_key = 'devices' AND key = $1 AND logical_run IS NULL`, [key]);
      await openLegacy();
      await put(key, [point(10, 20)]);
      await finish(key);
      await expect(openLegacy()).rejects.toThrow(/completed/);
      expect((await get('runs/' + key)).id).toBe(before.id);
      expect((await read('', 'summary', 'mapped')).summary.count).toBe(1);
    });

    it('matches group keys across labels, but separates units, kernel names and launch indices', async () => {
      for (const device of ['A', 'B', 'C', 'D', 'E']) {
        const key = 'identity-' + device;
        const metadata = structuredClone(report);
        metadata.groups.core.name = device + ' workload';
        const work = structuredClone(nwBenchmark);
        if (device === 'C') work.values.hw.unit = work.values.sim.unit = 'ms';
        await call('open_run', key, metadata, {work}, {total: 1, completed: 0, running: 1},
          'devices', 'identity', device);
        const row = point(20, 30, device === 'D' ? 2 : 1);
        if (device === 'E') row.launch.kernel = 'other';
        await put(key, [row]);
        await finish(key);
      }
      const {summary} = await get('runs/identity/summary?project=devices');
      expect(summary.count).toBe(5);
      expect(summary.speedup.count).toBe(1);
      expect(decodeSamples(summary.speedup).pairs[0].point.device).toBe('B');
      expect((await read('', 'summary', 'identity')).summary.speedup.count).toBe(3);
    });

    it('excludes incomplete programs, distinct exact fixed values and different axis units', async () => {
      for (const device of ['A', 'B', 'C', 'D']) {
        const key = 'match-' + device;
        const benchmark = structuredClone(nwBenchmark);
        if (device === 'C') benchmark.params.n.unit = 'bytes';
        await openAttempt(key, device, 'match', benchmark);
        const points = [point(20, 30), point(20, device === 'D' ? null : 30, 2)];
        await call('put_points', key, JSON.stringify(points).replaceAll('"penalty":2',
          device === 'B' ? '"penalty":9007199254740993' : '"penalty":9007199254740992'), null);
        await finish(key);
      }
      expect((await read('', 'summary', 'match')).summary).toMatchObject({count: 3, speedup: {count: 0}});
      const kernel = await get('runs/match/summary?project=devices');
      expect(kernel.summary).toMatchObject({count: 7, speedup: {count: 1}});
    });
  });

  describe('ingest functions', () => {
    it('stores a valid report and derives plot visibility', async () => {
      await open('valid');
      await put('valid', example.data);
      const plots = (await sql(`SELECT params, visible FROM cr.plots
        WHERE run_id = (SELECT id FROM cr.runs WHERE key = 'valid')`)).rows;
      expect(plots).toEqual([{params: {tmax: 10}, visible: true}]);
      const run = await runOf('valid');
      expect(run.state).toBe('running');
      expect(Number(run.revision)).toBe(2);
    });

    const point = example.data[0];
    const invalid = {
      'an undeclared group': {...point, group: 'nope'},
      'an undeclared benchmark': {...point, benchmark: 'nope'},
      'an undeclared series': {...point, values: {other: 1}},
      'empty values': {...point, values: {}},
      'a string value': {...point, values: {mi300x: '1'}},
      'an unknown point key': {...point, extra: 1},
      'a missing x': (({x, ...rest}) => rest)(point),
      'a missing non-scaling parameter': {...point, non_scaling_params: {}},
      'the scaling parameter as non-scaling': {
        ...point,
        non_scaling_params: {tmax: 10, size: 64},
      },
      'a non-scalar parameter value': {...point, non_scaling_params: {tmax: [1]}},
      'an oversize parameter value': {
        ...point,
        non_scaling_params: {tmax: 'x'.repeat(2100)},
      },
      'an unknown status state': {
        ...point,
        statuses: {mgpusim: {state: 'lost'}},
      },
      'an empty status reason': {
        ...point,
        statuses: {mgpusim: {state: 'failed', reason: ''}},
      },
    };
    for (const [name, bad] of Object.entries(invalid))
      it('rejects a point with ' + name, async () => {
        await expect(put('valid', [bad])).rejects.toThrow();
      });

    it('rejects invalid declarations', async () => {
      const {report, benchmarks, progress} = example;
      const bench = benchmarks.polybench_fdtd2d;
      const cases = [
        [{...report, title: ''}, benchmarks, progress],
        [(({live, ...r}) => r)(report), benchmarks, progress],
        [{...report, groups: {}}, benchmarks, progress],
        [report, {b: {...bench, scaling_param: 'missing'}}, progress],
        [report, {b: {...bench, values: {}}}, progress],
        [report, {b: {...bench, values: {s: {name: 'S', unit: '', role: 'other'}}}}, progress],
        [report, benchmarks, {...progress, total: -1}],
        [report, benchmarks, {total: 1, completed: 0}],
        [report, benchmarks, {...progress, extra: 1}],
        [report, {}, progress],
        [
          report,
          {
            b: {
              ...bench,
              params: Object.fromEntries(
                Array.from({length: 33}, (_, i) => ['p' + i, {unit: ''}]),
              ),
              scaling_param: 'p0',
            },
          },
          progress,
        ],
      ];
      for (const [i, args] of cases.entries())
        await expect(open('bad-' + i, ...args), 'case ' + i).rejects.toThrow();
      expect((await sql("SELECT count(*)::int AS n FROM cr.runs WHERE key LIKE 'bad-%'")).rows[0].n).toBe(0);
    });

    it('serializes concurrent first open_run calls for one key', async () => {
      const results = await Promise.all(
        Array.from({length: 6}, () => open('concurrent')),
      );
      expect(new Set(results.map((r) => r.rows[0].open_run)).size).toBe(1);
      const run = await runOf('concurrent');
      expect(Number(run.revision)).toBe(1);
    });

    it('applies the metadata-change rules', async () => {
      const {report, benchmarks, progress} = example;
      const bench = benchmarks.polybench_fdtd2d;
      await open('meta');
      await open('meta');
      expect(Number((await runOf('meta')).revision)).toBe(1);
      await open('meta', {...report, title: 'Renamed'});
      const renamed = await runOf('meta');
      expect([renamed.title, Number(renamed.revision)]).toEqual(['Renamed', 2]);
      // Stored entities may be omitted; new ones are appended.
      await open('meta', {...report, groups: {other: {name: 'Other'}}}, benchmarks);
      expect((await sql("SELECT count(*)::int AS n FROM cr.groups g JOIN cr.runs r ON r.id = g.run_id WHERE r.key = 'meta'")).rows[0].n).toBe(2);
      const rejected = [
        [{...report, groups: {mi300x: {name: 'Changed'}}}, benchmarks],
        [report, {polybench_fdtd2d: {...bench, params: {...bench.params, tmax: {unit: 'iterations'}}}}],
        [report, {polybench_fdtd2d: {...bench, params: {size: {unit: 'cells'}}}}],
        [report, {polybench_fdtd2d: {...bench, scaling_param: 'tmax'}}],
        [report, {polybench_fdtd2d: {...bench, values: {...bench.values, mgpusim: {...bench.values.mgpusim, name: 'Other'}}}}],
        [report, {other: {...bench, values: {mi300x: {name: 'MI300X kernel time', unit: 'us', role: 'hardware_measurement'}}}}],
      ];
      for (const [i, [r, b]] of rejected.entries())
        await expect(open('meta', r, b, progress), 'case ' + i).rejects.toThrow();
      // An untagged series name is part of its declaration, too.
      await open('meta', report, {u: {...bench, values: {plain: {name: 'A', unit: ''}}}});
      await expect(
        open('meta', report, {u: {...bench, values: {plain: {name: 'B', unit: ''}}}}),
      ).rejects.toThrow(/differs/);
    });

    it('accepts integral progress numbers in any JSON spelling', async () => {
      const {report, benchmarks} = example;
      // Raw JSON text, so 2.0 and 2e0 reach the database as written.
      const openRaw = (key, progress) =>
        sql('SELECT cr.open_run($1, $2, $3, $4::json)', [
          key, JSON.stringify(report), JSON.stringify(benchmarks), progress,
        ]);
      await openRaw('integral', '{"total": 2.0, "completed": 2e0, "running": 0}');
      for (const [i, progress] of [
        '{"total": 2.5, "completed": 0, "running": 0}',
        '{"total": -1, "completed": 0, "running": 0}',
        '{"total": "2", "completed": 0, "running": 0}',
        '{"total": 2, "completed": 1e-1, "running": 0}',
      ].entries())
        await expect(openRaw('fractional-' + i, progress)).rejects.toThrow(/non-negative integer/);
      expect((await sql("SELECT count(*)::int AS n FROM cr.runs WHERE key LIKE 'fractional-%'")).rows[0].n).toBe(0);
    });

    it('accepts a declared point total and rejects an invalid one', async () => {
      const {report, benchmarks} = example;
      const progress = (points) => ({total: 2, completed: 0, running: 0, points});
      await open('declared', report, benchmarks, progress(5));
      expect((await runOf('declared')).progress.points).toBe(5);
      for (const [i, points] of [-1, 1.5, '3', null].entries())
        await expect(open('declared-bad-' + i, report, benchmarks, progress(points))).rejects.toThrow(
          /progress\.points must be a non-negative integer/,
        );
      await expect(call('finish_run', 'declared', 'failed', progress(-1))).rejects.toThrow(/non-negative integer/);
      await call('finish_run', 'declared', 'failed', progress(7));
      expect((await runOf('declared')).progress.points).toBe(7);
    });

    it('caps the stored series of a benchmark after appends', async () => {
      const {report, progress} = example;
      const bench = example.benchmarks.polybench_fdtd2d;
      const series = (from, to) =>
        Object.fromEntries(
          Array.from({length: to - from}, (_, i) => ['v' + (from + i), {name: 'V' + (from + i), unit: 'ns'}]),
        );
      await open('cap', report, {c: {...bench, values: series(0, 40)}}, progress);
      await open('cap', report, {c: {...bench, values: series(40, 64)}}, progress);
      // A full redeclaration at 64 is accepted and changes nothing.
      await open('cap', report, {c: {...bench, values: series(0, 64)}}, progress);
      const before = await runOf('cap');
      await expect(
        open('cap', report, {c: {...bench, values: series(64, 65)}}, progress),
      ).rejects.toThrow(/more than 64 series/);
      expect(Number((await runOf('cap')).revision)).toBe(Number(before.revision));
      const count = await sql(
        "SELECT count(*)::int AS n FROM cr.series s JOIN cr.benchmarks b ON b.id = s.benchmark_id JOIN cr.runs r ON r.id = b.run_id WHERE r.key = 'cap'",
      );
      expect(count.rows[0].n).toBe(64);
    });

    it('compares parameter declarations exactly, in order', async () => {
      const {report, progress} = example;
      const bench = example.benchmarks.polybench_fdtd2d;
      const declared = {...bench, params: {size: {unit: 'cells'}, 'a=b': {unit: ''}}};
      await open('params', report, {p: declared}, progress);
      const before = Number((await runOf('params')).revision);
      for (const params of [
        {size: {unit: 'cells'}, a: {unit: 'b='}},
        {'a=b': {unit: ''}, size: {unit: 'cells'}},
      ])
        await expect(open('params', report, {p: {...declared, params}}, progress)).rejects.toThrow(
          /params differ/,
        );
      expect(Number((await runOf('params')).revision)).toBe(before);
    });

    it('finishes idempotently and reopens failed runs', async () => {
      await open('finish');
      await call('finish_run', 'finish', 'failed', null);
      await call('finish_run', 'finish', 'failed', null);
      await expect(put('finish', [])).rejects.toThrow(/failed, not running/);
      await open('finish');
      expect((await runOf('finish')).state).toBe('running');
      await call('finish_run', 'finish', 'completed', {total: 2, completed: 2, running: 0});
      const before = Number((await runOf('finish')).revision);
      await call('finish_run', 'finish', 'completed', null);
      expect(Number((await runOf('finish')).revision)).toBe(before);
      await expect(call('finish_run', 'finish', 'failed', null)).rejects.toThrow();
      await expect(open('finish')).rejects.toThrow(/completed/);
      await expect(call('heartbeat', 'finish')).rejects.toThrow();
    });

    it('replaces only the series named in a batch', async () => {
      await open('replace');
      await put('replace', [{...point, values: {mi300x: 1, mgpusim: null}, statuses: {mgpusim: {state: 'running'}}}]);
      await put('replace', [{...point, values: {mgpusim: 2}}]);
      const values = (
        await sql(
          `SELECT s.key, o.value, o.state FROM cr.observations o JOIN cr.series s ON s.id = o.series_id
           JOIN cr.points p ON p.id = o.point_id JOIN cr.plots pl ON pl.id = p.plot_id
           JOIN cr.runs r ON r.id = pl.run_id WHERE r.key = 'replace' ORDER BY s.key`,
        )
      ).rows;
      expect(values).toEqual([
        {key: 'mgpusim', value: 2, state: null},
        {key: 'mi300x', value: 1, state: null},
      ]);
    });

    it('limits cr_ingest to the four functions', async () => {
      const client = await pool.connect();
      try {
        await client.query('SET ROLE cr_ingest');
        await client.query("SELECT cr.heartbeat('valid')");
        await expect(client.query('SELECT * FROM cr.runs')).rejects.toThrow(/permission/);
        await expect(client.query("SELECT cr.fail('x')")).rejects.toThrow(/permission/);
        await expect(client.query("DELETE FROM cr.runs")).rejects.toThrow(/permission/);
      } finally {
        await client.query('RESET ROLE');
        client.release();
      }
    });
  });

  describe('read API over an imported report', () => {
    const report = syntheticReport();
    const store = memoryStore();
    const api = async (path, options = {}) => {
      const response = await handleApi(
        new Request('http://localhost/api/v1/runs' + path),
        {pool, store, env: {SUMMARY_MIN_INTERVAL: '60'}, ...options},
      );
      return {status: response.status, headers: response.headers, body: await response.json()};
    };
    let manifest;
    const index = indexReport(report.data, report.benchmarks);

    beforeAll(async () => {
      importReport(report, 'synthetic');
      manifest = (await api('/synthetic')).body;
    });

    it('lists runs', async () => {
      const {body, headers} = await api('');
      expect(body.map((run) => run.key)).toContain('synthetic');
      expect(headers.get('cache-control')).toBe('no-cache');
    });

    it('derives each run’s status from its stored state and last write', async () => {
      // Completed (`synthetic`), failed, running, and running without a
      // write for 25 hours.
      const small = {...report, data: report.data.slice(0, 20)};
      importReport(small, 'status-failed', true);
      await call('finish_run', 'status-failed', 'failed', null);
      importReport(small, 'status-running', true);
      importReport(small, 'status-stale', true);
      await sql(`UPDATE cr.runs SET updated_at = now() - interval '25 hours' WHERE key = 'status-stale'`);
      const expected = {
        synthetic: ['completed', 'finished', 'completed'],
        'status-failed': ['failed', 'finished', 'failed'],
        'status-running': ['running', 'running', null],
        'status-stale': ['running', 'finished', 'stale'],
      };
      const listed = new Map((await api('')).body.map((run) => [run.key, run]));
      for (const [key, [state, status, ended]] of Object.entries(expected)) {
        // The stored state stays; the shown status is added.
        expect(listed.get(key)).toMatchObject({state, status, ended});
        const manifest = (await api('/' + key)).body;
        expect(manifest).toMatchObject({state, status, ended});
        expect(manifest.report.live).toBe(status === 'running');
        const stats = await api('/' + key + '/stats', {waitUntil: null});
        expect(stats.body).toMatchObject({state, status, ended});
      }
      // Running for 24 hours less a millisecond after its last write, then
      // finished at exactly 24 hours.
      const written = Date.parse(listed.get('status-running').updated_at);
      const at = (ms) => api('/status-running', {now: () => written + ms});
      expect((await at(RUN_IDLE_MS - 1)).body).toMatchObject({status: 'running', ended: null});
      expect((await at(RUN_IDLE_MS)).body).toMatchObject({status: 'finished', ended: 'stale'});
      // A failed run reopened by a new job writes, so it shows running again.
      importReport(small, 'status-failed', true);
      expect((await api('/status-failed')).body).toMatchObject({state: 'running', status: 'running'});
    });

    it('locates a chart by its stable parameter identity', async () => {
      const first = report.data.find((point) => point.benchmark === 'gemm');
      const query = new URLSearchParams({
        rid: manifest.id,
        group: first.group,
        benchmark: first.benchmark,
        format: 4,
        limit: 1,
      });
      const {body: oldPage} = await api('/synthetic/plots?' + query);
      expect(oldPage.plots[0]).not.toHaveProperty('chart_key');
      query.set('links', '1');
      const {body} = await api('/synthetic/plots?' + query);
      expect(body.plots[0].chart_key).toEqual(expect.any(String));
      query.set('locate', body.plots[0].chart_key);
      expect(await api('/synthetic/plots?' + query)).toMatchObject({status: 200, body: {index: 0}});
      query.set('locate', JSON.stringify({launch: 'missing'}));
      expect(await api('/synthetic/plots?' + query)).toMatchObject({status: 404});
      query.set('locate', 'invalid JSON');
      expect(await api('/synthetic/plots?' + query)).toMatchObject({status: 400});
    });

    it('locates the chart of a point by its plot id and x', async () => {
      const group = report.data[0].group;
      const path = `/synthetic/plots?format=4&rid=${manifest.id}&group=${group}&benchmark=gemm`;
      const {body} = await api(path + '&links=1&offset=1&limit=1');
      const [plot] = body.plots;
      const point = (token) => api(path + '&point=' + encodeURIComponent(token));
      expect(await point(JSON.stringify([plot.id, plot.rows[0].x])))
        .toMatchObject({status: 200, body: {index: 1, chart_key: plot.chart_key}});
      // A plot of this run, but of another benchmark or group, is not found.
      const other = Object.keys(manifest.plots).find((key) => key !== group);
      const {body: elsewhere} = await api(
        `/synthetic/plots?format=4&rid=${manifest.id}&group=${other}&benchmark=gemm&limit=1`);
      expect(await point(JSON.stringify([elsewhere.plots[0].id, 1]))).toMatchObject({status: 404});
      expect(await point('[999999999,1]')).toMatchObject({status: 404});
      // Strictly [non-negative safe integer, finite number].
      for (const token of ['[{', '[1]', '["1",1]', '[1,"1"]', '[1.5,1]', '[-1,1]',
        '[9007199254740993,1]', '[1,1,1]', '{}', '[1,null]'])
        expect(await point(token)).toMatchObject({status: 400});
      // `locate` keeps its meaning when both are sent.
      expect(await api(path + '&locate=' + encodeURIComponent(plot.chart_key) + '&point=' +
        encodeURIComponent('[{'))).toMatchObject({status: 200, body: {index: 1}});
    });

    it('returns a data.json-shaped manifest with ordered arrays', () => {
      expect(manifest.state).toBe('completed');
      expect(manifest.report).toEqual({...report.report, live: false});
      expect(manifest.benchmarks).toEqual(report.benchmarks);
      expect(Object.keys(manifest.benchmarks.gemm.params)).toEqual(['size', 'launch']);
      expect(manifest.group_order).toEqual([...index.groups.keys()]);
      for (const [group, view] of index.groups)
        expect(
          manifest.plots[group].map(([b, count]) => [manifest.benchmark_keys[b], count]),
        ).toEqual(view.benchmarks.map((b) => [b.id, b.plots.length]));
    });

    it('pages plots with the rows the file viewer shows', async () => {
      const view = index.groups.get('a').benchmarks.find((b) => b.id === 'gemm');
      const rid = manifest.id;
      const {body, headers} = await api(
        `/synthetic/plots?format=4&rid=${rid}&group=a&benchmark=gemm&offset=1&limit=2`,
      );
      expect(headers.get('cache-control')).toContain('immutable');
      expect(body.total).toBe(view.plots.length);
      expect(body.next).toBeNull();
      const expected = view.plots.slice(1, 3).map((plot) => summedRows(plot.points));
      expect(body.plots.map((plot) => plot.rows)).toEqual(expected);
      // A continuation cursor resumes after the given row.
      const first = body.plots[0];
      const rest = await api(
        `/synthetic/plots?format=4&rid=${rid}&group=a&benchmark=gemm&offset=1&limit=2&after=${first.id}:${first.rows[0].x}`,
      );
      expect(rest.body.plots[0].rows).toEqual(first.rows.slice(1));
    });

    it('returns single points and rejects replaced run ids', async () => {
      const {body: page} = await api(`/synthetic/plots?format=4&rid=${manifest.id}&group=b&benchmark=gemm`);
      const plot = page.plots[0];
      const {body} = await api(`/synthetic/points/${plot.id}/${plot.rows[0].x}?rid=${manifest.id}`);
      expect(body.point).toEqual(plot.rows[0]);
      expect((await api(`/synthetic/plots?format=4&rid=999999&group=a&benchmark=gemm`)).status).toBe(409);
      expect((await api(`/unknown`)).status).toBe(404);
    });

    it('rejects plot pages of a missing or older format', async () => {
      const path = `/synthetic/plots?rid=${manifest.id}&group=a&benchmark=gemm`;
      for (const format of ['', '&format=1', '&format=2', '&format=3'])
        expect((await api(path + format)).status).toBe(400);
      expect((await api(path + '&format=4')).status).toBe(200);
    });

    it('computes exact summary statistics equal to the file viewer', async () => {
      const groupIds = manifest.group_ids;
      for (const [scope, pairs, overview] of [
        ['overview', index.pairs, true],
        ['group:' + groupIds.a, index.groups.get('a').pairs, false],
        ['group:' + groupIds.b, index.groups.get('b').pairs, false],
      ]) {
        const {body} = await api(`/synthetic/summary?rid=${manifest.id}&scope=${scope}`);
        expect(body.count).toBe(pairs.length);
        expect(body.stats).toEqual(errorStats(pairs));
        expect(body.percentiles).toEqual(errorPercentiles(pairs));
        for (const [unit, unitPairs] of Map.groupBy(pairs, (p) => p.unit)) {
          expect(body.scatter[unit].stats).toEqual([
            ...rankingStats(unitPairs),
            ...errorStats(unitPairs),
          ]);
          // Pearson's r and the rank card's ranks, as the file viewer computes them.
          expect(body.scatter[unit].pearson).toEqual(pearsonCorrelations(unitPairs));
          const ranked = summaryCharts(body).scatter.find((chart) => chart.unit === unit).ranked;
          expect(ranked.length).toBe(body.scatter[unit].sample.length);
          const id = (p) => JSON.stringify([p.point.benchmark, p.point.x, p.point.launch?.index ?? null,
            p.point.non_scaling_params ?? {}, p.actual, p.prediction]);
          const exact = new Map(rankPairs(unitPairs).map((p) => [id(p), p]));
          for (const p of ranked) {
            const expected = exact.get(id(p));
            expect([p.measuredRank, p.simulatedRank]).toEqual(
              [expected.measuredRank, expected.simulatedRank]);
          }
        }
        expect(body.relabeled).toBe(overview);
        expect(body.scurve.sample.length).toBeLessThanOrEqual(1500);
        expect(body.scurve.sample.length).toBeLessThan(pairs.length);
        if (!overview)
          for (const [b, count, stats] of body.benchmark_stats) {
            const benchmarkPairs = pairs.filter(
              (p) => p.point.benchmark === body.benchmarks[b],
            );
            expect([count, stats]).toEqual([benchmarkPairs.length, errorStats(benchmarkPairs)]);
          }
      }
    });

    it('serves a completed summary from the cache without the database', async () => {
      const scope = 'group:' + manifest.group_ids.a;
      const broken = {connect: () => Promise.reject(new Error('no database'))};
      const {status, body} = await api(`/synthetic/summary?rid=${manifest.id}&scope=${scope}`, {pool: broken});
      expect(status).toBe(200);
      expect(body.state).toBe('completed');
    });

    it('pages every comparison of a scope, paired as in the summary', async () => {
      const groupIds = manifest.group_ids;
      const key = (pair) =>
        JSON.stringify([pair.point.group, pair.point.benchmark, pair.point.x,
          pair.point.non_scaling_params, pair.id, pair.actual, pair.prediction]);
      for (const [scope, pairs, overview] of [
        ['overview', index.pairs, true],
        ['group:' + groupIds.a, index.groups.get('a').pairs, false],
      ]) {
        const path = `/synthetic/pairs?rid=${manifest.id}&scope=${scope}&format=${PAIRS_FORMAT}`;
        const {status, body, headers} = await api(path);
        expect(status).toBe(200);
        expect(headers.get('cache-control')).toContain('immutable');
        const {body: summary} = await api(`/synthetic/summary?rid=${manifest.id}&scope=${scope}`);
        expect(body.count).toBe(summary.count);
        expect([body.scope, body.revision, body.offset, body.next]).toEqual([
          scope, summary.revision, 0, null,
        ]);
        // The same comparisons, labels and parameters as the file viewer's.
        const expected = relabelPairs(pairs, overview, (g) => report.report.groups[g].name);
        expect(decodeSamples(body).pairs.map(key).sort()).toEqual(expected.map(key).sort());
        // Cached under the run id and scope like the summary: later reads
        // and continuations of a completed run need no database.
        expect(store.entries.get(`v1/pairs${PAIRS_FORMAT}/${manifest.id}/${scope}`).metadata)
          .toMatchObject({key: 'synthetic', revision: summary.revision, state: 'completed'});
        const broken = {connect: () => Promise.reject(new Error('no database'))};
        expect((await api(path, {pool: broken})).body).toEqual(body);
        expect((await api(path + `&offset=0&revision=${body.revision}`, {pool: broken})).body).toEqual(body);
      }
    });

    it('rejects pairs requests of a replaced run, another format or a moved revision', async () => {
      const scope = 'group:' + manifest.group_ids.b;
      const path = (query) => `/synthetic/pairs?scope=${scope}&${query}`;
      expect((await api(path(`rid=999999&format=${PAIRS_FORMAT}`))).status).toBe(409);
      expect((await api(path(`rid=${manifest.id}`))).status).toBe(400);
      expect((await api(path(`rid=${manifest.id}&format=1`))).status).toBe(400);
      expect((await api(path(`rid=${manifest.id}&format=${PAIRS_FORMAT}&offset=5`))).status).toBe(400);
      const {body} = await api(path(`rid=${manifest.id}&format=${PAIRS_FORMAT}`));
      const stale = await api(path(`rid=${manifest.id}&format=${PAIRS_FORMAT}&offset=0&revision=${body.revision - 1}`));
      expect(stale.status).toBe(503);
      const unknown = await api(path(`rid=${manifest.id}&format=${PAIRS_FORMAT}&offset=7&revision=${body.revision}`));
      expect(unknown.status).toBe(400);
    });

    it('answers 413 for a scope over the pairs budget, from the cache afterwards', async () => {
      const scope = 'group:' + manifest.group_ids.b;
      const small = memoryStore();
      const path = `/synthetic/pairs?rid=${manifest.id}&scope=${scope}&format=${PAIRS_FORMAT}`;
      const tight = {store: small, env: {PAIRS_MAX_BYTES: '5000'}};
      const first = await api(path, tight);
      expect(first.status).toBe(413);
      expect(first.body.error).toMatch(/too large/);
      const entry = small.entries.get(`v1/pairs${PAIRS_FORMAT}/${manifest.id}/${scope}`);
      expect(entry.data).toMatchObject({too_large: true, pages: []});
      expect(entry.metadata.state).toBe('completed');
      const broken = {connect: () => Promise.reject(new Error('no database'))};
      expect((await api(path, {...tight, pool: broken})).status).toBe(413);
      // The default budget fits it.
      expect((await api(path, {store: memoryStore()})).status).toBe(200);
    });

    it('rejects malformed paths', async () => {
      const response = await handleApi(new Request('http://localhost/api/v1/runs/%E0%A4%A'), {pool, store});
      expect(response.status).toBe(400);
      expect((await response.json()).error).toBe('Invalid path');
      const near = await handleApi(new Request('http://localhost/api/v1/runsfoo'), {pool, store});
      expect(near.status).toBe(404);
    });

    it('accepts only GET', async () => {
      const response = await handleApi(
        new Request('http://localhost/api/v1/runs', {method: 'POST'}),
        {pool, store},
      );
      expect(response.status).toBe(405);
    });
  });

  describe('live runs', () => {
    it('shows new points and refreshes the summary after the interval', async () => {
      const report = syntheticReport(300);
      const store = memoryStore();
      let now = Date.parse('2026-11-25T12:00:00Z');
      const api = async (path) => {
        const response = await handleApi(
          new Request('http://localhost/api/v1/runs' + path),
          {pool, store, env: {SUMMARY_MIN_INTERVAL: '60'}, now: () => now},
        );
        return response.json();
      };
      const half = report.data.slice(0, 150);
      importReport({...report, data: half}, 'live', true);
      let manifest = await api('/live');
      expect(manifest.report.live).toBe(true);
      const scope = 'group:' + manifest.group_ids.a;
      const first = await api(`/live/summary?rid=${manifest.id}&scope=${scope}`);
      const countA = (data) =>
        comparisonPairs(data.filter((p) => p.group === 'a'), report.benchmarks).length;
      expect(first.count).toBe(countA(half));

      await put('live', report.data.slice(150));
      manifest = await api('/live');
      expect(manifest.revision).toBeGreaterThan(first.revision);
      const page = await api(`/live/plots?format=4&rid=${manifest.id}&group=a&benchmark=fft&limit=48`);
      expect(page.plots.flatMap((p) => p.rows).length).toBe(
        report.data.filter((p) => p.group === 'a' && p.benchmark === 'fft').length,
      );

      now += 30_000;
      const throttled = await api(`/live/summary?rid=${manifest.id}&scope=${scope}`);
      expect(throttled.revision).toBe(first.revision);
      now += 31_000;
      const refreshed = await api(`/live/summary?rid=${manifest.id}&scope=${scope}`);
      expect(refreshed.revision).toBe(manifest.revision);
      expect(refreshed.count).toBe(countA(report.data));

      // Completion bypasses the interval: the final summary is exact.
      await call('finish_run', 'live', 'completed', null);
      const final = await api(`/live/summary?rid=${manifest.id}&scope=${scope}`);
      expect(final.state).toBe('completed');
      expect(final.revision).toBe(refreshed.revision + 1);
    });
  });

  describe('stale summaries refreshed in the background', () => {
    // A live run whose `scope` record is behind by one write and due.
    const setup = async (runKey) => {
      const report = syntheticReport(300);
      const store = memoryStore();
      // Set from the run's updated_at below: liveness compares the two.
      const clock = {now: 0};
      // Summary computations: their points read, which `failing` can break.
      const reads = {count: 0, failing: false};
      const counted = {
        connect: async () => {
          const client = await pool.connect();
          return {
            query: (text, values) => {
              if (/array_agg\(s\.key/.test(text)) {
                reads.count++;
                if (reads.failing) return Promise.reject(new Error('database gone'));
              }
              return client.query(text, values);
            },
            release: () => client.release(),
          };
        },
      };
      const background = [];
      const api = async (path, options = {}) => {
        const response = await handleApi(new Request('http://localhost/api/v1/runs' + path), {
          pool: counted, store, env: {SUMMARY_MIN_INTERVAL: '60'}, now: () => clock.now,
          waitUntil: (promise) => background.push(promise), ...options,
        });
        return {status: response.status, body: await response.json()};
      };
      importReport({...report, data: report.data.slice(0, 150)}, runKey, true);
      const manifest = (await api('/' + runKey)).body;
      clock.now = Date.parse(manifest.updated_at);
      const path = `/${runKey}/summary?rid=${manifest.id}&scope=group:${manifest.group_ids.a}`;
      const first = (await api(path)).body;
      await put(runKey, report.data.slice(150));
      clock.now += 61_000;
      reads.count = 0;
      const settle = async () => {
        while (background.length) await background.shift();
      };
      const lease = () => store.entries.get(`v1/lease/v1/summary${SUMMARY_FORMAT}/${manifest.id}/` +
        `group:${manifest.group_ids.a}`);
      return {store, clock, reads, api, path, first, settle, background, lease, manifest};
    };

    it('answers with the stale record at once and refreshes it once', async () => {
      const {store, reads, api, path, first, settle, background} = await setup('swr');
      // Hold the background work at its lease until every request answered.
      let open;
      const gate = new Promise((resolve) => (open = resolve));
      const get = store.getWithMetadata.bind(store);
      store.getWithMetadata = async (key) => {
        if (key.includes('/lease/')) await gate;
        return get(key);
      };
      const answers = await Promise.all([api(path), api(path), api(path)]);
      for (const {status, body} of answers) {
        expect(status).toBe(200);
        expect(body.revision).toBe(first.revision);
        expect(body.computed_at).toBe(first.computed_at);
      }
      expect(background).toHaveLength(3);
      expect(reads.count).toBe(0);
      open();
      await settle();
      expect(reads.count).toBe(1);
      const refreshed = (await api(path)).body;
      expect(refreshed.revision).toBeGreaterThan(first.revision);
      expect(background).toHaveLength(0);
    });

    it('leaves a held lease alone and takes over an expired one', async () => {
      const {store, clock, reads, api, path, first, settle, lease} = await setup('swr-lease');
      // Another instance holds the lease.
      const key = [...store.entries.keys()].find((k) => k.startsWith('v1/summary'));
      await store.setJSON('v1/lease/' + key, {expires: clock.now + LEASE_MS}, {onlyIfNew: true});
      expect((await api(path)).body.revision).toBe(first.revision);
      await settle();
      expect(reads.count).toBe(0);
      // Its holder crashed: once the lease expired, the next request takes over.
      clock.now += LEASE_MS + 1;
      expect((await api(path)).body.revision).toBe(first.revision);
      await settle();
      expect(reads.count).toBe(1);
      expect(lease().data.expires).toBe(0);
      expect((await api(path)).body.revision).toBeGreaterThan(first.revision);
    });

    it('logs a failed refresh, releases the lease and leaves the answer alone', async () => {
      const {reads, api, path, first, settle, lease} = await setup('swr-fail');
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        reads.failing = true;
        const answer = await api(path);
        expect(answer.status).toBe(200);
        expect(answer.body.revision).toBe(first.revision);
        await settle();
        expect(reads.count).toBe(1);
        expect(error).toHaveBeenCalledWith('Background summary refresh failed', expect.any(String), expect.any(Error));
        expect(lease().data.expires).toBe(0);
      } finally {
        error.mockRestore();
      }
      // The next request refreshes again.
      reads.failing = false;
      expect((await api(path)).body.revision).toBe(first.revision);
      await settle();
      expect((await api(path)).body.revision).toBeGreaterThan(first.revision);
    });

    it('computes a completed run\'s final summary before answering', async () => {
      const {api, path, first, background} = await setup('swr-final');
      await call('finish_run', 'swr-final', 'completed', null);
      const final = (await api(path)).body;
      expect(final.state).toBe('completed');
      expect(final.revision).toBeGreaterThan(first.revision);
      expect(background).toHaveLength(0);
    });

    it('recomputes a failed run\'s due summary before answering', async () => {
      // Its viewer stops polling, so a stale answer would never be replaced.
      const {api, path, first, background} = await setup('swr-failed');
      await call('finish_run', 'swr-failed', 'failed', null);
      const refreshed = (await api(path)).body;
      expect(refreshed.state).toBe('failed');
      expect(refreshed.revision).toBeGreaterThan(first.revision);
      expect(background).toHaveLength(0);
    });

    it('recomputes a quiet running run\'s due summary before answering', async () => {
      // Within the margin before the viewer's 30-minute cutoff, or past it:
      // the viewer may not poll again after a background refresh.
      for (const quiet of [STALE_MS - POLL_MARGIN_MS + 1000, STALE_MS + 60_000]) {
        const runKey = 'swr-quiet-' + quiet;
        const {api, clock, path, first, background, manifest} = await setup(runKey);
        const {updated_at: updatedAt} = (await api('/' + runKey)).body;
        clock.now = Date.parse(updatedAt) + quiet;
        const refreshed = (await api(path)).body;
        expect(refreshed.state).toBe('running');
        expect(refreshed.revision).toBeGreaterThan(first.revision);
        expect(refreshed.revision).toBeGreaterThan(manifest.revision);
        expect(background).toHaveLength(0);
      }
    });

    it('refreshes in the background just before the margin', async () => {
      const {api, clock, path, first, background, settle} = await setup('swr-margin');
      const {updated_at: updatedAt} = (await api('/swr-margin')).body;
      clock.now = Date.parse(updatedAt) + STALE_MS - POLL_MARGIN_MS - 1000;
      expect((await api(path)).body.revision).toBe(first.revision);
      expect(background).toHaveLength(1);
      await settle();
      expect((await api(path)).body.revision).toBeGreaterThan(first.revision);
    });

    it('without waitUntil, refreshes before answering as before', async () => {
      const {api, path, first, background} = await setup('swr-none');
      const refreshed = (await api(path, {waitUntil: null})).body;
      expect(refreshed.revision).toBeGreaterThan(first.revision);
      expect(background).toHaveLength(0);
    });

    it('keeps pairs synchronous, so continuations name the record they read', async () => {
      const {api, clock, manifest, background} = await setup('swr-pairs');
      const pairs = `/swr-pairs/pairs?rid=${manifest.id}&scope=overview&format=${PAIRS_FORMAT}`;
      const first = await api(pairs);
      expect(first.status).toBe(200);
      // A rewrite, then a due pairs record: recomputed before answering.
      await put('swr-pairs', syntheticReport(300).data.slice(150, 151));
      clock.now += 61_000;
      const refreshed = await api(pairs);
      expect(refreshed.body.revision).toBeGreaterThan(first.body.revision);
      expect(background).toHaveLength(0);
      expect((await api(pairs + `&offset=0&revision=${refreshed.body.revision}`)).status).toBe(200);
    });
  });

  describe('project card stats', () => {
    // A live run with half its points and no summary record yet.
    const setup = async (runKey) => {
      const report = syntheticReport(300);
      const store = memoryStore();
      const clock = {now: 0};
      // `between` runs once after the stats endpoint's first query.
      const reads = {count: 0, between: null};
      const counted = {
        connect: async () => {
          const client = await pool.connect();
          return {
            query: async (text, values) => {
              if (/array_agg\(s\.key/.test(text)) reads.count++;
              const result = await client.query(text, values);
              if (/array_agg\(g\.key/.test(text) && reads.between) {
                const between = reads.between;
                reads.between = null;
                await between();
              }
              return result;
            },
            release: () => client.release(),
          };
        },
      };
      const background = [];
      const api = async (path, options = {}) => {
        const response = await handleApi(new Request('http://localhost/api/v1/runs' + path), {
          pool: counted, store, env: {SUMMARY_MIN_INTERVAL: '60'}, now: () => clock.now,
          waitUntil: (promise) => background.push(promise), ...options,
        });
        const text = await response.text();
        return {status: response.status, body: JSON.parse(text), bytes: text.length};
      };
      importReport({...report, data: report.data.slice(0, 150)}, runKey, true);
      const manifest = (await api('/' + runKey)).body;
      clock.now = Date.parse(manifest.updated_at);
      const settle = async () => {
        while (background.length) await background.shift();
      };
      const overview = `/${runKey}/summary?rid=${manifest.id}&scope=overview`;
      const record = () =>
        [...store.entries.entries()].find(([k]) => k.startsWith(`v1/summary${SUMMARY_FORMAT}/${manifest.id}/`))?.[1];
      return {report, store, clock, reads, api, background, settle, manifest, overview, record,
        stats: `/${runKey}/stats`};
    };

    it('projects the overview summary to about a kilobyte with the run state and group keys', async () => {
      const {api, manifest, overview, stats} = await setup('stats-shape');
      const summary = (await api(overview, {waitUntil: null})).body;
      const answer = await api(stats);
      expect(answer.status).toBe(200);
      expect(answer.bytes).toBeLessThan(2048);
      expect(answer.body).toEqual({
        rid: manifest.id,
        key: 'stats-shape',
        state: 'running',
        status: 'running',
        ended: null,
        revision: manifest.revision,
        updated_at: manifest.updated_at,
        group_keys: Object.keys(manifest.report.groups),
        summary: {
          revision: summary.revision,
          computed_at: summary.computed_at,
          count: summary.count,
          stats: summary.stats,
          percentiles: summary.percentiles,
          scatter: Object.fromEntries(
            Object.entries(summary.scatter).map(([unit, {stats: s, pearson}]) => [unit, {stats: s, pearson}]),
          ),
          groups: summary.groups,
          point_progress: summary.point_progress,
          program_progress: summary.program_progress,
        },
      });
      expect(Object.keys(answer.body.summary.scatter).length).toBeGreaterThan(1);
      // Each unit adds its Pearson values after its unchanged `stats`; the
      // ranks stay out of the projection.
      for (const [unit, chart] of Object.entries(summary.scatter)) {
        expect(chart.pearson).toHaveLength(2);
        expect(chart.pearson.every(Number.isFinite)).toBe(true);
        expect(chart.measured_rank).toHaveLength(chart.sample.length);
        expect(Object.keys(answer.body.summary.scatter[unit])).toEqual(['stats', 'pearson']);
        expect(answer.body.summary.scatter[unit].stats).toEqual(chart.stats);
        expect(answer.body.summary.scatter[unit].pearson).toEqual(chart.pearson);
      }
      // Each unit keeps its average and maximum error after the ranking
      // metrics, though the scatter card shows only the latter.
      for (const {stats: unitStats} of Object.values(answer.body.summary.scatter))
        expect(unitStats.map(([name]) => name)).toEqual([
          'Kendall’s τ-b', 'Pairwise ordering accuracy', 'Spearman’s ρ', 'Average error', 'Max error',
        ]);
    });

    it('pairs a record that a write overtakes after the first query with the newer revision', async () => {
      const {report, reads, api, overview, stats} = await setup('stats-race');
      const first = (await api(overview)).body;
      reads.between = () => put('stats-race', report.data.slice(150, 160));
      const answer = (await api(stats)).body;
      // The record is within its interval, so it answers, behind the run.
      expect(answer.summary.revision).toBe(first.revision);
      expect(answer.revision).toBeGreaterThan(first.revision);
    });

    it('pairs a completed record published after the first query with the completed run', async () => {
      const {report, reads, api, overview, stats} = await setup('stats-final-race');
      await api(overview);
      reads.between = async () => {
        await put('stats-final-race', report.data.slice(150));
        await call('finish_run', 'stats-final-race', 'completed', null);
        expect((await api(overview, {waitUntil: null})).body.state).toBe('completed');
      };
      const answer = (await api(stats)).body;
      expect(answer.state).toBe('completed');
      expect(answer.revision).toBe(answer.summary.revision);
    });

    it('checks an optional rid like the summary', async () => {
      const {api, manifest, stats} = await setup('stats-rid');
      expect((await api(`${stats}?rid=${manifest.id}`)).status).toBe(200);
      expect((await api(`${stats}?rid=${manifest.id + 1000}`)).status).toBe(409);
      expect((await api(`${stats}?rid=x`)).status).toBe(400);
      expect((await api('/stats-unknown/stats')).status).toBe(404);
    });

    it('answers a cold run pending at once and computes its record once in the background', async () => {
      const {store, reads, api, background, settle, manifest, stats} = await setup('stats-cold');
      let open;
      const gate = new Promise((resolve) => (open = resolve));
      const get = store.getWithMetadata.bind(store);
      store.getWithMetadata = async (key) => {
        if (key.includes('/lease/')) await gate;
        return get(key);
      };
      const answers = await Promise.all([api(stats), api(stats), api(stats)]);
      for (const {status, body} of answers) {
        expect(status).toBe(200);
        expect(body).toMatchObject({pending: true, state: 'running', revision: manifest.revision});
        expect(body.summary).toBeUndefined();
      }
      expect(background).toHaveLength(3);
      expect(reads.count).toBe(0);
      open();
      await settle();
      expect(reads.count).toBe(1);
      const ready = (await api(stats)).body;
      expect(ready.pending).toBeUndefined();
      expect(ready.summary.revision).toBe(manifest.revision);
      expect(background).toHaveLength(0);
    });

    it('answers a live run\'s due record stale and refreshes it in the background', async () => {
      const {report, clock, reads, api, background, settle, overview, stats} = await setup('stats-live');
      const first = (await api(overview)).body;
      await put('stats-live', report.data.slice(150));
      clock.now += 61_000;
      reads.count = 0;
      const stale = (await api(stats)).body;
      expect(stale.summary.revision).toBe(first.revision);
      expect(stale.revision).toBeGreaterThan(first.revision);
      expect(background).toHaveLength(1);
      expect(reads.count).toBe(0);
      await settle();
      const fresh = (await api(stats)).body;
      expect(fresh.summary.revision).toBe(fresh.revision);
    });

    it('computes a completed run\'s final record in the background, with or without an older one', async () => {
      for (const older of [false, true]) {
        const runKey = 'stats-final-' + older;
        const {report, clock, api, settle, overview, record, stats} = await setup(runKey);
        if (older) await api(overview);
        await put(runKey, report.data.slice(150));
        await call('finish_run', runKey, 'completed', null);
        clock.now += 61_000;
        expect((await api(stats)).body).toMatchObject({pending: true, state: 'completed'});
        await settle();
        const final = (await api(stats)).body;
        expect(final.state).toBe('completed');
        expect(final.summary.revision).toBe(final.revision);
        expect(record().metadata.state).toBe('completed');
      }
    });

    it('answers a failed or quiet run\'s due record pending, since its card stops polling', async () => {
      for (const [runKey, quiet] of [['stats-failed', 0], ['stats-quiet', STALE_MS]]) {
        const {report, clock, api, settle, overview, stats} = await setup(runKey);
        await api(overview);
        await put(runKey, report.data.slice(150));
        if (!quiet) await call('finish_run', runKey, 'failed', null);
        const {updated_at: updatedAt} = (await api('/' + runKey)).body;
        clock.now = Date.parse(updatedAt) + 61_000 + quiet;
        expect((await api(stats)).body.pending).toBe(true);
        await settle();
        const fresh = (await api(stats)).body;
        expect(fresh.summary.revision).toBe(fresh.revision);
      }
    });

    it('without waitUntil, computes before answering', async () => {
      const {api, background, manifest, stats} = await setup('stats-sync');
      const answer = (await api(stats, {waitUntil: null})).body;
      expect(answer.pending).toBeUndefined();
      expect(answer.summary.revision).toBe(manifest.revision);
      expect(background).toHaveLength(0);
    });
  });

  describe('live pairs', () => {
    it('follows the summary interval and restarts continuations after a newer revision', async () => {
      const report = syntheticReport(300);
      const store = memoryStore();
      let now = Date.parse('2026-11-25T12:00:00Z');
      const api = async (path) => {
        const response = await handleApi(
          new Request('http://localhost/api/v1/runs' + path),
          {pool, store, env: {SUMMARY_MIN_INTERVAL: '60'}, now: () => now},
        );
        return {status: response.status, cache: response.headers.get('cache-control'), body: await response.json()};
      };
      importReport({...report, data: report.data.slice(0, 150)}, 'livepairs', true);
      const manifest = (await api('/livepairs')).body;
      const path = `/livepairs/pairs?rid=${manifest.id}&scope=overview&format=${PAIRS_FORMAT}`;
      const first = await api(path);
      expect(first.cache).toBe('no-cache');
      await put('livepairs', report.data.slice(150));
      now += 30_000;
      expect((await api(path)).body.revision).toBe(first.body.revision);
      now += 31_000;
      const refreshed = await api(path);
      expect(refreshed.body.revision).toBeGreaterThan(first.body.revision);
      expect(refreshed.body.count).toBe(comparisonPairs(report.data, report.benchmarks).length);
      // A continuation of the replaced record starts over.
      const continuation = await api(path + `&offset=0&revision=${first.body.revision}`);
      expect(continuation.status).toBe(503);
    });
  });

  describe('point progress', () => {
    it('counts every point of the run by its simulator observations, in every scope', async () => {
      const sim = (key) => ({name: 'Sim ' + key, unit: 'ns', role: 'simulator_output'});
      const benchmarks = {
        one: {
          scaling_param: 'n',
          params: {n: {unit: ''}},
          values: {hw: {name: 'HW', unit: 'ns', role: 'hardware_measurement'}, sim: sim('sim')},
        },
        two: {scaling_param: 'n', params: {n: {unit: ''}}, values: {s1: sim('s1'), s2: sim('s2')}},
        plain: {scaling_param: 'n', params: {n: {unit: ''}}, values: {other: {name: 'O', unit: ''}}},
      };
      const report = {
        title: 'Progress',
        description: '',
        live: true,
        groups: {a: {name: 'A'}, b: {name: 'B'}},
      };
      await open('progress', report, benchmarks, {total: 99, completed: 0, running: 0});
      let x = 0;
      const pt = (group, benchmark, values, statuses) => ({
        group, benchmark, x: ++x, non_scaling_params: {}, values,
        ...(statuses ? {statuses} : {}),
      });
      await put('progress', [
        pt('a', 'one', {hw: 1, sim: 2}), // completed
        pt('a', 'one', {hw: 1, sim: 2}, {sim: {state: 'timeout'}}), // failed, despite a value
        pt('b', 'one', {sim: null}, {sim: {state: 'failed', reason: 'x'}}), // failed
        pt('b', 'one', {hw: 1}, {sim: {state: 'running'}}), // running
        pt('a', 'one', {hw: 1}, {sim: {state: 'queued'}}), // queued
        pt('a', 'one', {hw: 1}), // queued: no simulator observation
        pt('b', 'one', {sim: null}), // queued: no value
        pt('a', 'two', {s1: 1, s2: 2}), // completed
        pt('a', 'two', {s1: 1}), // queued: s2 missing
        pt('b', 'two', {s1: null}, {s1: {state: 'running'}, s2: {state: 'unsupported'}}), // failed
        pt('b', 'two', {s2: 2}, {s1: {state: 'running'}}), // running
        pt('a', 'plain', {other: 1}), // not counted: no simulator series
      ]);
      const store = memoryStore();
      const api = async (path) =>
        (await handleApi(new Request('http://localhost/api/v1/runs' + path), {pool, store})).json();
      const manifest = await api('/progress');
      const expected = {total: 11, completed: 2, running: 2, failed: 3, queued: 4};
      for (const scope of ['overview', 'group:' + manifest.group_ids.b]) {
        const summary = await api(`/progress/summary?rid=${manifest.id}&scope=${scope}`);
        expect(summary.point_progress, scope).toEqual(expected);
      }
      // The stored progress is unchanged.
      expect(manifest.progress).toEqual({total: 99, completed: 0, running: 0});
    });

    it('counts each configuration once across launches and scopes, including unwritten cases', async () => {
      const key = 'program-progress';
      const groups = {a: {name: 'A'}, b: {name: 'B'}};
      const benchmarks = {b: {scaling_param: 'n', params: {n: {unit: ''}},
        values: {sim: {name: 'Sim', unit: 'ns', role: 'simulator_output'}}}};
      await open(key, {title: 'Programs', description: '', live: true, groups}, benchmarks,
        {total: 7, points: 15, completed: 0, running: 0});
      const launch = (x, index, state, group = 'a') => ({
        group, benchmark: 'b', x, non_scaling_params: {}, launch: {kernel: 'k' + index, index},
        values: {sim: state ? null : 1}, ...(state && {statuses: {sim: {state}}}),
      });
      await put(key, [
        launch(1, 1), launch(1, 2), launch(1, 1, null, 'b'),
        launch(2, 1), launch(2, 2, 'queued'),
        launch(3, 1), launch(3, 2, 'running'),
        launch(4, 1, 'running'), launch(4, 2, 'failed'),
      ]);
      const store = memoryStore();
      const get = async (path) =>
        (await handleApi(new Request('http://localhost/api/v1/runs/' + key + path), {pool, store})).json();
      const manifest = await get('');
      for (const query of ['overview&level=program', 'group:' + manifest.group_ids.b]) {
        const result = await get('/summary?rid=' + manifest.id + '&scope=' + query);
        expect(result.program_progress).toEqual({total: 7, completed: 2, running: 1, failed: 1, queued: 3});
        expect(result.point_progress).toEqual({total: 15, completed: 5, running: 2, failed: 1, queued: 7});
      }
    });

    it('counts declared points not yet written as queued', async () => {
      const benchmarks = {
        b: {
          scaling_param: 'n',
          params: {n: {unit: ''}},
          values: {sim: {name: 'Sim', unit: 'ns', role: 'simulator_output'}},
        },
      };
      const report = {title: 'Declared', description: '', live: true, groups: {a: {name: 'A'}}};
      const pt = (x, values, statuses) => ({
        group: 'a', benchmark: 'b', x, non_scaling_params: {}, values,
        ...(statuses ? {statuses} : {}),
      });
      const points = [
        pt(1, {sim: 1}), // completed
        pt(2, {sim: null}, {sim: {state: 'running'}}), // running
        pt(3, {sim: null}, {sim: {state: 'failed'}}), // failed
      ];
      const progressOf = async (key) => {
        const api = async (path) =>
          (await handleApi(new Request('http://localhost/api/v1/runs' + path), {pool, store: memoryStore()})).json();
        const {id} = await api('/' + key);
        return (await api(`/${key}/summary?rid=${id}&scope=overview`)).point_progress;
      };
      // More declared than written: the shortfall is queued.
      await open('declared-more', report, benchmarks, {total: 1, completed: 0, running: 0, points: 10});
      await put('declared-more', points);
      expect(await progressOf('declared-more')).toEqual({total: 10, completed: 1, running: 1, failed: 1, queued: 7});
      // Fewer declared than written: the counted total stands.
      await open('declared-fewer', report, benchmarks, {total: 1, completed: 0, running: 0, points: 2});
      await put('declared-fewer', points);
      expect(await progressOf('declared-fewer')).toEqual({total: 3, completed: 1, running: 1, failed: 1, queued: 0});
      // A hardware-only benchmark's points are neither declared nor counted.
      const mixed = {
        ...benchmarks,
        hw: {scaling_param: 'n', params: {n: {unit: ''}}, values: {hw: {name: 'HW', unit: 'ns', role: 'hardware_measurement'}}},
      };
      await open('declared-mixed', report, mixed, {total: 1, completed: 0, running: 0, points: 3});
      await put('declared-mixed', [
        ...points,
        ...[4, 5].map((x) => ({group: 'a', benchmark: 'hw', x, non_scaling_params: {}, values: {hw: x}})),
      ]);
      expect(await progressOf('declared-mixed')).toEqual({total: 3, completed: 1, running: 1, failed: 1, queued: 0});
    });

    it('rejects an unknown group scope before counting point progress', async () => {
      const queries = [];
      const counting = {
        connect: async () => {
          const client = await pool.connect();
          return {
            query: (text, values) => {
              queries.push(text);
              return client.query(text, values);
            },
            release: () => client.release(),
          };
        },
      };
      const manifest = (
        await (await handleApi(new Request('http://localhost/api/v1/runs/progress'), {pool, store: memoryStore()})).json()
      );
      const response = await handleApi(
        new Request(`http://localhost/api/v1/runs/progress/summary?rid=${manifest.id}&scope=group:999999`),
        {pool: counting, store: memoryStore()},
      );
      expect(response.status).toBe(404);
      expect(queries.some((text) => text.includes('per_point'))).toBe(false);
      expect(queries.some((text) => text.includes('cr.groups'))).toBe(true);
    });

    it('never serves a cached summary of the previous format', async () => {
      await open('format');
      await put('format', example.data);
      await call('finish_run', 'format', 'completed', null);
      const store = memoryStore();
      const api = async (path, p = pool) => {
        const response = await handleApi(
          new Request('http://localhost/api/v1/runs' + path),
          {pool: p, store},
        );
        return {status: response.status, body: await response.json()};
      };
      const manifest = (await api('/format')).body;
      const scope = 'group:' + manifest.group_ids.mi300x;
      // A completed entry written by the previous code, without point_progress.
      store.entries.set(`v1/${manifest.id}/${scope}`, {
        data: {rid: manifest.id, key: 'format', scope, revision: manifest.revision, state: 'completed'},
        metadata: {key: 'format', revision: manifest.revision, state: 'completed', computed_at: new Date().toISOString()},
        etag: 'old',
      });
      const path = `/format/summary?rid=${manifest.id}&scope=${scope}&format=${SUMMARY_FORMAT}`;
      const fresh = await api(path);
      expect(fresh.body.point_progress).toEqual({total: 2, completed: 1, running: 0, failed: 1, queued: 0});
      expect([...store.entries.keys()]).toContain(`v1/summary${SUMMARY_FORMAT}/${manifest.id}/${scope}`);
      // Later reads are served from the new entry, without the database.
      const broken = {connect: () => Promise.reject(new Error('no database'))};
      expect((await api(path, broken)).body).toEqual(fresh.body);
      expect((await api(`/format/summary?rid=${manifest.id}&scope=${scope}&format=1`)).status).toBe(400);
    });
  });

  describe('budgets and producer-chosen keys', () => {
    const api = async (path, {store = memoryStore(), pool: p = pool, env = {}} = {}) => {
      const response = await handleApi(
        new Request('http://localhost/api/v1/runs' + path),
        {pool: p, store, env},
      );
      const text = await response.text();
      return {status: response.status, bytes: Buffer.byteLength(text), body: JSON.parse(text)};
    };
    const seed = async (key, report, finish = true) => {
      await open(key, report.report, report.benchmarks, report.progress);
      for (let i = 0; i < report.data.length; i += 250)
        await put(key, report.data.slice(i, i + 250));
      if (finish) await call('finish_run', key, 'completed', null);
      return (await api('/' + key)).body;
    };
    const timing = {
      hw: {name: 'GPU time', unit: 'ns', role: 'hardware_measurement'},
      sim: {name: 'Simulated time', unit: 'ns', role: 'simulator_output'},
    };
    const runReport = (groups, benchmarks, data) => ({
      report: {title: 'Budget', description: '', live: false, groups},
      progress: {total: data.length, completed: data.length, running: 0},
      benchmarks,
      data,
    });

    it('keeps exact promoted chart keys stable when an older plot becomes visible', async () => {
      const key = 'exact-chart-keys';
      const benchmark = 'b';
      const dataPoint = (value, launch) => ({
        group: 'g',
        benchmark,
        x: 1,
        non_scaling_params: {value: JSON.rawJSON(value), launch},
        values: {hw: 1, sim: 2},
      });
      const older = dataPoint('9007199254740992.0', 1);
      const report = runReport(
        {g: {name: 'G'}},
        {b: {
          scaling_param: 'x',
          params: {x: {unit: ''}, value: {unit: ''}, launch: {unit: ''}},
          values: timing,
        }},
        [
          {...older, values: {sim: null}, statuses: {sim: {state: 'queued'}}},
          dataPoint('9007199254740992', 2),
          dataPoint('9007199254740993', 3),
        ],
      );
      const manifest = await seed(key, report, false);
      // `launch` is promoted: the plots of each value share a chart.
      const path = `/${key}/plots?format=4&rid=${manifest.id}&group=g&benchmark=${benchmark}&links=1&promote=launch`;
      const before = (await api(path)).body;
      const [first, second] = before.plots;
      expect(before.total).toBe(2);
      expect(first.non_scaling_params.value).toBe(second.non_scaling_params.value);
      expect(first.chart_key).not.toBe(second.chart_key);
      const locate = (token) => api(path + '&locate=' + encodeURIComponent(token));
      expect(await locate(first.chart_key)).toMatchObject({status: 200, body: {index: 0}});
      expect(await locate(second.chart_key)).toMatchObject({status: 200, body: {index: 1}});

      await put(key, [older]);
      const after = (await api(path)).body;
      expect(after.total).toBe(2);
      const [olderPlot, firstPlot] = after.plots;
      expect(olderPlot.chart).toBe(firstPlot.chart);
      expect(olderPlot.chart).not.toBe(first.chart);
      expect(olderPlot.chart_key).toBe(first.chart_key);
      expect(firstPlot.chart_key).toBe(first.chart_key);
      expect(await locate(first.chart_key)).toMatchObject({status: 200, body: {index: 0}});
    });

    it('locates a summary point by its exact plot where parameters decode alike', async () => {
      const key = 'exact-point-plots';
      const dataPoint = (value, sim) => ({
        group: 'g',
        benchmark: 'b',
        x: 1,
        non_scaling_params: {value: JSON.rawJSON(value)},
        values: {hw: 100, sim},
      });
      const report = runReport(
        {g: {name: 'G'}},
        {b: {scaling_param: 'x', params: {x: {unit: ''}, value: {unit: ''}}, values: timing}},
        [dataPoint('9007199254740992', 110), dataPoint('9007199254740993', 150)],
      );
      const manifest = await seed(key, report);
      const path = `/${key}/plots?format=4&rid=${manifest.id}&group=g&benchmark=b`;
      const {body: page} = await api(path + '&links=1');
      expect(page.plots).toHaveLength(2);
      const [low, high] = page.plots;
      // Decoded, both plots have the same parameters.
      expect(low.non_scaling_params).toEqual(high.non_scaling_params);
      // The summary sample names each point's plot.
      const {body: summary} = await api(`/${key}/summary?rid=${manifest.id}&scope=overview`);
      const plotOf = (sim) => summary.samples.plot[summary.samples.prediction.indexOf(sim)];
      expect(plotOf(110)).toBe(low.id);
      expect(plotOf(150)).toBe(high.id);
      for (const [sim, plot, index] of [[110, low, 0], [150, high, 1]])
        expect(await api(path + '&point=' + encodeURIComponent(JSON.stringify([plotOf(sim), 1]))))
          .toMatchObject({status: 200, body: {index, chart_key: plot.chart_key}});
      expect(low.chart_key).not.toBe(high.chart_key);
    });

    // Seeding 3,000 wide points through the importer dominates its runtime (about 3 s in CI).
    it('shrinks the summary sample until the whole response fits', async () => {
      const data = Array.from({length: 3000}, (_, i) => ({
        group: 'g',
        benchmark: 'b',
        x: 1,
        non_scaling_params: {tag: i + '-' + 'x'.repeat(1900)},
        values: {hw: 1000 + i, sim: 1000 + i * 1.5},
      }));
      const report = runReport(
        {g: {name: 'G'}},
        {b: {scaling_param: 'x', params: {x: {unit: ''}, tag: {unit: ''}}, values: timing}},
        data,
      );
      const manifest = await seed('wide-params', report);
      const {status, bytes, body} = await api(
        `/wide-params/summary?rid=${manifest.id}&scope=overview`,
      );
      expect(status).toBe(200);
      expect(bytes).toBeLessThanOrEqual(2 * 1024 * 1024);
      const pairs = comparisonPairs(data, report.benchmarks);
      expect(body.count).toBe(3000);
      expect(body.stats).toEqual(errorStats(pairs));
      expect(body.scatter.ns.count).toBe(3000);
      expect(body.scurve.sample.length).toBeGreaterThan(0);
      expect(body.scurve.sample.length).toBeLessThan(1500);
      const sampled = Object.values(body.plots);
      expect(sampled.length).toBe(new Set(body.samples.plot).size);
      expect(sampled.every(([, , params]) => params.tag.length > 1900)).toBe(true);
      // The weighted box plot counts every series.
      expect(body.weighted[0][2][0][2]).toBe(3000);
    }, 20_000);

    // Seeding 130 points with 63 1,000-byte reasons each through the importer, then paging them, takes up to 3.5 s in CI.
    it('returns every visible wide point once across continuations', async () => {
      const values = Object.fromEntries(
        Array.from({length: 64}, (_, i) => ['s' + i, {name: 'Series ' + i, unit: 'ns'}]),
      );
      const data = Array.from({length: 130}, (_, i) => ({
        group: 'g',
        benchmark: 'b',
        x: i + 0.5,
        non_scaling_params: {},
        values: {s0: i},
        statuses: Object.fromEntries(
          Array.from({length: 63}, (_, k) => [
            's' + (k + 1),
            {state: 'failed', reason: String(i).padEnd(1000, 'r')},
          ]),
        ),
      }));
      const report = runReport(
        {g: {name: 'G'}},
        {b: {scaling_param: 'x', params: {x: {unit: ''}}, values}},
        data,
      );
      const manifest = await seed('wide-points', report);
      const seen = [];
      let after = null,
        chunks = 0;
      do {
        const {body, bytes} = await api(
          `/wide-points/plots?format=4&rid=${manifest.id}&group=g&benchmark=b` +
            (after ? '&after=' + after : ''),
        );
        expect(bytes).toBeLessThanOrEqual(4 * 1024 * 1024);
        chunks++;
        for (const plot of body.plots) seen.push(...plot.rows);
        after = body.next;
      } while (after);
      expect(chunks).toBeGreaterThanOrEqual(3);
      expect(seen.map((point) => point.x)).toEqual(data.map((point) => point.x));
      expect(seen[70].statuses.s5.reason).toBe(data[70].statuses.s5.reason);
    }, 20_000);

    it('caches a one-group Overview under its group scope', async () => {
      const data = [1, 2, 4].map((x) => ({
        group: 'only', benchmark: 'b', x, non_scaling_params: {}, values: {hw: x, sim: x * 1.1},
      }));
      const report = runReport(
        {only: {name: 'Only'}},
        {b: {scaling_param: 'x', params: {x: {unit: ''}}, values: timing}},
        data,
      );
      const manifest = await seed('one-group', report, false);
      const store = memoryStore();
      let connects = 0;
      const counting = {connect: () => (connects++, pool.connect())};
      const path = `/one-group/summary?rid=${manifest.id}&scope=overview`;
      const first = await api(path, {store, pool: counting});
      expect(first.body.scope).toBe('group:' + manifest.group_ids.only);
      expect(connects).toBe(2);
      const second = await api(path, {store, pool: counting});
      expect(connects).toBe(3); // the state query only
      expect(second.body.computed_at).toBe(first.body.computed_at);
      expect([...store.entries.keys()]).toEqual([`v1/summary${SUMMARY_FORMAT}/${manifest.id}/${first.body.scope}`]);
    });

    it('re-resolves a one-group Overview that gains a group before its snapshot', async () => {
      const data = [1, 2].map((x) => ({
        group: 'first', benchmark: 'b', x, non_scaling_params: {}, values: {hw: x, sim: x * 1.2},
      }));
      const report = runReport(
        {first: {name: 'First'}},
        {b: {scaling_param: 'x', params: {x: {unit: ''}}, values: timing}},
        data,
      );
      const manifest = await seed('gains-group', report, false);
      const store = memoryStore();
      let connects = 0;
      const racing = {
        async connect() {
          // Between the state query and the summary snapshot.
          if (++connects === 2)
            await open('gains-group', {...report.report, groups: {second: {name: 'Second'}}}, report.benchmarks, report.progress);
          return pool.connect();
        },
      };
      const {status, body} = await api(
        `/gains-group/summary?rid=${manifest.id}&scope=overview`,
        {store, pool: racing},
      );
      expect(status).toBe(200);
      expect(body.scope).toBe('overview');
      expect(body.groups.map(([, key]) => key)).toEqual(['first', 'second']);
      expect([...store.entries.keys()]).toEqual([`v1/summary${SUMMARY_FORMAT}/${manifest.id}/overview`]);
    });

    it('computes the weighted errors equal to the file viewer, kernels pooled per parameter set', async () => {
      // The third launch of n=48 has no simulator result.
      const failed = (n, k) => (n === 48 && k === 3 ? {state: 'failed', reason: 'crashed'} : null);
      const data = [
        ...nwPoints({penalties: [1, 10], unavailable: failed}),
        ...gaussianPoints(),
        ...sradPoints({iterations: [1, 2]}),
        ...nwPoints({group: 'cpu', penalties: [1]}),
        // Many series: one per penalty.
        ...nwPoints({group: 'cpu', benchmark: 'rodinia_nw_wide', sizes: [32], penalties: Array.from({length: 450}, (_, i) => i)}),
      ];
      const base = launchReport(data, {rodinia_nw_wide: nwBenchmark});
      const report = {
        ...base,
        report: {...base.report, groups: {gpu: {name: 'GPU', headline: true}, cpu: {name: 'CPU'}}},
        progress: {total: data.length, completed: 0, running: 0},
      };
      const manifest = await seed('weighted', report);
      const {pairs} = indexReport(report.data, report.benchmarks);
      const round = (n) => Number(n.toPrecision(4));
      const rounded = (groups) =>
        groups.map((g) => ({
          ...g,
          error: round(g.error),
          benchmarks: g.benchmarks.map((b) => ({
            ...b,
            ...Object.fromEntries(['error', 'q1', 'median', 'q3', 'lo', 'hi'].map((k) => [k, round(b[k])])),
            outliers: b.outliers.map(round),
          })),
        }));
      const {gpu, cpu} = manifest.group_ids;
      for (const [scope, keys] of [
        ['group:' + gpu, ['gpu']],
        [`groups:${Math.min(gpu, cpu)},${Math.max(gpu, cpu)}`, ['gpu', 'cpu']],
      ]) {
        const {body} = await api(`/weighted/summary?rid=${manifest.id}&scope=${scope}`);
        const file = weightedFromPairs(pairs.filter((pair) => keys.includes(pair.group)), keys);
        // The same edge and exact counts beyond it; values to four digits.
        expect(weightedCharts(body)).toEqual({top: file.top, groups: rounded(file.groups)});
        expect(body.weighted_top).toBe(file.top);
      }
      const [gpuWeighted] = weightedFromPairs(pairs, ['gpu']).groups;
      const nw = gpuWeighted.benchmarks.find((b) => b.benchmark === 'rodinia_nw');
      // One series per penalty, both kernels' launches in it; the box
      // counts every valid comparison of the benchmark.
      expect(nw.count).toBe(2);
      expect(nw.launches).toBe(pairs.filter((pair) => pair.group === 'gpu' && pair.point.benchmark === 'rodinia_nw').length);
      expect(nw.launches).toBeGreaterThan(nw.count);
      // The wide benchmark: all 450 counted, at most OUTLIER_DOTS outliers.
      const {body} = await api(`/weighted/summary?rid=${manifest.id}&scope=group:${cpu}`);
      const wide = weightedCharts(body).groups[0].benchmarks.find((b) => b.benchmark === 'rodinia_nw_wide');
      expect(wide.count).toBe(450);
      expect(wide.outliers.length).toBeLessThanOrEqual(OUTLIER_DOTS);
      expect(wide.lo).toBeLessThanOrEqual(wide.q1);
      expect(wide.hi).toBeGreaterThanOrEqual(wide.q3);
    });

    it('lets a run with more groups than toggles cover all of them', async () => {
      const groups = Object.fromEntries(
        Array.from({length: 8}, (_, i) => ['g' + i, {name: 'G' + i, ...(i < 2 && {headline: true})}]),
      );
      const data = Object.keys(groups).map((group, i) => ({
        group, benchmark: 'b', x: 1, non_scaling_params: {}, values: {hw: 100, sim: 100 + i},
      }));
      const manifest = await seed('many-groups', runReport(groups, {b: {scaling_param: 'x', params: {x: {unit: ''}}, values: timing}}, data));
      const ids = Object.values(manifest.group_ids).sort((a, b) => a - b);
      const all = await api(`/many-groups/summary?rid=${manifest.id}&scope=groups:${ids.join(',')}`);
      expect(all.status).toBe(200);
      expect(all.body.count).toBe(8);
      expect(all.body.weighted).toHaveLength(8);
      expect((await api(`/many-groups/summary?rid=${manifest.id}&scope=groups:${ids.slice(0, 3).join(',')}`)).status).toBe(400);
      // The default (headline) set is unchanged for project pages.
      expect((await api(`/many-groups/summary?rid=${manifest.id}&scope=overview`)).body.count).toBe(2);
    });

    it.each([true, false])('limits by calls per case, with historical labels %s', async (legacy) => {
      const points = (x, penalty, count) => Array.from({length: count}, (_, i) => ({
        benchmark: 'rodinia_nw', group: 'gpu', x, values: {hw: 1, sim: 2},
        non_scaling_params: {penalty, ...(legacy && {launch: '#' + (1000 + i) + ' test', launch_group: String(i % 2)})},
        ...(!legacy && {launch: {kernel: 'k' + (i % 2), index: i + 1000}}),
      }));
      const nw = legacy ? {...nwBenchmark, params: {...nwBenchmark.params, launch: {unit: ''}, launch_group: {unit: ''}}} : nwBenchmark;
      const data = [...points(1, 1, 100), ...points(2, 1, 100), ...points(1, 2, 100)];
      const name = 'bound-' + legacy;
      const {id} = await seed(name, launchReport(data, {rodinia_nw: nw}), false);
      const path = '/' + name + '/plots?format=4&rid=' + id + '&group=gpu&benchmark=rodinia_nw';
      expect((await api(path + '&levels=1')).body.program_only).toBeUndefined();
      const last = points(1, 1, 101).at(-1);
      last.values.sim = null;
      await put(name, [last]);
      expect((await api(path + '&levels=1&promote=penalty')).body.program_only).toBe(true);
      expect((await api(path + '&levels=1&locate={}')).body.program_only).toBe(true);
      expect((await api(path)).body.plots.length).toBeGreaterThan(0);
      const sums = (await api(path + '&levels=1&level=program')).body;
      expect(sums.program_only).toBe(true);
      expect(sums.plots[0].rows[0].values.hw).toBe(101);
      const summary = (await api('/' + name + '/summary?rid=' + id)).body;
      expect(summary.count).toBe(300);
      expect(summary.program_progress).toEqual({total: 3, completed: 2, queued: 1, running: 0, failed: 0});
    });

    it('folds historical launches, including an invisible sibling, using one chart id across views', async () => {
      const fixed = {penalty: 1};
      const data = [10, 20].flatMap((x) => [1, 2].map((call) => ({
        benchmark: 'rodinia_nw', group: 'gpu', x,
        non_scaling_params: {...fixed, launch: '#' + (x === 20 && call === 2 ? 3 : call) + ' main', launch_group: 'g' + call},
        values: x === 20 && call === 2 ? {sim: null} : {hw: x, sim: x + 1},
      })));
      const nw = {...nwBenchmark, params: {...nwBenchmark.params, launch: {unit: ''}, launch_group: {unit: ''}}};
      const manifest = await seed('legacy-program', launchReport(data, {rodinia_nw: nw}));
      expect(manifest.numbered_plots).toEqual([['gpu', 'rodinia_nw']]);
      const query = '?rid=' + manifest.id + '&level=program';
      const path = '/legacy-program/plots' + query + '&group=gpu&benchmark=rodinia_nw&format=4&links=1';
      const page = (await api(path)).body;
      expect(page.total).toBe(1);
      expect(page.plots[0].non_scaling_params).toEqual(fixed);
      expect(page.plots[0].rows[0].values).toEqual({hw: 20, sim: 22});
      expect(page.plots[0].rows[1].values).toEqual({hw: null, sim: null});
      const sum = (await api('/legacy-program/summary' + query)).body;
      expect(sum.count).toBe(1);
      expect(sum.samples.plot).toEqual([page.plots[0].id]);
      expect(sum.plots[sum.samples.plot[0]][2]).toEqual(fixed);
      const kernel = (await api('/legacy-program/summary?rid=' + manifest.id)).body;
      expect(kernel.count).toBe(3);
      expect(kernel.alternate_stats[0][1]).toBe(1);
    });

    it('program level sums across kernels before errors, ranking and pagination', async () => {
      const data = nwPoints({unavailable: (n, k) => n === 48 && k === 3 ? {state: 'failed'} : null});
      const {id} = await seed('programs', launchReport(data));
      const base = '/programs/';
      const query = `rid=${id}&level=program`;
      const summary = (await api(base + 'summary?' + query)).body;
      expect(summary.count).toBe(4);
      expect((await api(base + 'summary?rid=' + id)).body.count).toBe(data.length - 2);
      const pairs = (await api(base + 'pairs?' + query + '&format=' + PAIRS_FORMAT)).body;
      expect(pairs.count).toBe(4);
      expect(pairs.samples.actual).toContain(hwOf(32, 1) + hwOf(32, 2) + hwOf(32, 3));
      const url = base + 'plots?format=4&group=gpu&benchmark=rodinia_nw&' + query;
      const page = (await api(url + '&limit=1')).body;
      expect(page.total).toBe(2);
      expect(page.plots).toHaveLength(1);
      expect(page.plots[0].rows[0].values.hw).toBe(966);
      expect(page.plots[0].rows[1].values.sim).toBeNull();
      expect(page.plots[0].totals.ns[0]).toBe(2);
      expect((await api(url + '&promote=penalty')).body.total).toBe(1);
      const opts = {env: {PLOT_RAW_ROWS: 1}};
      const chunk = (await api(url, opts)).body;
      expect(chunk.plots[0].rows).toHaveLength(1);
      const more = (await api(url + '&after=' + chunk.next, opts)).body;
      expect(more.plots[0].rows[0].x).toBe(48);
      expect(summary.alternate_stats[0][1]).toBe(data.length - 2);
      expect((await api('/programs/stats?level=program')).body.summary.count).toBe(4);
    });

    it('sums launches per kernel and plot, with every launch in statistics, details, and the CSV', async () => {
      const sizes = [32, 48, 64];
      // The third launch of n=48 has no simulator result.
      const failed = (n, k) => (n === 48 && k === 3 ? {state: 'failed', reason: 'crashed'} : null);
      const data = [
        ...nwPoints({sizes, penalties: [1, 10], unavailable: failed}),
        ...sradPoints({iterations: [1, 2]}),
        ...gaussianPoints(),
      ];
      const report = {
        ...launchReport(data, {rodinia_nw: {...nwBenchmark, promote: 'penalty'}}),
        progress: {total: data.length, completed: 0, running: 0},
      };
      const manifest = await seed('launches', report);
      expect(manifest.benchmarks.rodinia_nw.promote).toBe('penalty');
      expect('promote' in manifest.benchmarks.rodinia_srad).toBe(false);
      // One plot per (parameters, kernel), as the file viewer has them.
      const index = indexReport(report.data, report.benchmarks);
      const fileBenchmarks = index.groups.get('gpu').benchmarks;
      expect(manifest.plots.gpu).toEqual(
        fileBenchmarks.map((b) => [manifest.benchmark_keys.indexOf(b.id), b.plots.length]),
      );
      expect(manifest.plots.gpu.map(([, count]) => count)).toEqual([4, 4, 2]);
      const nwPath = `/launches/plots?format=4&rid=${manifest.id}&group=gpu&benchmark=rodinia_nw`;
      const {body: page} = await api(nwPath + '&links=1');
      expect(page.total).toBe(4);
      expect(page.plots.map((p) => [p.non_scaling_params.penalty, p.kernel])).toEqual([
        [1, 'nw_kernel1'], [1, 'nw_kernel2'], [10, 'nw_kernel1'], [10, 'nw_kernel2'],
      ]);
      const [kernel1, kernel2] = page.plots;
      expect(JSON.parse(kernel1.chart_key)).toEqual([{penalty: 1}, 'nw_kernel1']);
      // Each row is the sum over the kernel's launches at its x, the same
      // as the file viewer's.
      const fileRows = (plot) => summedRows(plot.points);
      fileBenchmarks[0].plots.forEach((plot, i) =>
        expect(page.plots[i].rows).toEqual(JSON.parse(JSON.stringify(fileRows(plot)))));
      const at = (plot, x) => plot.rows.find((row) => row.x === x);
      const sum = (n, ks, of) => ks.reduce((total, k) => total + of(n, k), 0);
      // n=32 launches kernel1 twice (k = 1, 2) and kernel2 once (k = 3).
      expect(at(kernel1, 32).values).toEqual({hw: sum(32, [1, 2], hwOf), sim: sum(32, [1, 2], simOf)});
      expect(at(kernel1, 32).launches).toEqual({count: 2, unavailable: {}, marks: {}});
      expect(at(kernel2, 32).values.hw).toBe(hwOf(32, 3));
      // At n=48 kernel1 runs k = 1..3: k = 3 failed, so its sim sum is
      // unavailable, marked, and counted; hw still sums.
      expect(at(kernel1, 48).values).toEqual({hw: sum(48, [1, 2, 3], hwOf), sim: null});
      expect(at(kernel1, 48).statuses).toEqual({sim: {state: 'failed', reason: 'crashed'}});
      expect(at(kernel1, 48).launches).toEqual({
        count: 3, unavailable: {sim: 1}, marks: {sim: [['failed', null, 1, [['crashed', 1]], 0]]},
      });
      // Error totals count every launch's pair, not the sums.
      const pairsOf = (plot) => comparisonPairs(plot.points, report.benchmarks);
      const filePlot = fileBenchmarks[0].plots[0];
      expect(kernel1.totals.ns[0]).toBe(pairsOf(filePlot).length);
      expect(kernel1.totals.ns[0]).toBe(2 + 2 + 4);
      // Summary statistics use every launch individually.
      const {body: summary} = await api(`/launches/summary?rid=${manifest.id}&scope=overview`);
      expect(summary.count).toBe(index.pairs.length);
      const launchAt = summary.samples.launch.findIndex((value) => value !== null);
      const plotEntry = summary.plots[summary.samples.plot[launchAt]];
      expect(plotEntry).toHaveLength(4);
      expect(typeof plotEntry[3]).toBe('string');
      // A sum's launches, in index order.
      const {body: launches} = await api(`/launches/launches/${kernel1.id}/48?rid=${manifest.id}`);
      expect(launches.rows.map((row) => row.launch)).toEqual([1, 2, 3].map((index) => ({kernel: 'nw_kernel1', index})));
      expect(launches.rows[2].statuses).toEqual({sim: {state: 'failed', reason: 'crashed'}});
      expect(launches.next).toBeNull();
      expect((await api(`/launches/launches/${kernel1.id}/48?rid=${manifest.id}&after=x`)).status).toBe(400);
      expect((await api(`/launches/launches/${kernel1.id}/48?rid=${manifest.id}&after=2`)).body.rows).toHaveLength(1);
      // One launch, or a 404 without its index.
      const point = (query) => api(`/launches/points/${kernel1.id}/48?rid=${manifest.id}${query}`);
      expect((await point('&launch=3')).body.point).toEqual(launches.rows[2]);
      expect((await point('')).status).toBe(404);
      expect((await point('&launch=0')).status).toBe(400);
      // A summed chunk ends after a complete sum and resumes after it.
      const chunked = [];
      // The CSV has one row per launch, with its kernel and index.
      const csv = await runCsv(manifest, async (query) => {
        chunked.push(query);
        return (await api(`/launches/plots?${query}`)).body;
      });
      expect(chunked.every((query) => query.includes('raw=1'))).toBe(true);
      expect(csv.rows).toBe(data.length);
      const lines = csv.chunks.join('').split('\r\n').slice(1, -1);
      const columns = csv.chunks[0].split('\r\n')[0].split(',');
      const nw48 = lines
        .filter((line) => line.startsWith('rodinia_nw,gpu,n,48,nw_kernel1,'))
        .map((line) => line.split(','));
      expect(nw48.map((cells) => cells[columns.indexOf('launch_index')])).toEqual(['1', '2', '3', '1', '2', '3']);
      expect(nw48[2][columns.indexOf('sim_state')]).toBe('failed');
      // Raw pages reject promotion and continue at a launch.
      expect((await api(nwPath + '&raw=1&promote=penalty')).status).toBe(400);
      expect((await api(nwPath + '&raw=1&after=1:2')).status).toBe(400);
      const {body: rawTail} = await api(nwPath + `&raw=1&after=${kernel1.id}:48:2`);
      expect(rawTail.plots[0].rows[0].launch).toEqual({kernel: 'nw_kernel1', index: 3});
      expect('totals' in rawTail.plots[0]).toBe(false);
      // A summed page continues after the cursor's whole sum.
      const {body: tail} = await api(nwPath + `&after=${kernel1.id}:48`);
      expect(tail.plots[0].rows.map((row) => row.x)).toEqual([64]);
    }, 60_000);

    it('counts every launch in chart totals and marks a sum missing a launch without a status', async () => {
      const at = (x, index, values, statuses) => ({
        group: 'g', benchmark: 'b', x, non_scaling_params: {}, launch: {kernel: 'k', index}, values,
        ...(statuses && {statuses}),
      });
      const data = [
        at(1, 1, {hw: 10, sim: 11}), at(1, 2, {hw: 20, sim: 25}),
        // x = 2 is incomplete: launch 2 has no simulator value and no status.
        at(2, 1, {hw: 30, sim: 27}), at(2, 2, {hw: 40, sim: null}),
        at(3, 1, {hw: 50, sim: 60}), at(3, 2, {hw: 60, sim: null}, {sim: {state: 'queued'}}),
      ];
      const report = runReport({g: {name: 'G'}},
        {b: {scaling_param: 'x', params: {x: {unit: ''}}, values: timing}}, data);
      const manifest = await seed('launch-totals', report);
      const {body} = await api(`/launch-totals/plots?format=4&rid=${manifest.id}&group=g&benchmark=b`);
      const [plot] = body.plots;
      const [filePlot] = indexReport(report.data, report.benchmarks).groups.get('g').benchmarks[0].plots;
      expect(plot.rows).toEqual(JSON.parse(JSON.stringify(summedRows(filePlot.points))));
      expect(plot.totals).toEqual(unitErrorTotals(comparisonPairs(filePlot.points, report.benchmarks)));
      expect(plot.totals.ns[0]).toBe(4);
      for (const x of [2, 3]) {
        const row = plot.rows.find((r) => r.x === x);
        expect(row.values.sim).toBeNull();
        expect(row.statuses).toEqual({sim: {state: 'unavailable'}});
        expect(rowMarks(row, 'sim')).toEqual([{status: {state: 'unavailable'}, launches: 1}]);
      }
    });

    // `series` − 1 failed series per launch, each launch with its own long
    // reason.
    const wideLaunches = (launches, sums, series = 64) => {
      const values = Object.fromEntries(
        Array.from({length: series}, (_, i) => ['s' + i, {name: 'Series ' + i, unit: 'ns'}]),
      );
      const data = [];
      for (const [x, count] of sums.map((x, i) => [x, i === 0 ? launches : 2]))
        for (let index = 1; index <= count; index++)
          data.push({
            group: 'g', benchmark: 'b', x, non_scaling_params: {}, launch: {kernel: 'k', index},
            values: {s0: index},
            statuses: Object.fromEntries(Array.from({length: series - 1}, (_, s) => [
              's' + (s + 1), {state: 'failed', reason: String(index).padEnd(1000, 'r')},
            ])),
          });
      return runReport({g: {name: 'G'}}, {b: {scaling_param: 'x', params: {x: {unit: ''}}, values}}, data);
    };

    it('bounds a wide sum and continues after it', async () => {
      const report = wideLaunches(400, [1, 2, 3]);
      const manifest = await seed('wide-sum', report);
      const path = `/wide-sum/plots?format=4&rid=${manifest.id}&group=g&benchmark=b`;
      const {body, bytes} = await api(path);
      expect(bytes).toBeLessThanOrEqual(4 * 1024 * 1024);
      const [plot] = body.plots;
      expect(plot.rows.map((row) => row.x)).toEqual([1, 2, 3]);
      const [wide] = plot.rows;
      expect(wide.launches.count).toBe(400);
      expect(wide.values).toEqual({s0: 400 * 401 / 2, ...Object.fromEntries(
        Array.from({length: 63}, (_, s) => ['s' + (s + 1), null]))});
      const [[state, , launches, reasons, others]] = wide.launches.marks.s7;
      expect([state, launches, reasons.length, others]).toEqual(['failed', 400, SUM_REASONS, 400 - SUM_REASONS]);
      // The longest JSON escapes (6 bytes per character): a sum with these
      // reasons over three states stays complete within a budget that one
      // listing three reasons per state would exceed (7 series × 9 × 6 KB).
      const escaped = wideLaunches(30, [1], 8);
      const states = ['failed', 'timeout', 'unsupported'];
      for (const point of escaped.data)
        for (const [s, status] of Object.entries(point.statuses)) {
          status.state = states[(point.launch.index + Number(s.slice(1))) % 3];
          status.reason = (point.launch.index + '\u0001\u001f"\\').padEnd(1000, '\u0001');
        }
      const escapedRun = await seed('escaped-sum', escaped);
      const budget = 256 * 1024;
      const {body: escapedPage, bytes: escapedBytes} = await api(
        `/escaped-sum/plots?format=4&rid=${escapedRun.id}&group=g&benchmark=b`,
        {env: {PLOT_PAGE_BYTES: String(budget)}});
      expect(escapedBytes).toBeLessThanOrEqual(budget);
      expect(escapedPage.next).toBeNull();
      const [escapedRow] = escapedPage.plots[0].rows;
      expect(escapedRow.launches.count).toBe(30);
      expect(Object.keys(escapedRow.launches.marks)).toHaveLength(7);
      for (const marks of Object.values(escapedRow.launches.marks)) {
        expect(marks.map(([state, , n]) => [state, n]).sort()).toEqual(states.map((state) => [state, 10]));
        expect(marks.reduce((n, [, , , reasons]) => n + reasons.length, 0)).toBe(SUM_REASONS);
      }
      expect(reasons[0]).toEqual(['1'.padEnd(1000, 'r'), 1]);
      // A continuation after the wide sum returns the rest.
      const {body: tail} = await api(path + `&after=${plot.id}:1`);
      expect(tail.plots[0].rows.map((row) => row.x)).toEqual([2, 3]);
      expect(tail.next).toBeNull();
    }, 60_000);

    it('counts undrawn sums against the read budget and continues after them', async () => {
      const at = (x, index, values, statuses) => ({
        group: 'g', benchmark: 'b', x, non_scaling_params: {}, launch: {kernel: 'k', index}, values,
        ...(statuses && {statuses}),
      });
      const queued = {sim: {state: 'queued'}};
      const data = [
        at(1, 1, {hw: 10, sim: 11}), at(1, 2, {hw: 20, sim: 25}),
        // A long stretch of sums that draw nothing.
        ...Array.from({length: 40}, (_, i) => [at(2 + i, 1, {hw: null}, queued), at(2 + i, 2, {hw: null}, queued)]).flat(),
        at(50, 1, {hw: 30, sim: 33}), at(50, 2, {hw: 40, sim: 38}),
      ];
      const report = runReport({g: {name: 'G'}},
        {b: {scaling_param: 'x', params: {x: {unit: ''}}, values: timing}}, data);
      const manifest = await seed('undrawn-budget', report);
      const rows = [],
        totals = [],
        cursors = [];
      let after = null;
      do {
        const {body} = await api(
          `/undrawn-budget/plots?format=4&rid=${manifest.id}&group=g&benchmark=b` +
            (after ? '&after=' + after : ''),
          {env: {PLOT_RAW_ROWS: '10'}},
        );
        for (const plot of body.plots) {
          rows.push(...plot.rows);
          totals.push(plot.totals);
        }
        if (body.next) cursors.push(body.next);
        after = body.next;
      } while (after && cursors.length < 100);
      // Each chunk reads at most 10 points (5 sums), so the cursor moves
      // through the undrawn stretch, past sums that emitted no row.
      expect(cursors.length).toBeGreaterThanOrEqual(8);
      expect(new Set(cursors).size).toBe(cursors.length);
      expect(rows.map((row) => row.x)).toEqual([1, 50]);
      const [filePlot] = indexReport(report.data, report.benchmarks).groups.get('g').benchmarks[0].plots;
      expect(mergeUnitTotals(totals)).toEqual(unitErrorTotals(comparisonPairs(filePlot.points, report.benchmarks)));
    });

    it('pages the launches of a wide sum within the byte budget', async () => {
      const report = wideLaunches(300, [1]);
      const manifest = await seed('wide-launches', report);
      const {body: page} = await api(`/wide-launches/plots?format=4&rid=${manifest.id}&group=g&benchmark=b`);
      const id = page.plots[0].id;
      const seen = [];
      let after = null,
        pages = 0;
      do {
        const {body, bytes} = await api(
          `/wide-launches/launches/${id}/1?rid=${manifest.id}${after ? '&after=' + after : ''}`);
        expect(bytes).toBeLessThanOrEqual(4 * 1024 * 1024);
        pages++;
        seen.push(...body.rows.map((row) => row.launch.index));
        if (body.next) expect(body.next).toBe(String(seen.at(-1)));
        after = body.next;
      } while (after);
      expect(pages).toBeGreaterThanOrEqual(4);
      expect(seen).toEqual(Array.from({length: 300}, (_, i) => i + 1));
    }, 60_000);

    it('exports every launch of an exported plot, and no invisible plot', async () => {
      const point = (x, values, extra = {}) => ({group: 'g', benchmark: 'b', x, non_scaling_params: {}, values, ...extra});
      const queued = {statuses: {sim: {state: 'queued'}}};
      const data = [
        point(1, {hw: 1, sim: 1}, {launch: {kernel: 'k', index: 1}}),
        // Draws nothing, inside a visible plot: exported.
        point(1, {hw: null}, {launch: {kernel: 'k', index: 2}, ...queued}),
        // A plot of queued launches only is invisible: not exported, as an
        // invisible plot without launches is not.
        point(1, {hw: null}, {launch: {kernel: 'q', index: 1}, ...queued}),
        point(1, {hw: 2, sim: 2}),
        // An undrawn point without a launch stays out of the CSV.
        point(2, {hw: null}, queued),
      ];
      const report = runReport({g: {name: 'G'}},
        {b: {scaling_param: 'x', params: {x: {unit: ''}}, values: timing}}, data);
      const manifest = await seed('csv-launches', report);
      const csv = await runCsv(manifest, async (query) => (await api(`/csv-launches/plots?${query}`)).body);
      const lines = csv.chunks.join('').split('\r\n').slice(1, -1);
      expect(csv.rows).toBe(3);
      expect(lines.map((line) => line.split(',').slice(3, 6))).toEqual([
        ['1', 'k', '1'], ['1', 'k', '2'], ['1', '', ''],
      ]);
    });

    it('pages promoted charts over the plots that differ only in the promoted parameter', async () => {
      const data = [...nwPoints({sizes: [32, 48, 64], penalties: [1, 10, 2]})];
      const report = {
        ...launchReport(data),
        progress: {total: data.length, completed: 0, running: 0},
      };
      const manifest = await seed('promoted', report);
      const path = `/promoted/plots?format=4&rid=${manifest.id}&group=gpu&benchmark=rodinia_nw&links=1`;
      const {body} = await api(path + '&promote=penalty');
      // One chart per kernel, each over the three penalties.
      expect(body.total).toBe(2);
      const charts = Map.groupBy(body.plots, (plot) => plot.chart);
      expect([...charts.values()].map((plots) => plots.map((p) => [p.kernel, p.non_scaling_params.penalty])))
        .toEqual([
          [['nw_kernel1', 1], ['nw_kernel1', 10], ['nw_kernel1', 2]],
          [['nw_kernel2', 1], ['nw_kernel2', 10], ['nw_kernel2', 2]],
        ]);
      const [first] = body.plots;
      expect(JSON.parse(first.chart_key)).toEqual([{}, 'nw_kernel1', 'penalty']);
      const locate = (token, promote = 'penalty') =>
        api(path + `&promote=${promote}&locate=` + encodeURIComponent(token));
      expect(await locate(body.plots[3].chart_key)).toMatchObject({status: 200, body: {index: 1}});
      // Unpromoted, the same token names no chart.
      expect((await api(path + '&locate=' + encodeURIComponent(first.chart_key))).status).toBe(404);
      // A point locates its plot's promoted chart.
      expect(await api(path + '&promote=penalty&point=' + encodeURIComponent(JSON.stringify([body.plots[5].id, 32]))))
        .toMatchObject({status: 200, body: {index: 1, chart_key: body.plots[5].chart_key}});
      // Slopes, from the page's rows, match the file viewer's.
      const index = indexReport(report.data, report.benchmarks);
      const [fileChart] = groupCharts(index.groups.get('gpu').benchmarks[0].plots, 'penalty');
      const curves = [{id: 'hw'}, {id: 'sim'}];
      const fileSlopes = promotedRows(
        fileChart.plots.map((plot) => ({...plot, rows: summedRows(plot.points)})),
        'penalty',
        curves,
      );
      const hostedSlopes = promotedRows(
        charts.get(first.chart).map((plot) => ({params: plot.non_scaling_params, kernel: plot.kernel, rows: plot.rows})),
        'penalty',
        curves,
      );
      expect(hostedSlopes.map((row) => [row.x, row.values])).toEqual(fileSlopes.map((row) => [row.x, row.values]));
      expect(hostedSlopes.map((row) => row.x)).toEqual([1, 2, 10]);
      // Only a declared non-scaling parameter can be promoted.
      for (const promote of ['n', 'missing'])
        expect((await api(path + '&promote=' + promote)).status).toBe(400);
    });

    it('validates launches and promotion, and keeps one kind of point per plot', async () => {
      const key = 'launch-validation';
      const benchmarks = {b: {scaling_param: 'x', params: {x: {unit: ''}, p: {unit: ''}}, values: timing}};
      await open(key, {title: 'V', description: '', live: true, groups: {g: {name: 'G'}}}, benchmarks,
        {total: 1, completed: 0, running: 0});
      const point = (extra) => ({group: 'g', benchmark: 'b', x: 1, non_scaling_params: {p: 1}, values: {hw: 1}, ...extra});
      const rejects = async (launch, message) =>
        expect(put(key, [point({launch})])).rejects.toThrow(message);
      await rejects('k', 'points[0].launch must be an object');
      await rejects({kernel: 'k'}, 'points[0].launch is missing "index"');
      await rejects({kernel: 'k', index: 1, x: 2}, 'points[0].launch has unknown key "x"');
      await rejects({kernel: '', index: 1}, 'points[0].launch.kernel must not be empty');
      await rejects({kernel: 7, index: 1}, 'points[0].launch.kernel must be a string');
      await rejects({kernel: 'a\tb', index: 1}, 'without control characters');
      await rejects({kernel: 'k'.repeat(201), index: 1}, 'at most 200 bytes');
      for (const index of [0, -1, 1.5, '1', 2147483648, null])
        await rejects({kernel: 'k', index}, 'points[0].launch.index must be an integer from 1 to 2147483647');
      // The same (parameters, kernel, x, index) is one point; a batch
      // updates it.
      await put(key, [point({launch: {kernel: 'k', index: 1}}), point({launch: {kernel: 'k', index: 1.0}, values: {hw: 2}})]);
      await put(key, [point({launch: {kernel: 'k', index: 2}}), point({launch: {kernel: 'j', index: 1}}), point({})]);
      const points = (await sql(
        `SELECT pl.kernel, p.launch, o.value FROM cr.points p JOIN cr.plots pl ON pl.id = p.plot_id
         JOIN cr.runs r ON r.id = pl.run_id JOIN cr.observations o ON o.point_id = p.id
         WHERE r.key = $1 ORDER BY pl.id, p.launch`, [key])).rows;
      expect(points).toEqual([
        {kernel: 'k', launch: 1, value: 2},
        {kernel: 'k', launch: 2, value: 1},
        {kernel: 'j', launch: 1, value: 1},
        {kernel: null, launch: null, value: 1},
      ]);
      // A plot never mixes points with and without a launch.
      await expect(sql(
        `INSERT INTO cr.points (plot_id, group_id, benchmark_id, x, launch)
         SELECT id, group_id, benchmark_id, 2, 1 FROM cr.plots WHERE kernel IS NULL AND run_id =
           (SELECT id FROM cr.runs WHERE key = $1)`, [key])).rejects.toThrow(/points_plot_launched_fkey/);
      await expect(sql(
        `INSERT INTO cr.points (plot_id, group_id, benchmark_id, x)
         SELECT id, group_id, benchmark_id, 2 FROM cr.plots WHERE kernel = 'k' AND run_id =
           (SELECT id FROM cr.runs WHERE key = $1)`, [key])).rejects.toThrow(/points_plot_launched_fkey/);
      // promote names a declared non-scaling parameter, fixed at declaration.
      const declare = (k, b) => open(k, {title: 'V', description: '', live: true, groups: {g: {name: 'G'}}},
        {b: {...benchmarks.b, ...b}}, {total: 1, completed: 0, running: 0});
      await expect(declare('promote-scaling', {promote: 'x'})).rejects.toThrow(
        'benchmarks.b.promote is not a declared parameter other than the scaling parameter');
      await expect(declare('promote-missing', {promote: 'q'})).rejects.toThrow('is not a declared parameter');
      await expect(declare('promote-type', {promote: 1})).rejects.toThrow('benchmarks.b.promote must be a string');
      await declare('promote-ok', {promote: 'p'});
      await expect(declare('promote-ok', {})).rejects.toThrow('benchmarks.b.promote differs from the stored value');
      await expect(declare('promote-ok', {promote: 'x'})).rejects.toThrow('is not a declared parameter');
      await declare('promote-ok', {promote: 'p'});
      expect((await sql(`SELECT cr.declared_metadata(id) -> 'benchmarks' -> 'b' ->> 'promote' AS promote
        FROM cr.runs WHERE key = 'promote-ok'`)).rows[0].promote).toBe('p');
    });

    it('stores optional Y ÷ X defaults and preserves old declarations on resume', async () => {
      const spec = (value) => ({...nwBenchmark, divide_by_x: value});
      const declare = (key, b) => open(key, {title: 'Ratios', description: '', live: true,
        groups: {gpu: {name: 'GPU'}}}, {nw: b}, {total: 1, completed: 0, running: 0});
      for (const invalid of ['true', 0, null, {}])
        await expect(declare('bad-division', spec(invalid))).rejects.toThrow('divide_by_x must be a boolean');
      for (const value of [true, false]) {
        const key = 'divide-by-x-' + value;
        await declare(key, spec(value));
        await declare(key, spec(value));
        expect((await api('/' + key)).body.benchmarks.nw.divide_by_x).toBe(value);
        const meta = await sql('SELECT cr.declared_metadata(id) AS m FROM cr.runs WHERE key=$1', [key]);
        expect(meta.rows[0].m.benchmarks.nw.divide_by_x).toBe(value);
        await declare(key, nwBenchmark);
        expect((await api('/' + key)).body.benchmarks.nw.divide_by_x).toBe(value);
        await expect(declare(key, spec(!value))).rejects.toThrow('divide_by_x differs');
      }
      const before = (await api('/mgpusim.pre-launch')).body;
      expect(Object.values(before.benchmarks).every((b) => !('divide_by_x' in b))).toBe(true);
    });

    it('validates the default chart level and preserves it across resumes and exports', async () => {
      const declare = (key, extra) => open(key, {title: 'Levels', description: '', live: true,
        groups: {gpu: {name: 'GPU'}}}, {nw: {...nwBenchmark, promote: 'penalty', divide_by_x: true, ...extra}},
        {total: 1, completed: 0, running: 0});
      for (const invalid of ['Program', 'both', '', true, null, ['program']])
        await expect(declare('bad-level', {display_level: invalid})).rejects.toThrow('display_level must be program or kernel');
      for (const invalid of [null, 1, [], [0, 1, 2], [null], ['1'], [false], [1, 1], [2, 1]])
        await expect(declare('bad-breaks', {promote_breaks: invalid})).rejects.toThrow('promote_breaks');
      await expect(declare('no-axis', {promote: undefined, promote_breaks: [1]})).rejects.toThrow('promote_breaks');
      const overflow = JSON.stringify({...nwBenchmark, promote: 'penalty', promote_breaks: ['big']})
        .replace('"big"', '1e999');
      await expect(sql("SELECT cr.check_benchmark('nw', $1::json)", [overflow])).rejects.toThrow('promote_breaks');
      for (const level of ['program', 'kernel']) {
        const key = 'defaults-' + level;
        const spec = {display_level: level, promote_breaks: level === 'program' ? [256, 32768] : [-0.5]};
        await declare(key, spec);
        await declare(key, spec);
        await declare(key, {});
        const meta = await sql('SELECT cr.declared_metadata(id) AS m FROM cr.runs WHERE key=$1', [key]);
        expect(meta.rows[0].m.benchmarks.nw).toMatchObject(spec);
        expect((await api('/' + key)).body.benchmarks.nw).toMatchObject({...spec, promote: 'penalty', divide_by_x: true});
        await expect(declare(key, {display_level: level === 'kernel' ? 'program' : 'kernel'}))
          .rejects.toThrow('display_level differs');
        await expect(declare(key, {promote_breaks: [12]})).rejects.toThrow('promote_breaks differs');
      }
      await declare('both-levels', {});
      await expect(declare('both-levels', {display_level: 'kernel'})).rejects.toThrow('display_level differs');
      await expect(declare('both-levels', {promote_breaks: [1]})).rejects.toThrow('promote_breaks differs');
      const before = (await api('/mgpusim.pre-launch')).body;
      expect(Object.values(before.benchmarks).every((b) => !('display_level' in b))).toBe(true);
      expect(Object.values(before.benchmarks).every((b) => !('promote_breaks' in b))).toBe(true);
    });

    it('enables division only on the existing scan and lets the old producer keep writing', async () => {
      const migration = readFileSync(new URL(
        '../netlify/database/migrations/20261225131300_scan_display.sql', import.meta.url), 'utf8');
      const key = 'mgpusim-mi300x-v5.8.1';
      const scan = {scaling_param: 'array_bytes', params: {array_bytes: {unit: 'B'}},
        values: {hw: {unit: 'ns', name: 'GPU time'}}};
      const args = [{title: 'Scan', description: '', live: true, groups: {g: {name: 'GPU'}}},
        {sequential_memory_scan: scan, other: scan}, {total: 1, running: 0, completed: 0},
        'mgpusim', 'v5.8.1', 'MI300X'];
      await call('open_run', key, ...args);
      const before = await runOf(key);
      // The test database has its own identity sequence.
      const scoped = migration.replace('id = 4773', 'id = ' + before.id);
      await sql(scoped);
      await sql(scoped);
      const after = await runOf(key);
      expect(Number(after.revision)).toBe(Number(before.revision) + 1);
      expect(after.updated_at).toEqual(before.updated_at);
      const {benchmarks} = (await api('/' + key)).body;
      expect(benchmarks.sequential_memory_scan.divide_by_x).toBe(true);
      expect(benchmarks.other).not.toHaveProperty('divide_by_x');
      await call('open_run', key, ...args);
      await put(key, [{group: 'g', benchmark: 'sequential_memory_scan', x: 4096,
        non_scaling_params: {}, values: {hw: 1024}}]);
      expect((await api('/' + key)).body.benchmarks.sequential_memory_scan.divide_by_x).toBe(true);
    });

    it('keeps a run written before launches with launch as a parameter', async () => {
      const {body} = await api('/mgpusim.pre-launch');
      expect(Object.values(body.plots).flat().length).toBeGreaterThan(0);
      const [group] = body.group_order;
      const [[index]] = body.plots[group];
      const {body: page} = await api(
        `/mgpusim.pre-launch/plots?format=4&rid=${body.id}&group=${group}&benchmark=${body.benchmark_keys[index]}`);
      expect(page.plots[0].kernel).toBeNull();
      expect(page.plots[0].rows.every((row) => !('launch' in row))).toBe(true);
    });

    it('keeps producer-chosen keys and first-appearance order', async () => {
      const point = (group, x) => ({
        group, benchmark: 'constructor', x, non_scaling_params: {}, values: {hw: x, sim: x * 2},
      });
      const data = [point('10', 1), point('2', 1), point('constructor', 1), point('10', 2)];
      const report = runReport(
        {constructor: {name: 'Builder'}, 2: {name: 'Two'}, 10: {name: 'Ten'}},
        {constructor: {scaling_param: 'x', params: {x: {unit: ''}}, values: timing}},
        data,
      );
      const manifest = await seed('keys', report);
      expect(manifest.group_order).toEqual(['10', '2', 'constructor']);
      expect(manifest.report.groups.constructor).toEqual({name: 'Builder'});
      expect(manifest.plots.constructor).toEqual([[0, 1]]);
      expect(Object.keys(manifest.benchmarks.constructor.values)).toEqual(['hw', 'sim']);
      const summary = await api(`/keys/summary?rid=${manifest.id}&scope=overview`);
      expect(summary.status).toBe(200);
      expect(summary.body.count).toBe(4);
      const group = await api(
        `/keys/summary?rid=${manifest.id}&scope=group:${manifest.group_ids.constructor}`,
      );
      expect(group.body.benchmark_stats[0][1]).toBe(1);
    });
  });

  describe('headline groups', () => {
    const values = {
      hw: {name: 'GPU time', unit: 'ns', role: 'hardware_measurement'},
      sim: {name: 'Simulated time', unit: 'ns', role: 'simulator_output'},
    };
    const benchmarks = {b: {scaling_param: 'x', params: {x: {unit: ''}}, values}};
    const report = (groups) => ({title: 'Headline', description: '', live: true, groups});
    const groupsOf = (flags) => Object.fromEntries(
      Object.entries(flags).map(([key, headline]) => [
        key, headline === undefined ? {name: key} : {name: key, headline},
      ]),
    );
    const progress = {total: 1, completed: 0, running: 0};
    const declare = (key, flags) => open(key, report(groupsOf(flags)), benchmarks, progress);
    // Group n has n comparisons, which are off by a factor of n + 1.
    const pointsOf = (groups) => groups.flatMap((group, g) =>
      Array.from({length: g + 1}, (_, x) => ({
        group, benchmark: 'b', x, non_scaling_params: {}, values: {hw: 10, sim: 10 * (g + 2)},
      })));
    const client = (store) => async (path, options = {}) => {
      const response = await handleApi(
        new Request('http://localhost/api/v1/runs' + path),
        {pool, store, env: {SUMMARY_MIN_INTERVAL: '60'}, ...options},
      );
      return {status: response.status, body: await response.json()};
    };
    const seed = async (key, flags, finish = true) => {
      await declare(key, flags);
      await put(key, pointsOf(Object.keys(flags)));
      if (finish) await call('finish_run', key, 'completed', null);
      const store = memoryStore();
      const api = client(store);
      const manifest = (await api('/' + key)).body;
      const get = (kind, scope, options) =>
        api(`/${key}/${kind}?rid=${manifest.id}&scope=${scope}&format=${kind === 'pairs' ? PAIRS_FORMAT : SUMMARY_FORMAT}`, options);
      return {store, manifest, ids: manifest.group_ids, get};
    };
    const broken = {pool: {connect: () => Promise.reject(new Error('no database'))}};

    it('stores the flag, which is optional, boolean and fixed at declaration', async () => {
      // Runs declared before the migration have no headline group.
      const before = (await client(memoryStore())('/mgpusim.pre-headline')).body;
      expect(before.report.groups).toEqual(example.report.groups);
      for (const [i, headline] of [null, 'true', 1].entries())
        await expect(declare('headline-bad-' + i, {a: headline})).rejects.toThrow(/headline must be a boolean/);
      await declare('headline-meta', {a: true, b: false, c: undefined});
      const revision = (await runOf('headline-meta')).revision;
      await declare('headline-meta', {a: true, b: undefined, c: false});
      expect((await runOf('headline-meta')).revision).toBe(revision);
      for (const flags of [{a: false}, {a: undefined}, {b: true}, {c: true}])
        await expect(declare('headline-meta', flags)).rejects.toThrow(/headline differs from the stored value/);
      await declare('headline-meta', {d: true});
      const {report: stored} = (await client(memoryStore())('/headline-meta')).body;
      expect(stored.groups).toEqual({
        a: {name: 'a', headline: true}, b: {name: 'b'}, c: {name: 'c'}, d: {name: 'd', headline: true},
      });
      const [{metadata}] = (await sql(
        "SELECT cr.declared_metadata(id) AS metadata FROM cr.runs WHERE key = 'headline-meta'")).rows;
      expect(metadata.report.groups).toEqual(stored.groups);
    });

    it('covers one headline group by its group scope, for summaries and pairs', async () => {
      const {store, ids, get} = await seed('headline-one', {micro: false, full: true});
      for (const kind of ['summary', 'pairs']) {
        const {body} = await get(kind, 'overview');
        expect([body.scope, body.count, body.relabeled]).toEqual(['group:' + ids.full, 2, false]);
        expect(body.groups).toEqual([[ids.full, 'full', 'full']]);
        // Every spelling of the same set shares the entry.
        for (const scope of [`group:${ids.full}`, `groups:${ids.full}`, `groups:${ids.full},${ids.full}`])
          expect((await get(kind, scope, broken)).body).toEqual(body);
        // Both groups together are not the default set.
        const all = `groups:${ids.micro},${ids.full}`;
        const both = await get(kind, `groups:${ids.full},${ids.micro},${ids.full}`);
        expect([both.body.scope, both.body.count, both.body.relabeled]).toEqual([all, 3, true]);
        expect((await get(kind, all, broken)).body).toEqual(both.body);
      }
      const {body: full} = await get('summary', 'overview');
      expect(full.stats).toEqual([['Average error', '200.00%'], ['Max error', '200.00%']]);
      // The progress card keeps counting the whole run.
      expect(full.point_progress.total).toBe(3);
      expect([...store.entries.keys()].map((key) => key.split('/').at(-1)).sort()).toEqual(
        [`group:${ids.full}`, `groups:${ids.micro},${ids.full}`].flatMap((scope) => [scope, scope]),
      );
    });

    it('names several headline groups, not overview', async () => {
      const {store, ids, get} = await seed('headline-two', {a: true, b: undefined, c: true});
      for (const kind of ['summary', 'pairs']) {
        const {body} = await get(kind, `groups:${ids.c},${ids.a}`);
        expect([body.scope, body.count]).toEqual([`groups:${ids.a},${ids.c}`, 4]);
        expect(body.groups.map(([, key]) => key)).toEqual(['a', 'c']);
        expect((await get(kind, body.scope, broken)).body).toEqual(body);
        // `overview` is never an entry here: it is resolved each time.
        expect((await get(kind, 'overview')).body).toEqual(body);
        expect((await get(kind, 'overview', broken)).status).toBe(500);
        expect((await get(kind, 'groups:' + ids.b)).body.scope).toBe('group:' + ids.b);
        // All groups, in any order, is a subset like any other.
        expect((await get(kind, `groups:${ids.a},${ids.b},${ids.c}`)).body.count).toBe(6);
      }
      expect(store.entries.size).toBe(6);
      expect([...store.entries.keys()].some((key) => key.endsWith('/overview'))).toBe(false);
    });

    it('keeps covering every group when none is headline', async () => {
      const {store, ids, get} = await seed('headline-none', {a: undefined, b: undefined});
      const all = pointsOf(['a', 'b']);
      const expected = errorStats(comparisonPairs(all, benchmarks));
      const {body} = await get('summary', 'overview');
      expect([body.scope, body.count, body.relabeled, body.stats]).toEqual(['overview', 3, true, expected]);
      expect((await get('summary', `groups:${ids.b},${ids.a}`)).body).toEqual(body);
      expect([...store.entries.keys()]).toHaveLength(1);
      // Cached like before headline groups existed.
      const [{metadata}] = store.entries.values();
      expect(Object.keys(metadata)).toEqual(['key', 'revision', 'state', 'computed_at']);
      const api = await seed('headline-none-live', {a: undefined, b: undefined}, false);
      const {body: before} = await api.get('summary', 'overview');
      await declare('headline-none-live', {c: undefined});
      expect((await api.get('summary', 'overview')).body).toEqual(before);
    });

    it('rejects malformed, unknown and unbounded subsets', async () => {
      const {store, ids, get} = await seed('headline-many', Object.fromEntries(
        Array.from({length: 7}, (_, i) => ['g' + i, i < 2])));
      for (const kind of ['summary', 'pairs']) {
        for (const scope of ['groups:', 'groups:a', 'groups:0', 'groups:01', 'groups:1,', 'groups:1,,2',
          'groups:-1', 'groups:1.5', 'groups:1%202', 'groups:9999999999999999',
          'groups:' + Array.from({length: 17}, (_, i) => i + 1), 'overview,group:1'])
          expect((await get(kind, scope)).status, scope).toBe(400);
        for (const scope of [`groups:${ids.g0},999999`, 'groups:999999', 'group:999999'])
          expect((await get(kind, scope)).status, scope).toBe(404);
        // Seven groups would have 127 subsets: only the named scopes exist.
        const subset = await get(kind, `groups:${ids.g0},${ids.g2}`);
        expect(subset.status).toBe(400);
        expect(subset.body.error).toMatch(/more than 6 groups/);
        // The default set exists under every spelling.
        const {body} = await get(kind, 'overview');
        expect(body.scope).toBe(`groups:${ids.g0},${ids.g1}`);
        for (const scope of ['overview', `groups:${ids.g1},${ids.g0}`])
          expect((await get(kind, scope)).body).toEqual(body);
        if (kind === 'pairs')
          expect((await get(kind, `${body.scope}&revision=${body.revision}&offset=0`)).body).toEqual(body);
        expect((await get(kind, `groups:${ids.g2}`)).body.scope).toBe('group:' + ids.g2);
      }
      expect(store.entries.size).toBe(4);
    });

    it('never serves another group set from a live entry', async () => {
      const {ids, get} = await seed('headline-live', {a: true, b: true, c: undefined}, false);
      expect((await get('summary', 'overview')).body.count).toBe(3);
      await declare('headline-live', {d: true});
      const {body: manifest} = await client(memoryStore())('/headline-live');
      // Within the interval: `overview` names another set than before.
      const former = await get('summary', `groups:${ids.a},${ids.b}`);
      expect(former.body.scope).toBe(`groups:${ids.a},${ids.b}`);
      const now = await get('summary', `groups:${manifest.group_ids.d},${ids.b},${ids.a}`);
      expect(now.body.scope).toBe(`groups:${ids.a},${ids.b},${manifest.group_ids.d}`);
      expect((await get('summary', 'overview')).body).toEqual(now.body);
      expect(now.body.groups.map(([, key]) => key)).toEqual(['a', 'b', 'd']);
    });

    it('re-resolves an overview whose headline groups change before its snapshot', async () => {
      const {store, get} = await seed('headline-race', {a: true, b: true}, false);
      let connects = 0;
      const racing = {
        async connect() {
          if (++connects === 2) await declare('headline-race', {c: true});
          return pool.connect();
        },
      };
      const {body} = await get('summary', 'overview', {pool: racing});
      expect(body.groups.map(([, key]) => key)).toEqual(['a', 'b', 'c']);
      expect(connects).toBe(4);
      expect(store.entries.size).toBe(1);
    });

    // After a request resolved its scope (before its canonical lookup, if it
    // has one), the run gains groups and completes, and another reader caches
    // the final record of its new default set.
    for (const kind of ['summary', 'pairs'])
      for (const [name, before, added, request, after, scope] of [
        ['an explicit pair of headline groups', {a: true, b: true}, {c: true}, ['a', 'b'], ['a', 'b'], ['a', 'b']],
        ['a headline overview', {a: true, b: true}, {c: true}, null, ['a', 'b', 'c'], ['a', 'b', 'c']],
        ['a one-headline overview', {a: true, b: undefined}, {c: true}, null, ['a', 'c'], ['a', 'c']],
        ['an explicit pair that was every group', {a: undefined, b: undefined}, {c: undefined}, ['a', 'b'], ['a', 'b'], ['a', 'b']],
        ['an overview of every group', {a: undefined, b: undefined}, {c: undefined}, null, ['a', 'b', 'c'], null],
        ['an overview of one group', {a: undefined}, {b: undefined}, null, ['a', 'b'], null],
        ['an overview that gains its first headline group', {a: undefined, b: undefined}, {c: true, d: true}, null, ['c', 'd'], ['c', 'd']],
      ])
        it(`answers ${kind} of ${name} while a final record is published`, async () => {
          const key = `headline-final-${kind}-${name.replace(/ /g, '-')}`;
          const {store, ids, get} = await seed(key, before, false);
          const rid = (await runOf(key)).id;
          const other = client(store);
          let published = false;
          const publish = async () => {
            if (published) return;
            published = true;
            await declare(key, added);
            await put(key, pointsOf(Object.keys({...before, ...added})).filter(({group}) => group in added));
            await call('finish_run', key, 'completed', null);
            const format = kind === 'pairs' ? PAIRS_FORMAT : SUMMARY_FORMAT;
            const final = await other(`/${key}/${kind}?rid=${rid}&scope=overview&format=${format}`);
            expect([final.status, final.body.state]).toEqual([200, 'completed']);
          };
          // The first lookup is that of the requested name and the first
          // connection resolves it; a requested name that is canonical has
          // no second lookup, only the computation's connection.
          let lookups = 0, connects = 0;
          const late = {
            ...store,
            async getWithMetadata(...args) {
              if (++lookups === 2) await publish();
              return store.getWithMetadata(...args);
            },
          };
          const racing = {
            async connect() {
              if (++connects === 2) await publish();
              return pool.connect();
            },
          };
          const requested = request ? 'groups:' + request.map((g) => ids[g]) : 'overview';
          const {body} = await get(kind, requested, {store: late, pool: racing});
          const {group_ids: now} = (await other('/' + key)).body;
          expect(published).toBe(true);
          expect(body.groups.map(([, g]) => g)).toEqual(after);
          expect([body.state, body.scope]).toEqual([
            'completed', scope ? 'groups:' + scope.map((g) => now[g]) : 'overview',
          ]);
          // Every stored record still covers what its name says.
          for (const [path, {data}] of store.entries) {
            const ids = (data.pages?.[0] ?? data).groups.map(([id]) => id);
            const stored = path.split('/').at(-1);
            expect(stored === 'overview' ? Object.values(now) : stored.split(':')[1].split(',').map(Number)).toEqual(ids);
          }
        });

    it('answers a request that names groups from no older overview record', async () => {
      const {get} = await seed('headline-older', {a: undefined, b: undefined}, false);
      for (const kind of ['summary', 'pairs']) expect((await get(kind, 'overview')).body.groups).toHaveLength(2);
      await declare('headline-older', {c: undefined});
      const {group_ids: ids} = (await client(memoryStore())('/headline-older')).body;
      for (const kind of ['summary', 'pairs']) {
        expect((await get(kind, 'overview')).body.groups).toHaveLength(2);
        expect((await get(kind, `groups:${ids.a},${ids.b},${ids.c}`)).body.groups).toHaveLength(3);
      }
    });
  });

  describe('migration 0006 against live transactions', () => {
    // Each test makes its own scratch database, named for this run, and
    // drops only the databases it made.
    const prefix = `cr_migration_locks_${process.pid}_${Date.now().toString(36)}`;
    const created = [];
    const fiveMigrations = () => [
      migration, projectMigration, pointsMigration, headlineMigration,
      readFileSync(new URL('../netlify/database/migrations/0005_run_short_label.sql', import.meta.url), 'utf8'),
    ];
    const benchmarks = {b: {scaling_param: 'x', params: {x: {unit: ''}, p: {unit: ''}}, values: timing0006}};
    const report0006 = JSON.stringify({title: 'Live', description: '', live: true, groups: {g: {name: 'G'}}});
    const point = (x) => ({group: 'g', benchmark: 'b', x, non_scaling_params: {p: 1}, values: {hw: x, sim: x}});
    const clients = [];
    const connect = async (database) => {
      const url = new URL(dsn);
      url.pathname = '/' + database;
      const client = new pg.Client({connectionString: url.toString()});
      client.on('error', () => {});
      await client.connect();
      clients.push(client);
      return client;
    };
    // Resolves once `pid` waits for a lock.
    const waitingForLock = async (watcher, pid) => {
      for (let i = 0; i < 200; i++) {
        const {rows} = await watcher.query(
          'SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1', [pid]);
        if (rows[0]?.wait_event_type === 'Lock') return;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error(`backend ${pid} never waited for a lock`);
    };
    // A new database at 0005 with a live run; resolves to a connect().
    const liveDatabase = async () => {
      const database = `${prefix}_${created.length}`;
      await sql(`CREATE DATABASE ${database}`);
      created.push(database);
      const open = () => connect(database);
      const setup = await open();
      for (const text of fiveMigrations()) await setup.query(text);
      await setup.query('SELECT cr.open_run($1, $2, $3, $4)', ['live', report0006,
        JSON.stringify(benchmarks), JSON.stringify({total: 4, completed: 0, running: 0})]);
      return {open, setup};
    };
    const pidOf = async (client) =>
      (await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    // A transactional runner applies the file in one transaction.
    const migrate = (client) =>
      client.query(`BEGIN; ${launchMigration}; COMMIT;`).then(() => 'migrated');
    // A database at 0005 with a live run, a transaction `hold(writer,
    // reader)` that has begun on it, and the migration started meanwhile.
    const migrateDuring = async (hold, finish) => {
      const {open, setup} = await liveDatabase();
      const live = await open();
      await live.query('BEGIN');
      await hold(live);
      const migrator = await open();
      const pid = await pidOf(migrator);
      const migrated = migrate(migrator);
      await waitingForLock(setup, pid);
      // The live transaction goes on to the tables the migration alters,
      // which it would wait for, deadlocked, had the migration taken them.
      await finish(live);
      await live.query('COMMIT');
      expect(await migrated).toBe('migrated');
      const {rows} = await setup.query(
        `SELECT pl.kernel, count(*)::int AS n FROM cr.points p JOIN cr.plots pl ON pl.id = p.plot_id GROUP BY pl.kernel`);
      await closeAll();
      return rows;
    };
    const closeAll = async () => {
      for (const client of clients.splice(0)) await client.end().catch(() => {});
    };
    afterAll(async () => {
      await closeAll();
      for (const database of created) await sql(`DROP DATABASE IF EXISTS ${database}`);
    });

    it('waits for a writer transaction instead of deadlocking', async () => {
      const put = (client, points) =>
        client.query('SELECT cr.put_points($1, $2)', ['live', JSON.stringify(points)]);
      const rows = await migrateDuring(
        // A writer resumes the run, which touches its benchmarks but no plot ...
        (live) => live.query('SELECT cr.open_run($1, $2, $3, $4)', ['live', report0006,
          JSON.stringify(benchmarks), JSON.stringify({total: 4, completed: 0, running: 0})]),
        // ... then puts points, which touches the plots.
        async (live) => {
          await put(live, [point(1), point(2)]);
          await put(live, [point(3), point(4)]);
        },
      );
      expect(rows).toEqual([{kernel: null, n: 4}]);
    }, 30_000);

    it('waits for a hosted read transaction instead of deadlocking', async () => {
      const rows = await migrateDuring(
        // A plot page: the run, then its group and benchmark ...
        async (live) => {
          await live.query("SELECT id FROM cr.runs WHERE key = 'live'");
          await live.query('SELECT g.id, b.id FROM cr.groups g, cr.benchmarks b');
        },
        // ... then its plots and points.
        async (live) => {
          await live.query('SELECT id FROM cr.plots');
          await live.query('SELECT id FROM cr.points');
        },
      );
      expect(rows).toEqual([]);
    }, 30_000);

    // A deployment constraint, not a fix: apply 0006 with producers drained.
    it('fails a put_points call queued behind it with the old function body', async () => {
      const {open, setup} = await liveDatabase();
      const reader = await open();
      await reader.query('BEGIN');
      await reader.query("SELECT id FROM cr.runs WHERE key = 'live'");
      const migrator = await open();
      const migratorPid = await pidOf(migrator);
      const migrated = migrate(migrator);
      await waitingForLock(setup, migratorPid);
      // The 0005 put_points has begun and waits behind the migration at cr.runs.
      const writer = await open();
      const writerPid = await pidOf(writer);
      const put = writer.query('SELECT cr.put_points($1, $2)', ['live', JSON.stringify([point(1)])])
        .then(() => 'put', (error) => error.code);
      await waitingForLock(setup, writerPid);
      await reader.query('COMMIT');
      expect(await migrated).toBe('migrated');
      // Its ON CONFLICT names the plots key that 0006 replaced.
      expect(await put).toBe('42P10');
      expect(await writer.query('SELECT cr.put_points($1, $2)', ['live', JSON.stringify([point(1)])]))
        .toBeTruthy();
      await closeAll();
    }, 30_000);
  });
});
