import {MantineProvider} from '@mantine/core';
import {act, fireEvent, render, screen, waitFor} from '@testing-library/react';
import {afterEach, expect, test, vi} from 'vitest';
import Admin from '../site/Admin.jsx';
import App from '../site/App.jsx';

const project = {key: 'test-project', name: 'Test project', members: [{id: '72', login: 'dale'}]};
const account = {id: '81', login: 'june', admin: false};
const supervisor = {user: {...account, admin: true}, projects: [project], users: [account]};
const renderAdmin = () => render(<MantineProvider><Admin /></MantineProvider>);
const button = (name) => screen.getByRole('button', {name});
const reply = (body, status = 200) => Response.json(body, {status});

afterEach(() => {
  window.history.replaceState({}, '', '/');
});

test('administration opens from its query route with no build flag', async () => {
  window.history.replaceState({}, '', '/?admin');
  const fetcher = vi.fn(async () => reply({user: null}));
  vi.stubGlobal('fetch', fetcher);
  render(<App />);
  await screen.findByRole('button', {name: 'Sign in with GitHub'});
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual(['api/admin/session']);
  expect(screen.getByRole('link', {name: 'Admin'}).getAttribute('href')).toBe('?admin');
});

test('waits for device approval, then shows a user without privileges and signs out', async () => {
  const fetcher = vi.fn()
    .mockResolvedValueOnce(reply({user: null}))
    .mockResolvedValueOnce(reply({code: 'TEST-CODE', interval: 0.01, expiresIn: 900}))
    .mockResolvedValueOnce(reply({interval: 0.01}, 202))
    .mockResolvedValueOnce(reply({signedIn: true}))
    .mockResolvedValueOnce(reply({user: account, projects: []}))
    .mockResolvedValueOnce(reply({user: null}));
  vi.stubGlobal('fetch', fetcher);
  renderAdmin();
  fireEvent.click(await screen.findByRole('button', {name: 'Sign in with GitHub'}));
  await screen.findByText('TEST-CODE');
  expect(screen.getByRole('link', {name: /Open GitHub/}).getAttribute('href')).toBe('https://github.com/login/device');
  await screen.findByText('You have no managed projects yet');
  expect(fetcher.mock.calls[2][1].body).toBe(JSON.stringify({code: 'TEST-CODE'}));
  fireEvent.click(button('Sign out'));
  await screen.findByRole('button', {name: 'Sign in with GitHub'});
  expect(fetcher.mock.calls.at(-1)[0]).toBe('api/admin/logout');
});

test.each([[403, 'Authorization declined'], [410, 'Code expired']])('ends sign-in on HTTP %i', async (status, error) => {
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(reply({user: null}))
    .mockResolvedValueOnce(reply({code: 'TEST-CODE', interval: 0.01, expiresIn: 900}))
    .mockResolvedValueOnce(reply({error}, status)));
  renderAdmin();
  fireEvent.click(await screen.findByRole('button', {name: 'Sign in with GitHub'}));
  expect((await screen.findByRole('alert')).textContent).toBe(error);
  expect(button('Sign in with GitHub')).toBeTruthy();
  expect(screen.queryByText('TEST-CODE')).toBeNull();
});

const advance = (ms) => act(() => vi.advanceTimersByTimeAsync(ms));

async function beginSignIn(expiresIn = 900) {
  vi.useFakeTimers();
  const fetcher = vi.fn()
    .mockResolvedValueOnce(reply({user: null}))
    .mockResolvedValueOnce(reply({code: 'TEST-CODE', interval: 5, expiresIn}));
  vi.stubGlobal('fetch', fetcher);
  await act(async () => { renderAdmin(); });
  await act(async () => { fireEvent.click(button('Sign in with GitHub')); });
  return fetcher;
}

test('keeps the code through transient failures and retries only the session after approval', async () => {
  const fetcher = await beginSignIn();
  fetcher.mockRejectedValueOnce(new TypeError('offline'))
    .mockResolvedValueOnce(new Response('busy', {status: 429}))
    .mockResolvedValueOnce(reply({}, 503))
    .mockResolvedValueOnce(reply({interval: 5}, 202))
    .mockResolvedValueOnce(reply({signedIn: true}))
    .mockRejectedValueOnce(new TypeError('offline'));
  await advance(5000);
  expect(screen.getByText('TEST-CODE')).toBeTruthy();
  expect(screen.getByRole('alert').textContent).toContain('Retrying');
  await advance(10_000 + 59_999);
  expect(fetcher).toHaveBeenCalledTimes(4);
  await advance(1 + 10_000);
  expect(screen.queryByRole('alert')).toBeNull();
  await advance(5000);
  expect(screen.queryByText('TEST-CODE')).toBeNull();
  expect(screen.getByRole('link', {name: 'Reload session'}).getAttribute('href')).toBe('?admin');
  await advance(60_000);
  expect(fetcher).toHaveBeenCalledTimes(8);
  expect(fetcher.mock.calls.at(-1)[0]).toBe('api/admin/session');
});

