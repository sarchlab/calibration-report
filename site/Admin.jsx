import {Anchor, Badge, Button, Group, NativeSelect, Paper, Progress, Stack, Tabs, TextInput} from '@mantine/core';
import {useCallback, useEffect, useState} from 'react';
import {fetchJson, POLL_MS, useRunStats} from './Hosted.jsx';
import {RunStatusBadge} from './Layout.jsx';
import {projectHref, runHref} from './ReportLinks.jsx';
import {PoolAdmin} from './PoolAdmin.jsx';
import './admin.css';

async function api(action, body, signal) {
  const response = await fetch(`api/admin/${action}`, {
    cache: 'no-store', signal,
    ...(body && {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)}),
  });
  if (response.ok) return response.json();
  const {status} = response;
  const data = await response.json().catch(() => null);
  const message = status === 429 ? 'Too many requests. Please try again later.' : data?.error ?? 'HTTP ' + status;
  throw Object.assign(new Error(message), {status});
}

function Login({onSession, initialError}) {
  const [challenge, setChallenge] = useState(null);
  const [signedIn, setSignedIn] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(initialError);
  async function start() {
    setError('');
    setBusy(true);
    try {
      setChallenge(await api('start', {}));
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    if (!challenge) return;
    let stopped = false;
    let timer;
    let interval = challenge.interval * 1000;
    const expires = Date.now() + challenge.expiresIn * 1000;
    function schedule(delay) {
      timer = setTimeout(poll, Math.min(delay, expires - Date.now()));
    }
    async function poll() {
      if (Date.now() >= expires) {
        setChallenge(null);
        setError('Code expired. Start again to get a new code.');
        return;
      }
      try {
        const next = await api('poll', {code: challenge.code});
        if (stopped) return;
        setError('');
        if (!next.signedIn) {
          interval = next.interval * 1000;
          schedule(interval);
          return;
        }
      } catch (e) {
        if (stopped) return;
        if (!e.status || e.status === 408 || e.status === 429 || e.status >= 500) {
          const reason = e.status === 429 ? 'Too many requests.' : 'Could not check approval.';
          setError(reason + ' Retrying automatically…');
          schedule(Math.max(interval, e.status === 429 ? 60_000 : POLL_MS));
        } else {
          setChallenge(null);
          setError(e.message);
        }
        return;
      }
      // The exchange consumed the code. Only the session can be retried now.
      setSignedIn(true);
      try {
        const state = await api('session');
        if (stopped) return;
        if (state.user) onSession(state);
        else {
          setChallenge(null);
          setSignedIn(false);
          setError('Could not start a session. Enable cookies and try again.');
        }
      } catch {
        if (!stopped) setError('Could not load your session. Reload to try again.');
      }
    }
    schedule(interval);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [challenge, onSession]);
  return (
    <Paper withBorder radius="md" className="admin-login">
      <Stack gap="lg">
        <h1>Project administration</h1>
        {signedIn ? (
          error ? <Button component="a" href="?admin">Reload session</Button> : <p role="status">Loading your session…</p>
        ) : challenge ? (
          <>
            <p>Enter this code on GitHub to authorize your sign-in. Only enter a code you requested here.</p>
            <strong className="admin-code">{challenge.code}</strong>
            <Button component="a" href="https://github.com/login/device" target="_blank" rel="noopener noreferrer">
              Open GitHub in a new tab ↗
            </Button>
            <p className="muted" role="status">Waiting for GitHub approval. This code is valid for {Math.ceil(challenge.expiresIn / 60)} minutes.</p>
          </>
        ) : (
          <>
            <p>Sign in to manage your projects and view maintainer access. Public reports are available to everyone.</p>
            <Button loading={busy} onClick={start}>Sign in with GitHub</Button>
          </>
        )}
        {error && <p role="alert">{error}</p>}
        <Anchor href="./" size="sm">View public reports</Anchor>
      </Stack>
    </Paper>
  );
}

function hasCounts(progress) {
  return Number.isSafeInteger(progress?.total) && progress.total > 0 &&
    Number.isSafeInteger(progress.completed) && progress.completed >= 0 && progress.completed <= progress.total;
}

function RecentRuns({projectKey}) {
  const [runs, setRuns] = useState(null);
  // The producer's initial progress can outlive later measurements.
  // Show the same derived configuration counts as the public viewer.
  const stats = useRunStats((runs ?? [])
    .map((r) => ({...r, href: runHref(r.key), statsQuery: 'level=program'})), true, true);
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    let timer;
    async function refresh() {
      try {
        const page = await fetchJson(projectHref(projectKey), controller.signal);
        if (controller.signal.aborted) return;
        const recent = page.runs.slice(0, 5);
        setError('');
        setRuns(recent);
        if (!recent.some((r) => r.status === 'running')) return;
      } catch (e) {
        if (controller.signal.aborted) return;
        setError(e.message);
      }
      timer = setTimeout(refresh, POLL_MS);
    }
    refresh();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [projectKey]);
  return (
    <Paper withBorder radius="md" p="lg">
      <Group justify="space-between">
        <h2>Recent runs</h2>
        <Anchor size="sm" href={projectHref(projectKey)}>View all runs →</Anchor>
      </Group>
      {error && <p role="alert">{error}</p>}
      {!runs && !error && <p className="muted">Loading runs…</p>}
      {runs?.length === 0 && <p className="muted">No runs yet.</p>}
      {runs?.map((run) => {
        const summary = stats.get(runHref(run.key));
        const progress = summary?.points;
        return (
          <div key={run.key} className="admin-row">
            <div>
              <Anchor href={runHref(run.key)} size="sm" fw={600}>{run.title}</Anchor>
              <small>{run.key}</small>
            </div>
            {hasCounts(progress) ? (
              <div className="admin-progress">
                <small>{progress.completed.toLocaleString()} / {progress.total.toLocaleString()} completed</small>
                <Progress value={100 * progress.completed / progress.total} size="sm" mt={6} />
              </div>
            ) : <small>{summary ? 'Progress unavailable' : 'Loading progress…'}</small>}
            <RunStatusBadge run={run} />
          </div>
        );
      })}
    </Paper>
  );
}

