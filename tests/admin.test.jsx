import {MantineProvider} from '@mantine/core';
import {fireEvent, render, screen, waitFor} from '@testing-library/react';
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
  vi.unstubAllEnvs();
  window.history.replaceState({}, '', '/');
});

test('only the hosted build enters administration', async () => {
  window.history.replaceState({}, '', '/?admin');
  vi.stubEnv('VITE_HOSTED', '0');
  const fetcher = vi.fn(async () => reply(null, 503));
  vi.stubGlobal('fetch', fetcher);
  const local = render(<App />);
  await screen.findByText('Waiting for report data');
  expect(screen.queryByRole('link', {name: 'Admin'})).toBeNull();
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual(['./data.json']);
  local.unmount();
  vi.stubEnv('VITE_HOSTED', '1');
  fetcher.mockResolvedValueOnce(reply({user: null}));
  render(<App />);
  await screen.findByRole('button', {name: 'Sign in with GitHub'});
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

test('shows a new sign-in option after a stale device code', async () => {
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(reply({user: null}))
    .mockResolvedValueOnce(reply({code: 'TEST-CODE', interval: 0.01, expiresIn: 900}))
    .mockResolvedValueOnce(reply({error: 'Code expired'}, 410)));
  renderAdmin();
  fireEvent.click(await screen.findByRole('button', {name: 'Sign in with GitHub'}));
  expect((await screen.findByRole('alert')).textContent).toBe('Code expired');
  expect(button('Sign in with GitHub')).toBeTruthy();
  expect(screen.queryByText('TEST-CODE')).toBeNull();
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
