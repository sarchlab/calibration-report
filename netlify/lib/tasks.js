import {reply} from './device.js';
import {check, completedPoints, digest, integer, object, TaskError, uuid} from './task-contract.js';
import {download, upload} from './artifacts.js';
import {manageRun, live, loadPool, move, save} from './task-pools.js';

const runActions = ['create','submit','publish','status','cancel','pause','resume'];
const uploadActions = ['prepare-artifact','complete-artifact'];
// Executors from before jobs and runs had addresses of their own.
const sourceActions = ['claim','renew','report'];
const outcomes = ['succeeded','failed','refused','cancelled'];
const validLease = v => integer(v, 1, 2700);
const answerBytes = 3_990_000;
const listed = 1000;
const bytes = v => Buffer.byteLength(JSON.stringify(v));

// An attempt `a` of an item `i` that its token did not renew in time, neither
// by itself nor together with all that the token has of the pool.
const expired = `a.state IN ${live} AND a.lease_until < now() AND NOT EXISTS (
  SELECT FROM cr.pool_leases l WHERE l.run=i.run AND l.token_id=a.token_id AND l.lease_until >= now())`;

async function reclaim(db, pool) {
  // Expiry alone is not a fence. A worker may renew or report late until a
  // claim transaction actually retires its attempt.
  const {rows} = await db.query(`
    WITH lost AS (
      UPDATE cr.task_attempts a SET state='lost'
      FROM cr.task_items i WHERE a.item_id=i.id AND i.run=$1 AND i.state='active' AND ${expired}
      RETURNING a.item_id
    )
    UPDATE cr.task_items SET state=CASE WHEN tries < max_attempts THEN 'queued' ELSE 'failed' END
    WHERE id IN (SELECT item_id FROM lost) RETURNING state,point_count`, [pool.run]);
  for (const row of rows) move(pool, 'active', row.state, row.point_count);
  if (rows.length) await save(db, pool);
}

// Gives out queued work of a locked pool. `size` is what else the answer holds.
async function give(db, token, pool, max, leaseSeconds, size = 0) {
  const {rows: candidates} = await db.query(`
    SELECT id, work, point_count FROM cr.task_items
    WHERE run=$1 AND state='queued'
    ORDER BY id LIMIT $2 FOR UPDATE SKIP LOCKED`, [pool.run, max]);
  if (!candidates.length) return [];
  const items = [];
  // Leave room for UUIDs and framing.
  size += 256;
  for (const row of candidates) {
    size += bytes(row.work) + 256;
    if (size > answerBytes) break;
    items.push(row);
    move(pool, 'queued', 'active', row.point_count);
  }
  check(items.length, 'Task exceeds the source protocol response limit.', 409);
  const {rows} = await db.query(`
    WITH claimed AS (
      UPDATE cr.task_items SET state='active',tries=tries+1 WHERE id=ANY($1::bigint[]) RETURNING id
    )
    INSERT INTO cr.task_attempts (item_id, token_id, lease_until)
    SELECT id,$2,clock_timestamp()+make_interval(secs=>$3) FROM claimed RETURNING item_id,id`,
    [items.map(i => i.id), token.id, leaseSeconds]);
  const ids = new Map(rows.map(r => [r.item_id,r.id]));
  const runs = items.map(i => ({id: ids.get(i.id), job: jobKey(pool), ...i.work, results: ['result.json']}));
  await save(db, pool);
  return runs;
}

// One immutable job per published report.
const jobKey = pool => 'report-' + pool.report_id;
const jobOf = async (db, {run}) =>
  (await db.query("SELECT manifest->'job' AS job FROM cr.task_pools WHERE run=$1", [run])).rows[0].job;

