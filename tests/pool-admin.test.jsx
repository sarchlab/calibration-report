import {MantineProvider} from '@mantine/core';
import {act, fireEvent, render, screen, waitFor} from '@testing-library/react';
import {expect, test, vi} from 'vitest';
import Admin from '../site/Admin.jsx';

const project = {name: 'Numerics', key: 'numerics', members: []};
const session = {user: {id: '42', login: 'dale', admin: false}, projects: [project]};
const run = {
  run: 'nightly', title: 'Nightly reports', published: true, state: 'running',
  total: 30, submitted: 30, active: 1, failed: 1, succeeded: 15, queued: 13, cancelled: 0,
  created_at: '2026-08-24T10:00:00Z',
};
const pools = {runs: [run], tokens: []};
const failedTask = {
  task: 'example', state: 'failed', labOnly: true, tries: 1, maxAttempts: 1,
  attempts: [{
    id: '57', state: 'failed', machine: 'node-1', peakMemoryMb: 600, exitCode: 2, error: 'Missing input',
    claimed_at: '2026-08-24T10:03:00Z', startedAt: 1756058640000, finishedAt: 1756058650000,
    url: 'https://example.org/log/57',
  }],
};
const detail = {
  run, matched: 30, tasks: [failedTask],
  workers: [{machine: 'node-1', completed: 15, lastHour: 4, failed: 1, peakMemoryMb: 740}],
};
const reply = (value, status = 200) => Response.json(value, {status});
const tab = (name) => fireEvent.click(screen.getByRole('tab', {name}));
const click = (name) => fireEvent.click(screen.getByRole('button', {name, exact: true}));

async function setup(manage, account = session) {
  const fetcher = vi.fn(async (url, options) => {
    if (url === 'api/admin/session') return reply(account);
    if (url.startsWith('api/v1/')) return reply({runs: []});
    expect(options.method).toBe('POST');
    expect(options.cache).toBe('no-store');
    return manage(url, JSON.parse(options.body));
  });
  vi.stubGlobal('fetch', fetcher);
  render(<MantineProvider env="test"><Admin /></MantineProvider>);
  if (account.projects.length) await screen.findByText('No runs yet.');
  return fetcher;
}

test('project maintainers create a project token once and confirm revocation', async () => {
  const token = {id: '74', name: 'Local', issuedBy: 'dale', issued_by: '42', created_at: run.created_at, revoked_at: null};
  let active = false;
  const manage = vi.fn((url) => {
    if (url === 'api/admin/issue-token') {
      active = true;
      return reply({id: token.id, token: 'test-secret'});
    }
    if (url === 'api/admin/revoke-token') {
      token.revoked_at = run.created_at;
      return reply({ok: true});
    }
    return reply({...pools, tokens: active ? [token] : []});
  });
  await setup(manage);
  expect(manage).not.toHaveBeenCalled();
  tab('API tokens');
  await screen.findByText('No tokens issued.');
  const source = window.location.origin + '/api/tasks';
  expect(screen.getByText(source)).toBeTruthy();
  expect(screen.getByText(/publish runs and commands/)).toBeTruthy();
  fireEvent.change(screen.getByLabelText(/Token name/), {target: {value: token.name}});
  expect(screen.queryByLabelText('Access')).toBeNull();
  click('Create token');
  await screen.findByText('test-secret');
  expect(manage).toHaveBeenCalledWith('api/admin/issue-token', {key: project.key, name: token.name});
  expect(location.href).not.toContain('test-secret');
  expect(JSON.stringify(localStorage)).not.toContain('test-secret');
  tab('Overview');
  tab('API tokens');
  await screen.findByText(token.name);
  expect(screen.getByText(/Issued by @dale · GitHub ID 42/)).toBeTruthy();
  expect(screen.getByText(/Removing a maintainer leaves project tokens active/)).toBeTruthy();
  expect(screen.queryByText('test-secret')).toBeNull();
  click('Revoke token');
  expect(manage).not.toHaveBeenCalledWith('api/admin/revoke-token', expect.anything());
  click('Confirm revoke token');
  await screen.findByText(/^Revoked /);
  expect(manage).toHaveBeenCalledWith('api/admin/revoke-token', {key: project.key, id: '74'});
  expect(screen.queryByText('Revoke token')).toBeNull();
});

