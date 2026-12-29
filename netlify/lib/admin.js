// Hosted management is separate from the public GET API. Every operation
// resolves the current session and project role on the server.
import {adminActions, managePools} from './task-pools.js';
import {taskFailure} from './tasks.js';
import {GitHubRateLimit, identity, logout, poll, reply, start} from './device.js';

async function dashboard(db, user) {
  const {rows: projects} = await db.query(`
    SELECT p.key, p.name,
      (SELECT coalesce(json_agg(json_build_object('id', u.github_id::text, 'login', u.login)
               ORDER BY lower(u.login), u.github_id), '[]')
       FROM cr.project_maintainers m JOIN cr.github_users u USING (github_id)
       WHERE m.project_key = p.key) AS members
    FROM cr.projects p
    WHERE p.key <> 'unassigned' AND ($1 OR EXISTS (
      SELECT FROM cr.project_maintainers WHERE project_key = p.key AND github_id = $2))
    ORDER BY lower(p.name), p.key`, [user.admin, user.id]);
  const users = user.admin ? (await db.query(
    'SELECT github_id AS id, login FROM cr.github_users ORDER BY lower(login), github_id',
  )).rows : undefined;
  return reply({user, projects, users});
}

const forbidden = () => reply({error: 'You do not have permission to do that.'}, 403);

async function change(db, user, action, {key, name, id}) {
  if (!user.admin && action !== 'rename') return forbidden();
  if (typeof key !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,79}$/.test(key) || key === 'unassigned')
    return reply({error: 'Choose a valid project key.'}, 400);
  if (action === 'create' || action === 'rename') {
    if (typeof name !== 'string' || !name.trim() || /[\p{Cc}]/u.test(name) || Buffer.byteLength(name.trim()) > 200)
      return reply({error: 'Enter a display name of up to 200 bytes.'}, 400);
    if (action === 'create') {
      const created = await db.query('INSERT INTO cr.projects (key, name) VALUES ($1, $2) ON CONFLICT DO NOTHING',
        [key, name.trim()]);
      if (!created.rowCount) return reply({error: 'That project key is already in use.'}, 409);
    } else {
      if (!user.admin) {
        // Serialize a maintainer rename with revocation of this membership.
        const role = await db.query(`
          SELECT FROM cr.project_maintainers WHERE project_key = $1 AND github_id = $2 FOR SHARE`,
          [key, user.id]);
        if (!role.rowCount) return forbidden();
      }
      const renamed = await db.query('UPDATE cr.projects SET name = $2 WHERE key = $1', [key, name.trim()]);
      if (!renamed.rowCount) return reply({error: 'Project not found.'}, 404);
    }
  } else {
    if (typeof id !== 'string' || !/^[1-9]\d{0,15}$/.test(id))
      return reply({error: 'Select a GitHub account.'}, 400);
    if (action === 'grant') {
      const grant = await db.query(`
        INSERT INTO cr.project_maintainers (project_key, github_id)
        SELECT key, github_id FROM cr.projects, cr.github_users WHERE key = $1 AND github_id = $2
        ON CONFLICT DO NOTHING`, [key, id]);
      if (!grant.rowCount) return reply({error: 'No matching project and new maintainer.'}, 409);
    } else {
      await db.query('DELETE FROM cr.project_maintainers WHERE project_key = $1 AND github_id = $2', [key, id]);
    }
  }
  return reply({key});
}

async function manage(request, {pool, env}, action, body) {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const user = await identity(request, db);
    let response;
    if (!user) {
      response = action === 'session' ? reply({user: null}) : reply({error: 'Please sign in again.'}, 401);
    } else {
      user.admin = (env.CR_ADMIN_GITHUB_IDS ?? '').split(',').some((id) => id.trim() === user.id);
      if (action === 'session') response = await dashboard(db, user);
      else if (adminActions.includes(action)) response = reply(await managePools(db, user, action, body));
      else response = await change(db, user, action, body);
    }
    await db.query('COMMIT');
    return response;
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally {
    db.release();
  }
}

export async function handleAdmin(request, {pool, env, fetcher = fetch}) {
  const {origin, pathname} = new URL(request.url);
  const action = pathname.replace(/^\/api\/admin\//, '');
  if (!['session', 'start', 'poll', 'logout', 'create', 'rename', 'grant', 'revoke', ...adminActions].includes(action))
    return reply({error: 'Unknown endpoint.'}, 404);
  if (request.method !== (action === 'session' ? 'GET' : 'POST'))
    return reply({error: 'Method not allowed.'}, 405);
  let body;
  if (request.method === 'POST') {
    if (request.headers.get('origin') !== origin) return forbidden();
    if (request.headers.get('content-type')?.split(';')[0] !== 'application/json')
      return reply({error: 'Expected JSON.'}, 415);
    const text = await request.text();
    if (text.length > 4096) return reply({error: 'Request too large.'}, 413);
    try { body = JSON.parse(text); } catch {}
    if (!body || typeof body !== 'object' || Array.isArray(body))
      return reply({error: 'Invalid request.'}, 400);
  }
  try {
    if (action === 'logout') return await logout(request, pool);
    const clientId = env.CR_GITHUB_CLIENT_ID?.trim();
    if (!clientId) return reply({error: 'GitHub sign-in is not configured for this site.'}, 503);
    if (action === 'start') {
      if (await identity(request, pool)) return reply({error: 'Already signed in. Refresh the page.'}, 409);
      return await start(request, {pool, fetcher, clientId});
    }
    if (action === 'poll') return await poll(request, body.code, {pool, fetcher, clientId});
    return await manage(request, {pool, env}, action, body);
  } catch (error) {
    if (adminActions.includes(action)) return taskFailure(error);
    if (error instanceof GitHubRateLimit) return reply({error: 'GitHub rate limit reached. Try again later.'}, 429);
    // Log only allowlisted labels. Provider and database errors may contain secrets.
    const category = error?.name === 'TimeoutError' ? 'timeout'
      : error?.severity === 'ERROR' ? 'database' : 'unexpected';
    console.error('Administration request failed', {action, category});
    return reply({error: 'Project administration is temporarily unavailable. Please try again.'}, 503);
  }
}
