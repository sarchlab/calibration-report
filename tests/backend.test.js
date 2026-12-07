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
  fdtdReport,
  gaussianPoints,
  launchOrdinalReport,
  nwPoints,
  sradPoints,
} from './launch-fixture.js';
import {
  chartParams,
  comparisonPairs,
  errorPercentiles,
  errorStats,
  decodeSamples,
  indexReport,
  PAIRS_FORMAT,
  rankingStats,
  relabelPairs,
  STALE_MS,
  SUMMARY_FORMAT,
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
    pool = new pg.Pool({connectionString: dsn});
    await sql('DROP SCHEMA IF EXISTS cr CASCADE');
    await sql(migration);
    await open('mgpusim.pre-migration');
    await sql(projectMigration);
    await sql(pointsMigration);
    await open('mgpusim.pre-headline');
    await sql(headlineMigration);
    await sql(readFileSync(new URL('../netlify/database/migrations/0005_run_short_label.sql', import.meta.url), 'utf8'));
  });
  afterAll(() => pool?.end());

  describe('project catalog', () => {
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

  describe('ingest functions', () => {
    it('stores a valid report and derives plot visibility', async () => {
      await open('valid');
      await put('valid', example.data);
      const plots = (await sql('SELECT params, visible FROM cr.plots')).rows;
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

    it('locates a chart by its stable parameter identity', async () => {
      const first = report.data.find((point) => point.benchmark === 'gemm');
      const query = new URLSearchParams({
        rid: manifest.id,
        group: first.group,
        benchmark: first.benchmark,
        format: 3,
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
      const path = `/synthetic/plots?format=3&rid=${manifest.id}&group=${group}&benchmark=gemm`;
      const {body} = await api(path + '&links=1&offset=1&limit=1');
      const [plot] = body.plots;
      const point = (token) => api(path + '&point=' + encodeURIComponent(token));
      expect(await point(JSON.stringify([plot.id, plot.rows[0].x])))
        .toMatchObject({status: 200, body: {index: 1, chart_key: plot.chart_key}});
      // A plot of this run, but of another benchmark or group, is not found.
      const other = Object.keys(manifest.plots).find((key) => key !== group);
      const {body: elsewhere} = await api(
        `/synthetic/plots?format=3&rid=${manifest.id}&group=${other}&benchmark=gemm&limit=1`);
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
        ).toEqual(view.benchmarks.map((b) => [b.id, b.series.length]));
    });

    it('pages plots with the rows the file viewer shows', async () => {
      const view = index.groups.get('a').benchmarks.find((b) => b.id === 'gemm');
      const rid = manifest.id;
      const {body, headers} = await api(
        `/synthetic/plots?format=3&rid=${rid}&group=a&benchmark=gemm&offset=1&limit=2`,
      );
      expect(headers.get('cache-control')).toContain('immutable');
      expect(body.total).toBe(view.series.length);
      expect(body.next).toBeNull();
      const expected = view.series.slice(1, 3).map((series) =>
        [...series.rows].sort((a, b) => a.x - b.x),
      );
      expect(body.plots.map((plot) => plot.rows)).toEqual(expected);
      // A continuation cursor resumes after the given row.
      const first = body.plots[0];
      const rest = await api(
        `/synthetic/plots?format=3&rid=${rid}&group=a&benchmark=gemm&offset=1&limit=2&after=${first.id}:${first.rows[0].x}`,
      );
      expect(rest.body.plots[0].rows).toEqual(first.rows.slice(1));
    });

    it('returns single points and rejects replaced run ids', async () => {
      const {body: page} = await api(`/synthetic/plots?format=3&rid=${manifest.id}&group=b&benchmark=gemm`);
      const plot = page.plots[0];
      const {body} = await api(`/synthetic/points/${plot.id}/${plot.rows[0].x}?rid=${manifest.id}`);
      expect(body.point).toEqual(plot.rows[0]);
      expect((await api(`/synthetic/plots?format=3&rid=999999&group=a&benchmark=gemm`)).status).toBe(409);
      expect((await api(`/unknown`)).status).toBe(404);
    });

    it('rejects plot pages of a missing or older format', async () => {
      const path = `/synthetic/plots?rid=${manifest.id}&group=a&benchmark=gemm`;
      for (const format of ['', '&format=1', '&format=2'])
        expect((await api(path + format)).status).toBe(400);
      expect((await api(path + '&format=3')).status).toBe(200);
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
        for (const [unit, unitPairs] of Map.groupBy(pairs, (p) => p.unit))
          expect(body.scatter[unit].stats).toEqual([
            ...rankingStats(unitPairs),
            ...errorStats(unitPairs),
          ]);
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
      expect((await api(path(`rid=${manifest.id}&format=2`))).status).toBe(400);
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
      const page = await api(`/live/plots?format=3&rid=${manifest.id}&group=a&benchmark=fft&limit=48`);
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
            Object.entries(summary.scatter).map(([unit, {stats: s}]) => [unit, {stats: s}]),
          ),
          groups: summary.groups,
          point_progress: summary.point_progress,
        },
      });
      expect(Object.keys(answer.body.summary.scatter).length).toBeGreaterThan(1);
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
    const api = async (path, {store = memoryStore(), pool: p = pool} = {}) => {
      const response = await handleApi(
        new Request('http://localhost/api/v1/runs' + path),
        {pool: p, store},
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

    it('keeps exact hosted chart keys stable when an older launch becomes visible', async () => {
      const key = 'exact-chart-keys';
      const benchmark = 'b';
      const dataPoint = (value, launch) => ({
        group: 'g',
        benchmark,
        x: 1,
        non_scaling_params: {value: JSON.rawJSON(value), launch, launch_group: 'kernel'},
        values: {hw: 1, sim: 2},
      });
      const older = dataPoint('9007199254740992.0', 1);
      const report = runReport(
        {g: {name: 'G'}},
        {b: {
          scaling_param: 'x',
          params: {x: {unit: ''}, value: {unit: ''}, launch: {unit: ''}, launch_group: {unit: ''}},
          values: timing,
        }},
        [
          {...older, values: {sim: null}, statuses: {sim: {state: 'queued'}}},
          dataPoint('9007199254740992', 2),
          dataPoint('9007199254740993', 3),
        ],
      );
      const manifest = await seed(key, report, false);
      const path = `/${key}/plots?format=3&rid=${manifest.id}&group=g&benchmark=${benchmark}&links=1`;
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
      const path = `/${key}/plots?format=3&rid=${manifest.id}&group=g&benchmark=b`;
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
    });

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
          `/wide-points/plots?format=3&rid=${manifest.id}&group=g&benchmark=b` +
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
    });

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

    it('pages launch-group charts with every dispatch row', async () => {
      const sizes = Array.from({length: 36}, (_, i) => 16 * (i + 1));
      const fdtd = fdtdReport(
        {sizes, unavailable: (size, launch) => (launch % 11 === 0 ? {state: 'timeout'} : null)},
        [200, 100],
      );
      const report = {...fdtd, progress: {total: fdtd.data.length, completed: 0, running: 0}};
      const manifest = await seed('fdtd', report);
      const index = indexReport(report.data, report.benchmarks);
      const fileSeries = index.groups.get('gpu').benchmarks[0].series;
      expect(fileSeries).toHaveLength(12);
      expect(manifest.plots.gpu).toEqual([[0, 12]]);
      const byLaunchThenX = (a, b) =>
        a.non_scaling_params.launch - b.non_scaling_params.launch || a.x - b.x;
      for (const offset of [0, 6]) {
        const charts = new Map();
        const seen = new Set();
        let after = null,
          chunks = 0;
        do {
          const {body, bytes} = await api(
            `/fdtd/plots?format=3&rid=${manifest.id}&group=gpu&benchmark=polybench_fdtd2d` +
              `&offset=${offset}&limit=6` +
              (after ? '&after=' + after : ''),
          );
          expect(bytes).toBeLessThanOrEqual(4 * 1024 * 1024);
          expect(body.total).toBe(12);
          chunks++;
          for (const plot of body.plots) {
            if (!charts.has(plot.chart)) charts.set(plot.chart, {params: new Set(), rows: []});
            const chart = charts.get(plot.chart);
            chart.params.add(JSON.stringify(chartParams(plot.non_scaling_params)));
            for (const row of plot.rows) {
              const key = plot.id + ':' + row.x;
              expect(seen.has(key)).toBe(false);
              seen.add(key);
              expect(row.non_scaling_params).toEqual(plot.non_scaling_params);
              chart.rows.push(row);
            }
          }
          after = body.next;
        } while (after);
        if (offset === 0) expect(chunks).toBeGreaterThanOrEqual(2);
        const ordered = [...charts].sort(([a], [b]) => a - b).map(([, chart]) => chart);
        expect(ordered).toHaveLength(6);
        ordered.forEach((chart, i) => {
          expect(chart.params.size).toBe(1);
          const expected = fileSeries[offset + i];
          expect(chart.rows.sort(byLaunchThenX)).toEqual([...expected.rows].sort(byLaunchThenX));
        });
      }
      // A dispatch locates its launch-group chart.
      const fdtdPath = `/fdtd/plots?format=3&rid=${manifest.id}&group=gpu&benchmark=polybench_fdtd2d`;
      const {body: seventh} = await api(fdtdPath + '&links=1&offset=7&limit=1');
      const [dispatch] = seventh.plots;
      expect(dispatch.non_scaling_params.launch_group).toEqual(expect.any(String));
      expect(await api(fdtdPath + '&point=' + encodeURIComponent(JSON.stringify([dispatch.id, 16]))))
        .toMatchObject({status: 200, body: {index: 7, chart_key: dispatch.chart_key}});
      // Single points stay addressable by their dispatch plot.
      const {body: page} = await api(
        `/fdtd/plots?format=3&rid=${manifest.id}&group=gpu&benchmark=polybench_fdtd2d&limit=1`,
      );
      const [plot] = page.plots;
      const {body: single} = await api(`/fdtd/points/${plot.id}/${plot.rows[0].x}?rid=${manifest.id}`);
      expect(single.point).toEqual(plot.rows[0]);
      // The CSV keeps one row per dispatch; progress counts charts.
      const progress = [];
      const csv = await runCsv(
        manifest,
        async (query) => (await api(`/fdtd/plots?${query}`)).body,
        {onProgress: (p) => progress.push(p)},
      );
      expect(csv.rows).toBe(report.data.length);
      expect(csv.chunks.join('').split('\r\n').length - 2).toBe(report.data.length);
      expect(progress.at(-1)).toEqual({plots: 12, of: 12});
      // Raw-pair statistics do not depend on charts.
      const {body: summary} = await api(`/fdtd/summary?rid=${manifest.id}&scope=overview`);
      expect(summary.count).toBe(index.pairs.length);
      expect(summary.stats).toEqual(errorStats(index.pairs));
    }, 60_000);

    it('pages launch-ordinal charts, each plot split by x, like the file viewer', async () => {
      const sizes = Array.from({length: 32}, (_, i) => 16 * (200 + i));
      // A chart whose points are all queued is not drawn, nor counted.
      const queued = (point) =>
        point.non_scaling_params.penalty === 10 && point.x === sizes[3]
          ? {...point, values: {hw: null, sim: null}, statuses: {sim: {state: 'queued'}}}
          : point;
      const data = [
        ...nwPoints({sizes, penalties: [1, 10]}).map(queued),
        ...sradPoints({iterations: [1, 2]}),
        ...gaussianPoints(),
      ];
      const report = {
        ...launchOrdinalReport(data),
        progress: {total: data.length, completed: 0, running: 0},
      };
      const manifest = await seed('ordinal', report);
      const index = indexReport(report.data, report.benchmarks);
      const fileBenchmarks = index.groups.get('gpu').benchmarks;
      const fileSeries = fileBenchmarks[0].series;
      expect(fileSeries).toHaveLength(63);
      expect(manifest.plots.gpu).toEqual(
        fileBenchmarks.map((b) => [manifest.benchmark_keys.indexOf(b.id), b.series.length]),
      );
      expect(manifest.plots.gpu.map(([, count]) => count)).toEqual([63, 6, 2]);
      const ordinalOf = (row) => Number(row.non_scaling_params.launch.split(' ')[0].slice(1));
      const byOrdinal = (a, b) => ordinalOf(a) - ordinalOf(b);
      const pages = new Map();
      for (const offset of [0, 48]) {
        const charts = new Map();
        const entries = new Set();
        let after = null,
          chunks = 0;
        do {
          const {body, bytes} = await api(
            `/ordinal/plots?format=3&rid=${manifest.id}&group=gpu&benchmark=rodinia_nw&links=1` +
              `&offset=${offset}&limit=48` +
              (after ? '&after=' + after : ''),
          );
          expect(bytes).toBeLessThanOrEqual(4 * 1024 * 1024);
          expect(body.total).toBe(63);
          expect(body.launch_ordinal).toBe(true);
          chunks++;
          for (const plot of body.plots) {
            // One entry per plot and chart, with only that chart's rows.
            const entry = plot.id + ':' + plot.chart;
            expect(entries.has(entry)).toBe(false);
            entries.add(entry);
            expect(new Set(plot.rows.map((row) => row.x)).size).toBe(1);
            if (!charts.has(plot.chart)) charts.set(plot.chart, []);
            for (const row of plot.rows) {
              expect(row.non_scaling_params).toEqual(plot.non_scaling_params);
              charts.get(plot.chart).push({plot: plot.id, row});
            }
          }
          after = body.next;
        } while (after);
        // Over 20,000 rows: the cursor continues inside a plot's charts.
        if (offset === 0) expect(chunks).toBeGreaterThanOrEqual(2);
        const ordered = [...charts].sort(([a], [b]) => a - b).map(([, chart]) => chart);
        expect(ordered).toHaveLength(offset === 0 ? 48 : 15);
        ordered.forEach((chart, i) => {
          const rows = chart.map(({row}) => row);
          expect(rows.sort(byOrdinal)).toEqual([...fileSeries[offset + i].rows].sort(byOrdinal));
        });
        pages.set(offset, ordered);
      }
      // The first launch's plot spans charts on both pages.
      const plotsOf = (offset) => new Set(pages.get(offset).flat().map(({plot}) => plot));
      const shared = [...plotsOf(0)].filter((plot) => plotsOf(48).has(plot));
      expect(shared.length).toBeGreaterThan(0);
      // Point details stay raw.
      const [{plot, row}] = pages.get(48)[0];
      const {body: single} = await api(`/ordinal/points/${plot}/${row.x}?rid=${manifest.id}`);
      expect(single.point).toEqual(row);
      // A fixed launch count keeps one chart per plot, as before.
      const {body: srad} = await api(
        `/ordinal/plots?format=3&rid=${manifest.id}&group=gpu&benchmark=rodinia_srad`,
      );
      expect('launch_ordinal' in srad).toBe(false);
      expect(srad.plots.map((p) => p.chart)).toEqual(srad.plots.map((p) => p.id));
      expect(srad.plots.map((p) => p.rows.length)).toEqual([3, 3, 3, 3, 3, 3]);
      const gaussianPath = `/ordinal/plots?format=3&rid=${manifest.id}&group=gpu&benchmark=rodinia_gaussian&links=1`;
      const {body: gaussian} = await api(gaussianPath);
      expect(gaussian.launch_ordinal).toBe(true);
      expect(new Set(gaussian.plots.map((p) => p.chart)).size).toBe(2);
      const {body: later} = await api(gaussianPath + '&offset=1&limit=1');
      const laterKey = later.plots[0].chart_key;
      expect(await api(gaussianPath + '&locate=' + encodeURIComponent(laterKey)))
        .toMatchObject({status: 200, body: {index: 1}});
      // A point locates the chart of its x, one of its plot's charts.
      const [laterPlot] = later.plots;
      const locatePoint = (x) => api(gaussianPath + '&point=' +
        encodeURIComponent(JSON.stringify([laterPlot.id, x])));
      expect(await locatePoint(laterPlot.rows[0].x))
        .toMatchObject({status: 200, body: {index: 1, chart_key: laterKey}});
      expect(await locatePoint(3)).toMatchObject({status: 200, body: {index: 0}});
      expect(await locatePoint(5)).toMatchObject({status: 404});
      // The CSV keeps one row per point, in plot and x order as before.
      const csv = await runCsv(manifest, async (query) => (await api(`/ordinal/plots?${query}`)).body);
      const visible = index.groups.get('gpu').benchmarks.flatMap((b) => b.series.flatMap((s) => s.rows));
      expect(csv.rows).toBe(visible.length);
      const lines = csv.chunks.join('').split('\r\n').slice(1, -1);
      const nwLines = lines.filter((line) => line.startsWith('rodinia_nw,'));
      // Plot ids as the pages named them.
      const paged = [...pages.values()].flat(2);
      const expected = paged
        .sort((a, b) => a.plot - b.plot || a.row.x - b.row.x)
        .map(({row}) => row.x + ',' + row.non_scaling_params.penalty + ',' + row.non_scaling_params.launch);
      expect(expected).toHaveLength(fileSeries.reduce((n, series) => n + series.rows.length, 0));
      const columns = csv.chunks[0].split('\r\n')[0].split(',');
      const at = (name) => columns.indexOf(name);
      expect(
        nwLines.map((line) => {
          const cells = line.split(',');
          return [cells[3], cells[at('penalty')], cells[at('launch')]].join(',');
        }),
      ).toEqual(expected);
    }, 60_000);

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
});