test('shows run progress, attempts, worker throughput, pages and task-state filters', async () => {
  const manage = vi.fn((url, body) => {
    if (url === 'api/admin/pools') return reply(pools);
    if (body.offset) return reply({...detail, tasks: [], matched: 25});
    return reply(detail);
  });
  await setup(manage);
  tab('Task pools');
  await screen.findByText('15 / 30 succeeded');
  click('Manage tasks');
  await screen.findByText('4 in last hour');
  expect(screen.getByText(/Peak 740 MB/)).toBeTruthy();
  expect(screen.getByRole('link', {name: /View report/}).getAttribute('href')).toBe('?run=nightly');
  fireEvent.click(screen.getByText('example'));
  expect(screen.getByText(/Legacy lab flag/)).toBeTruthy();
  expect(screen.getByText(/Peak 600 MB/)).toBeTruthy();
  expect(screen.getByText('Missing input')).toBeTruthy();
  expect(screen.getByText('Exit code 2')).toBeTruthy();
  expect(screen.getByRole('link', {name: /View logs/}).getAttribute('href')).toBe('https://example.org/log/57');
  click('Next');
  await screen.findByText('No matching tasks on this page.');
  expect(manage).toHaveBeenLastCalledWith('api/admin/pool-detail',
    {key: project.key, run: run.run, offset: 25, limit: 25});
  fireEvent.change(screen.getByLabelText('Filter tasks by state'), {target: {value: 'failed'}});
  await screen.findByText('example');
  expect(manage).toHaveBeenLastCalledWith('api/admin/pool-detail',
    {key: project.key, run: run.run, state: 'failed', offset: 0, limit: 25});
});

test('shows what executors report of a run, if any renewed it as a whole', async () => {
  const page = {...detail, executors: {running: 1965, waiting: 38_200}};
  await setup((url) => reply(url === 'api/admin/pools' ? pools : page));
  tab('Task pools');
  await screen.findByText(run.title);
  expect(screen.queryByText(/^Executors:/)).toBeNull();
  click('Manage tasks');
  await screen.findByText('Executors: 1,965 running, 38,200 waiting');
  page.executors = null;
  click('Next');
  await waitFor(() => expect(screen.queryByText(/^Executors:/)).toBeNull());
});

test('run actions use project and run identity, including one-task and whole-run retries', async () => {
  const writes = [];
  const current = {...run};
  await setup((url, body) => {
    if (url === 'api/admin/pools') return reply(pools);
    if (url === 'api/admin/pool-detail') return reply({...detail, run: current});
    writes.push(body);
    current.state = ({pause: 'paused', resume: 'running', cancel: 'cancelled'})[body.action] ?? current.state;
    return reply({ok: true});
  });
  tab('Task pools');
  await screen.findByText(run.title);
  click('Manage tasks');
  await screen.findByText('example');
  click('Pause');
  await screen.findByText('Resume');
  click('Resume');
  await screen.findByText('Pause');
  fireEvent.click(screen.getByText('example'));
  click('Retry task');
  await screen.findByText('Retry requested.');
  click('Retry failed tasks');
  click('Confirm retry failed tasks');
  await waitFor(() => expect(writes).toHaveLength(4));
  click('Cancel run');
  expect(writes).toHaveLength(4);
  click('Confirm cancel run');
  await screen.findByText('cancelled', {selector: '.pool-state'});
  expect(writes).toEqual(['pause', 'resume', 'retry', 'retry', 'cancel'].map((action, i) => ({
    action, key: project.key, run: run.run, ...(i === 2 && {task: failedTask.task}),
  })));
  expect(screen.queryByText('Resume')).toBeNull();
  expect(screen.queryByText('Retry task')).toBeNull();
});

test('no controls without membership and no private fetch', async () => {
  const manage = vi.fn();
  await setup(manage, {...session, projects: []});
  await screen.findByText('You have no managed projects yet');
  expect(screen.queryByText('API tokens')).toBeNull();
  expect(manage).not.toHaveBeenCalled();
});

test.each([401, 403])('a %i removes stale controls on a read', async (status) => {
  await setup(() => reply({error: 'Access expired'}, status));
  tab('Task pools');
  await screen.findByRole('alert');
  expect(screen.queryByText('Task pools')).toBeNull();
  expect(screen.queryByText('API tokens')).toBeNull();
});

test('refreshes after a read error, ignoring late responses from another project', async () => {
  let finish;
  const pending = new Promise((resolve) => { finish = resolve; });
  const manage = vi.fn()
    .mockResolvedValueOnce(reply({error: 'Temporary failure'}, 503))
    .mockReturnValueOnce(pending)
    .mockResolvedValueOnce(reply({runs: [], tokens: []}));
  await setup(manage, {...session, projects: [project, {...project, key: 'abc', name: 'Other'}]});
  tab('Task pools');
  await screen.findByText(/Temporary failure/);
  click('Refresh');
  fireEvent.click(screen.getByText('Other'));
  tab('Task pools');
  await screen.findByText(/No task pools/);
  await act(async () => { finish(reply(pools)); });
  expect(screen.queryByText(run.title)).toBeNull();
  expect(manage).toHaveBeenLastCalledWith('api/admin/pools', {key: 'abc'});
});