async function claim(db, token, {max, leaseSeconds}) {
  check(integer(max, 1, 100) && validLease(leaseSeconds));
  // Lock pools in a stable order, before their attempts, also across concurrent
  // sources. Limit the selected rows to live pools of this project.
  const {rows: pools} = await db.query(`
    SELECT p.run, p.state, p.report_id, p.created_at, p.counts, p.points,
           (p.manifest->>'total')::int AS total
    FROM cr.task_pools p WHERE project_key=$1 AND state IN ('running','paused')
    ORDER BY created_at,run FOR UPDATE`, [token.project_key]);
  for (const pool of pools) if (pool.counts.active) await reclaim(db, pool);
  for (const pool of pools) {
    if (pool.state !== 'running' || !pool.counts.queued) continue;
    const job = await jobOf(db, pool);
    const runs = await give(db, token, pool, max, leaseSeconds, bytes(job));
    if (runs.length) return {jobs: {[jobKey(pool)]: job}, runs};
  }
  return {runs: []};
}

async function renew(db, token, {runs, leaseSeconds}) {
  check(validLease(leaseSeconds) && Array.isArray(runs) &&
    runs.every(r => typeof r?.id === 'string' && ['waiting','running'].includes(r.state)));
  const {rows} = await db.query(`
    UPDATE cr.task_attempts a SET state=r.state, lease_until=clock_timestamp()+make_interval(secs=>$3)
    FROM jsonb_to_recordset($1::jsonb) AS r(id uuid,state text)
    WHERE a.id=r.id AND a.token_id=$2 AND a.state IN ${live} RETURNING a.id`,
    [JSON.stringify(runs.filter(r => uuid(r.id))), token.id, leaseSeconds]);
  const renewed = new Set(rows.map(r => r.id));
  return {gone: runs.map(r => r.id).filter(id => !renewed.has(id))};
}

function metadata(data) {
  const time = t => integer(t, 0, Number.MAX_SAFE_INTEGER) ? t : null;
  const label = (s, n) => typeof s === 'string' && s && !s.includes('\0') ? Array.from(s).slice(0, n).join('') : null;
  const {machine, peakMemoryMb, startedAt, finishedAt, url, exitCode} = data;
  return [label(machine, 200), Number.isFinite(peakMemoryMb) && peakMemoryMb >= 0 ? peakMemoryMb : null,
    time(startedAt), time(finishedAt), typeof url === 'string' && /^https?:\/\//i.test(url) && URL.canParse(url)
      ? label(url, 2048) : null, integer(exitCode, -2147483648, 2147483647) ? exitCode : null, label(data.error, 1000)];
}

async function report(db, token, data, allowed = outcomes) {
  const {id, outcome} = data;
  check(uuid(id), 'Unknown attempt.', 410);
  const {rows: [owner]} = await db.query(`
    SELECT i.run FROM cr.task_attempts a JOIN cr.task_items i ON i.id=a.item_id
    WHERE a.id=$1 AND a.token_id=$2`, [id, token.id]);
  check(owner, 'Unknown attempt.', 410);
  const pool = await loadPool(db, token.project_key, owner.run);
  const {rows: [item]} = await db.query(`
    SELECT a.state,a.outcome,i.id,i.points,i.tries,i.max_attempts
    FROM cr.task_attempts a JOIN cr.task_items i ON i.id=a.item_id WHERE a.id=$1 FOR UPDATE OF a`, [id]);
  if (item.outcome) {
    check(item.outcome === outcome, 'An outcome was already recorded.', 409);
    return {ok: true};
  }
  check(item.state !== 'lost', 'Attempt has been reassigned.', 409);
  check(item.state !== 'cancelled', 'Attempt was cancelled.', 410);
  check(allowed.includes(outcome), 'Invalid outcome.');
  const points = outcome === 'succeeded' && completedPoints(data, item.points);
  const state = points ? 'succeeded' : outcome === 'cancelled' ? 'cancelled'
    : item.tries < item.max_attempts ? 'queued' : 'failed';
  const badFile = outcome === 'succeeded' && !points;
  if (points) await db.query('SELECT cr.put_points($1,$2::json)', [pool.run, JSON.stringify(points)]);
  const details = metadata(data);
  if (badFile) details[6] = 'Missing or invalid result.json. Check the expected output series and point order.';
  await db.query(`
    UPDATE cr.task_attempts SET outcome=$2,state=$3,reported_at=clock_timestamp(),machine=$4,peak_memory_mb=$5,
      started_at=$6,finished_at=$7,url=$8,exit_code=$9,error=$10 WHERE id=$1`,
    [id, outcome, badFile ? 'failed' : outcome, ...details]);
  await db.query('UPDATE cr.task_items SET state=$1 WHERE id=$2', [state, item.id]);
  move(pool, 'active', state, item.points.length);
  await save(db, pool);
  return {ok: true};
}

