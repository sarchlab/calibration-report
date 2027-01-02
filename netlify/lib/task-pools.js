import {randomBytes} from 'node:crypto';
import {artifactActions, manageArtifacts, pin, unpin} from './artifacts.js';
import {check, digest, fields, integer, runKey, text, uuid, validateManifest, validateTask} from './task-contract.js';

const empty = () => ({queued: 0, active: 0, succeeded: 0, failed: 0, cancelled: 0});
const columns = "run, manifest->'report'->>'title' AS title, (manifest->>'total')::int AS total, state, report_id, created_at, counts, points";
export const live = "('claimed','running','waiting')";
const sum = counts => Object.values(counts).reduce((a,b) => a + b, 0);
const summary = ({run, title, total, state, created_at, counts, report_id}) =>
  ({run, title, total, state, created_at, published: !!report_id, submitted: sum(counts), ...counts});

export async function loadPool(db, project, run, lock = true) {
  check(runKey(run), 'Invalid run key.');
  const {rows: [pool]} = await db.query('SELECT ' + columns +
    ' FROM cr.task_pools WHERE project_key=$1 AND run=$2' + (lock ? ' FOR UPDATE' : ''), [project, run]);
  check(pool, 'Unknown task pool.', 404);
  return pool;
}

// Hold the pool row across each transition. No per-attempt aggregation over
// the full task list, including for multi-launch configurations.
export function move(pool, from, to, points, count = 1) {
  if (from) {
    pool.counts[from] -= count;
    pool.points[from] -= points;
  }
  pool.counts[to] += count;
  pool.points[to] += points;
}

function progress(pool) {
  const {active, failed, cancelled, queued, succeeded} = pool.counts;
  return {total: pool.total, points: sum(pool.points), completed: succeeded,
    running: active, unsuccessful: failed + cancelled, queued};
}

export async function save(db, pool) {
  const {counts, points, run, report_id} = pool;
  if (report_id && pool.state !== 'cancelled' && !counts.queued && !counts.active)
    pool.state = counts.failed || counts.cancelled ? 'failed' : 'completed';
  await db.query('UPDATE cr.task_pools SET counts=$2, points=$3, state=$4, report_id=$5 WHERE run=$1',
    [run, counts, points, pool.state, report_id]);
  if (['completed','failed','cancelled'].includes(pool.state)) await unpin(db, run);
  if (report_id) {
    const state = ['paused','running'].includes(pool.state) ? 'running'
      : pool.state === 'completed' ? 'completed' : 'failed';
    await db.query('UPDATE cr.runs SET progress=$2,state=$3,revision=revision+1,updated_at=clock_timestamp() WHERE id=$1',
      [report_id, progress(pool), state]);
  }
}

async function create(db, project, data) {
  validateManifest(data);
  check(runKey(data.run), 'Invalid run key.');
  const row = await db.query(
    "INSERT INTO cr.task_pools (project_key,run,state,manifest,counts,points) VALUES ($1,$2,'draft',$3,$4,$4) " +
    "ON CONFLICT DO NOTHING RETURNING run", [project, data.run, data, empty()]);
  if (!row.rowCount) {
    const same = await db.query('SELECT FROM cr.task_pools WHERE project_key=$1 AND run=$2 AND manifest::jsonb=$3::jsonb',
      [project, data.run, data]);
    check(same.rowCount, 'Run key already in use.', 409);
    return;
  }
  check(!(await db.query('SELECT FROM cr.runs WHERE key=$1', [data.run])).rowCount, 'Run key already in use.', 409);
  await pin(db, project, data.run, data.job.files);
  await db.query('SELECT cr.check_report($1::json)', [data.report]);
  await db.query('SELECT cr.check_benchmark(key,value) FROM json_each($1::json)', [data.benchmarks]);
}

async function submit(db, pool, manifest, tasks) {
  check(Array.isArray(tasks) && integer(tasks.length, 1, 1000), 'Send 1–1000 tasks.');
  const items = tasks.map(t => validateTask(t, manifest));
  check(new Set(items.map(t => t.task)).size === items.length, 'Duplicate task in batch.');
  const args = [pool.run, JSON.stringify(items)];
  if (pool.state === 'draft') {
    const added = await db.query(
      "INSERT INTO cr.task_items (run,task,configuration,lab_only,max_attempts,work,points) " +
      "SELECT $1,t->>'task',t->>'configuration',(t->>'labOnly')::boolean,(t->>'maxAttempts')::int,t->'work',t->'points' " +
      "FROM jsonb_array_elements($2) t ON CONFLICT DO NOTHING RETURNING point_count", args);
    for (const row of added.rows) move(pool, null, 'queued', row.point_count);
    check(sum(pool.counts) <= pool.total, 'More tasks than declared.', 409);
    if (added.rowCount) await save(db, pool);
  }
  const match = await db.query(
    "SELECT FROM jsonb_array_elements($2) t JOIN cr.task_items i ON i.run=$1 AND i.task=t->>'task' " +
    "WHERE i.work=t->'work' AND i.points=t->'points' AND i.lab_only=(t->>'labOnly')::boolean " +
    "AND i.max_attempts=(t->>'maxAttempts')::int", args);
  check(match.rowCount === tasks.length, 'Task conflict or pool already closed for submissions.', 409);
}

