import {check, fields, hash, integer, text, uuid} from './task-contract.js';

const ready = {ready: true};
const maxBytes = 5 * 1024 ** 3;
const unavailable = 'Artifact storage is not configured.';

// Serialize quota decisions on the project. Count pending grants as well as
// completed files, including concurrent uploads of different digests.
async function prepare(db, project, {sha256, bytes, name}, storage) {
  check(integer(bytes, 0, maxBytes) && text(name, 255), 'Expected a name and a size up to 5 GiB.');
  const {rows: [limits]} = await db.query(
    'SELECT artifact_quota_bytes FROM cr.projects WHERE key=$1 FOR NO KEY UPDATE', [project]);
  const {rows: [current]} = await db.query(`
    SELECT * FROM cr.artifacts WHERE project_key=$1 AND sha256=$2 AND state <> 'deleting' FOR UPDATE`,
    [project, sha256]);
  if (current) {
    check(Number(current.bytes) === bytes, 'Inconsistent size for that hash.', 409);
    if (current.state === 'ready') return ready;
  } else {
    const {rows: [usage]} = await db.query(`
      SELECT coalesce(sum(bytes),0) AS allocated FROM cr.artifacts
      WHERE project_key=$1`, [project]);
    check(Number(usage.allocated) + bytes <= Number(limits.artifact_quota_bytes), 'Project storage quota exceeded.', 409);
  }
  const {rows: [row]} = await db.query(`
    INSERT INTO cr.artifacts(project_key,sha256,name,bytes,upload_until,expires_at)
    VALUES ($1,$2,$3,$4,clock_timestamp()+interval '1 hour',clock_timestamp()+interval '1 hour')
    ON CONFLICT (project_key,sha256) WHERE state <> 'deleting' DO UPDATE
      SET upload_until=excluded.upload_until, expires_at=excluded.expires_at
    RETURNING *`, [project, sha256, name, bytes]);
  return {ready: false, ...await storage.put(row)};
}

export async function upload(db, project, action, data, storage) {
  const start = action === 'prepare-artifact';
  fields(data, start ? ['sha256','bytes','name'] : ['sha256']);
  check(hash(data.sha256), 'Expected a lowercase SHA-256.');
  check(storage, unavailable, 503);
  if (start) return prepare(db, project, data, storage);
  const {rows: [row]} = await db.query(`
    SELECT * FROM cr.artifacts WHERE project_key=$1 AND sha256=$2 AND state <> 'deleting' FOR UPDATE`,
    [project, data.sha256]);
  check(row, 'Prepare this file before completing the upload.', 404);
  if (row.state === 'ready') return ready;
  const actual = await storage.head(row);
  check(actual && Number(row.bytes) === actual.bytes && row.sha256 === actual.sha256,
    'Upload missing or storage did not confirm the expected size and checksum.', 409);
  await db.query(`UPDATE cr.artifacts SET state='ready', expires_at=clock_timestamp()+interval '30 days' WHERE id=$1`,
    [row.id]);
  return ready;
}

export async function download(db, project, sha256, storage) {
  check(hash(sha256), 'Unknown artifact.', 404);
  const {rows: [row]} = await db.query(`
    SELECT id FROM cr.artifacts WHERE project_key=$1 AND sha256=$2 AND state='ready' FOR SHARE`,
    [project, sha256]);
  check(row, 'Unknown artifact.', 404);
  check(storage, unavailable, 503);
  return new Response(null, {status: 307, headers: {
    Location: await storage.get(row), 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer',
  }});
}

// Keep one reference per distinct object per live pool. Lock the pool before
// its objects, and always lock shared objects in the same order.
export async function pin(db, project, run, files = {}) {
  const hashes = [...new Set(Object.values(files))];
  if (!hashes.length) return;
  check(hashes.every(hash), 'A legacy pool with URL inputs requires a new submission.', 409);
  await db.query('SELECT FROM cr.projects WHERE key=$1 FOR NO KEY UPDATE', [project]);
  const {rows} = await db.query(`
    SELECT id FROM cr.artifacts WHERE project_key=$1 AND sha256=ANY($2) AND state='ready' ORDER BY id FOR UPDATE`,
    [project, hashes]);
  check(rows.length === hashes.length, 'Upload all referenced artifacts before creating or retrying a run.', 409);
  const ids = rows.map(row => row.id);
  await db.query('UPDATE cr.artifacts SET expires_at=NULL WHERE id=ANY($1)', [ids]);
  await db.query('INSERT INTO cr.artifact_refs SELECT $1, unnest($2::uuid[])', [run, ids]);
}