test('ends retries at device expiry even while offline', async () => {
  const fetcher = await beginSignIn(8);
  fetcher.mockRejectedValueOnce(new TypeError('offline'));
  await advance(8000);
  expect(screen.getByRole('alert').textContent).toContain('Code expired');
  expect(screen.queryByText('TEST-CODE')).toBeNull();
  expect(fetcher).toHaveBeenCalledTimes(3);
});

test('recovers from initial and live run list errors and stops retrying on unmount', async () => {
  vi.useFakeTimers();
  const list = vi.fn()
    .mockRejectedValueOnce(new TypeError('offline'))
    .mockResolvedValueOnce(reply({runs: [{id: 1, key: 'r1', title: 'Experiment', status: 'running'}]}))
    .mockResolvedValueOnce(reply({error: 'busy'}, 503))
    .mockResolvedValueOnce(reply({runs: []}));
  vi.stubGlobal('fetch', vi.fn(async (url) => {
    if (url === 'api/admin/session') return reply(supervisor);
    if (url.includes('/stats')) return reply({state: 'completed', group_keys: [], summary: {}});
    return list();
  }));
  const view = renderAdmin();
  await advance(0);
  expect(screen.getByRole('alert').textContent).toBe('offline');
  await advance(10_000);
  expect(screen.queryByRole('alert')).toBeNull();
  await advance(10_000);
  expect(screen.getByRole('alert').textContent).toBe('busy');
  expect(screen.getByText('Experiment')).toBeTruthy();
  await advance(10_000);
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByText('No runs yet.')).toBeTruthy();
  view.unmount();
  list.mockRejectedValueOnce(new TypeError('offline'));
  const next = renderAdmin();
  await advance(0);
  next.unmount();
  await advance(10_000);
  expect(list).toHaveBeenCalledTimes(5);
});

test('maintainers see actual program progress over initial producer counts and lose edit access on revocation', async () => {
  const fetcher = vi.fn()
    .mockResolvedValueOnce(reply({user: account, projects: [project]}))
    .mockResolvedValueOnce(reply({runs: [
      {id: 1, key: 'r1', title: 'Experiment', status: 'running', progress: {total: 120, completed: 0}},
    ]}))
    .mockResolvedValueOnce(reply({state: 'running', group_keys: [], summary: {
      point_progress: {completed: 35, total: 200}, program_progress: {completed: 15, total: 120},
    }}))
    .mockResolvedValueOnce(reply({error: 'Permission denied'}, 403))
    .mockResolvedValueOnce(reply({user: account, projects: []}));
  vi.stubGlobal('fetch', fetcher);
  renderAdmin();
  await screen.findByText('15 / 120 completed');
  expect(fetcher.mock.calls[2][0]).toBe('api/v1/runs/r1/stats?level=program');
  expect(screen.getByText('@dale')).toBeTruthy();
  expect(screen.queryByText('+ New project')).toBeNull();
  expect(screen.queryByLabelText('Add a maintainer')).toBeNull();
  fireEvent.change(screen.getByLabelText(/Display name/), {target: {value: 'New name'}});
  fireEvent.click(button('Save name'));
  await screen.findByText('You have no managed projects yet');
  expect(fetcher.mock.calls[3][1].body).toBe(JSON.stringify({key: project.key, name: 'New name'}));
  expect(screen.queryByText('@dale')).toBeNull();
});

