import {Anchor, Button, Group, NativeSelect, Paper, Progress, Stack, TextInput} from '@mantine/core';
import {useEffect, useState} from 'react';
import {POLL_MS} from './Hosted.jsx';
import {Artifacts} from './Artifacts.jsx';
import {runHref} from './ReportLinks.jsx';

const taskStates = ['queued', 'active', 'succeeded', 'failed', 'cancelled'];
const pageSize = 25;
const formatTime = (value) => value == null ? '—' : new Date(value).toLocaleString();
const memory = (value) => value == null ? '—' : value.toLocaleString() + ' MB';
const canRetry = (run) => ['running', 'paused', 'failed'].includes(run.state) && run.failed > 0;
const unauthorized = (error) => error.status === 401 || error.status === 403;

// Mutating requests are never retried automatically. Refresh the read model
// after a write, including when the response was lost in transit.
export function PoolAdmin({view, admin, project, api, onDenied, busy, setBusy}) {
  const tokens = view === 'tokens';
  const artifacts = view === 'artifacts';
  const [offset, setOffset] = useState(0);
  const [detail, setDetail] = useState(null);
  const [data, setData] = useState(null);
  const [version, setVersion] = useState(0);
  const [readError, setReadError] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [issued, setIssued] = useState(null);
  const key = project.key;
  const refresh = () => setVersion((v) => v + 1);
  useEffect(() => {
    if (busy) return;
    const controller = new AbortController();
    const {signal} = controller;
    let timer;
    async function load() {
      try {
        const page = artifacts ? await api('artifacts', {key, offset}, signal) : detail
          ? await api('pool-detail', {key, limit: pageSize, ...detail}, signal)
          : await api('pools', {key}, signal);
        if (signal.aborted) return;
        setReadError('');
        setData(page);
        if (tokens) setIssued((current) =>
          current && page.tokens.some((t) => t.id === current.id && t.revoked_at) ? null : current);
      } catch (e) {
        if (signal.aborted) return;
        if (unauthorized(e)) return onDenied(e);
        setReadError(e.message);
      }
      if (!tokens && !artifacts) timer = setTimeout(load, POLL_MS);
    }
    load();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [api, key, detail, version, tokens, artifacts, offset, onDenied, busy]);

  function open(next) {
    setDetail(next);
    setData(null);
    setReadError('');
    setError('');
    setNotice('');
  }

  async function mutate(action, payload, success) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const reply = await api(action, {key, ...payload});
      if (action === 'issue-token') setIssued(reply);
      if (action === 'revoke-token' && issued?.id === payload.id) setIssued(null);
      setNotice(success);
    } catch (e) {
      if (unauthorized(e)) return onDenied(e);
      setError(action === 'issue-token' && (!e.status || e.status >= 500)
        ? 'Could not confirm token creation. Check issued tokens and revoke any unwanted token before retrying.'
        : e.message);
    } finally {
      setBusy(false);
      refresh();
    }
  }
  const control = (action, task) =>
    mutate('pool-control', {run: detail.run, action, task}, {
      pause: 'Run paused.', resume: 'Run resumed.', cancel: 'Run cancelled.', retry: 'Retry requested.',
    }[action]);
  return (
    <Stack className="pool-admin">
      <Group justify="space-between" gap="sm">
        <div>
          <h2>{tokens ? 'API tokens' : artifacts ? 'Artifacts' : 'Task pools'}</h2>
          <small>{project.name} · {key}</small>
        </div>
        <Group gap="xs">
          {detail && <Button size="compact-sm" variant="default" disabled={busy} onClick={() => open(null)}>All pools</Button>}
          <Button size="compact-sm" variant="default" disabled={busy} onClick={refresh}>Refresh</Button>
        </Group>
      </Group>
      {readError && <p role="alert">Could not refresh. {readError}</p>}
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      {!data && !readError && <p className="muted">Loading…</p>}
      {data && (artifacts ? (
        <Artifacts page={data} offset={offset} admin={admin} busy={busy} mutate={mutate} Confirm={Confirm}
          navigate={next => { setData(null); setOffset(next); }} />
      ) : tokens ? (
        <Tokens tokens={data.tokens} issued={issued} dismiss={() => setIssued(null)} mutate={mutate} busy={busy} />
      ) : detail ? (
        <PoolDetail page={data} query={detail} open={open} control={control} busy={busy || !!readError} />
      ) : (
        <Paper withBorder radius="md" p="lg">
          {!data.runs.length && <p>No task pools yet. Submit a run using a project API token.</p>}
          {data.runs.map((run) => (
            <div className="pool-entry" key={run.run}>
              <RunSummary run={run} />
              <Button variant="light" size="xs" onClick={() => open({run: run.run, offset: 0})}>
                Manage tasks
              </Button>
            </div>
          ))}
        </Paper>
      ))}
    </Stack>
  );
}