// ---- The same with an address for each job and run

// What the job's path names. Its lock comes before those of its attempts.
async function jobPool(db, token, key) {
  const id = /^report-([1-9]\d{0,17})$/.exec(key)?.[1];
  const {rows: [pool]} = id ? await db.query(
    'SELECT run FROM cr.task_pools WHERE project_key=$1 AND report_id=$2', [token.project_key, id]) : {rows: []};
  check(pool, 'Unknown job.', 404);
  return loadPool(db, token.project_key, pool.run);
}

// Changes nothing. Attempts that the next claim would mark as lost count as
// waiting: without a claim nobody would get that work again. A cancelled job
// is named while this token's lease of it lasts, as long as it may have runs.
async function jobs(db, token) {
  const {rows: pools} = await db.query(`
    SELECT p.run, p.state, p.report_id, p.counts, p.manifest->'job' AS job
    FROM cr.task_pools p WHERE p.project_key=$1 AND (p.state IN ('running','paused')
      OR p.state='cancelled' AND p.report_id IS NOT NULL AND EXISTS (
        SELECT FROM cr.pool_leases l WHERE l.run=p.run AND l.token_id=$2 AND l.lease_until >= now()))
    ORDER BY p.created_at,p.run`, [token.project_key, token.id]);
  const active = pools.filter(p => p.state === 'running' && p.counts.active).map(p => p.run);
  const {rows} = active.length ? await db.query(`
    SELECT i.run, count(*)::int AS n FROM cr.task_attempts a JOIN cr.task_items i ON i.id=a.item_id
    WHERE i.run=ANY($1) AND i.state='active' AND ${expired} GROUP BY i.run`, [active]) : {rows: []};
  const lost = new Map(rows.map(r => [r.run, r.n]));
  const all = pools.map(pool => {
    const open = pool.state !== 'cancelled';
    const waiting = pool.state === 'running' ? pool.counts.queued + (lost.get(pool.run) ?? 0) : 0;
    return {id: jobKey(pool), state: open ? 'open' : 'cancelled', waiting, ...open && pool.job};
  });
  // Those with work to give come first, should the answer get too large for
  // all. The others follow once there is room.
  let size = 0;
  return {jobs: all.sort((a, b) => !a.waiting - !b.waiting).filter(job => (size += bytes(job) + 1) <= answerBytes)};
}

async function claimOf(db, token, {max, leaseSeconds}, key) {
  check(integer(max, 1, 100) && validLease(leaseSeconds));
  const pool = await jobPool(db, token, key);
  if (pool.counts.active) await reclaim(db, pool);
  return {runs: pool.state === 'running' ? await give(db, token, pool, max, leaseSeconds) : []};
}

// What the token has of a pool: renewals count it, the list names it.
const held = `cr.task_items i JOIN cr.task_attempts a ON a.item_id=i.id
  WHERE i.run=$1 AND i.state='active' AND a.token_id=$2 AND a.state IN ${live}`;

async function renewOf(db, token, {leaseSeconds, waiting, running}, key) {
  check(validLease(leaseSeconds) && [waiting, running].every(n => integer(n, 0, 2147483647)));
  const {run} = await jobPool(db, token, key);
  await db.query(`
    INSERT INTO cr.pool_leases (run,token_id,lease_until,waiting,running)
    VALUES ($1,$2,clock_timestamp()+make_interval(secs=>$3),$4,$5)
    ON CONFLICT (run,token_id) DO UPDATE SET
      lease_until=excluded.lease_until, waiting=excluded.waiting, running=excluded.running`,
    [run, token.id, leaseSeconds, waiting, running]);
  const {rows: [{taken}]} = await db.query('SELECT count(*)::int AS taken FROM ' + held, [run, token.id]);
  return {taken};
}