async function publish(db, project, pool, manifest) {
  if (pool.report_id) return;
  check(pool.state === 'draft' && pool.counts.queued === pool.total, 'Pool is incomplete or cancelled.', 409);
  const {report, benchmarks, logicalRun, device} = manifest;
  const totals = progress(pool);
  // Claim a new public identity before calling the legacy resumable writer.
  // A pre-existing or concurrently opened public run must never be adopted.
  const inserted = await db.query(
    'INSERT INTO cr.runs (key,title,description,project_key,progress,logical_run,device_key) ' +
    'VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING RETURNING id',
    [pool.run, report.title, report.description, project, totals, logicalRun, device]);
  check(inserted.rowCount, 'Public run key already in use.', 409);
  pool.report_id = inserted.rows[0].id;
  const args = [pool.run, report, benchmarks, totals, project];
  if (logicalRun) args.push(logicalRun, device);
  await db.query('SELECT cr.open_run(' + args.map((_, i) => '$' + (i + 1)).join(',') + ')', args);
  pool.state = 'running';
  await save(db, pool);
}

async function control(db, pool, action, task) {
  const {state, run} = pool;
  if (action !== 'retry') check(task === undefined);
  if (action === 'pause' || action === 'resume') {
    check(state === (action === 'pause' ? 'running' : 'paused'), 'Invalid state transition.', 409);
    pool.state = action === 'pause' ? 'paused' : 'running';
  } else if (action === 'cancel') {
    if (state === 'cancelled') return;
    check(['running','paused','draft'].includes(state), 'Pool already finished.', 409);
    await db.query("UPDATE cr.task_attempts SET state='cancelled' WHERE state IN " + live +
      " AND item_id IN (SELECT id FROM cr.task_items WHERE run=$1 AND state='active')", [run]);
    await db.query("UPDATE cr.task_items SET state='cancelled' WHERE run=$1 AND state IN ('queued','active')", [run]);
    for (const from of ['queued','active']) move(pool, from, 'cancelled', pool.points[from], pool.counts[from]);
    pool.state = 'cancelled';
  } else {
    check(action === 'retry' && (task === undefined || text(task, 200)));
    check(['running','paused','failed'].includes(state), 'Pool does not allow retry.', 409);
    const retried = await db.query(
      "UPDATE cr.task_items SET state='queued',tries=0 WHERE run=$1 AND state='failed' " +
      "AND ($2::text IS NULL OR task=$2) RETURNING point_count", [run, task]);
    check(retried.rowCount, 'No failed tasks to retry.', 409);
    for (const row of retried.rows) move(pool, 'failed', 'queued', row.point_count);
    if (state === 'failed') {
      const {rows: [source]} = await db.query("SELECT project_key, manifest->'job'->'files' AS files FROM cr.task_pools WHERE run=$1", [run]);
      await pin(db, source.project_key, run, source.files ?? {});
      pool.state = 'running';
    }
  }
  await save(db, pool);
}

export async function manageRun(db, project, action, data) {
  if (action === 'create') await create(db, project, data);
  else fields(data, action === 'submit' ? ['run','tasks'] : ['run']);
  const pool = await loadPool(db, project, data.run, !['status','create'].includes(action));
  if (action === 'submit' || action === 'publish') {
    const {rows: [{manifest}]} = await db.query('SELECT manifest FROM cr.task_pools WHERE run=$1', [pool.run]);
    if (action === 'submit') await submit(db, pool, manifest, data.tasks);
    else await publish(db, project, pool, manifest);
  } else if (['cancel','pause','resume'].includes(action)) {
    // Replaying an acknowledged transition must not bump the report revision.
    if (action === 'pause' && pool.state === 'paused' || action === 'resume' && pool.state === 'running')
      return summary(pool);
    await control(db, pool, action);
  }
  return summary(pool);
}