function Confirm({label, onConfirm, busy}) {
  const [pending, setPending] = useState(false);
  return pending ? (
    <Group gap="xs">
      <Button size="compact-sm" variant="default" disabled={busy} onClick={() => setPending(false)}>Keep unchanged</Button>
      <Button size="compact-sm" className="admin-confirm" disabled={busy} onClick={() => {
        setPending(false);
        onConfirm();
      }}>Confirm {label.toLowerCase()}</Button>
    </Group>
  ) : <Button size="compact-sm" variant="default" disabled={busy} onClick={() => setPending(true)}>{label}</Button>;
}

function Tokens({tokens, issued, dismiss, mutate, busy}) {
  const source = window.location.origin + '/api/tasks';
  const [copied, setCopied] = useState('');
  return <>
    <Paper withBorder radius="md" p="lg">
      <h3>Task Source API</h3>
      <Group my="sm" gap="sm" className="pool-source">
        <code>{source}</code>
        <Button variant="default" size="compact-sm" onClick={async () => {
          try {
            await navigator.clipboard.writeText(source);
            setCopied('Address copied.');
          } catch {
            setCopied('Select and copy the address manually.');
          }
        }}>Copy address</Button>
      </Group>
      {copied && <p role="status">{copied}</p>}
      <small>Use this base address and a project API token to submit runs or connect an executor.</small>
    </Paper>
    <Paper withBorder radius="md" p="lg">
      {issued ? (
        <Stack gap="sm">
          <h3>Save this token now</h3>
          <p>You will not see it again after leaving this tab. Store it in your secret manager.</p>
          <code tabIndex={0} className="token-value">{issued.token}</code>
          <Button size="xs" variant="default" onClick={dismiss}>Hide token</Button>
        </Stack>
      ) : (
        <form onSubmit={(e) => {
          e.preventDefault();
          const fields = new FormData(e.currentTarget);
          mutate('issue-token', {name: fields.get('name').trim()}, 'Token created.');
        }}>
          <h3>New project token</h3>
          <p>Each token can publish runs and commands, claim tasks, report results, pause or cancel runs, and upload or download files. Give tokens only to trusted clients.</p>
          <div className="admin-controls">
            <TextInput name="name" label="Token name" placeholder="e.g. Nightly builds" maxLength={80} required pattern=".*\S.*" />
            <Button type="submit" disabled={busy}>Create token</Button>
          </div>
        </form>
      )}
    </Paper>
    <Paper withBorder radius="md" p="lg">
      <h3>Issued tokens</h3>
      <small>Removing a maintainer leaves project tokens active. Revoke those tokens here. Workers using a revoked token cannot renew existing leases.</small>
      {!tokens.length && <p className="muted">No tokens issued.</p>}
      {tokens.map((token) => (
        <div key={token.id} className="admin-row">
          <div><strong>{token.name}</strong><small>ID {token.id}</small>
            <small>Issued by @{token.issuedBy} · GitHub ID {token.issued_by} · {formatTime(token.created_at)}</small></div>
          {token.revoked_at ? <small>Revoked {formatTime(token.revoked_at)}</small> :
            <Confirm label="Revoke token" busy={busy} onConfirm={() => mutate('revoke-token', {id: token.id}, 'Token revoked.')} />}
        </div>
      ))}
    </Paper>
  </>;
}

function RunSummary({run}) {
  return <div className="pool-summary">
    <Group justify="space-between" gap="xs">
      <h3>{run.title || run.run}</h3>
      <strong className="pool-state">{run.state}</strong>
    </Group>
    <small>{run.run} · Created {formatTime(run.created_at)}</small>
    <Group justify="space-between" mt="md" mb={5}>
      <small>{run.succeeded.toLocaleString()} / {run.total.toLocaleString()} succeeded</small>
      <small>{run.submitted.toLocaleString()} submitted</small>
    </Group>
    <Progress value={run.total ? 100 * run.succeeded / run.total : 0} size="sm" />
    <Group gap="md" mt="xs">
      {taskStates.filter((s) => s !== 'succeeded').map((s) => <small key={s}>{run[s].toLocaleString()} {s}</small>)}
    </Group>
  </div>;
}