test('an unpublished draft can be cancelled but cannot be opened or retried', async () => {
  await setup((url) => url === 'api/admin/pools' ? reply(pools) :
    reply({...detail, run: {...run, state: 'draft', published: false}, tasks: [], workers: []}));
  tab('Task pools');
  await screen.findByText(run.title);
  click('Manage tasks');
  await screen.findByText('No worker activity yet.');
  expect(screen.getByText('Cancel run')).toBeTruthy();
  expect(screen.queryByText(/View report/)).toBeNull();
  expect(screen.queryByText(/Retry failed/)).toBeNull();
  expect(screen.queryByText('Pause')).toBeNull();
});

test('an unauthorized write clears the token form', async () => {
  await setup((url) => url === 'api/admin/pools' ? reply(pools) : reply({error: 'Access expired'}, 403));
  tab('API tokens');
  await screen.findByText('No tokens issued.');
  fireEvent.change(screen.getByLabelText(/Token name/), {target: {value: 'Test'}});
  click('Create token');
  await screen.findByText('Reload projects');
  expect(screen.queryByText('Create token')).toBeNull();
  expect(screen.queryByText('Save this token now')).toBeNull();
});

test.each([false, true])('file cleanup and quota controls follow project permissions (admin %s)', async admin => {
  const page = {quotaBytes: 50 * 1024 ** 3, reservedBytes: 100, pendingBytes: 10, usedBytes: 1000, total: 3, files: [
    {id: '1', name: 'file.bin', sha256: 'a'.repeat(64), refs: 2, ready: true, bytes: 800},
    {id: '2', name: 'script', sha256: 'b'.repeat(64), refs: 0, ready: true, bytes: 200, expiresAt: run.created_at},
    {id: '3', name: 'pending', sha256: 'c'.repeat(64), refs: 0, ready: false, bytes: 100, expiresAt: run.created_at},
  ]};
  const manage = vi.fn(url => reply(url === 'api/admin/artifacts' ? page : {ok: true}));
  await setup(manage, {...session, user: {...session.user, admin}, users: []});
  tab('Artifacts');
  await screen.findByText('file.bin');
  expect(screen.getByText('2 runs')).toBeTruthy();
  expect(screen.getByText('Uploading')).toBeTruthy();
  expect(screen.getByText(/awaiting deletion/)).toBeTruthy();
  click('Delete file');
  expect(manage).toHaveBeenCalledTimes(1);
  click('Confirm delete file');
  await screen.findByText(/File removed/);
  expect(manage).toHaveBeenCalledWith('api/admin/delete-artifact', {key: project.key, id: '2'});
  if (!admin) return expect(screen.queryByText('Save quota')).toBeNull();
  fireEvent.change(screen.getByLabelText(/Storage quota/), {target: {value: '2.5'}});
  click('Save quota');
  await screen.findByText('Storage quota updated.');
  expect(manage).toHaveBeenCalledWith('api/admin/artifact-quota', {key: project.key, quotaBytes: 2.5 * 1024 ** 3});
});

test('artifact pages request 25 more files and return to the first page', async () => {
  const files = Array.from({length: 26}, (_, i) => ({
    id: String(i), name: 'solver-' + i, sha256: i.toString(16).padStart(64, '0'), refs: 1, ready: true, bytes: 2,
  }));
  const manage = vi.fn((url, {offset}) => reply({
    quotaBytes: 100, reservedBytes: 0, pendingBytes: 0, usedBytes: 52, total: files.length,
    files: files.slice(offset, offset + 25),
  }));
  await setup(manage);
  tab('Artifacts');
  await screen.findByText('solver-24');
  expect(screen.queryByText('solver-25')).toBeNull();
  expect(screen.getByRole('button', {name: 'Previous'}).disabled).toBe(true);
  click('Next');
  await screen.findByText('solver-25');
  expect(manage).toHaveBeenLastCalledWith('api/admin/artifacts', {key: project.key, offset: 25});
  expect(screen.queryByText('solver-0')).toBeNull();
  expect(screen.getByRole('button', {name: 'Next'}).disabled).toBe(true);
  click('Previous');
  await screen.findByText('solver-0');
  expect(manage).toHaveBeenLastCalledWith('api/admin/artifacts', {key: project.key, offset: 0});
});
