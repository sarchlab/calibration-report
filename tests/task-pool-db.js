import {expect, it, vi} from 'vitest';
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
    const token = async scope => {
      const {id,token} = await admin('issue-token', {scope, name: scope});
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

  it('task pool preflight checks the scope and returns the project without claiming work', async () => {
    const {ci, source, token, run, publish} = await setup('pool-info');
    const slaim = await token('slaim');
    await publish(item(1));
    const capabilities = ['workerRunKeys', 'labHandoff'];
    const info = {project: 'pool-info', capabilities};
    expect(await ci('ci-info', {})).toEqual(info);
    expect(await source('worker-info', {})).toEqual(info);
    await ci('worker-info', {}, 403);
    await source('ci-info', {}, 403);
    await slaim('worker-info', {}, 403);
    await source('worker-info', {run}, 400);
    expect(await ci('status', {run})).toMatchObject({remainingGeneral: 1, active: 0, capabilities});
  });

  it('task pool restricts worker claims and weights eligible runs by remaining general work', async () => {
    const {ci, run, source, token, publish, manifest} = await setup('pool-scope');
    const foreign = await setup('pool-external');
    await foreign.publish(item(12));
    await publish(item(1));
    async function add(key, tasks) {
      await ci('create', {...manifest, run: key, total: tasks.length, logicalRun: key});
      await ci('submit', {run: key, tasks});
      await ci('publish', {run: key});
    }
    await add('small', [item(2), {...item(3), labOnly: true}, {...item(4), labOnly: true}]);
    await add('large', [item(5), item(6), item(7)]);
    const request = {...claim, max: 1, runKeys: ['small', 'large']};
    for (const runKeys of [null, [], 'small', ['small', 'bad/key']])
      await source('claim', {...request, runKeys}, 400);
    await source('claim', {...claim, runkeys: ['small']}, 400);
    const slaim = await token('slaim');
    await slaim('claim', request, 403);
    expect(await source('claim', {...request, runKeys: [foreign.run, 'absent']})).toEqual({runs: []});
    const next = async () => (await source('claim', request)).runs.map(r => r.command);
    // The small pool has 1/4 of general work, then 1/3. Its two lab-only
    // tasks and other releases must never count toward its weight.
    const draw = vi.spyOn(Math, 'random').mockReturnValue(0.3);
    try {
      expect(await next()).toEqual(['run 5']);
      expect(await next()).toEqual(['run 2']);
      expect(await next()).toEqual(['run 6']);
      expect(await next()).toEqual(['run 7']);
      expect(await next()).toEqual([]);
    } finally {
      draw.mockRestore();
    }
    expect(await ci('status', {run: 'small'})).toMatchObject({remainingGeneral: 0, queued: 2});
    expect(await ci('status', {run})).toMatchObject({remainingGeneral: 1, queued: 1});
    expect((await source('claim', claim)).runs[0].command).toBe('run 1');
    expect((await slaim('claim', claim)).runs.map(r => r.command)).toEqual(['run 3', 'run 4']);
  });

  it('task pool hands a valid attempt to the lab once and preserves the original CI declaration', async () => {
    const {ci, source, token, admin, run, publish} = await setup('pool-handoff');
    const slaim = await token('slaim');
    const second = await token('worker');
    const task = item(1, 1);
    await publish(task);
    const {runs: [{id}]} = await source('claim', {...claim, runKeys: [run]});
    const handoff = {id, outcome: 'failed', labOnly: true, error: 'Hosted timeout'};
    await second('report', handoff, 410);
    await source('report', {...success(id), labOnly: true}, 400);
    await database().query("UPDATE cr.task_attempts SET lease_until=now()-interval '1 second' WHERE id=$1", [id]);
    await source('report', handoff, 409);
    expect((await source('renew', lease(id))).gone).toEqual([]);
    await Promise.all([source('report', handoff), source('report', handoff)]);
    expect(await ci('status', {run})).toMatchObject({state: 'running', remainingGeneral: 0, queued: 1, failed: 0});
    await ci('submit', {run, tasks: [task]});
    await ci('submit', {run, tasks: [{...task, labOnly: true}]}, 409);
    expect((await admin('pool-detail', {run})).tasks[0]).toMatchObject({
      labOnly: true, tries: 0, attempts: [{id, state: 'failed', error: 'Hosted timeout'}],
    });
    expect((await source('claim', claim)).runs).toEqual([]);
    const {runs: [next]} = await slaim('claim', claim);
    expect(next.id).not.toBe(id);
    await slaim('report', {...handoff, id: next.id}, 403);
    await source('report', handoff);
    expect(await ci('status', {run})).toMatchObject({active: 1, queued: 0});
    await slaim('report', success(next.id));
    expect(await ci('status', {run})).toMatchObject({state: 'completed', succeeded: 1});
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