test('administrators create projects and edit membership by numeric ID', async () => {
  const fetcher = vi.fn(async (url) => {
    if (url === 'api/admin/session') return reply(supervisor);
    if (url.startsWith('api/v1/')) return reply({runs: []});
    return reply({key: project.key});
  });
  vi.stubGlobal('fetch', fetcher);
  renderAdmin();
  await screen.findByText('No runs yet.');
  fireEvent.click(button('Remove @dale'));
  expect(fetcher).toHaveBeenCalledTimes(2);
  fireEvent.click(button('Confirm removal'));
  await screen.findByText('Maintainer removed.');
  expect(fetcher.mock.calls[2][1].body).toBe(JSON.stringify({key: project.key, id: '72'}));
  fireEvent.change(screen.getByLabelText(/Add a maintainer/), {target: {value: '81'}});
  fireEvent.click(button('Add'));
  await screen.findByText('Maintainer added.');
  expect(fetcher.mock.calls[4][1].body).toBe(JSON.stringify({key: project.key, id: '81'}));
  fireEvent.click(button('+ New project'));
  fireEvent.change(screen.getByLabelText(/Project key/), {target: {value: 'other'}});
  fireEvent.change(screen.getByLabelText(/Display name/), {target: {value: 'Other'}});
  fireEvent.click(button('Create project'));
  await waitFor(() => expect(fetcher).toHaveBeenCalledWith('api/admin/create',
    expect.objectContaining({body: JSON.stringify({key: 'other', name: 'Other'})})));
});

test('replaces stale controls with a refresh link if a saved edit cannot be reloaded', async () => {
  const fetcher = vi.fn()
    .mockResolvedValueOnce(reply(supervisor))
    .mockResolvedValueOnce(reply({runs: []}))
    .mockResolvedValueOnce(reply({key: project.key}))
    .mockRejectedValueOnce(new TypeError('offline'));
  vi.stubGlobal('fetch', fetcher);
  renderAdmin();
  await screen.findByText('No runs yet.');
  fireEvent.click(button('Save name'));
  expect((await screen.findByRole('alert')).textContent).toContain('Changes saved.');
  expect(screen.getByRole('link', {name: 'Refresh the page'}).getAttribute('href')).toBe('?admin');
  expect(screen.queryByRole('button', {name: 'Save name'})).toBeNull();
  expect(fetcher.mock.calls.slice(2).map(([url]) => url)).toEqual(['api/admin/rename', 'api/admin/session']);
});

test('a missing login configuration keeps a way back to public reports', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => reply({error: 'Sign-in is not configured.'}, 503)));
  renderAdmin();
  expect((await screen.findByRole('alert')).textContent).toContain('not configured');
  expect(screen.getByRole('link', {name: 'View public reports'}).getAttribute('href')).toBe('./');
});

test('an expired session prompts sign-in and removes the message after authorization', async () => {
  const fetcher = vi.fn()
    .mockResolvedValueOnce(reply(supervisor))
    .mockResolvedValueOnce(reply({runs: []}))
    .mockResolvedValueOnce(reply({error: 'Please sign in again.'}, 401))
    .mockResolvedValueOnce(reply({code: 'DEMO-CODE', interval: 0.01, expiresIn: 900}))
    .mockResolvedValueOnce(reply({signedIn: true}))
    .mockResolvedValueOnce(reply(supervisor))
    .mockResolvedValueOnce(reply({runs: []}));
  vi.stubGlobal('fetch', fetcher);
  renderAdmin();
  await screen.findByText('No runs yet.');
  fireEvent.click(button('Save name'));
  expect((await screen.findByRole('alert')).textContent).toContain('Please sign in again.');
  fireEvent.click(button('Sign in with GitHub'));
  await screen.findByText('No runs yet.');
  expect(screen.queryByRole('alert')).toBeNull();
  expect(button('Save name')).toBeTruthy();
});

test('switching themes during device approval keeps the in-flight poll', async () => {
  vi.useFakeTimers();
  let approve;
  const pending = new Promise((resolve) => { approve = resolve; });
  const fetcher = vi.fn()
    .mockResolvedValueOnce(reply({user: null}))
    .mockResolvedValueOnce(reply({code: 'DEMO-CODE', interval: 5, expiresIn: 900}))
    .mockReturnValueOnce(pending)
    .mockResolvedValueOnce(reply({user: account, projects: []}));
  vi.stubGlobal('fetch', fetcher);
  const view = (scheme) => <MantineProvider forceColorScheme={scheme}><Admin /></MantineProvider>;
  const {rerender} = render(view('light'));
  await advance(0);
  await act(async () => { fireEvent.click(button('Sign in with GitHub')); });
  await advance(5000);
  expect(fetcher.mock.calls.at(-1)[0]).toBe('api/admin/poll');
  rerender(view('dark'));
  await act(async () => { approve(reply({signedIn: true})); });
  await advance(10_000);
  expect(screen.getByText('You have no managed projects yet')).toBeTruthy();
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
    'api/admin/session', 'api/admin/start', 'api/admin/poll', 'api/admin/session',
  ]);
});