function Members({project, users, change, busy}) {
  const [remove, setRemove] = useState(null);
  const available = users?.filter((u) => !project.members.some((member) => member.id === u.id));
  return (
    <Paper withBorder radius="md" p="lg">
      <h2>Maintainers</h2>
      {project.members.length === 0 && <p className="muted">No project maintainers yet.</p>}
      {project.members.map((member) => (
        <div className="admin-row" key={member.id}>
          <div><strong>@{member.login}</strong><small>GitHub ID {member.id}</small></div>
          {users && (remove === member.id ? (
            <Group gap="xs">
              <Button size="compact-sm" variant="default" onClick={() => setRemove(null)}>Cancel</Button>
              <Button size="compact-sm" className="admin-confirm" disabled={busy} onClick={() => {
                setRemove(null);
                change('revoke', {key: project.key, id: member.id});
              }}>Confirm removal</Button>
            </Group>
          ) : (
            <Button aria-label={`Remove @${member.login}`} variant="subtle" size="compact-sm"
              disabled={busy} onClick={() => setRemove(member.id)}>Remove</Button>
          ))}
        </div>
      ))}
      {users && (
        <form className="admin-controls" onSubmit={(event) => {
          event.preventDefault();
          change('grant', {key: project.key, id: new FormData(event.currentTarget).get('id')});
        }}>
          <NativeSelect label="Add a maintainer" name="id" required
            data={[{label: 'Choose a GitHub account', value: ''}, ...available.map((user) => ({
              value: user.id, label: `@${user.login} · GitHub ID ${user.id}`,
            }))]} />
          <Button type="submit" variant="light" disabled={busy || !available.length}>Add</Button>
        </form>
      )}
    </Paper>
  );
}

function ProjectName({project, change, busy}) {
  return (
    <Paper withBorder radius="md" p="lg">
      {project ? (
        <Group justify="space-between">
          <h2>Project settings</h2>
          <code>{project.key}</code>
        </Group>
      ) : <h2>New project</h2>}
      <form onSubmit={(event) => {
        event.preventDefault();
        const values = new FormData(event.currentTarget);
        change(project ? 'rename' : 'create', {key: project?.key ?? values.get('key'), name: values.get('name')});
      }}>
        {!project && <TextInput mt="md" label="Project key" name="key" required pattern="[a-z0-9][a-z0-9_\-]{0,79}"
          description="Permanent URL key. Use lowercase letters, numbers, underscores and hyphens. Start with a letter or number." />}
        <div className="admin-controls">
          <TextInput label="Display name" name="name" required defaultValue={project?.name} maxLength={200} />
          <Button type="submit" disabled={busy}>{project ? 'Save name' : 'Create project'}</Button>
        </div>
      </form>
    </Paper>
  );
}

