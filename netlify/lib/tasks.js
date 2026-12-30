import {reply} from './device.js';
import {check, completedPoints, digest, integer, object, TaskError, uuid} from './task-contract.js';
import {download, upload} from './artifacts.js';
import {manageRun, live, loadPool, move, save} from './task-pools.js';

const runActions = ['create','submit','publish','status','cancel','pause','resume'];
const uploadActions = ['prepare-artifact','complete-artifact'];
const sourceActions = ['claim','renew','report'];
const validLease = v => integer(v, 1, 2700);

async function reclaim(db, pool) {
  // Expiry alone is not a fence. A worker may renew or report late until a
  // claim transaction actually retires its attempt.
  const {rows} = await db.query(`
    WITH lost AS (
      UPDATE cr.task_attempts a SET state='lost'
      FROM cr.task_items i WHERE a.item_id=i.id AND i.run=$1 AND i.state='active'
        AND a.state IN ${live} AND a.lease_until < now()
      RETURNING a.item_id
    )
    UPDATE cr.task_items SET state=CASE WHEN tries < max_attempts THEN 'queued' ELSE 'failed' END
    WHERE id IN (SELECT item_id FROM lost) RETURNING state,point_count`, [pool.run]);
  for (const row of rows) move(pool, 'active', row.state, row.point_count);
  if (rows.length) await save(db, pool);
}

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
    const {rows: candidates} = await db.query(`
      SELECT id, work, point_count FROM cr.task_items
      WHERE run=$1 AND state='queued'
      ORDER BY id LIMIT $2 FOR UPDATE SKIP LOCKED`, [pool.run, max]);
    if (!candidates.length) continue;
    const {rows: [{job}]} = await db.query("SELECT manifest->'job' AS job FROM cr.task_pools WHERE run=$1", [pool.run]);
    // One immutable job per published report. Leave room for UUIDs and framing.
    const jobKey = 'report-' + pool.report_id;
    let size = Buffer.byteLength(JSON.stringify(job)) + 256;
    const items = [];
    for (const row of candidates) {
      size += Buffer.byteLength(JSON.stringify(row.work)) + 256;
      if (size > 3_990_000) break;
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
    const runs = items.map(i => ({id: ids.get(i.id), job: jobKey, ...i.work, results: ['result.json']}));
    await save(db, pool);
    return {jobs: {[jobKey]: job}, runs};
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

async function report(db, token, data) {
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
  check(['succeeded','failed','refused','cancelled'].includes(outcome), 'Invalid outcome.');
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

export function taskFailure(error) {
  if (error instanceof TaskError) return reply({error: error.message}, error.status);
  if (/^(22|23)/.test(error?.code)) return reply({error: 'Invalid task or report data.'}, 400);
  console.error('Task API transaction failed.');
  return reply({error: 'Task service temporarily unavailable.'}, 503);
}

export async function handleTasks(request, {pool, storage}) {
  const action = new URL(request.url).pathname.replace(/^\/api\/tasks\//, '');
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
    check(runActions.includes(action) || sourceActions.includes(action) || uploadActions.includes(action),
      'Unknown endpoint.', 404);
    check(request.method === 'POST', 'Method not allowed.', 405);
    check(request.headers.get('content-type')?.split(';')[0] === 'application/json', 'Expected JSON.', 415);
    const raw = await request.text();
    check(Buffer.byteLength(raw) <= 6_000_000, 'Request too large.', 413);
    let data;
    try { data = JSON.parse(raw); } catch {}
    check(object(data), 'Expected a JSON object.');
    let result;
    if (runActions.includes(action)) result = await manageRun(db, token.project_key, action, data);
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
