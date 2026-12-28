// One GitHub request per polling interval, even across function instances.
// Keep the access token in the exchanging invocation only.
import {createHash, randomBytes} from 'node:crypto';

const DEVICE = '__Host-cr-device';
const SESSION = '__Host-cr-session';
const WEEK = 7 * 24 * 3600;
const random = () => randomBytes(32).toString('hex');
const digest = (value) => createHash('sha256').update(value).digest('hex');

function cookie(name, value = '', lifetime = 0) {
  return `${name}=${value}; Path=/; Max-Age=${lifetime}; Secure; HttpOnly; SameSite=Strict`;
}

function readCookie(request, name) {
  const part = request.headers.get('cookie')?.split(';').map((p) => p.trim())
    .find((p) => p.startsWith(name + '='));
  const value = part?.slice(name.length + 1);
  return value && /^[a-f0-9]{64}$/.test(value) ? digest(value) : null;
}

export function reply(body, status = 200, ...cookies) {
  const response = Response.json(body, {status, headers: {'Cache-Control': 'private, no-store'}});
  for (const value of cookies) response.headers.append('Set-Cookie', value);
  return response;
}

export async function identity(request, db) {
  const hash = readCookie(request, SESSION);
  if (!hash) return null;
  const {rows} = await db.query(`
    SELECT u.github_id AS id, u.login FROM cr.sessions s JOIN cr.github_users u USING (github_id)
    WHERE s.digest = $1 AND s.expires_at > clock_timestamp() FOR SHARE OF s`, [hash]);
  return rows[0] ?? null;
}

export async function logout(request, db) {
  await db.query('DELETE FROM cr.device_logins WHERE digest = $1', [readCookie(request, DEVICE)]);
  await db.query('DELETE FROM cr.sessions WHERE digest = $1', [readCookie(request, SESSION)]);
  return reply({user: null}, 200, cookie(SESSION), cookie(DEVICE));
}

export class GitHubRateLimit extends Error {}

async function github(fetcher, url, options) {
  const response = await fetcher(url, {
    ...options, redirect: 'error', signal: AbortSignal.timeout(8000),
    headers: {Accept: 'application/json', 'User-Agent': 'calibration-report', ...options.headers},
  });
  if (response.status === 429 || (response.status === 403 && response.headers.get('x-ratelimit-remaining') === '0'))
    throw new GitHubRateLimit();
  if (!response.ok) throw new Error('GitHub unavailable');
  return response.json();
}

function post(fetcher, path, params) {
  return github(fetcher, 'https://github.com/login/' + path, {
    method: 'POST', body: new URLSearchParams(params),
  });
}

export async function start(request, {pool, fetcher, clientId}) {
  const flow = await post(fetcher, 'device/code', {client_id: clientId});
  const {device_code, user_code, expires_in, interval} = flow;
  if (!device_code || !user_code || !Number.isInteger(expires_in) || expires_in < 1 ||
      !Number.isInteger(interval) || interval < 1)
    throw new Error('Device login unavailable');
  const secret = random();
  await pool.query('DELETE FROM cr.sessions WHERE expires_at <= now()');
  await pool.query('DELETE FROM cr.device_logins WHERE expires_at <= now() OR digest = $1',
    [readCookie(request, DEVICE)]);
  await pool.query(`
    INSERT INTO cr.device_logins (digest, device_code, user_code, expires_at, poll_after, interval_seconds)
    VALUES ($1, $2, $3, now() + make_interval(secs => $4),
            now() + make_interval(secs => $5::int), $5)`,
    [digest(secret), device_code, user_code, expires_in, interval]);
  return reply({code: user_code, interval, expiresIn: expires_in}, 200, cookie(DEVICE, secret, expires_in));
}

const expired = () => reply({error: 'Code expired. Start again to get a new code.'}, 410);

export async function poll(request, code, {pool, fetcher, clientId}) {
  const hash = readCookie(request, DEVICE);
  if (!hash || typeof code !== 'string') return expired();
  // Reserve this exchange atomically without holding a DB connection while
  // contacting GitHub. A second tab cannot poll a different tab's code.
  const {rows: [flow]} = await pool.query(`
    UPDATE cr.device_logins SET poll_after = now() + interval '30 seconds'
    WHERE digest = $1 AND user_code = $2 AND expires_at > now() AND poll_after <= now()
    RETURNING device_code, interval_seconds`, [hash, code]);
  if (!flow) {
    const {rows: [active]} = await pool.query(`
      SELECT interval_seconds FROM cr.device_logins
      WHERE digest = $1 AND user_code = $2 AND expires_at > now()`, [hash, code]);
    return active ? reply({interval: active.interval_seconds}, 202) : expired();
  }
  const auth = await post(fetcher, 'oauth/access_token', {
    client_id: clientId, device_code: flow.device_code, grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
  });
  if (auth.error === 'slow_down' || auth.error === 'authorization_pending') {
    const interval = auth.error === 'slow_down'
      ? Math.max(flow.interval_seconds + 5, Number(auth.interval) || 0) : flow.interval_seconds;
    await pool.query(`
      UPDATE cr.device_logins SET interval_seconds = $2, poll_after = now() + make_interval(secs => $2::int)
      WHERE digest = $1`, [hash, interval]);
    return reply({interval}, 202);
  }
  if (!auth.access_token) {
    await pool.query('DELETE FROM cr.device_logins WHERE digest = $1', [hash]);
    if (auth.error === 'access_denied') return reply({error: 'GitHub authorization was declined.'}, 403);
    if (auth.error === 'expired_token') return expired();
    throw new Error('Device login failed');
  }
  // GitHub has consumed the code. An identity lookup failure requires a fresh sign-in.
  const account = await github(fetcher, 'https://api.github.com/user', {
    headers: {Authorization: 'Bearer ' + auth.access_token},
  }).catch(() => null);
  const {id, login} = account ?? {};
  if (!Number.isSafeInteger(id) || id < 1 || typeof login !== 'string' || !login.trim()) {
    await pool.query('DELETE FROM cr.device_logins WHERE digest = $1', [hash]);
    return reply({error: 'Could not verify your GitHub account. Please sign in again.'}, 410);
  }

  // Only a still-live challenge can mint one session. A cancelled, expired
  // or already consumed exchange cannot create a user or re-establish login.
  const session = random();
  const result = await pool.query(`
    WITH consumed AS (
      DELETE FROM cr.device_logins WHERE digest = $1 AND expires_at > clock_timestamp() RETURNING 1
    ), account AS (
      INSERT INTO cr.github_users (github_id, login) SELECT $2, $3 FROM consumed
      ON CONFLICT (github_id) DO UPDATE SET login = excluded.login RETURNING github_id
    )
    INSERT INTO cr.sessions (digest, github_id, expires_at)
    SELECT $4, github_id, now() + interval '168 hours' FROM account`,
    [hash, id, login, digest(session)]);
  if (!result.rowCount) return expired();
  return reply({signedIn: true}, 200, cookie(SESSION, session, WEEK), cookie(DEVICE));
}