export default function Admin() {
  const [session, setSession] = useState(null);
  const [selected, select] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const denied = useCallback((error) => {
    select(null);
    setNotice('');
    setError(error.status === 401 ? error.message : <>Access changed. <Anchor href="?admin">Reload projects</Anchor></>);
    setSession(error.status === 401 ? {user: null} : null);
  }, []);
  // Keep an in-flight device exchange alive across theme changes.
  const signedIn = useCallback((next) => {
    setError('');
    setSession(next);
  }, []);
  useEffect(() => {
    document.title = 'Administration · Calibration Report';
    let active = true;
    api('session').then((data) => active && setSession(data), (e) => active && setError(e.message));
    return () => { active = false; };
  }, []);
  if (!session) return (
    <main>
      <Paper withBorder radius="md" className="admin-login">
        <Stack gap="lg">
          <h1>Project administration</h1>
          {error ? <p role="alert">{error}</p> : <p role="status">Loading administration…</p>}
          <Anchor href="./" size="sm">View public reports</Anchor>
        </Stack>
      </Paper>
    </main>
  );
  const {projects, user, users} = session;
  if (!user) return <main><Login initialError={error} onSession={signedIn} /></main>;
  const creating = selected === '' && user.admin;
  const project = creating ? null : projects.find((p) => p.key === selected) ?? projects[0];
  function choose(key) {
    select(key);
    setError('');
    setNotice('');
  }
  async function change(action, payload) {
    choose(selected);
    setBusy(true);
    try {
      const result = await api(action, payload);
      if (action === 'logout') {
        select(null);
        setSession(result);
      } else {
        const latest = await api('session').catch(() => null);
        if (!latest?.user) {
          setSession(null);
          setError(<>Changes saved. <Anchor href="?admin">Refresh the page</Anchor> to load the latest project details.</>);
          return;
        }
        setSession(latest);
        select(result.key);
        setNotice({create: 'Project created.', rename: 'Display name saved.', grant: 'Maintainer added.', revoke: 'Maintainer removed.'}[action]);
      }
    } catch (e) {
      setError(e.message);
      if (e.status === 401) setSession({user: null});
      if (e.status === 403) setSession(await api('session').catch(() => ({user: null})));
    } finally {
      setBusy(false);
    }
  }
  return (
    <main className="admin">
      <Group justify="space-between" mb="xl">
        <h1>Project administration</h1>
        <Group gap="sm">
          <strong>@{user.login}</strong>
          {user.admin && <Badge variant="light">Administrator</Badge>}
          <Button variant="default" size="compact-sm" disabled={busy} onClick={() => change('logout', {})}>Sign out</Button>
        </Group>
      </Group>
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      {!user.admin && !projects.length ? (
        <Paper withBorder radius="md" p="lg">
          <h2>You have no managed projects yet</h2>
          <p>Ask an administrator to add your GitHub account as a maintainer. Your GitHub ID is {user.id}.</p>
          <Anchor href="./">View public reports</Anchor>
        </Paper>
      ) : (
        <div className="admin-grid">
          <Paper component="nav" aria-label="Managed projects" withBorder radius="md" p="md">
            <Group justify="space-between" mb="md">
              <h2>Projects</h2>
              {user.admin && <Button size="compact-sm" variant="light" disabled={busy} onClick={() => choose('')}>+ New project</Button>}
            </Group>
            {projects.map((item) => (
              <button key={item.key} className="admin-item" type="button" disabled={busy}
                aria-pressed={item.key === project?.key} onClick={() => choose(item.key)}>
                <strong>{item.name}</strong>
                <small>{item.key}</small>
              </button>
            ))}
          </Paper>
          {project ? (
            <Tabs key={project.key} className="report-tabs" defaultValue="overview" keepMounted={false}>
              <Tabs.List aria-label="Project administration">
                <Tabs.Tab value="overview" disabled={busy}>Overview</Tabs.Tab>
                <Tabs.Tab value="pools" disabled={busy}>Task pools</Tabs.Tab>
                <Tabs.Tab value="artifacts" disabled={busy}>Artifacts</Tabs.Tab>
                <Tabs.Tab value="tokens" disabled={busy}>API tokens</Tabs.Tab>
              </Tabs.List>
              <Tabs.Panel value="overview">
                <Stack>
                  <ProjectName project={project} change={change} busy={busy} />
                  <Members project={project} users={users} change={change} busy={busy} />
                  <RecentRuns projectKey={project.key} />
                </Stack>
              </Tabs.Panel>
              {['pools', 'artifacts', 'tokens'].map((view) => (
                <Tabs.Panel value={view} key={view}>
                  <PoolAdmin view={view} admin={user.admin} project={project} api={api} onDenied={denied} busy={busy} setBusy={setBusy} />
                </Tabs.Panel>
              ))}
            </Tabs>
          ) : <ProjectName change={change} busy={busy} />}
        </div>
      )}
    </main>
  );
}
