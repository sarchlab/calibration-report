// Shared disposable database and simulated GitHub sessions from backend.test.js.
import {expect, it, vi} from 'vitest';
import {cleanupArtifacts} from '../netlify/lib/artifacts.js';
import {digest} from '../netlify/lib/task-contract.js';
import {handleTasks} from '../netlify/lib/tasks.js';
import {gaussianBenchmark} from './launch-fixture.js';

const root = 'https://reports.example/api/tasks/';
const file = name => ({name, sha256: digest(name), bytes: Buffer.byteLength(name)});
const manifest = (run, {sha256}) => ({
  run, total: 1, job: {files: {solver: sha256, alias: sha256}},
  report: {title: 'Trial', description: '', groups: {g: {name: 'Group'}}, live: true},
  benchmarks: {b: gaussianBenchmark},
});
const task = {
  task: 'one', maxAttempts: 1, labOnly: true,
  work: {command: 'run', resources: {cores: 1, memoryMb: 32}, inputs: {bin: 'solver'}},
  points: [{group: 'g', benchmark: 'b', x: 1, non_scaling_params: {}, values: {hw: 10, sim: null}}],
};

export function artifactTests(database, signIn) {
  const sql = (...args) => database().query(...args);
  const advance = key => sql(`UPDATE cr.artifacts SET expires_at=now()-interval '1 day',
    upload_until=now()-interval '2 days' WHERE project_key=$1 AND expires_at IS NOT NULL`, [key]);

  async function setup(key) {
    const admin = await signIn(42, 'owner');
    const member = await signIn(391, 'maintainer');
    const stored = new Map();
    const storage = {
      put: row => ({url: 'https://storage.example/' + row.id, headers: {}}),
      get: row => 'https://storage.example/' + row.id,
      head: row => stored.get(row.id),
      remove: vi.fn(async row => stored.delete(row.id)),
    };
    async function read(response, status) {
      const r = await response;
      const body = await r.json();
      expect([status].flat(), JSON.stringify(body)).toContain(r.status);
      return body;
    }
    const manage = (action, data = {}, status = 200, who = admin) =>
      read(who.call(action, who.session, {key, ...data}), status);
    await manage('create', {name: key});
    await manage('grant', {id: '391'});
    const {id, token} = await manage('issue-token', {name: 'Project'});
    const headers = {Authorization: 'Bearer ' + token, 'Content-Type': 'application/json'};
    const post = (action, data, status = 200) => read(handleTasks(new Request(root + action, {
      method: 'POST', headers, body: JSON.stringify(data),
    }), {pool: database(), storage}), status);
    const get = sha => handleTasks(new Request(root + 'artifacts/' + sha, {headers}), {pool: database(), storage});
    async function put(f) {
      const grant = await post('prepare-artifact', f);
      if (!grant.ready) {
        stored.set(grant.url.split('/').pop(), f);
        await post('complete-artifact', {sha256: f.sha256});
      }
      return grant;
    }
    return {manage, post, get, id, member, storage, stored, put};
  }

  it('revokes legacy scopes, keeping issuer and history', async () => {
    const {rows} = await sql("SELECT * FROM cr.task_tokens WHERE issued_by=99001 ORDER BY former_scope");
    expect(rows.map(t => t.former_scope)).toEqual(['ci','slaim','worker']);
    expect(rows.every(t => t.revoked_at)).toBe(true);
  });

  it('isolates artifacts, verifies size and checksum and signs only ready objects', async () => {
    const a = await setup('file-a');
    const b = await setup('file-b');
    const input = file('application');
    const {sha256} = input;
    expect((await a.manage('artifacts')).quotaBytes).toBe(50 * 1024 ** 3);
    await a.manage('issue-token', {name: 'Old client', scope: 'worker'}, 400);
    await a.manage('artifact-quota', {quotaBytes: 3}, 403, a.member);
    await a.post('prepare-artifact', {...input, bytes: 5 * 1024 ** 3 + 1}, 400);
    await a.post('prepare-artifact', {...input, sha256: sha256.toUpperCase()}, 400);
    const grants = await Promise.all([1, 2].map(() => a.post('prepare-artifact', input)));
    expect(grants[0].url).toBe(grants[1].url);
    const id = grants[0].url.split('/').pop();
    expect((await a.get(sha256)).status).toBe(404);
    expect((await a.manage('artifacts')).reservedBytes).toBe(input.bytes);
    await a.post('create', manifest('file-a-1', input), 409);
    await a.post('create', manifest('file-a-1', {sha256: {sha256, url: 'data:,application'}}), 400);
    for (const actual of [null, {...input, bytes: 3}, {...input, sha256: digest('x')}]) {
      a.stored.set(id, actual);
      await a.post('complete-artifact', {sha256}, 409);
    }
    a.stored.set(id, input);
    await a.post('complete-artifact', {sha256});
    await a.post('complete-artifact', {sha256});
    expect(await a.post('prepare-artifact', input)).toEqual({ready: true});
    expect((await a.manage('artifacts')).usedBytes).toBe(input.bytes);
    const result = await a.get(sha256);
    expect(result.status).toBe(307);
    expect(result.headers.get('Location')).toBe(grants[0].url);
    expect(result.headers.get('Cache-Control')).toContain('no-store');
    expect((await b.get(sha256)).status).toBe(404);
    await b.post('create', manifest('file-b-1', input), 409);
    expect((await b.put(input)).url).not.toBe(grants[0].url);
    await a.manage('revoke-token', {id: a.id});
    expect((await a.get(sha256)).status).toBe(401);
  });

  it('serializes competing reservations, cleans abandoned uploads and retries failed physical deletion', async () => {
    const key = 'file-c';
    const {post, manage, storage} = await setup(key);
    await manage('artifact-quota', {quotaBytes: 5});
    const pending = ['first', 'other'].map(name => file(name));
    const grants = await Promise.all(pending.map(f => post('prepare-artifact', f, [200, 409])));
    expect(grants.filter(g => g.url)).toHaveLength(1);
    await advance(key);
    storage.remove.mockRejectedValueOnce(new Error('offline'));
    await expect(cleanupArtifacts(database(), storage)).rejects.toThrow(/incomplete/);
    expect(await manage('artifacts')).toMatchObject({reservedBytes: 0, pendingBytes: 5});
    await post('prepare-artifact', file('x'), 409);
    await advance(key);
    expect(await cleanupArtifacts(database(), storage)).toBe(1);
    expect((await manage('artifacts')).pendingBytes).toBe(0);
    await post('prepare-artifact', file('x'));
  });

  it('serializes a new reference against manual cleanup and termination across simultaneous pools', async () => {
    const key = 'file-race';
    const {post, manage, put} = await setup(key);
    const f = file('shared');
    await put(f);
    const {files: [{id}]} = await manage('artifacts');
    const first = 'file-race-one', second = 'file-race-two';
    const [created, removed] = await Promise.all([
      post('create', manifest(first, f), [200, 409]),
      manage('delete-artifact', {id}, [200, 409]),
    ]);
    expect(Boolean(created.error)).not.toBe(Boolean(removed.error));
    if (created.error) {
      await put(f);
      await post('create', manifest(first, f));
    }
    await post('create', manifest(second, f));
    await Promise.all([first, second].map(run => post('cancel', {run})));
    const {files: [shared]} = await manage('artifacts');
    expect(shared.refs).toBe(0);
    expect(shared.expiresAt).toBeTruthy();
  });

  it('pins shared files through drafts, pause and retry and preserves reports when reclaiming space', async () => {
    const key = 'file-d';
    const {manage, post, put, get, member, storage} = await setup(key);
    const input = file('tool');
    const entry = async () => (await manage('artifacts')).files[0];
    await put(input);
    const {id} = await entry();
    const run = 'file-d-run';
    const other = 'file-d-draft';
    await post('create', manifest(run, input));
    await post('create', manifest(other, input));
    expect(await entry()).toMatchObject({refs: 2, expiresAt: null});
    await post('submit', {run, tasks: [task]});
    await post('publish', {run});
    await post('pause', {run});
    await manage('delete-artifact', {id}, 409);
    await post('cancel', {run: other});
    expect(await entry()).toMatchObject({refs: 1, expiresAt: null});
    await post('resume', {run});
    const fail = async () => {
      const {runs, jobs} = await post('claim', {max: 1, leaseSeconds: 2700});
      expect(jobs[runs[0].job].files.solver).toBe(input.sha256);
      await post('report', {id: runs[0].id, outcome: 'failed'});
    };
    await fail();
    expect((Date.parse((await entry()).expiresAt) - Date.now()) / 86400000).toBeCloseTo(30, 2);
    await manage('pool-control', {run, action: 'retry'});
    expect((await entry()).refs).toBe(1);
    await fail();
    await manage('delete-artifact', {id}, 200, member);
    expect((await get(input.sha256)).status).toBe(404);
    expect(await cleanupArtifacts(database(), storage)).toBe(0);
    await manage('pool-control', {run, action: 'retry'}, 409);
    expect((await post('status', {run})).state).toBe('failed');
    await advance(key);
    await put(input);
    await manage('pool-control', {run, action: 'retry'});
    expect(await cleanupArtifacts(database(), storage)).toBe(1);
    expect((await get(input.sha256)).status).toBe(307);
    await post('cancel', {run});
    await advance(key);
    expect(await cleanupArtifacts(database(), storage)).toBe(1);
    expect((await post('status', {run})).state).toBe('cancelled');
    expect((await manage('pool-detail', {run})).tasks[0].attempts).toHaveLength(2);
  });
}
