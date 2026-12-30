// End-to-end HTTP contracts on the disposable PostgreSQL schema in backend.test.js.
// GitHub, the summary cache and execution hosts use test fixtures.
import {createHash} from 'node:crypto';
import {expect, it} from 'vitest';
import {handleApi} from '../netlify/lib/api.js';
import {handleTasks} from '../netlify/lib/tasks.js';
import {gaussianBenchmark} from './launch-fixture.js';

const origin = 'https://reports.example';
const leaseSeconds = 2700;
const lease = (...ids) => ({leaseSeconds, runs: ids.map(id => ({id, state: 'running'}))});
const claim = {max: 10, leaseSeconds};
const files = Object.fromEntries(['linux', 'macos'].flatMap(os =>
  ['x86_64', 'arm64'].map(arch => {
    const platform = os + '-' + arch;
    return ['platform/' + platform, createHash('sha256').update(platform).digest('hex')];
  })
));

function calibration(run, total) {
  return {
    run, total,
    report: {title: 'Trial', description: '', live: true, groups: {lab: {name: 'Lab'}}},
    benchmarks: {solve: gaussianBenchmark},
    job: {name: 'Test solver', files},
  };
}

const output = values => JSON.stringify({values: values.map(sim => ({sim}))});

function configuration(x, labOnly = false) {
  return {
    task: 'size-' + x, labOnly, maxAttempts: 2,
    work: {
      command: `test -s platform && printf '%s' '${output([x + 1, x + 3])}' > result.json`,
      resources: {cores: 1, memoryMb: 128},
      inputs: {platform: 'platform/{os}-{arch}'},
    },
    points: [1, 2].map(index => ({
      group: 'lab', benchmark: 'solve', non_scaling_params: {}, x,
      launch: {kernel: 'solve', index}, values: {hw: x + index, sim: null},
    })),
  };
}

function success(id, values) {
  return {
    id, outcome: 'succeeded', exitCode: 0, error: null, machine: 'host1',
    startedAt: Date.now() - 500, finishedAt: Date.now(), peakMemoryMb: 40,
    url: 'https://slaim.example/jobs/1', missing: {},
    files: {'result.json': Buffer.from(output(values)).toString('base64')},
  };
}

async function read(response) {
  const res = await response;
  expect(res.status).toBe(200);
  return res.json();
}

