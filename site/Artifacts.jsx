import {Button, Group, Paper, Progress, TextInput} from '@mantine/core';

const GiB = 1024 ** 3;
function bytes(n) {
  const unit = Math.max(0, Math.min(4, Math.floor(Math.log2(n || 1) / 10)));
  return (n / 1024 ** unit).toLocaleString(undefined, {maximumFractionDigits: 2}) +
    ' ' + ['B','KiB','MiB','GiB','TiB'][unit];
}

export function Artifacts({page, offset, navigate, admin, busy, mutate, Confirm}) {
  const {files, total, usedBytes, reservedBytes, pendingBytes, quotaBytes} = page;
  const allocated = usedBytes + reservedBytes + pendingBytes;
  return <>
    <Paper withBorder radius="md" p="lg">
      <Group justify="space-between">
        <h3>Project storage</h3>
        <strong>{bytes(allocated)} of {bytes(quotaBytes)}</strong>
      </Group>
      <Progress my="sm" aria-label="Storage allocated" color={allocated > quotaBytes ? 'orange' : undefined}
        value={quotaBytes ? Math.min(100, 100 * allocated / quotaBytes) : allocated ? 100 : 0} />
      <small>{bytes(usedBytes)} stored · {bytes(reservedBytes)} reserved for uploads · {bytes(pendingBytes)} awaiting deletion</small>
      {allocated >= quotaBytes && <p>New uploads are blocked until space is available.</p>}
      {admin && <form className="admin-controls" key={quotaBytes} onSubmit={e => {
        e.preventDefault();
        const value = Number(new FormData(e.currentTarget).get('quota'));
        mutate('artifact-quota', {quotaBytes: Math.round(value * GiB)}, 'Storage quota updated.');
      }}>
        <TextInput name="quota" label="Storage quota (GiB)" type="number" step="any" min="0"
          max={Number.MAX_SAFE_INTEGER / GiB} required defaultValue={quotaBytes / GiB} />
        <Button type="submit" variant="default" disabled={busy}>Save quota</Button>
      </form>}
    </Paper>
    <Paper withBorder radius="md" p="lg">
      <h3>Files ({total.toLocaleString()})</h3>
      <p>Active runs, paused runs and drafts keep their files. Unused files expire after 30 days.</p>
      {!files.length && <p className="muted">No files on this page.</p>}
      {files.map(file => (
        <div key={file.id} className="admin-row">
          <div>
            <Group gap="sm">
              <strong>{file.name}</strong>
              <span>{bytes(file.bytes)}</span>
              <span className="pool-state">{!file.ready ? 'Uploading' : file.refs ?
                file.refs + (file.refs === 1 ? ' run' : ' runs') : 'Unused'}</span>
            </Group>
            <small>SHA-256 <code>{file.sha256}</code></small>
            {file.expiresAt && <small>{file.ready ? 'Expires' : 'Reservation expires'} {new Date(file.expiresAt).toLocaleString()}</small>}
          </div>
          {file.ready && !file.refs && <Confirm label="Delete file" busy={busy} onConfirm={() =>
            mutate('delete-artifact', {id: file.id}, 'File removed. Storage cleanup is scheduled.')} />}
        </div>
      ))}
      {(offset > 0 || total > files.length) &&
        <Group mt="md" gap="xs" justify="flex-end">
          <Button size="xs" variant="default" disabled={busy || !offset} onClick={() => navigate(offset - 25)}>Previous</Button>
          <Button size="xs" variant="default" disabled={busy || offset + files.length >= total}
            onClick={() => navigate(offset + 25)}>Next</Button>
        </Group>}
    </Paper>
  </>;
}