export async function unpin(db, run) {
  // Reclaim can release several pools in one transaction. Serialize all
  // reference changes per project before touching any shared object.
  await db.query(`SELECT FROM cr.projects WHERE key=(SELECT project_key FROM cr.task_pools WHERE run=$1)
    FOR NO KEY UPDATE`, [run]);
  const {rows} = await db.query(`
    SELECT a.id FROM cr.artifacts a JOIN cr.artifact_refs r ON r.artifact_id=a.id
    WHERE r.run=$1 ORDER BY a.id FOR UPDATE OF a`, [run]);
  if (!rows.length) return;
  await db.query('DELETE FROM cr.artifact_refs WHERE run=$1', [run]);
  await db.query(`
    UPDATE cr.artifacts a SET expires_at=clock_timestamp()+interval '30 days'
    WHERE id=ANY($1) AND NOT EXISTS (SELECT FROM cr.artifact_refs WHERE artifact_id=a.id)`, [rows.map(row => row.id)]);
}

export const artifactActions = ['artifacts','artifact-quota','delete-artifact'];

export async function manageArtifacts(db, user, action, {key, quotaBytes, id, offset = 0}) {
  if (action === 'artifact-quota') {
    check(user.admin, 'Only a global administrator may set storage quotas.', 403);
    check(integer(quotaBytes, 0, Number.MAX_SAFE_INTEGER), 'Enter a whole number of bytes.');
    await db.query('UPDATE cr.projects SET artifact_quota_bytes=$2 WHERE key=$1', [key, quotaBytes]);
    return {ok: true};
  }
  if (action === 'delete-artifact') {
    check(uuid(id));
    const removed = await db.query(`
      UPDATE cr.artifacts SET state='deleting', expires_at=greatest(upload_until,clock_timestamp())
      WHERE project_key=$1 AND id=$2 AND state='ready' AND expires_at IS NOT NULL`, [key, id]);
    check(removed.rowCount, 'File missing or still in use.', 409);
    return {ok: true};
  }
  check(integer(offset, 0, 2147483647));
  const {rows: [summary]} = await db.query(`
    SELECT p.artifact_quota_bytes AS quota, count(a.id) FILTER (WHERE a.state <> 'deleting')::int AS total,
      coalesce(sum(a.bytes) FILTER (WHERE a.state='ready'),0) AS used,
      coalesce(sum(a.bytes) FILTER (WHERE a.state='uploading'),0) AS reserved,
      coalesce(sum(a.bytes) FILTER (WHERE a.state='deleting'),0) AS pending
    FROM cr.projects p LEFT JOIN cr.artifacts a ON p.key=a.project_key
    WHERE p.key=$1 GROUP BY p.key`, [key]);
  const {rows} = await db.query(`
    SELECT id, name, sha256, bytes, state='ready' AS ready, expires_at AS "expiresAt",
      (SELECT count(*)::int FROM cr.artifact_refs r WHERE r.artifact_id=a.id) AS refs
    FROM cr.artifacts a WHERE project_key=$1 AND state <> 'deleting' ORDER BY name,id OFFSET $2 LIMIT 25`,
    [key, offset]);
  return {quotaBytes: Number(summary.quota), total: summary.total, usedBytes: Number(summary.used),
    reservedBytes: Number(summary.reserved), pendingBytes: Number(summary.pending),
    files: rows.map(row => ({...row, bytes: Number(row.bytes)}))};
}

// Commit removal from the live namespace before sending any DELETE. On a
// storage outage or lost acknowledgement the tombstone remains retryable.
export async function cleanupArtifacts(pool, storage) {
  check(storage, unavailable, 503);
  const {rows} = await pool.query(`
    UPDATE cr.artifacts SET state='deleting', expires_at=clock_timestamp()+interval '10 minutes'
    WHERE id IN (
      SELECT id FROM cr.artifacts WHERE expires_at<=clock_timestamp() AND upload_until<=clock_timestamp()
      ORDER BY expires_at LIMIT 50 FOR UPDATE SKIP LOCKED
    ) RETURNING id`);
  const results = await Promise.allSettled(rows.map(row => storage.remove(row)));
  const done = rows.filter((_, i) => results[i].status === 'fulfilled').map(row => row.id);
  if (done.length) await pool.query("DELETE FROM cr.artifacts WHERE id=ANY($1) AND state='deleting'", [done]);
  check(done.length === rows.length, 'Artifact storage cleanup incomplete.', 503);
  return done.length;
}
