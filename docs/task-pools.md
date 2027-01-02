# Calibration task pools

A trusted client defines a calibration run and uploads one task per
configuration. Executors pull from the same project queue.
Each lease covers one attempt at one task. A single claim can take several
attempts, each with its own command, ID and result. A task can measure multiple
kernel launches. Its successful result adds one data point per declared launch
to the [public report](backend-design.md#physical-reports).

The producer chooses the simulator, reference data, package, command, resource
requirements and correctness checks. Calibration Report handles leases, retries,
progress and publication. Existing direct writers, historical reports and
dispatchers keep working. Use a new run key when switching producers. A legacy
SQL writer can still write public reports with its existing privileges. Never
point one at a run managed through this API.

## Deploy and authorize

**Upgrading from scoped tokens requires a coordinated cutover.** Stop submissions.
Finish or cancel draft, running and paused pools that declare URL or inline
files. Drain old `labOnly` queues as well, or restrict connected executors to
machines allowed to run them. The flag is now metadata and every project token
can claim those tasks. Stop new claims and drain outstanding leases and reports.
If a lease is abandoned, let the old service reclaim it or cancel that pool. Migration
`20261229170000_project_artifacts.sql` refuses to proceed with outstanding
attempts or live pools using the old file format. Apply the entire migration
in one transaction. For a manual installation with the previous migrations
already applied, run the following command from the repository root.

```sh
psql --single-transaction --set ON_ERROR_STOP=on --file netlify/database/migrations/20261229170000_project_artifacts.sql
```

The migration revokes every old token and retains its issuer, former scope and attempt
history. Historical reports remain available. To repeat work with legacy files,
create a new run using the digest format below.

Migration `20270102190000_pool_leases.sql` only adds a table and needs no drain.
Apply it before the functions that use it. Once executors renew whole jobs,
keep those functions: older ones ignore that lease and would mark the
attempts lost.

1. Deploy the site, functions and database migrations together. Follow the
   [GitHub sign-in setup](../README.md#hosted-project-administration).
2. In **Admin → API tokens** an administrator or project maintainer can issue
   one or more project tokens. Each has the same rights within its project.
   Copy the new secret to your clients before enabling them. The server
   retains only a digest. Removing an issuer does not revoke their tokens.
3. Send `Authorization: Bearer <token>` to the final HTTPS address of the
   project API. Use JSON `POST /api/tasks/<action>` requests with
   `Content-Type: application/json`, except for the GET requests that read.
   The token identifies the project. Browser cookies confer no task API rights.
   The legacy `unassigned` project has no task pools.

**Every project token can schedule commands on connected machines.** It also
grants file upload and download, pool control, claims and reporting. Trust
the clients handling these secrets accordingly. Keep credentials out of tasks,
job environments, files and logs. An executor should hold its token in the
supervisor. Issue and revoke tokens, set quotas and remove files only through
the authenticated administration interface.

## Private artifacts

Jobs without files work without an object store. For jobs with files configure
a private, unversioned S3-compatible bucket dedicated to this environment.
Set `CR_S3_BUCKET`, `CR_S3_REGION`, `CR_S3_ACCESS_KEY_ID` and
`CR_S3_SECRET_ACCESS_KEY` in the functions environment. Optionally set
`CR_S3_ENDPOINT` for a public HTTPS path-style endpoint. Limit the service to
read, PUT and delete under `artifacts/v1/`. Keep production credentials out of
previews. Disable external expiry rules and object lock on this prefix.

Require the store to **verify** signed content length, SHA-256 and conditional
create (`If-None-Match: *`), and return the stored SHA-256 on HEAD with
checksum mode enabled. Before enabling uploads, verify the provider rejects
both a wrong body of the same length and a second write to the same key.
Merely echoing client metadata is insufficient. Keep transfers under one hour
from reservation, including the time to start. Restrict the storage endpoint
accordingly. The service supports one PUT up to 5 GiB per file.

Test HEAD on a missing key with the service credentials. Expect 404 so an
incomplete PUT returns 409 on completion. [Amazon S3 HeadObject](https://docs.aws.amazon.com/AmazonS3/latest/API/API_HeadObject.html)
can return 403 for a missing key without `s3:ListBucket` permission. A 403
can also indicate an access problem, so the service reports 503 and keeps
the upload unverified.

1. `POST prepare-artifact` with `{"name":"solver","bytes":6,"sha256":"…"}`.
   Give the exact byte length and 64 lowercase hexadecimal digits. The first
   upload sets the display name (up to 255 UTF-8 bytes). A verified copy in
   this project returns `{"ready":true}`. Otherwise the reply contains
   `ready:false`, a signed `url` and `headers`. Concurrent preparations of
   one digest share a reservation. Another project uploads its own copy.
2. PUT the original bytes directly to that URL with exactly the supplied
   headers, including content length and the base64 checksum. Never attach the
   project token. The grant lasts ten minutes. Repeat preparation to refresh
   it. If another upload won (412) or the PUT response was lost, try completion.
3. `POST complete-artifact` with `{"sha256":"…"}`. The server verifies length
   and SHA-256 with the provider before returning `{"ready":true}`. Completion
   is idempotent. A 409 means the expected bytes could not be confirmed.
4. Use the hash in `job.files`. Executors call `GET /api/tasks/artifacts/<sha256>`
   with the project token. The service returns a private, uncached 307 to a
   five-minute download URL, or 404 for missing or unfinished files. Follow
   HTTPS redirects without forwarding credentials to storage. Verify the hash
   of the raw bytes before use. Signed URLs grant temporary access even after
   token revocation. Keep them out of logs.

The default quota is 50 GiB per project. Reservations, verified bytes and
pending deletions all count. Excess reservations return 409. Reducing a
quota preserves existing files. Drafts, running pools and paused pools hold
a reference to each distinct file until completion, failure or cancellation.
Unused files expire 30 days after verification or their last release. Retrying
a failed pool reacquires its references atomically. After expiry or manual
removal, upload the exact same hashes before retrying.

The scheduled `artifact-cleanup` function processes up to 50 expired objects
every ten minutes. Abandoned reservations expire after one hour. Manual deletion
immediately hides an unused file. Physical deletion waits out the upload grant
and transfer window. Failed deletions stay queued and charged until confirmed.
Each new upload uses a fresh key so retries cannot delete a replacement.
Artifact cleanup leaves historical results unchanged.

## Submit a test run

Use Node.js 22 or later. Set `REPORT_ORIGIN` to your test site's HTTPS origin,
`CR_RUN` to a new site-wide run key, and `CR_PROJECT_TOKEN` to a project token
from the test project. These are example client variables. The server needs no
copies. This synthetic example exercises the reporting path with two known
answers.

```sh
node --input-type=module <<'JS'
const {REPORT_ORIGIN, CR_PROJECT_TOKEN, CR_RUN: run} = process.env
if (!REPORT_ORIGIN || !CR_PROJECT_TOKEN || !run) throw Error('Missing client settings')
async function post(action, data = {}) {
  const response = await fetch(new URL('/api/tasks/' + action, REPORT_ORIGIN), {
    method: 'POST', redirect: 'error',
    headers: {Authorization: 'Bearer ' + CR_PROJECT_TOKEN, 'Content-Type': 'application/json'},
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
    task: 'size-' + x, maxAttempts: 3,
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

Connect an executor to run both tasks. Expect two completed configurations and public pairs
`(8,9)` and `(16,17)` at `/?run=<CR_RUN>`. Use **Task pools** to inspect the
attempts. A real command should validate its output and exit unsuccessfully if
validation fails.

### Run request contract

All run actions return the current pool summary. Keep the original run and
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
| `pause`, `resume` | `run` | Stops or reopens new claims. Repeating the desired state is a no-op. Already leased tasks may continue. |
| `cancel` | `run` | Stops the pool and invalidates open leases. |

A task needs a stable `task` key, `work` and `points`. Optional `maxAttempts` defaults to 3 (range 1–10). The legacy boolean
`labOnly` is accepted as metadata. All project tokens can claim all tasks. Each entry in `points`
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
Use plain relative paths up to 800 bytes with components up to 255 bytes.
Paths must remain distinct after case folding and Unicode normalization.

For example, set `work.inputs` to `{"solver":"bin/solver-{os}-{arch}"}`.
Declare all four paths in `job.files` for unrestricted native execution.

| OS | x86-64 | ARM64 |
| --- | --- | --- |
| Linux | `bin/solver-linux-x86_64` | `bin/solver-linux-arm64` |
| macOS | `bin/solver-macos-x86_64` | `bin/solver-macos-arm64` |

Each path maps directly to the lowercase SHA-256 string of an uploaded file.
For example, `{"bin/solver-linux-arm64":"<64 hex digits>"}`. Limit
`job.constraints` to supported targets if fewer variants are available. A generic executor must enforce the constraints,
select the local paths, verify checksums and stage the inputs in a separate
directory before executing the command. Pass only the explicit work environment
and necessary system variables.

## Connect an executor

Enter the final base URL `https://<site>/api/tasks` and a project token.
The report server never calls the executor. The endpoints below the base URL
follow the [task source protocol](https://github.com/sarchlab/slaim/blob/main/docs/task-sources.md)
of Slaim 0.2. A **job** in this protocol is a published pool, and a **run** is
a single **attempt** in Calibration Report. Use the same token that claimed an
attempt to renew it and report its result.

| Request | Effect |
| --- | --- |
| `GET jobs` | Names the jobs with their `state`, the number of runs `waiting` to be claimed and the metadata given on creation. Changes nothing, so it also serves as a connectivity check. |
| `GET jobs/<job>/runs` | Names the attempts that this token has of the job, 1,000 per page. Ask for the next page with `?after=` and the ID in `next`, until that is null. |
| `POST jobs/<job>/claim` | Leases up to `max` (1–100) tasks. |
| `POST jobs/<job>/renew` | Renews everything that this token has of the job. |
| `POST runs/<id>/report` | Delivers the outcome of an attempt. |
| `GET artifacts/<sha256>` | Redirects to a [file](#private-artifacts). |

1. Read `jobs`. Claim from any with `waiting` above zero. The number includes
   attempts whose lease is over, which the next claim marks lost and gives out
   again. A paused pool has nothing waiting. Finished pools are left out. If
   the answer would exceed 4 MB, jobs with waiting work come first and the
   rest follow in later answers.
2. `claim` with `{"max":10,"leaseSeconds":2700}`. The response contains `runs`.
   The service can return fewer attempts to keep the response under 4 MB. An
   empty list means the job has nothing to give now. A generic worker can
   request a lease of 1–2,700 seconds and must renew within that interval.
3. Fetch each required [artifact](#private-artifacts) by hash.
4. For a standard 45-minute lease, `renew` each job every 5 minutes while any
   of its attempts is unreported. Send
   `{"leaseSeconds":2700,"waiting":3,"running":7}` with your own counts.
   The response `{"taken":10}` counts the attempts that this token has in the
   service's records. If the numbers differ, read the whole list. Stop every
   attempt it does not name. Report any that you never received as `lost`.
   After downtime, renew all jobs before claiming new work. An attempt past
   its deadline can still be renewed or reported until a claim marks it lost.
   A new attempt always gets a fresh ID.
5. Stop all attempts of a job with the state `cancelled` and do not report
   them. It is named to each token for as long as the lease from its last
   renewal lasts, up to 45 minutes. A client returning later learns of the
   cancellation from its first renewal, which answers `{"taken":0}`.
6. `report` once per attempt. Base64-encode the bytes of `result.json`. Use
   `missing` to explain missing files. Include every field. For an attempt
   that never arrived send only `{"outcome":"lost"}`.
   For instance, this report encodes `{"values":[{"sim":9}]}` for the first
   test task. Substitute the actual machine, measurements and timestamps
   (Unix milliseconds).

```json
{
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
Keep result files under 4 MB before base64 encoding. The API accepts at most 6 MB per request
and platform limits can apply earlier.

Failed, refused and lost attempts consume the configured attempt budget.
Cancellation stops retries. For planned credential rotation, pause new claims and let pending reports finish before replacing or revoking its token.
Revoking a token immediately blocks further calls with it. Any attempts still
bound to the token lose the ability to renew or report. A subsequent claim
after their leases expire can mark them lost.

### Executors using the previous protocol

Slaim before 0.2 and other existing executors keep using three other calls
with the same tokens. Their attempts and job keys are the same, so an executor
can change over while it has work.

- `POST claim` with `max` and `leaseSeconds` takes work from one eligible
  pool at a time. The response contains `runs` and the `jobs` they name.
- `POST renew` with `{"leaseSeconds":2700,"runs":[{"id":"…","state":"running"}]}`
  renews the listed attempts, `waiting` or `running`, every 15 minutes.
  Stop each ID returned in `gone`.
- `POST report` takes the report above with the attempt's `id` added. It does
  not accept the outcome `lost`.

An attempt can be renewed either way. It is marked lost only once both its own
lease and the lease of its token on the whole job are over.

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
| `issue-token` | `name` | `{id, token}` once |
| `artifacts` | Optional `offset` | Storage totals in bytes, file count and a page of 25 files |
| `artifact-quota` | `quotaBytes` | Global administrator sets the storage limit |
| `delete-artifact` | `id` | Removes an unused verified artifact |
| `revoke-token` | `id` | Revokes this project token |
| `pools` | None | Token metadata (including the issuer’s GitHub ID, `issued_by`) and run summaries |
| `pool-detail` | `run`, optional `state`, `offset`, `limit` | Run summary, matching task count, tasks with attempt history, execution statistics by machine, counts from executors |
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
machine, peak memory, error and job URL when available. An attempt renewed
together with its whole job stays `claimed` until it is reported. Instead,
`executors` in `pool-detail` gives how many are `running` and `waiting`, as the
last renewals of the job counted them, added up over the tokens whose lease is
not over. It is null without such a renewal or outstanding work. Only the report data
and its public progress appear on the anonymous read API. A paused pool
retains a running public report. Public progress counts cancellations in
`unsuccessful`. Cancelling a published pool marks its public run failed and
preserves completed points.

To verify locally, follow [Local tests](../README.md#local-tests) with a
disposable PostgreSQL database. `tests/task-flow.js` runs inside the backend
suite using simulated GitHub and execution hosts. It exercises project tokens, including races and lost acknowledgements, and checks
the public report without authorizing a production scheduler.