export function taskFlowTests(database, signIn, memoryStore) {
  const storage = {
    put: row => ({url: 'https://storage.example/' + row.id, headers: {}}),
    head: row => ({bytes: Number(row.bytes), sha256: row.sha256}),
    get: row => 'https://storage.example/' + row.id,
  };
  const publicGet = path => handleApi(new Request(origin + '/api/v1/runs/' + path), {
    pool: database(), store: memoryStore(),
  });
  const post = (token, path, data) => handleTasks(new Request(origin + '/api/tasks/' + path, {
    method: 'POST', headers: {'Content-Type': 'application/json', Authorization: 'Bearer ' + token},
    body: JSON.stringify(data),
  }), {pool: database(), storage});

  async function setup(key) {
    const {call, session} = await signIn(42, 'owner');
    const owner = (action, data) => call(action, session, {key, ...data});
    const member = await signIn(801, 'solver-team');
    const manage = (action, data) => call(action, member.session, {key, ...data});
    await read(owner('create', {name: 'Solver'}));
    expect((await manage('pools')).status).toBe(403);
    await read(owner('grant', {id: '801'}));
    const issue = name => read(manage('issue-token', {name}));
    const ci = await issue('ci');
    const slaim = await issue('slaim');
    const worker = await issue('worker');
    for (const [name, sha256] of Object.entries(files)) {
      await read(post(ci.token, 'prepare-artifact', {name, sha256, bytes: name.split('/')[1].length}));
      await read(post(ci.token, 'complete-artifact', {sha256}));
    }
    return {ci, slaim, worker, manage, owner};
  }

  it('task flow signs in, uploads in batches, leases to both executors and publishes anonymous plots', async () => {
    const key = 'task-e2e';
    const run = 'task-e2e-01';
    const {ci, slaim, worker, manage, owner} = await setup(key);
    const submit = (path, data) => post(ci.token, path, {run, ...data});
    const template = calibration(run, 2);
    const legacy = await read(publicGet('mgpusim.pre-launch'));
    expect((await post(ci.token, 'create', {...template, run: 'mgpusim.pre-launch'})).status).toBe(409);
    await read(post(worker.token, 'create', template));
    expect((await read(post(ci.token, 'claim', claim))).runs).toEqual([]);
    expect((await post('wrong', 'renew', lease())).status).toBe(401);
    expect(await read(post(slaim.token, 'renew', lease()))).toEqual({gone: []});
    expect(await read(submit('create', template))).toMatchObject({state: 'draft', total: 2});
    const batch = {tasks: [configuration(8, true)]};
    await read(submit('submit', batch));
    expect(await read(submit('submit', batch))).toMatchObject({submitted: 1});
    expect((await submit('publish')).status).toBe(409);
    expect(await read(post(slaim.token, 'claim', claim))).toMatchObject({runs: []});
    await read(submit('submit', {tasks: [configuration(16)]}));
    expect(await read(submit('publish'))).toMatchObject({state: 'running', queued: 2});

    expect(await read(publicGet(run))).toMatchObject({progress: {total: 2, points: 4, queued: 2}});
    const {runs, jobs} = await read(post(slaim.token, 'claim', {...claim, max: 1}));
    const ordinary = await read(post(worker.token, 'claim', claim));
    expect(ordinary.runs.map(r => r.command)).toEqual([configuration(16).work.command]);
    expect(runs).toEqual([{
      id: expect.any(String), job: expect.any(String), ...batch.tasks[0].work, results: ['result.json'],
    }]);
    const [{id, job}] = runs;
    expect(jobs[job]).toEqual(template.job);
    expect(await read(post(slaim.token, 'renew', lease(id)))).toEqual({gone: []});
    const report = success(id, [9, 11]);
    await read(post(slaim.token, 'report', report));
    // SLAIM can retry a lost response after the machine has gone away.
    await read(post(slaim.token, 'report', {...report, files: {}, missing: {'result.json': 'offline'}}));
    expect(await read(post(slaim.token, 'renew', lease(id)))).toEqual({gone: [id]});
    expect(await read(submit('status'))).toMatchObject({succeeded: 1, active: 1});
    expect((await read(publicGet(run + '/stats'))).summary).toMatchObject({
      program_progress: {total: 2, completed: 1, running: 1},
      point_progress: {total: 4, completed: 2, running: 2},
    });
    await read(post(worker.token, 'report', success(ordinary.runs[0].id, [17, 19])));
    const details = await read(manage('pool-detail', {run}));
    expect(await read(publicGet('mgpusim.pre-launch'))).toEqual(legacy);
    expect(details.run).toMatchObject({state: 'completed', succeeded: 2, failed: 0});
    expect(details.workers).toMatchObject([{machine: 'host1', completed: 2, peakMemoryMb: 40}]);

    const manifest = await read(publicGet(run));
    expect(manifest).toMatchObject({project: {key}, state: 'completed', progress: {total: 2, completed: 2}});
    expect((await read(publicGet(run + '/stats'))).summary).toMatchObject({
      program_progress: {total: 2, completed: 2, running: 0},
      point_progress: {total: 4, completed: 4, running: 0},
    });
    const page = await read(publicGet(run + '/plots?format=4&group=lab&benchmark=solve&raw=1&rid=' + manifest.id));
    expect(page.plots[0].rows.map(({x, launch, values}) => [x, launch.index, values.hw, values.sim]))
      .toEqual([[8, 1, 9, 9], [8, 2, 10, 11], [16, 1, 17, 17], [16, 2, 18, 19]]);
    expect(JSON.stringify([manifest, page])).not.toMatch(/host1|result\.json|printf|slaim\.example/);
    const {tokens} = await read(manage('pools'));
    expect(tokens).toHaveLength(3);
    for (const token of tokens) {
      expect(token.issued_by).toBe('801');
      expect(token).not.toHaveProperty('token');
    }
    await read(manage('revoke-token', {id: worker.id}));
    expect((await post(worker.token, 'claim', claim)).status).toBe(401);
    await read(owner('revoke', {id: '801'}));
    expect((await manage('pool-detail', {run})).status).toBe(403);
    // Project credentials outlive the membership that issued them.
    expect(await read(submit('status'))).toMatchObject({state: 'completed'});
    await read(owner('revoke-token', {id: ci.id}));
    expect((await submit('status')).status).toBe(401);
  });

  it('task flow distinguishes a late renewal from a lost attempt and fences cancelled work', async () => {
    const run = 'lease-e2e-01';
    const {ci, worker, slaim, manage} = await setup('lease-e2e');
    const expire = id => database().query(
      "UPDATE cr.task_attempts SET lease_until = now() - interval '1 second' WHERE id = $1", [id]);
    await read(post(ci.token, 'create', calibration(run, 1)));
    await read(post(ci.token, 'submit', {run, tasks: [configuration(32)]}));
    await read(post(ci.token, 'publish', {run}));
    const both = await Promise.all([slaim, worker].map(async ({token}) => {
      const {runs} = await read(post(token, 'claim', claim));
      return runs.map(({id}) => ({id, token}));
    }));
    expect(both.flat().map(r => r.id)).toHaveLength(1);
    const [{id, token}] = both.flat();
    await expire(id);
    expect(await read(post(token, 'renew', lease(id)))).toEqual({gone: []});
    await expire(id);
    const {runs: [next]} = await read(post(slaim.token, 'claim', claim));
    expect(next.id).not.toBe(id);
    expect(await read(post(token, 'renew', lease(id)))).toEqual({gone: [id]});
    expect((await post(token, 'report', success(id, [9, 10]))).status).toBe(409);
    await read(manage('pool-control', {run, action: 'cancel'}));
    expect(await read(post(slaim.token, 'renew', lease(next.id)))).toEqual({gone: [next.id]});
    expect((await post(slaim.token, 'report', success(next.id, [9, 10]))).status).toBe(410);
    expect(await read(post(ci.token, 'status', {run}))).toMatchObject({state: 'cancelled', cancelled: 1});
  });
}
