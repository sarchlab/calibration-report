import {expect, it} from 'vitest';
import {handleApi} from '../netlify/lib/api.js';
import {handleTasks} from '../netlify/lib/tasks.js';
import {gaussianBenchmark} from './launch-fixture.js';

const claim = {max: 100, leaseSeconds: 2700};
const item = (x, maxAttempts = 2) => ({
  task: 'config-' + x, maxAttempts,
  work: {command: 'run ' + x, resources: {cores: 1, memoryMb: 16}},
  points: [{group: 'g', benchmark: 'b', x, non_scaling_params: {}, values: {hw: x, sim: null}}],
});
const success = (id, values = [{sim: 16}]) => ({
  id, outcome: 'succeeded', exitCode: 0, missing: {},
  files: {'result.json': Buffer.from(JSON.stringify({values})).toString('base64')},
});
const lease = id => ({leaseSeconds: 2700, runs: [{id, state: 'running'}]});

export function taskPoolTests(database, signIn, memoryStore) {
  async function setup(project, total = 1) {
    const {call, session} = await signIn(42, 'owner');
    const run = project + '-run';
    async function read(res, status) {
      const response = await res;
      expect(response.status).toBe(status);
      return response.json();
    }
    const admin = (action, data = {}, status = 200) => read(call(action, session, {key: project, ...data}), status);
    const token = async name => {
      const {id,token} = await admin('issue-token', {name});
      const post = (path, data, status = 200) => read(handleTasks(new Request('https://reports.example/api/tasks/' + path, {
        method: 'POST', body: JSON.stringify(data),
        headers: {Authorization: 'Bearer ' + token, 'Content-Type': 'application/json'},
      }), {pool: database()}), status);
      return Object.assign(post, {id});
    };
    await admin('create', {name: project});
    const ci = await token('ci');
    const source = await token('worker');
    const manifest = {
      run, total, job: {}, logicalRun: run + '-trial', device: 'test',
      report: {title: 'Trial', description: '', groups: {g: {name: 'Group'}}, live: true},
      benchmarks: {b: gaussianBenchmark},
    };
    await ci('create', manifest);
    const publish = async (...tasks) => {
      await ci('submit', {run, tasks});
      await ci('publish', {run});
    };
    const stats = async () => (await read(handleApi(
      new Request('https://reports.example/api/v1/runs/' + run + '/stats?level=program'),
      {pool: database(), store: memoryStore()}), 200)).summary.program_progress;
    const control = (action, data, status) => admin('pool-control', {run, action, ...data}, status);
    return {run, ci, admin, control, token, source, publish, manifest, stats};
  }

  it('dates task pool trends at publication across progress updates and device grouping', async () => {
    const project = 'pool-start';
    const {run, manifest, publish, source} = await setup(project);
    const pool = database();
    const legacy = {total: 1, completed: 0, running: 0};
    await pool.query('SELECT cr.open_run($1,$2,$3,$4,$5)',
      ['undated', manifest.report, manifest.benchmarks, legacy, project]);
    await publish(item(1));
    const {rows: [report]} = await pool.query('SELECT to_jsonb(created_at) AS published FROM cr.runs WHERE key=$1', [run]);
    async function checkStart(completed, started = report.published) {
      const res = await handleApi(new Request('https://reports.example/api/v1/runs?project=' + project), {pool});
      const {runs, project_runs} = await res.json();
      const attempt = runs.find(r => r.key === run);
      expect(attempt.progress.started_at).toBe(started);
      expect(attempt.progress.completed).toBe(completed);
      expect(project_runs.find(r => r.key === manifest.logicalRun).progress.started_at)
        .toBe(attempt.progress.started_at);
      expect(runs.find(r => r.key === 'undated').progress).toEqual(legacy);
    }
    await checkStart(0);
    const {runs: [{id}]} = await source('claim', claim);
    await source('report', success(id));
    await checkStart(1);
    const explicit = '2026-12-27T14:00:00-05:00';
    await pool.query('UPDATE cr.runs SET progress = progress || $2::jsonb WHERE key=$1',
      [run, {started_at: explicit}]);
    await checkStart(1, explicit);
  });

  it('task pool binds tokens and attempts to the project and the original claimant', async () => {
    const a = await setup('pool-a');
    const b = await setup('pool-b');
    await a.publish(item(1));
    await b.ci('status', {run: a.run}, 404);
    await b.ci('cancel', {run: a.run}, 404);
    await b.ci('create', a.manifest, 409);
    await b.admin('revoke-token', {id: a.source.id}, 404);
    await b.admin('pool-detail', {run: a.run}, 404);
    await a.ci('create', {...a.manifest, project: 'pool-b'}, 400);
    const {runs: [{id}]} = await a.source('claim', claim);
    for (const other of [b.source, await a.token('slaim')]) {
      expect((await other('renew', lease(id))).gone).toEqual([id]);
      await other('report', success(id), 410);
    }
    await a.admin('revoke-token', {id: a.source.id});
    await a.source('report', success(id), 401);
    await a.source('renew', lease(id), 401);
    const {tokens} = await a.admin('pools');
    expect(tokens.find(t => t.id === a.source.id)).toMatchObject({issued_by: '42', issuedBy: 'owner'});
    expect(JSON.stringify(tokens)).not.toMatch(/digest|cr_[0-9a-f]{64}/);
  });

  it('task pool rejects conflicting declarations and replays atomic batches after publication', async () => {
    const {manifest, ci, run} = await setup('pool-batches', 2);
    await ci('create', manifest);
    await ci('create', {...manifest, total: 4}, 409);
    await ci('create', {...manifest, run: 'mgpusim.pre-migration'}, 409);
    const batch = (tasks, status) => ci('submit', {run, tasks}, status);
    const badPath = item(7);
    badPath.work.inputs = {'bin': 'build/{os}'};
    const missingReference = item(8);
    delete missingReference.points[0].values.hw;
    const oversized = item(9);
    oversized.points.push(oversized.points[0]);
    for (const invalid of [badPath, missingReference, oversized]) await batch([invalid], 400);
    await batch([item(1)]);
    await batch([item(2), item(1, 3)], 409);
    await batch([{...item(1), task: 'duplicate'}], 409);
    expect((await ci('status', {run})).submitted).toBe(1);
    await batch([item(2)]);
    await ci('publish', {run});
    await ci('publish', {run});
    expect((await batch([item(1), item(2)])).queued).toBe(2);
    await batch([item(3)], 409);
  });

  it('task pool pauses claims, accepts late work, counts failures, and preserves attempts on manual retry', async () => {
    const {admin, control, ci, run, source, publish, stats} = await setup('pool-retry', 2);
    await publish(item(1), item(2));
    const next = async () => (await source('claim', {...claim, max: 1})).runs[0].id;
    const first = await next();
    await control('pause');
    expect((await source('claim', claim)).runs).toEqual([]);
    expect((await source('renew', lease(first))).gone).toEqual([]);
    expect(await stats()).toMatchObject({running: 1, queued: 1});
    await source('report', success(first, [{sim: 1, hw: 1}]));
    await source('report', success(first));
    await source('report', {id: first, outcome: 'failed'}, 409);
    expect(await ci('status', {run})).toMatchObject({state: 'paused', queued: 2});
    await control('resume');
    await source('report', {id: await next(), outcome: 'refused', error: 'no slot'});
    const last = await next();
    await Promise.all([source('report', success(last)), source('report', success(last))]);
    expect(await stats()).toMatchObject({failed: 1, completed: 1, total: 2});
    expect(await ci('status', {run})).toMatchObject({state: 'failed', failed: 1, succeeded: 1});
    await control('retry', {task: 'config-1'});
    await source('report', success(await next()));
    const detail = await admin('pool-detail', {run, limit: 1, offset: 0, state: 'succeeded'});
    expect(detail.run.state).toBe('completed');
    expect(detail.matched).toBe(2);
    expect(detail.tasks).toHaveLength(1);
    expect(detail.tasks[0].attempts.map(a => a.state)).toEqual(['failed','refused','succeeded']);
    expect(await stats()).toMatchObject({completed: 2});
    await control('cancel', {}, 409);
  });

  it('task pool fences exhausted leases, accepts cancellation without retry, and preserves its progress', async () => {
    const {run, control, source, publish, ci, stats} = await setup('pool-expire', 2);
    await publish(item(1, 1), item(2));
    const {runs: [first, second]} = await source('claim', claim);
    await database().query("UPDATE cr.task_attempts SET lease_until=now()-interval '1 second' WHERE id=$1", [first.id]);
    expect((await source('claim', claim)).runs).toEqual([]);
    await source('report', {id: second.id, outcome: 'cancelled'});
    expect(await ci('status', {run})).toMatchObject({failed: 1, cancelled: 1, state: 'failed'});
    await control('retry');
    const {runs} = await source('claim', claim);
    expect(runs.map(r => r.command)).toEqual(['run 1']);
    await ci('cancel', {run});
    await ci('cancel', {run});
    await control('retry', {}, 409);
    expect(await stats()).toMatchObject({failed: 2, queued: 0});
  });
}