function PoolDetail({page, query, open, control, busy}) {
  const {run, tasks, matched, workers, executors} = page;
  const {offset} = query;
  return <>
    <Paper withBorder radius="md" p="lg">
      <RunSummary run={run} />
      {executors && <small>
        Executors: {executors.running.toLocaleString()} running, {executors.waiting.toLocaleString()} waiting
      </small>}
      <Group mt="md" gap="xs">
        {run.state === 'running' && <Button size="compact-sm" disabled={busy} onClick={() => control('pause')}>Pause</Button>}
        {run.state === 'paused' && <Button size="compact-sm" disabled={busy} onClick={() => control('resume')}>Resume</Button>}
        {canRetry(run) && <Confirm label="Retry failed tasks" busy={busy} onConfirm={() => control('retry')} />}
        {['draft', 'running', 'paused'].includes(run.state) &&
          <Confirm label="Cancel run" busy={busy} onConfirm={() => control('cancel')} />}
        {run.published && <Anchor size="sm" href={runHref(run.run)}>View report →</Anchor>}
      </Group>
    </Paper>
    <Paper withBorder radius="md" p="lg">
      <h3>Worker throughput</h3>
      <small>Successful attempts in the last hour and totals for this run</small>
      {!workers.length && <p className="muted">No worker activity yet.</p>}
      {workers.map((w) => (
        <div className="admin-row" key={w.machine}>
          <div><strong>{w.machine}</strong><small>{w.completed} completed · {w.failed} failed · Peak {memory(w.peakMemoryMb)}</small></div>
          <strong>{w.lastHour} in last hour</strong>
        </div>
      ))}
    </Paper>
    <Paper withBorder radius="md" p="lg">
      <Group justify="space-between">
        <h3>Tasks</h3>
        <NativeSelect aria-label="Filter tasks by state" size="xs" disabled={busy} value={query.state ?? ''}
          data={[{label: 'All states', value: ''}, ...taskStates]}
          onChange={(e) => open({run: run.run, offset: 0, state: e.target.value || undefined})} />
      </Group>
      {!tasks.length && <p className="muted">No matching tasks on this page.</p>}
      {tasks.map((task) => (
        <details key={task.task} className="pool-task">
          <summary>
            <strong>{task.task}</strong>
            <small>{task.state} · {task.tries} / {task.maxAttempts} attempts this round{task.labOnly && ' · Legacy lab flag'}</small>
          </summary>
          {task.attempts.length === 0 && <small>Not attempted yet.</small>}
          {task.attempts.map((attempt) => <Attempt key={attempt.id} attempt={attempt} />)}
          {task.state === 'failed' && canRetry(run) &&
            <Button variant="light" size="xs" mt="sm" disabled={busy} onClick={() => control('retry', task.task)}>Retry task</Button>}
        </details>
      ))}
      <Group justify="space-between" mt="md" gap="xs">
        <Button variant="default" size="compact-xs" disabled={busy || !offset}
          onClick={() => open({...query, offset: offset - pageSize})}>Previous</Button>
        <small>{tasks.length ? `${offset + 1}–${offset + tasks.length} of ${matched}` : `${matched} matching`}</small>
        <Button variant="default" size="compact-xs" disabled={busy || offset + pageSize >= matched}
          onClick={() => open({...query, offset: offset + pageSize})}>Next</Button>
      </Group>
    </Paper>
  </>;
}

function Attempt({attempt}) {
  const {id, state, machine, peakMemoryMb, claimed_at, startedAt, finishedAt, lease_until, url, error} = attempt;
  return <div className="pool-attempt">
    <strong>#{id} · {state}</strong> · {machine || 'Unassigned'}
    <small>Claimed {formatTime(claimed_at)} · Peak {memory(peakMemoryMb)}</small>
    {startedAt != null && <small>Started {formatTime(startedAt)}</small>}
    {finishedAt != null && <small>Finished {formatTime(finishedAt)}</small>}
    {['claimed', 'waiting', 'running'].includes(state) && <small>Lease until {formatTime(lease_until)}</small>}
    {attempt.exitCode != null && <small>Exit code {attempt.exitCode}</small>}
    {error && <p>{error}</p>}
    {/^https?:\/\//i.test(url) && <Anchor size="sm" href={url} target="_blank" rel="noreferrer">View logs ↗</Anchor>}
  </div>;
}
