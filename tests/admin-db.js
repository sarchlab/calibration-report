// Run in backend.test.js to share its disposable Postgres schema.
import {readFileSync} from 'node:fs';
import {beforeAll, expect, it, vi} from 'vitest';
import {handleAdmin} from '../netlify/lib/admin.js';
import {handleApi} from '../netlify/lib/api.js';

const origin = 'https://reports.example';
const env = {CR_GITHUB_CLIENT_ID: 'client', CR_ADMIN_GITHUB_IDS: '11, 42'};
const code = 'TEST-CODE';
const firstCookie = (response) => response.headers.getSetCookie()[0].split(';')[0];

export function adminTests(database) {
  let pool;
  const sql = (...args) => pool.query(...args);
  beforeAll(async () => {
    pool = database();
    await sql(readFileSync(new URL('../netlify/database/migrations/20261228230000_project_admin.sql', import.meta.url), 'utf8'));
  });

  function client(id, login, polls = []) {
    const fetcher = vi.fn(async (url, options) => {
      if (url === 'https://github.com/login/device/code' && options.body.toString() === 'client_id=client')
        return Response.json({device_code: 'private', user_code: code, interval: 5, expires_in: 900});
      if (url === 'https://github.com/login/oauth/access_token' && options.body.get('device_code') === 'private')
        return Response.json(polls.shift() ?? {access_token: 'access-secret'});
      if (url === 'https://api.github.com/user' && options.headers.Authorization === 'Bearer access-secret')
        return Response.json({id, login});
      throw new Error('Unexpected GitHub request');
    });
    const call = (action, cookie = '', data = {}, headers = {}, config = env) => {
      const method = action === 'session' ? 'GET' : 'POST';
      const request = new Request(origin + '/api/admin/' + action, {
        method, headers: {origin, cookie, 'Content-Type': 'application/json', ...headers},
        body: method === 'POST' ? JSON.stringify(data) : undefined,
      });
      return handleAdmin(request, {pool, env: config, fetcher});
    };
    return {call, fetcher};
  }
  const ready = () => sql("UPDATE cr.device_logins SET poll_after = now() - interval '1 second'");
  async function signIn(id, login) {
    const {call} = client(id, login);
    const challenge = firstCookie(await call('start'));
    await ready();
    const response = await call('poll', challenge, {code});
    expect(response.status).toBe(200);
    return {call, session: firstCookie(response)};
  }

  it('rejects foreign or malformed writes and keeps credentials out of the response', async () => {
    const {call, fetcher} = client(1, 'user');
    expect((await call('start', '', {}, {origin: 'https://other.example'})).status).toBe(403);
    expect((await call('start', '', {}, {'Content-Type': 'text/plain'})).status).toBe(415);
    expect((await call('start', '', {}, {}, {})).status).toBe(503);
    expect((await call('create')).status).toBe(401);
    expect(fetcher).not.toHaveBeenCalled();
    fetcher.mockRejectedValueOnce(new Error('sensitive provider failure'));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const failed = await call('start');
    expect(log.mock.calls).toEqual([['Administration request failed', {action: 'start', category: 'unexpected'}]]);
    log.mockRestore();
    expect(failed.status).toBe(503);
    expect(await failed.text()).not.toContain('sensitive');
    expect((await sql("SELECT has_table_privilege('cr_ingest', 'cr.sessions', 'SELECT') AS allowed")).rows[0].allowed).toBe(false);
  });

  it('enforces the poll interval and single-use exchange across concurrent requests', async () => {
    const {call, fetcher} = client(2, 'learner', [{error: 'authorization_pending'}, {error: 'slow_down'}]);
    const start = await call('start');
    expect(await start.json()).toEqual({code, interval: 5, expiresIn: 900});
    const cookie = firstCookie(start);
    expect(cookie).not.toContain('private');
    const poll = () => call('poll', cookie, {code});
    expect((await call('poll', '', {code})).status).toBe(410);
    expect((await call('poll', cookie, {code: 'OTHER'})).status).toBe(410);
    expect((await poll()).status).toBe(202);
    expect(fetcher).toHaveBeenCalledTimes(1);
    for (const interval of [5, 10]) {
      await ready();
      expect(await (await poll()).json()).toEqual({interval});
      expect((await poll()).status).toBe(202);
    }
    await ready();
    const both = await Promise.all([poll(), poll()]);
    expect(both.filter((r) => r.ok && r.status === 200)).toHaveLength(1);
    const response = both.find((r) => r.status === 200);
    expect(await response.json()).toEqual({signedIn: true});
    expect(response.headers.get('Cache-Control')).toContain('no-store');
    expect(response.headers.getSetCookie()[0]).toMatch(/^__Host-cr-session=[a-f0-9]{64}; Path=\/; Max-Age=604800; Secure; HttpOnly; SameSite=Strict$/);
    expect((await poll()).status).toBe(410);
    expect(fetcher).toHaveBeenCalledTimes(5);
    const session = firstCookie(response);
    const current = await (await call('session', session)).json();
    expect(current).toEqual({user: {id: '2', login: 'learner', admin: false}, projects: []});
    const saved = (await sql('SELECT digest, expires_at - now() > interval \'167 hours\' AS live FROM cr.sessions WHERE github_id=2')).rows;
    expect(saved).toHaveLength(1);
    expect(saved[0].live).toBe(true);
    expect(session).not.toContain(saved[0].digest);
    expect((await call('logout', session)).headers.get('set-cookie')).toContain('Max-Age=0');
    expect(await (await call('session', session)).json()).toEqual({user: null});
  });

  it.each(['offline', 'invalid'])('retires exchanged codes after an %s GitHub identity lookup', async (failure) => {
    const {call, fetcher} = client(77, ' ');
    const challenge = firstCookie(await call('start'));
    await ready();
    if (failure === 'offline') {
      fetcher.mockResolvedValueOnce(Response.json({access_token: 'access-secret'}))
        .mockRejectedValueOnce(new TypeError('offline'));
    }
    const response = await call('poll', challenge, {code});
    expect(response.status).toBe(410);
    expect((await response.json()).error).toContain('sign in again');
    expect(response.headers.has('Set-Cookie')).toBe(false);
    await ready();
    expect((await call('poll', challenge, {code})).status).toBe(410);
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect((await sql('SELECT FROM cr.github_users WHERE github_id = 77')).rowCount).toBe(0);
  });

  it('handles denied, cancelled and expired challenges and expires sessions server-side', async () => {
    const {call} = client(3, 'lisa', [{error: 'access_denied'}]);
    const denied = firstCookie(await call('start'));
    await ready();
    expect((await call('poll', denied, {code})).status).toBe(403);
    expect((await call('poll', denied, {code})).status).toBe(410);
    const cancelled = firstCookie(await call('start'));
    await call('logout', cancelled);
    expect((await call('poll', cancelled, {code})).status).toBe(410);
    const expired = firstCookie(await call('start'));
    await sql('UPDATE cr.device_logins SET expires_at=now()');
    expect((await call('poll', expired, {code})).status).toBe(410);
    const {session} = await signIn(42, 'owner');
    await sql('UPDATE cr.sessions SET expires_at=now() WHERE github_id=42');
    expect((await call('create', session, {key: 'late', name: 'Late'})).status).toBe(401);
  });

  it('scopes every read and write by stable numeric ID, including membership revocation', async () => {
    const {call, session} = await signIn(42, 'owner');
    const manager = (action, data) => call(action, session, data);
    const {session: other} = await signIn(4, 'guest');
    const member = (action, data) => call(action, other, data);
    const key = 'admin-example';
    const create = () => manager('create', {key, name: 'Demo'});
    expect((await Promise.all([create(), create()])).map((r) => r.status).sort()).toEqual([200, 409]);
    for (const data of [{key: 'UPPER', name: 'Demo'}, {key: 'new', name: ' '}, {key: 'new', name: 'あ'.repeat(70)}])
      expect((await manager('create', data)).status).toBe(400);
    expect((await manager('rename', {key: 'unassigned', name: 'Reserved'})).status).toBe(400);
    expect((await manager('grant', {key, id: '9999'})).status).toBe(409);
    expect((await member('rename', {key, name: 'No'})).status).toBe(403);
    expect((await manager('grant', {key, id: '4'})).status).toBe(200);
    const view = await (await member('session')).json();
    expect(view.users).toBeUndefined();
    expect(view.projects).toEqual([{key, name: 'Demo', members: [{id: '4', login: 'guest'}]}]);
    for (const action of ['grant', 'revoke', 'create'])
      expect((await member(action, {key, id: '4', admin: true})).status).toBe(403);
    expect((await member('rename', {key: 'poros', name: 'No'})).status).toBe(403);
    expect((await member('rename', {key, name: 'Updated'})).status).toBe(200);
    const publicList = await handleApi(new Request(origin + '/api/v1/projects'), {pool});
    expect(await publicList.json()).toContainEqual({key, name: 'Updated', runs: 0});
    await signIn(4, 'changed-name');
    const {session: reused} = await signIn(8, 'guest');
    expect((await call('rename', reused, {key, name: 'No'})).status).toBe(403);
    expect((await manager('revoke', {key, id: '4'})).status).toBe(200);
    expect((await member('rename', {key, name: 'No'})).status).toBe(403);
    expect((await (await member('session')).json()).projects).toEqual([]);
    expect((await call('create', session, {key: 'now', name: 'No'}, {}, {...env, CR_ADMIN_GITHUB_IDS: ''})).status).toBe(403);
    await sql('DELETE FROM cr.projects WHERE key = $1', [key]);
  });
}