// In the order of the items, each of which has one live attempt at most. So a
// page goes on at the right place even if its first attempt is over by then.
async function runsOf(db, token, query, key) {
  const {run} = await jobPool(db, token, key);
  const after = query.get('after');
  let from = 0;
  if (after !== null) {
    const {rows: [last]} = uuid(after) ? await db.query(`
      SELECT a.item_id FROM cr.task_attempts a JOIN cr.task_items i ON i.id=a.item_id
      WHERE a.id=$1 AND i.run=$2`, [after, run]) : {rows: []};
    // An empty page would say that there are no more.
    check(last, 'Unknown run in "after".');
    from = last.item_id;
  }
  const {rows} = await db.query(`SELECT a.id FROM ${held} AND i.id > $3 ORDER BY i.id LIMIT $4`,
    [run, token.id, from, listed + 1]);
  const runs = rows.slice(0, listed);
  return {runs, next: rows.length > listed ? runs.at(-1).id : null};
}

const reportOf = (db, token, data, id) => report(db, token, {...data, id}, [...outcomes, 'lost']);

const calls = {
  'jobs': ['GET', jobs],
  'jobs/*/runs': ['GET', runsOf],
  'jobs/*/claim': ['POST', claimOf],
  'jobs/*/renew': ['POST', renewOf],
  'runs/*/report': ['POST', reportOf],
};

// The call that a path stands for, and the job or run it names.
function addressed(path) {
  const parts = path.split('/');
  const pattern = parts.map((part, i) => i === 1 ? '*' : part).join('/');
  if (!Object.hasOwn(calls, pattern)) return null;
  let name;
  try { name = parts[1] && decodeURIComponent(parts[1]); } catch { check(false, 'Unknown endpoint.', 404); }
  const [method, call] = calls[pattern];
  return {method, call, name};
}

export function taskFailure(error) {
  if (error instanceof TaskError) return reply({error: error.message}, error.status);
  if (/^(22|23)/.test(error?.code)) return reply({error: 'Invalid task or report data.'}, 400);
  console.error('Task API transaction failed.');
  return reply({error: 'Task service temporarily unavailable.'}, 503);
}

export async function handleTasks(request, {pool, storage}) {
  const url = new URL(request.url);
  const action = url.pathname.replace(/^\/api\/tasks\//, '');
  const authorization = request.headers.get('authorization') ?? '';
  if (!/^Bearer cr_[a-f0-9]{64}$/i.test(authorization)) return reply({error: 'Invalid token.'}, 401);
  let db;
  try {
    db = await pool.connect();
    await db.query('BEGIN');
    const {rows: [token]} = await db.query(
      'SELECT id, project_key FROM cr.task_tokens WHERE digest=$1 AND revoked_at IS NULL FOR SHARE',
      [digest(authorization.slice(7))]);
    check(token, 'Invalid token.', 401);
    if (action.startsWith('artifacts/')) {
      check(request.method === 'GET', 'Method not allowed.', 405);
      const response = await download(db, token.project_key, action.slice('artifacts/'.length), storage);
      await db.query('COMMIT');
      return response;
    }
    const source = addressed(action);
    check(source || runActions.includes(action) || sourceActions.includes(action) || uploadActions.includes(action),
      'Unknown endpoint.', 404);
    check(request.method === (source?.method ?? 'POST'), 'Method not allowed.', 405);
    if (request.method === 'GET') {
      const result = await source.call(db, token, url.searchParams, source.name);
      await db.query('COMMIT');
      return reply(result);
    }
    check(request.headers.get('content-type')?.split(';')[0] === 'application/json', 'Expected JSON.', 415);
    const raw = await request.text();
    check(Buffer.byteLength(raw) <= 6_000_000, 'Request too large.', 413);
    let data;
    try { data = JSON.parse(raw); } catch {}
    check(object(data), 'Expected a JSON object.');
    let result;
    if (source) result = await source.call(db, token, data, source.name);
    else if (runActions.includes(action)) result = await manageRun(db, token.project_key, action, data);
    else if (uploadActions.includes(action)) result = await upload(db, token.project_key, action, data, storage);
    else result = await ({claim, renew, report})[action](db, token, data);
    await db.query('COMMIT');
    return reply(result);
  } catch (error) {
    if (db) await db.query('ROLLBACK').catch(() => {});
    return taskFailure(error);
  } finally {
    db?.release();
  }
}