async function detail(db, project, {run, offset = 0, limit = 25, state}) {
  check(integer(offset, 0, 2147483647) && integer(limit, 1, 100));
  check(state === undefined || Object.hasOwn(empty(), state));
  const pool = await loadPool(db, project, run, false);
  const {rows: tasks} = await db.query(`
    SELECT i.task, i.state, i.lab_only AS "labOnly", i.max_attempts AS "maxAttempts", i.tries,
      coalesce((SELECT json_agg(json_build_object(
        'id',a.id,'state',a.state,'claimed_at',a.claimed_at,'lease_until',
        CASE WHEN a.state IN ${live} THEN greatest(a.lease_until, (SELECT l.lease_until
          FROM cr.pool_leases l WHERE l.run=i.run AND l.token_id=a.token_id)) ELSE a.lease_until END,
        'startedAt',a.started_at,'finishedAt',a.finished_at,'peakMemoryMb',a.peak_memory_mb,
        'machine',a.machine,'exitCode',a.exit_code,'error',a.error,'url',a.url
      ) ORDER BY a.claimed_at) FROM cr.task_attempts a WHERE a.item_id=i.id), '[]') AS attempts
    FROM cr.task_items i WHERE run=$1 AND ($2::text IS NULL OR state=$2)
    ORDER BY id OFFSET $3 LIMIT $4`, [run, state, offset, limit]);
  const {rows: workers} = await db.query(`
    SELECT machine, count(*) FILTER (WHERE a.state='succeeded')::int AS completed,
      count(*) FILTER (WHERE a.state IN ('failed','refused'))::int AS failed,
      count(*) FILTER (WHERE a.state='succeeded' AND reported_at >= now()-interval '1 hour')::int AS "lastHour",
      max(peak_memory_mb) AS "peakMemoryMb"
    FROM cr.task_attempts a JOIN cr.task_items i ON i.id=a.item_id
    WHERE i.run=$1 AND a.machine IS NOT NULL GROUP BY machine ORDER BY machine`, [run]);
  // Counts from the last renewals say nothing once all work is settled.
  const {rows: [executors = null]} = pool.counts.active ? await db.query(`
    SELECT sum(waiting)::float8 AS waiting, sum(running)::float8 AS running
    FROM cr.pool_leases WHERE run=$1 AND lease_until >= now() HAVING count(*) > 0`, [run]) : {rows: []};
  return {run: summary(pool), executors, matched: state ? pool.counts[state] : sum(pool.counts), tasks, workers};
}

export const adminActions = [...artifactActions,'pools','pool-detail','pool-control','issue-token','revoke-token'];

export async function managePools(db, user, action, body) {
  const {key, name, id} = body;
  check(text(key, 80) && key !== 'unassigned');
  const permission = user.admin
    ? await db.query('SELECT FROM cr.projects WHERE key=$1', [key])
    : await db.query('SELECT FROM cr.project_maintainers WHERE project_key=$1 AND github_id=$2 FOR SHARE', [key, user.id]);
  check(permission.rowCount, 'You do not manage this project.', 403);
  if (artifactActions.includes(action)) return manageArtifacts(db, user, action, body);
  if (action === 'issue-token') {
    fields(body, ['key','name']);
    check(typeof name === 'string' && text(name.trim(), 80));
    const token = 'cr_' + randomBytes(32).toString('hex');
    const {rows: [row]} = await db.query(
      'INSERT INTO cr.task_tokens (project_key,name,digest,issued_by) VALUES ($1,$2,$3,$4) RETURNING id',
      [key, name.trim(), digest(token), user.id]);
    return {id: row.id, token};
  }
  if (action === 'revoke-token') {
    check(uuid(id));
    const removed = await db.query(
      'UPDATE cr.task_tokens SET revoked_at=coalesce(revoked_at,clock_timestamp()) WHERE project_key=$1 AND id=$2', [key, id]);
    check(removed.rowCount, 'Unknown token.', 404);
    return {ok: true};
  }
  if (action === 'pool-control') {
    await control(db, await loadPool(db, key, body.run), body.action, body.task);
    return {ok: true};
  }
  if (action === 'pool-detail') return detail(db, key, body);
  const {rows: tokens} = await db.query(`
    SELECT t.id, t.name, t.issued_by, u.login AS "issuedBy", t.created_at, t.revoked_at
    FROM cr.task_tokens t JOIN cr.github_users u ON u.github_id=t.issued_by
    WHERE t.project_key=$1 ORDER BY t.created_at DESC`, [key]);
  const {rows: pools} = await db.query('SELECT ' + columns +
    ' FROM cr.task_pools WHERE project_key=$1 ORDER BY created_at DESC', [key]);
  return {tokens, runs: pools.map(summary)};
}
