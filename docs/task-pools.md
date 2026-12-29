# Calibration task pools

A producer defines a calibration run in trusted CI and uploads one task per
configuration. SLAIM and generic workers pull from the same project queue.
Each lease covers one attempt at one task. A single claim can take several
attempts, each with its own command, ID and result. A task can measure multiple
kernel launches. Its successful result adds one data point per declared launch
to the [public report](backend-design.md#physical-reports).

The producer chooses the simulator, reference data, package, command, resource
requirements and correctness checks. Calibration Report handles leases, retries,
progress and publication. Existing direct writers, historical reports and
dispatchers keep working. Deploying this API alone leaves existing CI workflows
and schedulers in place. Use a new run key when switching producers. A legacy
SQL writer can still write public reports with its existing privileges. Never
point one at a run managed through this API.

## Deploy and authorize

1. Deploy the site, Netlify Functions and database migrations together.
   `20261229000000_task_pools.sql` adds private token, pool, task and attempt
   tables after the project administration migration. Apply
   `20261229010000_worker_handoff.sql` next. It preserves original task
   declarations and marks existing tasks as having no handoff. Follow the
   [GitHub sign-in setup](../README.md#hosted-project-administration) on a
   trusted deployment. The local public viewer script serves reads only.
2. Sign in under **Admin**. Create a dedicated test project as an administrator.
   A project maintainer or administrator can issue a token under **API tokens**.
   The legacy `unassigned` project has no task pools.
   Save the returned token directly to the intended secret store. The service
   shows it once and stores only its digest. Issue distinct tokens for each
   integration.
   Tokens belong to the project. Removing a maintainer or administrator does
   **not** revoke the credentials they issued. On departure, check the issuer
   IDs, replace the affected credentials and explicitly revoke the old tokens.
3. Use the site's final HTTPS origin. Every machine request is a JSON
   `POST /api/tasks/<action>` with `Content-Type: application/json` and
   `Authorization: Bearer <token>`. The token selects the project. Browser
   cookies confer no task API access.

| Scope | Actions | Work available |
| --- | --- | --- |
| `ci` | `ci-info`, `create`, `submit`, `publish`, `status`, `cancel` | Defines and controls runs within the project |
| `worker` | `worker-info`, `claim`, `renew`, `report` | General work only |
| `slaim` | `claim`, `renew`, `report` | General and lab-only work |

**Treat CI access as command execution on connected machines.** Only assign
maintainers you trust with that capability. Restrict CI tokens to trusted
workflows. Never use one to run unreviewed code submitted from a fork. Commands,
environment variables, inputs, logs and results may be visible to other users
of the scheduler. Keep credentials out of all of them. Workers need no database
connection. Keep the worker token in the execution supervisor, outside the
command's environment.

### Check project credentials

Before submitting work, send `{}` to `/api/tasks/ci-info` with the CI token
and to `/api/tasks/worker-info` with the worker token. Check the HTTP status,
the expected project key and the required capabilities in both responses.
For example, a project named `solver` receives the following JSON.

```json
{"project":"solver","capabilities":["workerRunKeys","labHandoff"]}
```

A mismatched scope returns 403. These requests create no runs or attempts.
SLAIM continues to test its own token with an empty renewal.

## Submit a test run

Use Node.js 22 or later. Set `REPORT_ORIGIN` to your test site's HTTPS origin,
`CR_RUN` to a new site-wide run key, and `CR_CI_TOKEN` to a CI submission token
from the test project. These are example client variables. The server needs no
copies. This synthetic example exercises the reporting path with two known
answers. The second task requires SLAIM.

```sh
node --input-type=module <<'JS'
const {REPORT_ORIGIN, CR_CI_TOKEN, CR_RUN: run} = process.env
if (!REPORT_ORIGIN || !CR_CI_TOKEN || !run) throw Error('Missing client settings')
async function post(action, data = {}) {
  const response = await fetch(new URL('/api/tasks/' + action, REPORT_ORIGIN), {
    method: 'POST', redirect: 'error',
    headers: {Authorization: 'Bearer ' + CR_CI_TOKEN, 'Content-Type': 'application/json'},
    body: JSON.stringify({run, ...data})
  })
  if (!response.ok) throw Error(action + ' ' + response.status + ' ' + await response.text())
  return response.json()
}
await post('create', {
  total: 2,
  report: {title: 'Solver trial', description: '', live: true, groups: {lab: {name: 'Lab'}}},
  benchmarks: {solve: {
    scaling_param: 'size', params: {size: {unit: 'cells'}},
    values: {
      hw: {name: 'Reference', role: 'hardware_measurement', unit: 'ns'},
      sim: {name: 'Simulation', role: 'simulator_output', unit: 'ns'}
    }
  }},
  job: {name: 'Solver trial'}
})
for (const x of [8, 16]) {
  const output = JSON.stringify({values: [{sim: x + 1}]})
  await post('submit', {tasks: [{
    task: 'size-' + x, labOnly: x === 16, maxAttempts: 3,
    work: {
      command: `printf '%s' '${output}' > result.json`,
      resources: {cores: 1, memoryMb: 128}
    },
    points: [{
      group: 'lab', benchmark: 'solve', x,
      non_scaling_params: {}, values: {hw: x, sim: null}
    }]
  }]})
}
await post('publish')
console.log(await post('status'))
JS
```

Connect SLAIM to run both tasks, or start a generic worker first and let SLAIM
take the lab-only task. Expect two completed configurations and public pairs
`(8,9)` and `(16,17)` at `/?run=<CR_RUN>`. Use **Task pools** to inspect the
attempts. A real command should validate its output and exit unsuccessfully if
validation fails.

### CI request contract

All five actions return the current pool summary. Keep the original run and
task identifiers across transport retries. Reuse the same declaration when
resending a batch. Use 1–200 letters (ASCII), digits, hyphens, underscores or
periods for run keys, with no leading period. Task keys can use up to 200 UTF-8
bytes. Invalid parameters return 400, unknown runs in the selected project
return 404 and conflicting submissions or incomplete publication return 409.

| Action | JSON fields | Effect |
| --- | --- | --- |
| `create` | `run`, `total`, `report`, `benchmarks`, `job`, optional `logicalRun` and `device` together | Creates a draft. `total` counts configurations. Use the existing [report format](../examples/data.json). |
| `submit` | `run`, `tasks` | Adds 1–1,000 configurations per request. Matching repeats count once. Use smaller batches for large launch lists. |
| `publish` | `run` | Opens work for claims after all planned tasks arrive. |
| `status` | `run` | Reads state and counts. Use this for workflow completion. |
| `cancel` | `run` | Stops the pool and invalidates open leases. |

A task needs a stable `task` key, `work` and `points`. Optional `labOnly`
defaults to false and `maxAttempts` to 3 (range 1–10). Each entry in `points`
uses the same group, benchmark, numeric scaling value (`x`) and
`non_scaling_params`. Supply exactly the other declared parameters as strings,
booleans or finite numbers. For multiple launches, include each point's
[`launch`](../README.md#launches) and preserve their order. Provide the
numeric values for all `hardware_measurement` series. Mark every
`simulator_output` with JSON `null`. The same configuration cannot belong
to two tasks.

The command writes UTF-8 JSON to `result.json`. For example, two points with
a missing `sim` value each require `{"values":[{"sim":11},{"sim":12}]}`.
The array has one object per point in input order. Fill only the missing
series with finite numbers. A process exit code of zero alone cannot complete
a task if its result is missing or invalid.

### Select files by platform

`job` supplies shared metadata and immutable files. `work` supplies the shell
command, `resources`, and optional `env`, `inputs` and `estimateMinutes`.
Use positive `cores` and `memoryMb` values, optionally `gpus` and `diskMb`.
The JSON limits are 3,000,000 bytes for `job` and 256,000 for each `work`.
The service assigns attempt IDs, job keys and the expected result filename.
See [SLAIM's file and resource contract](https://slaim.huscarl.space/task-sources.md)
for accepted paths and resource units.

For example, set `work.inputs` to `{"solver":"bin/solver-{os}-{arch}"}`.
Declare all four paths in `job.files` for unrestricted native execution.

| OS | x86-64 | ARM64 |
| --- | --- | --- |
| Linux | `bin/solver-linux-x86_64` | `bin/solver-linux-arm64` |
| macOS | `bin/solver-macos-x86_64` | `bin/solver-macos-arm64` |

Each path maps to an object with a public HTTPS `url` and lowercase hex
`sha256` of its contents. Tiny fixtures can use `data:` URLs. Limit
`job.constraints` to supported targets if fewer variants are available. A generic executor must enforce the constraints,
select the local paths, verify checksums and stage the inputs in a separate
directory before executing the command. Pass only the explicit work environment
and necessary system variables.

## Connect SLAIM

In SLAIM, open **Account → Task sources → Add source**. Enter the base URL
`https://<site>/api/tasks` and a dedicated project `slaim` token. SLAIM appends
each action itself. Use the final URL without redirects. The initial check
posts `{"leaseSeconds":2700,"runs":[]}` to `renew` and expects
`{"gone":[]}`. No SLAIM account credential belongs on the reporting server.
SLAIM polls when it has capacity. The report server never calls SLAIM.

Both executors follow the [task source protocol](https://slaim.huscarl.space/task-sources.md).
The **run** in this protocol is a single **attempt** in Calibration Report.
Use the same token that claimed the attempt to renew it and report its result.

1. `claim` with `{"max":10,"leaseSeconds":2700}`. The response contains
   `runs` (at most `max`, from 1 to 100) and the `jobs` named by those runs.
   A claim takes work from one eligible pool at a time. The service can return
   fewer attempts to keep the response under 4 MB. An empty list means no work
   is available to this token now. A generic worker can request a lease of
   1–2,700 seconds and must renew within that interval.
2. For a standard 45-minute lease, `renew` every 15 minutes, including waiting attempts.
   Send `{"leaseSeconds":2700,"runs":[{"id":"…","state":"running"}]}`.
   `state` is `waiting` or `running`. Stop each ID returned in `gone`.
   After downtime, renew all outstanding attempts before claiming new ones.
   A lease past its deadline can still be renewed or reported until a claim
   marks it lost. A new attempt always gets a fresh ID.
3. `report` once per attempt. Base64-encode the bytes of `result.json`. Use
   `missing` to explain missing files. All fields are required by SLAIM.
   For instance, this report encodes `{"values":[{"sim":9}]}` for the first
   test task. Substitute the actual ID, machine, measurements and timestamps
   (Unix milliseconds).

```json
{
  "id": "replace-with-claim-id",
  "outcome": "succeeded",
  "exitCode": 0,
  "error": null,
  "startedAt": 1798452000000,
  "finishedAt": 1798452000500,
  "peakMemoryMb": 40,
  "machine": "host1",
  "url": null,
  "files": {"result.json": "eyJ2YWx1ZXMiOlt7InNpbSI6OX1dfQ=="},
  "missing": {}
}
```

A 2xx report response acknowledges delivery, including failed execution. If the response is lost, resend
the same attempt ID and outcome. The first accepted result wins, even if files
later disappear. A 409 or 410 ends delivery for that attempt. For transient
errors back off and retry. A 401 indicates invalid or revoked credentials.
A 403 indicates the wrong scope. Keep result files small. SLAIM returns at
most 4 MB before base64 encoding. The API accepts at most 6 MB per request
and platform limits can apply earlier.

Failed, refused and lost attempts consume the configured attempt budget.
Cancellation stops retries. For planned credential rotation, pause the source
in SLAIM and let pending reports finish before replacing or revoking its token.
Revoking a token immediately blocks further calls with it. Any attempts still
bound to the token lose the ability to renew or report. A subsequent claim
after their leases expire can mark them lost.

## Limit a worker to selected runs

A generic worker can include a nonempty array of physical run keys in a
`claim`. This lets one CI workflow share capacity across several runs without
picking work from an earlier release. Send the array **on every claim**.

```json
{"max":1,"leaseSeconds":2700,"runKeys":["trial-a","trial-b"]}
```

Only running pools from the token's project and the supplied list can
provide work. Unknown keys contribute nothing. A malformed list returns 400.
Omitting `runKeys` keeps the project-wide, oldest-first behavior. The filter
limits a request. The token still authorizes general work in the entire
project. SLAIM has its own scope and omits this field.

The service selects one pool per filtered claim, weighted by queued
configurations available to general workers. If a selected pool has no
claimable work, the service tries the others. Use `max: 1` for a fresh draw per
configuration. CI `status` includes `capabilities` and `remainingGeneral`.
This count excludes leased and lab-only tasks. Check `state` too, since a
paused pool can still contain queued work.

### Hand work to the lab

A general worker that runs out of time can add `"labOnly":true` to its
`report` with `outcome` set to `failed`. The claiming token must still hold
a current lease. A handoff after lease expiration returns 409. Ordinary
renewals and reports keep the late-arrival rules described above.

The service records the failed attempt, refunds that attempt from the retry
budget and requeues the configuration for SLAIM alone. The original CI
declaration remains valid for resubmission. When a report is repeated the
first decision stands, even if another attempt has already started. The
admin view shows the effective lab-only assignment and the full attempt
history.

## Manage a pool

Use **Admin → Task pools** to inspect counts and individual attempts.
Pausing blocks new claims while allowing work already leased to finish.
Resuming reopens claims. A retry resets the attempt budget for failed tasks
and keeps previous attempt records. Retrying a failed pool reopens it.
Cancellation also stops outstanding attempts on their next renewal. Public
report badges follow [viewer freshness rules](backend-design.md#run-status).
Use the pool state when deciding whether to schedule work.

Management calls use [same-origin session authentication](backend-design.md#hosted-management)
under `/api/admin/`. All are JSON POSTs with the project `key`.

| Action | Other fields | Result |
| --- | --- | --- |
| `issue-token` | `name`, `scope` | `{id, token}` once |
| `revoke-token` | `id` | Revokes this project token |
| `pools` | None | Token metadata (including the issuer’s GitHub ID, `issued_by`) and run summaries |
| `pool-detail` | `run`, optional `state`, `offset`, `limit` | Run summary, matching task count, tasks with attempt history, execution statistics by machine |
| `pool-control` | `run`, `action`, optional `task` for retry | `pause`, `resume`, `cancel`, or `retry` (all failures if task omitted) |

In `pool-detail`, the `state` filter accepts `queued`, `active`, `succeeded`,
`failed` or `cancelled`. Pagination starts at offset 0 with 25 tasks and a
maximum page size of 100. Machine summaries span the entire run. They count
successful and failed attempts, completions reported in the last hour and the
highest reported memory use.

Pool states are `draft`, `running`, `paused`, `completed`, `failed` and
`cancelled`. Run summaries give `run`, `title`, `created_at`, `published`, `state` and
configuration counts `total`, `submitted`, `queued`, `active`, `succeeded`,
`failed` and `cancelled`. Attempt metadata includes lease and execution times,
machine, peak memory, error and job URL when available. Only the report data
and its public progress appear on the anonymous read API. A paused pool
retains a running public report. Public progress counts cancellations in
`unsuccessful`. Cancelling a published pool marks its public run failed and
preserves completed points.

To verify locally, follow [Local tests](../README.md#local-tests) with a
disposable PostgreSQL database. `tests/task-flow.js` runs inside the backend
suite using simulated GitHub and execution hosts. It exercises both token
types for execution, including races and lost acknowledgements, and checks
the public report without authorizing a production scheduler.
