# Backend design: hosted reports on Netlify

Status: partially implemented. A vertical slice is built:
- the migration (`netlify/database/migrations/0001_calibration_reports.sql`) with the `cr` schema, the four ingest functions, and the `cr_ingest` role;
- the Python writer and importer (`clients/python/calibration_report_writer.py`);
- the read Functions (`netlify/functions/api.mjs`, `netlify/lib/api.js`) with the Blobs summary cache;
- the hosted viewer (`site/Hosted.jsx`): a project list at `/` when built with `VITE_HOSTED=1`, `?project=KEY` for its runs, `?run=KEY` for a physical run, and `?project=KEY&run=LOGICAL` for a grouped run.
- live point progress in the summary (`point_progress`) and a browser-built CSV download in the hosted viewer (`site/csv.js`).
- `/pairs` (§5 Pairs): every comparison of a scope, paged and cached like the summary, which expanded hosted summary charts load on their first zoom or pan to draw zoomed views at full density (§6).
- `/stats` (§5 Stats): the about 1 KB a project page's run card shows, projected from the cached overview summary, which a cold run answers as pending while it is computed in the background (§6).

Deferred, not built yet:
- manifest and `/runs` ETags and `304`;
- the summary catch-up timer;
- the failed-run timer;
- `export` and `all=1`;
- discarding and retrying a plot page whose chunks carry different revisions;
- merging point details across revisions (the viewer does not call the points endpoint yet, so details opened from a summary chart show the sampled values only);
- a separate store for deploy previews;
- the 60-second back-off after failed polls;
- a measured 450K-point run (§8), including the cost of plot chunks: each batch of 256 rows re-runs the grouped observation query from its keyset position, and that per-batch aggregation is unmeasured;
- one data-source interface for both viewers (below).

Deviations from the text below:
- The ingest functions take `json`, not `jsonb`, arguments. `json` keeps key order, which declaration order relies on.
- `plots` takes `limit` up to 48 (default 6).
- In a one-group run, the hosted Overview tab shows that group's summary (`scope=group:<id>`), as §5 already canonicalizes on the server.
- The API source is a separate `HostedReport` component. It shares the layout (`site/Layout.jsx`), `Summary`, and `Benchmark` with the file viewer's `Report`. Putting both behind one data-source interface is deferred.
- The summary adds `point_progress` (§5) and the hosted progress card shows it (§6).
- The hosted viewer offers **Download CSV** (§6), built in the browser from plot pages, not from `export`.
- Groups have a `headline` flag (`netlify/database/migrations/0004_headline_groups.sql`): `cr.groups.headline`, `report.groups.<key>.headline`, and the manifest's group entries, which omit it when false. The §3 DDL is that of `0001`.
- The manifest adds `param_keys`: each benchmark's parameter names in declaration order, by benchmark index. JSON objects reorder numeric-looking keys, so this order travels in an array.

## 1. Goals and non-goals

Today a report is one `data.json` file. The viewer downloads all of it (`useReport` in `site/App.jsx` fetches `./data.json`) and builds every view in the browser (`indexReport` in `site/model.js`). Two problems follow:

1. **Size.** A release-scale MGPUSim report has about 450,000 points and exceeds 100 MB. Every viewer, and every live refresh, downloads and parses all of it.
2. **Latency.** Simulators run for hours in GitHub Actions and publish `data.json` as an artifact when the job ends, so nobody sees partial results. `serve.py`'s live mode only helps on the producer's machine.

Goals:

- Producers write results to a hosted database **while they run**, so partial results are visible within one summary interval (§5).
- The viewer fetches only what the current page needs. **Summary statistics are exact over all comparisons; summary charts are drawn from a bounded sample** that the page labels as such.
- Several simulators (MGPUSim, Poros, ...) report to one site, and each run has a stable URL.
- No machine of ours to maintain: hosting, database, and API live on the Netlify team that is already on the Open Source plan.
- `data.json` and `data.schema.json` stay the interchange format. A run can be imported from and exported to `data.json`, and the static viewer keeps working offline.

Non-goals for this iteration:

- Archiving finished runs to object storage (for example, Cloudflare R2). Revisit only if database storage becomes expensive.
- Self-hosting on lab machines.
- Editing results in the browser, authenticated viewing, and cross-run comparison views.

## 2. Architecture

```
GitHub Actions job (simulator repo)                              browser
  │  Python writer client                                          │  viewer (static build of site/)
  │  calls cr.open_run / put_points / heartbeat / finish_run       │  GET /api/v1/...
  ▼  over Postgres, role cr_ingest                                 ▼
┌───────────────────────────── Netlify team (Open Source plan) ─────────────────────────────┐
│  Netlify Database (Postgres, schema cr) ◄── read-only transactions ── Netlify Functions     │
│                                                                       │  summary cache      │
│                                                                       ▼                     │
│                                                    Netlify Blobs (store "summaries")        │
│                                                    static hosting of dist/, CDN             │
└─────────────────────────────────────────────────────────────────────────────────────────────┘
```

- **Netlify Database** stores every run ([overview](https://docs.netlify.com/build/data-and-storage/netlify-database/)). Schema changes are SQL migrations in `netlify/database/migrations/`, applied by Netlify before each production deploy is published ([migrations](https://docs.netlify.com/build/data-and-storage/netlify-database/migrations/)).
- **Producers write reports directly to the database.** There is no report ingestion API. A runner connects with a dedicated `cr_ingest` login whose only privilege is executing four SQL functions (§4).
- **Public report reads** under `/api/v1/` query through `getDatabase()` from `@netlify/database` ([API](https://docs.netlify.com/build/data-and-storage/netlify-database/api/)). Every query runs inside a read-only transaction, because the platform-provided connection is the owner role. This route accepts only `GET`. A separate [management function](#hosted-management) can write account and project data.
- **Summaries are computed by a Function on request and cached in Netlify Blobs** (§5). The Function imports the statistics code from `site/model.js`, so the browser and the server share one implementation.
- **The viewer** is the existing Vite build, deployed by Netlify. It gains an API data source next to the existing `data.json` source (§6).

### Hosted management

`netlify/functions/admin.mjs` serves the hosted `?admin` page's API. [Configuration](../README.md#hosted-project-administration) is independent of the report writers. No account, secret or permission data is included in the public viewer API or summary cache.

| Endpoint under `/api/admin/` | Operation |
|---|---|
| `GET session` | Current GitHub identity and managed projects with members. Administrators also see accounts available for assignment. Anonymous callers get a null user. |
| `POST start` | Request a device code. Return the user code, expiry and polling interval. |
| `POST poll` | Exchange the user code and matching browser cookie for a session upon approval. Pending responses return 202 and the next interval. |
| `POST logout` | Revoke this browser's session and any pending challenge. |
| `POST create`, `POST rename` | Supply project `key` and display `name`. Creation requires an administrator. Renaming also allows a maintainer of that project. |
| `POST grant`, `POST revoke` | Administrators supply project `key` and GitHub `id` as a decimal string. |

POST requests require same-origin JSON. All responses are private and uncached. Browser cookies are opaque, Secure, HttpOnly, SameSite=Strict and host-only. The server stores their SHA-256 digests. It keeps the GitHub device code only in the pending challenge and enforces polling intervals, including GitHub's slowdown response. The GitHub access token is used in memory to fetch the authenticated user's numeric ID and login, then discarded. No repository access is requested.

A successful exchange consumes the challenge and creates a fresh, non-sliding seven-day session in one SQL statement. Expired records are invalid immediately and purged on later sign-in starts. The numeric account ID determines access on each request. The last login name and ID remain available for future membership grants after sign-out. Project membership survives a username change. Revoking membership or changing the effective administrator allowlist takes effect on subsequent requests without waiting for sessions to expire.

## 3. Database schema

One row per declared entity with surrogate keys keeps the large tables narrow. Composite foreign keys make every README cross-reference rule a constraint, except the rules listed after the DDL. A `plot` is one chart (one group, benchmark, and non-scaling parameter combination), the "series" level the viewer pages through, ordered by `id`.

```sql
CREATE SCHEMA cr;

CREATE TABLE cr.runs (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  -- one URL segment: no '/', no '.' or '..'
  key         text NOT NULL UNIQUE CHECK (key ~ '^[A-Za-z0-9_-][A-Za-z0-9._-]{0,199}$'),
  title       text NOT NULL CHECK (title <> '' AND octet_length(title) <= 500),
  description text NOT NULL DEFAULT '' CHECK (octet_length(description) <= 10000),
  state       text NOT NULL DEFAULT 'running'
              CHECK (state IN ('running', 'completed', 'failed')),
  progress    jsonb NOT NULL CHECK (jsonb_typeof(progress) = 'object' AND octet_length(progress::text) <= 4096),  -- data.json "progress", verbatim
  revision    bigint NOT NULL DEFAULT 0,  -- incremented by every data write, under the run row lock
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE cr.groups (
  id     bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id bigint NOT NULL REFERENCES cr.runs ON DELETE CASCADE,
  key    text NOT NULL CHECK (key <> '' AND octet_length(key) <= 200 AND key !~ '[[:cntrl:]]'),
  name   text NOT NULL CHECK (name <> '' AND octet_length(name) <= 200 AND name !~ '[[:cntrl:]]'),
  UNIQUE (run_id, key),
  UNIQUE (id, run_id)
);

CREATE TABLE cr.benchmarks (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id        bigint NOT NULL REFERENCES cr.runs ON DELETE CASCADE,
  key           text NOT NULL CHECK (key <> '' AND octet_length(key) <= 200 AND key !~ '[[:cntrl:]]'),
  scaling_param text NOT NULL,
  promote       text,  -- data.json "promote"; FOREIGN KEY (id, promote) to cr.params, deferred
  promote_breaks double precision[],  -- requires promote and one or two increasing finite bounds
  divide_by_x   boolean,
  display_level text CHECK (display_level IN ('program', 'kernel')),
  UNIQUE (run_id, key),
  UNIQUE (id, run_id)
);

CREATE TABLE cr.params (
  benchmark_id bigint NOT NULL REFERENCES cr.benchmarks ON DELETE CASCADE,
  key          text NOT NULL CHECK (key <> '' AND octet_length(key) <= 200 AND key !~ '[[:cntrl:]]'),
  unit         text NOT NULL CHECK (octet_length(unit) <= 50 AND unit !~ '[[:cntrl:]]'),
  ordinal      integer NOT NULL CHECK (ordinal >= 0),  -- declaration order in data.json
  PRIMARY KEY (benchmark_id, key),
  UNIQUE (benchmark_id, ordinal)
);

-- Rule: the scaling parameter is a declared parameter. Deferred so that a
-- benchmark and its parameters can be inserted in one transaction.
ALTER TABLE cr.benchmarks
  ADD FOREIGN KEY (id, scaling_param) REFERENCES cr.params (benchmark_id, key)
  DEFERRABLE INITIALLY DEFERRED;

CREATE TABLE cr.series (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  benchmark_id bigint NOT NULL REFERENCES cr.benchmarks ON DELETE CASCADE,
  key          text NOT NULL CHECK (key <> '' AND octet_length(key) <= 200 AND key !~ '[[:cntrl:]]'),
  name         text NOT NULL CHECK (name <> '' AND octet_length(name) <= 200 AND name !~ '[[:cntrl:]]'),
  unit         text NOT NULL CHECK (octet_length(unit) <= 50 AND unit !~ '[[:cntrl:]]'),
  role         text CHECK (role IN ('hardware_measurement', 'simulator_output')),
  UNIQUE (benchmark_id, key),
  UNIQUE (id, benchmark_id)
);

CREATE TABLE cr.plots (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id       bigint NOT NULL,
  group_id     bigint NOT NULL,
  benchmark_id bigint NOT NULL,
  params       jsonb NOT NULL,  -- data.json "non_scaling_params"
  kernel       text CHECK (kernel <> '' AND octet_length(kernel) <= 200 AND kernel !~ '[[:cntrl:]]'),
                                -- data.json "launch.kernel"; NULL for points without a launch
  launched     boolean GENERATED ALWAYS AS (kernel IS NOT NULL) STORED,
  visible      boolean NOT NULL DEFAULT false,  -- maintained by cr.put_points (see below)
  CHECK (jsonb_typeof(params) = 'object' AND octet_length(params::text) <= 2000),  -- real values are tens of bytes; keeps the UNIQUE btree entry small
  CHECK (NOT jsonb_path_exists(params, 'strict $.* ? (@.type() != "number" && @.type() != "string" && @.type() != "boolean")')),
  -- Rule: a point names a declared group and benchmark of the same run.
  FOREIGN KEY (group_id, run_id) REFERENCES cr.groups (id, run_id) ON DELETE CASCADE,
  FOREIGN KEY (benchmark_id, run_id) REFERENCES cr.benchmarks (id, run_id) ON DELETE CASCADE,
  UNIQUE NULLS NOT DISTINCT (group_id, benchmark_id, params, kernel),
  UNIQUE (id, group_id, benchmark_id),
  UNIQUE (id, launched)
);

CREATE TABLE cr.points (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  plot_id      bigint NOT NULL,
  group_id     bigint NOT NULL,
  benchmark_id bigint NOT NULL,
  x            double precision NOT NULL CHECK (x NOT IN ('NaN', 'Infinity', '-Infinity')),
  launch       integer CHECK (launch >= 1),  -- data.json "launch.index"; NULL without a launch
  launched     boolean GENERATED ALWAYS AS (launch IS NOT NULL) STORED,
  FOREIGN KEY (plot_id, group_id, benchmark_id)
    REFERENCES cr.plots (id, group_id, benchmark_id) ON DELETE CASCADE,
  -- Rule: a plot's points all have a launch, or none does, so one x never
  -- mixes a point without a launch and launches.
  FOREIGN KEY (plot_id, launched) REFERENCES cr.plots (id, launched) ON DELETE CASCADE,
  -- Rule: group, benchmark, non-scaling values, kernel, x and launch index
  -- appear at most once (together with the plots UNIQUE above).
  UNIQUE NULLS NOT DISTINCT (plot_id, x, launch),
  UNIQUE (id, benchmark_id)
);

-- One row per (point, series): the point's entry in "values" and/or "statuses".
CREATE TABLE cr.observations (
  point_id     bigint NOT NULL,
  benchmark_id bigint NOT NULL,
  series_id    bigint NOT NULL,
  in_values    boolean NOT NULL,  -- key present in "values" (its value may be null)
  value        double precision CHECK (value NOT IN ('NaN', 'Infinity', '-Infinity')),
  state        text CHECK (state IN ('queued', 'running', 'failed', 'verification_failed',
                                     'timeout', 'memory_limit', 'unsupported')),
  reason       text CHECK (reason <> '' AND octet_length(reason) <= 1000),
  symbol       text CHECK (symbol <> '' AND octet_length(symbol) <= 16),
  PRIMARY KEY (point_id, series_id),
  FOREIGN KEY (point_id, benchmark_id) REFERENCES cr.points (id, benchmark_id) ON DELETE CASCADE,
  -- Rule: every series key in values/statuses is declared by the point's benchmark.
  FOREIGN KEY (series_id, benchmark_id) REFERENCES cr.series (id, benchmark_id) ON DELETE CASCADE,
  CHECK (in_values OR value IS NULL),
  CHECK (in_values OR state IS NOT NULL),
  CHECK (state IS NOT NULL OR (reason IS NULL AND symbol IS NULL))
);

-- Plot pages and manifest counts (§5): visible plots of one group and benchmark, by id.
CREATE INDEX ON cr.plots (group_id, benchmark_id, id) WHERE visible;
-- Summary read (§5): every point of one group; observations follow by primary key.
CREATE INDEX ON cr.points (group_id) INCLUDE (id, benchmark_id, plot_id, x, launch);
```

Some rules compare a row with a set of rows, so they cannot be constraints. The SQL functions check them under the run lock and reject the whole call if any fails:

- `non_scaling_params` has exactly the declared parameters other than the scaling parameter.
- `values` has at least one key (`minProperties: 1`).
- A benchmark has at most 32 parameters and 64 series, so one serialized point fits well within the 4 MB plot-chunk budget (§5). A run has at most 16 groups, 1,000 benchmarks, and 32 distinct role-tagged series keys, which bounds the exact part of a summary (§5).
- A run's declared metadata (`report` and `benchmarks`, serialized as JSON) is at most **2 MB**, checked by `open_run` on create and on every append. Keys, names, and units are bounded in UTF-8 bytes (`octet_length`) and contain no control characters, so JSON escaping at most doubles them. The manifest adds `benchmark_keys` (≤ 1,000 × 403 bytes ≈ 400 KB), `plots` arrays (≤ 16 × 1,000 × ≈ 12 bytes ≈ 190 KB), `group_order`, and `progress` (≤ 4 KB), so it stays under about 2.6 MB, well inside the 6 MB Function limit.
- Metadata is append-only. A group's `headline` flag, like its name, is fixed when the group is declared; omitting it means false, so a redeclaration must repeat it. `cr.open_run` may add groups, benchmarks, and series and update the title and description; every other difference is rejected (§4), including **any change to an existing benchmark's parameter set**, because stored points were validated against that set. It also rejects a role-tagged series key whose name, unit, or role differs from an earlier declaration of the same key in the run, so the 32-key cap bounds distinct series definitions.

`plots.visible` is true when the plot has a point with a finite value or a drawn status (`failed`, `verification_failed`, `timeout`, `memory_limit`, `unsupported`, `running`), mirroring `isMarked` and `visibleStates` in `site/model.js`, which `indexReport` uses to drop rows. `cr.put_points` recomputes it for touched plots, so it can turn false.

Storage estimate: 450,000 points with two to three series is about 1 million observation rows, roughly 100 MB per run with indexes (§8).

## 4. Write protocol

### Roles and why there is no row-level security

| Role | Created by | Privileges |
|---|---|---|
| owner (Netlify-provisioned) | Netlify | everything; used by migrations, the read-only report API and the management API |
| `cr_ingest` (login) | a migration creates it `NOLOGIN`; the team owner runs `ALTER ROLE cr_ingest LOGIN PASSWORD ...` once by hand | `USAGE` on schema `cr`; `EXECUTE` on `cr.open_run`, `cr.put_points`, `cr.heartbeat`, `cr.finish_run` only |

The four functions are `SECURITY DEFINER` with `SET search_path = cr, pg_temp`; `EXECUTE` is revoked from `PUBLIC`, and `cr_ingest` has no table privileges. A leaked ingest credential can add or overwrite results but cannot read, delete, or change the schema. The connection string lives only in a **GitHub organization secret** (for example `CALIBRATION_REPORT_DSN`) granted to the reporting repositories.

Report data is public. The API uses the database owner, which bypasses row-level security. The separate management API checks session and project permissions in server code and SQL. Write isolation between simulators, if needed later, means per-simulator ingest roles plus a run-key prefix check in the functions; private runs would mean RLS or authentication at that point.

### Functions

Each function locks the run row (`SELECT ... FOR UPDATE`; `open_run` first runs `INSERT ... ON CONFLICT (key) DO NOTHING` so concurrent first calls cannot race) before it checks the run's state, then validates its whole argument against the matching `data.schema.json` rules before writing anything (required fields, non-negative counts, non-empty declarations, no unknown keys, the status enum). `data.schema.json` stays the source of truth: the SQL validation is tested against the fixtures a JSON Schema validator accepts or rejects.

| Call | Arguments | Effect |
|---|---|---|
| `cr.open_run(run_key, report, benchmarks, progress)` | `report`, `benchmarks`, and `progress` objects from `data.json` (`report.live` is ignored) | Creates the run in state `running` with the given `progress`, appends metadata to a `running` run, or **reopens a `failed` run**. A changed `title` or `description` is updated in place. Each of these increments `revision` and sets `updated_at`; a call that changes nothing writes nothing. Any other difference from stored metadata (for example a parameter unit or an untagged series name) is rejected with an error naming the field. Stored entities absent from the call stay unchanged (omission is not a difference), so matrix jobs can declare only their own benchmarks. Never touches the progress of an existing run. Rejects a `completed` run, which is terminal. |
| `cr.put_points(run_key, points, progress)` | array of `data.json` points (may be empty); optional `progress` | Requires `running`. Upserts plots, points, and observations; recomputes `visible` for touched plots; replaces `progress` when given; sets `updated_at`; increments `revision`. |
| `cr.heartbeat(run_key)` | | Requires `running`. Sets `updated_at` only. It does **not** increment `revision`, so it never invalidates a cached summary (§5). |
| `cr.finish_run(run_key, state, progress)` | `state` is `completed` or `failed` | From `running`, sets the final state and progress and increments `revision`. Succeeds without writing if the run is already in the requested state; rejects the other terminal state. |

The run lock serializes all writes to one run, so no write can cross the transition to a final state. A revision therefore names exactly one state of the run's data.

### Ownership, retries, and lifecycle

A point is identified by `(group, benchmark, non_scaling_params, launch.kernel, x, launch.index)`, the kernel and index absent for a point without `launch` (migration `0006_launches.sql`). `put_points` checks `launch` like the rest of a point: an object with exactly a non-empty `kernel` string of at most 200 bytes without control characters and an integer `index` from 1 to 2147483647. A batch point without `launch` never updates a launch, and a launch never updates a point without one: they are different points, and they cannot share a plot (the `launched` foreign key rejects the second kind). In a batch, each series key replaces that series' stored observation, so a `running` status can later become a value. Series that are absent from the batch keep their stored observation.

Retries are safe under these rules:

- **One owner per observation.** Each (point, series) belongs to exactly one writer. Matrix jobs of one run must own disjoint benchmarks or configurations. Overlapping writers are unsupported, and their results are undefined.
- **One batch in flight per writer.** A writer sends batches in order and waits for each. If a batch's outcome is unknown (the connection dropped during commit), it replays that batch before the next. Replaying rewrites the same observations, so the only side effect is one extra revision; no batch IDs are needed.
- **One progress writer.** Initial progress comes from the `open_run` call that creates the run. After that, only one designated job (the run's only job, or one named matrix job) sends `progress`, including after a reopen; the finalizer sends the final value with `finish_run`.

Lifecycle:

1. Every job calls `open_run` with the run's `report` and at least its own benchmarks; where declarations overlap they must agree. Repeated calls change nothing.
2. Each job sends its own points with `put_points`. A job calls `heartbeat` when it has written nothing for 5 minutes, so a long benchmark does not look stale.
3. Exactly **one finalizer job** calls `finish_run` after all workers have ended, for example a workflow job that `needs:` the matrix and runs `if: always()`. It sends `completed` or `failed`.

A run whose jobs died stays `running` and looks stale after 30 minutes (§6); nothing changes state automatically. Rerunning the workflow reopens a `failed` run or continues a stale one.

### Python writer client

A single module, for example `clients/python/calibration_report_writer.py`, depending only on `psycopg` 3:

```python
with Writer(os.environ["CALIBRATION_REPORT_DSN"], run_key="mgpusim.mi300x.2026-11-25-434ad66") as w:
    w.open(report, benchmarks, progress)
    for point in results():   # data.json point dicts owned by this job
        w.add(point)          # buffered; one batch in flight; flushes at 2,000 points or 30 s,
                              # and calls heartbeat after 5 idle minutes
# leaving the block only flushes; it never finishes the run

# in the finalizer job only:
finish_run(dsn, "mgpusim.mi300x.2026-11-25-434ad66", "completed", progress)
```

The client retries a failed flush with backoff, replaying the same batch. The same module provides `import data.json --run KEY [--live]` and, not built yet, `export --run KEY > data.json`; export reads the public API (§6) and needs no credential.

### Cost of writing directly to the database

The design accepts these costs of having no write API:

- Every reporting repository needs a Postgres driver, network access to the database, and a credential (one organization secret keeps rotation in one place).
- Validation errors surface as Postgres exceptions; the client turns them into readable messages.
- Netlify request logs and rate limits do not see writes.
- The four function signatures are the contract. Changing them breaks producers that pin an old client, so an incompatible change needs a new function name (for example `put_points_v2`), with the old one kept for a while.

Because the functions accept only `data.json` shapes and the role has only `EXECUTE`, the coupling is no wider than a write API's.

## 5. Read API

### Device attempts

The production deploy triggered by a merge automatically applies `0007_device_attempts.sql` followed by `0008_validate_device_attempts.sql`. Neither migration maps historical data. Migration 0007 adds nullable columns on `cr.runs` and an optional overload for `cr_ingest`. Migration 0008 validates report, progress and identity before insertion and keeps device attempts in their original project, even when that project is `unassigned`. The five-argument writer may still assign an untagged legacy row to a project. Keep previously applied migrations unchanged and add subsequent changes in a new file, as described in [Netlify’s migration guidance](https://docs.netlify.com/build/data-and-storage/netlify-database/troubleshooting/#migration-modified-after-being-applied).

```sql
SELECT cr.open_run(attempt_key, report, benchmarks, progress, project, logical_run, device);
```

The first four arguments retain their existing types. The last three are text. The project must exist. The logical key follows the physical key’s URL grammar within the project. Device names are case sensitive, nonblank and at most 200 bytes. A device attempt can reopen with its original identity while writable. A different tuple for the same key is rejected. Each retry that must remain distinct gets a new physical key. A success is a physical row finalized with `cr.finish_run(..., 'completed', ...)`. The greatest such row id wins, even if an older job finishes later.

No mapping is inferred from names, dates or groups. A database owner who has verified the project, physical key and intended identity can opt in one historical row as follows. Inspect the returned row before committing. This changes only membership. It leaves the original key, measurements, state, revision and physical links intact.

```sql
BEGIN;
UPDATE cr.runs SET logical_run = 'study-4', device_key = 'Atlas'
 WHERE project_key = 'example' AND key = 'existing-physical-key'
   AND logical_run IS NULL AND device_key IS NULL
 RETURNING id, key, project_key, logical_run, device_key, state;
-- After checking the intended row, COMMIT. Otherwise ROLLBACK.
```

`GET /api/v1/runs?project=KEY` retains the flat `runs` list and adds `project_runs`. Each grouped entry exposes its `devices` with the latest attempt, the result used for measurements and the attempt used for progress. The homepage counts grouped runs once. Legacy project cards can request explicit groups via repeated `group` on the physical `/stats` endpoint. These projections use the bounded projection cache so arbitrary subsets work even above six groups. The physical manifest adds `logical_run` and `device_key` for mapped attempts. Plot, launch, CSV and point URLs continue to use physical keys and ids.

Use `/api/v1/runs/{logical_run}/{stats|summary|pairs}?project=KEY` for the grouped view. Repeat `device` and `group` to select keys. Supply `level=program` for configuration totals, or `level=kernel` for launches. The viewer defaults to Program. Statistics default to the headline groups for each device and include whole-run progress. Summary and pairs default to all groups. An explicit group filter counts the selected devices’ reported work in those groups. Declared but unwritten work can only be counted when all groups of an attempt are included.

A summary returns `{project, run, summary}`. Device groups carry the source device, original group key and physical attempt key as a fourth entry. Plot tuples include the source axis metadata for point details. With multiple devices, `summary.speedup` holds a scatter sample, the baseline and exact statistics as defined in the [viewer guide](../README.md#device-attempts-in-hosted-reports). Pass `baseline=DEVICE` to override the first selected device. For zoom, `pairs` pages all observations or, with `chart=speedup`, all matched ratios. Continue with the previous page’s `next` as `offset` and its opaque `revision`. A changed snapshot returns 503 so the client can restart.

Grouped responses always recheck membership under repeatable read. The latest attempt is labeled partial until the first completed attempt, including when it fails or goes idle. Numeric observations retain the physical viewer’s pairing semantics. Status controls progress separately. The cache key covers the project, logical run, selected device/group identities, chart type, baseline and level. The revision covers each contributing measurement and progress attempt id and revision. A completed attempt can acquire a newer sibling, so logical URLs remain revalidated.

Each run, resource and level has at most 256 cache slots. The first byte of the selection hash chooses a slot. Only a full digest match can serve data, so collisions cause misses. While actively polling the same attempts, summaries and card projections may trail by the summary refresh interval. With platform background execution, cold cards answer pending and due updates share the existing lease. Attempt changes, completion, and zoom pages require current data. Cold project statistics use the same comparison and ranking functions as charts and omit the chart samples and weighted distribution. Program accumulation streams launch batches through the same accumulator used for physical reports.

### Physical reports

Every endpoint is a Netlify Function under `/api/v1/` that returns JSON. `v1` is the format version: a constant in `site/model.js` shared by the Functions and the viewer, bumped whenever `buildSummary` or any response shape changes. A change to the summary alone bumps `SUMMARY_FORMAT` (same file; now `12`; `2` added `point_progress`, `3` chose the CDF's `log` ignoring exact matches, `4` added the samples' `launch` and the plots' kernel, `5` added `weighted`, `6` ordered its benchmarks by decreasing error, `7` replaced its series dots with a box plot per benchmark, `8` made the box over launches and added their count, `9` added `weighted_top` and each benchmark's counts beyond the trimmed axis, `10` added each unit's `pearson` and the ranks of its scatter sample, `measured_rank` and `simulated_rank`; `/pairs` likewise has `PAIRS_FORMAT`, now `2`) instead: the viewer sends it as `format=` on summary requests, so an immutable completed-run summary of an older format is never reused from the browser cache, and it is part of the summary cache key. The Function rejects another `format` with `400` and serves the current one when `format` is absent. Plot pages work the same way with `PLOTS_FORMAT` (now `4`; `2` paged charts and added `chart`, `3` added launch-ordinal charts, `4` sums launches into rows, adds `kernel`, `totals`, `promote` and `raw`, and removes launch-group and launch-ordinal charts), except that `format` is required: a request without it comes from an older viewer whose offsets count plots, so it also gets `400`. The manifest needs no marker because it is never cached (its chart counts changed meaning in the same step). Data requests carry `rid=<run id>` from the manifest (optional for `/stats`, whose answer names it). When a request reaches the database, the Function returns `409` if `rid` is not the current id of `key` (the run was deleted and imported again).

| Endpoint (under `/api/v1/runs`) | Returns | Used for |
|---|---|---|
| `/` | `[{key, title, short_label, state, status, ended, progress, updated_at}]`, newest first | legacy unfiltered run list |
| `/?project=KEY` | `{project: {key, name}, runs: [...]}` | project run list |
| `/{key}` | manifest (below) | header, progress, tabs, benchmark pagination, live polling |
| `/{key}/summary?rid=&scope=&format=` | summary of one scope: `overview`, `group:<id>` or `groups:<id>,<id>,...` (below) | summary section, benchmark-wide error |
| `/{key}/stats[?rid=]` | `{rid, key, state, status, ended, revision, updated_at, group_keys, summary: {revision, computed_at, count, stats, percentiles, scatter: {<unit>: {stats, pearson}}, groups, point_progress, program_progress}}`, or the same without `summary` and with `pending: true` (below) | project page run cards and trend |
| `/{key}/pairs?format=2&rid=&scope=[&offset=&revision=]` | `{rid, key, scope, revision, state, computed_at, min_interval, count, relabeled, groups, series, pairs, benchmarks, plots, samples, offset, next}`: one page of every comparison of the scope | zoomed summary charts in the expanded view |
| `/{key}/plots?format=4&rid=&group=&benchmark=&offset=&limit=[&promote=P][&raw=1][&after=CURSOR][&all=1][&links=1]` | `{revision, total, plots: [{id, chart, non_scaling_params, kernel, rows: [row], totals}], next}` | series pages inside one benchmark card; export (`raw=1`) |
| `/{key}/points/{plot}/{x}?rid=[&launch=K]` | `{revision, point}`: one full `data.json` point and the revision it was read at (`launch` is required for, and only for, a launch plot) | point details opened from a summary chart |
| `/{key}/launches/{plot}/{x}?rid=[&after=K]` | `{revision, rows: [point], next}`: the launches of a launch plot at `x` in index order, at most 1,000 a page and within the 4 MB page budget (one launch always fits), read 250 at a time; `next` is the last index of the page when more follow | the launch list of a sum's point details |

`/api/v1/projects` returns `[{key, name, runs}]` for the homepage. Plot pages requested with `links=1` include a `chart_key` string per plot. The database generates this exact JSON token: a plot's parameters, or `[parameters, kernel]` for a launch plot, or, with `promote=P`, `[parameters without P, kernel or null, P]`. Equivalent JSONB numbers share a token regardless of their scale or which plot supplies it. Send the unmodified token as `locate` to get the chart's current `{index}`. To find the chart of a point instead (the hosted viewer's jump from a summary point), send `point=[plot, x]` as JSON, where `plot` is the plot id that the summary sample names for the point (`samples.plot`): it answers `{index, chart_key}` of the chart that holds that visible plot of the run's group and benchmark (`x` is checked but does not select the chart; the viewer sends no `promote`, so it opens the plot's own chart). Plot ids are exact and run-scoped, unlike decoded parameters, whose large integers a browser rounds; a plot of another run is not found. It answers `404` when there is none and `400` unless the token is a non-negative safe integer and a finite number. Like `locate`, these answers are never cached. `links=1` separates these pages from immutable responses already cached by older viewers and CSV clients.

HTTP caching: only data responses whose URL carries `rid` (`summary`, `pairs`, `plots`, `points`) may be `Cache-Control: public, max-age=31536000, immutable`, and only once the run is `completed`; such a URL names a historical run, so it stays valid after the key is reused. Data responses about `running` and `failed` runs are `no-cache`, and `/stats`, which also states the run's current state, is always `no-cache`. `/runs` and the key-only manifest are **always** `no-cache` with an ETag and `304`, also for completed runs, so a deleted and reimported key is picked up. The manifest's ETag is `"<run id>-<revision>-<updated_at>"` (data writes increment `revision`, a heartbeat changes only `updated_at`); `/runs` uses a hash of its body. The viewer derives staleness from `updated_at` (§6).

### Manifest

```json
{
  "id": 7, "revision": 418, "state": "running", "status": "running", "ended": null,
  "updated_at": "2026-11-25T16:20:00Z",
  "project": {"key": "mgpusim", "name": "MGPUSim"},
  "report": {"title": "MGPUSim calibration", "description": "", "live": true,
             "groups": {"mi300x": {"name": "AMD MI300X"}}},
  "group_ids": {"mi300x": 3}, "group_order": ["mi300x"], "benchmark_keys": ["polybench_fdtd2d"],
  "progress": {"total": 450000, "completed": 212000, "running": 32},
  "benchmarks": {"polybench_fdtd2d": {
    "scaling_param": "size", "promote": "tmax", "display_level": "program",
    "params": {"size": {"unit": "cells"}, "tmax": {"unit": "steps"}},
    "values": {"mi300x": {"name": "MI300X kernel time", "unit": "ns", "role": "hardware_measurement"},
               "mgpusim": {"name": "MGPUSim kernel time", "unit": "ns", "role": "simulator_output"}}}},
  "plots": {"mi300x": [[0, 1184]]}
}
```

`report`, `progress`, and `benchmarks` have exactly the `data.json` shapes (the benchmark above is valid `data.json`), with `report.live` derived as `status = 'running'` (Run status, below). Because JavaScript reorders numeric-looking object keys, order travels in arrays: `group_order` lists groups with visible plots, and `plots[group]` lists `[index into benchmark_keys, visible plot count]` (the chart count without promotion; below) for each benchmark of the group, both by first appearance (minimum visible plot id; plot ids follow `data` order, because import and `put_points` insert new plots in array order). Parameters are emitted in `cr.params.ordinal` order and series in id order, both declaration order. The hosted viewer uses these arrays. The file viewer keeps `indexReport`'s current order (`site/model.js:251-275`), which differs only when a plot's first row is invisible and a later one visible. The manifest grows with groups × benchmarks, not with points; §3 bounds it.

The viewer applies `promote` and `divide_by_x` defaults at the benchmark card's level when it matches `display_level`, or at both levels when the field is absent. When the selected parameter matches `promote`, optional `promote_breaks` supplies one or two inclusive upper bounds for splitting the numeric axis. These settings leave the plot API and summary calculations unchanged.

Migration `20261225144500_display_level.sql` adds nullable `display_level` and `promote_breaks` columns. Writers may omit `display_level`, `promote_breaks` or `divide_by_x` when reopening a run to preserve the stored values. Each supplied value must match the original declaration.

### Run status

A run shows one of two statuses, worked out whenever it is read; the stored `state` and the database are unchanged (no migration, no scheduled job). `runStatus` in `site/model.js`, with `RUN_IDLE_MS` (24 hours), is the one place the rule lives; the API applies it at request time and adds `status` and `ended` next to the stored `state` on every run it returns (the run list, the manifest and `/stats`):

- `status: "running"`, `ended: null`: stored `running` and `updated_at` less than 24 hours ago.
- `status: "finished"`: everything else, with `ended` saying how: `"completed"` or `"failed"` as stored, or `"stale"` for a stored `running` run whose `updated_at` is 24 hours old or more.

`updated_at` is the run's last write: `put_points` (every point write), `finish_run`, `open_run` when it creates, changes or reopens a failed run, and `heartbeat`. A heartbeat is no data, but it means the writer is alive, so a heartbeating run stays running; a run whose writer died stops heartbeating at about its last write. A stale run that gets a new write (a re-run job's points or heartbeat) shows running again by itself; `open_run` of an unchanged running run does not touch `updated_at`, so such a run shows running from its first write. A failed run reopened by `open_run` is running at once. The viewers show only these two statuses (`running`, `finished`, never a red failed badge); a finished badge's tooltip says "Workflow finished normally" (completed), "Workflow reported a failed job" (failed) or "No new data since <local time>" (stale), and a running one's "Last data <local time>". A viewer given a run without `status` works it out with the same function (`withRunStatus`).

Everything that decides caching, polling or recomputation still reads the stored `state`, since the derived status is only a display: immutable HTTP caching and final summary records need `completed`, the one state no write can leave (`open_run` refuses a completed run, while a failed or stale one can be reopened and written); the summary cache's background refresh and the viewers' manifest and `/stats` polling need `running` and an `updated_at` within `STALE_MS` (30 minutes), so a stale run is no longer polled long before it shows finished. Only `report.live` in the manifest, which drives the header badge and the progress card, follows `status`.

### Plot pages

**Charts.** The viewer pages charts, not plots. Each visible plot is its own chart unless the request names `promote=P`, a declared parameter of the benchmark other than its scaling parameter (else `400`): then the plots whose `params` without P and whose `kernel` are equal share a chart (README, "Promotion"). A chart is named by its smallest plot id. Manifest counts (`plots[group]`) count plots; `total` counts the request's charts, and `offset`/`limit` page charts by that id. The response lists plots, each with its `chart`, its own `params` and `kernel`, and its rows. The viewer computes slopes from these rows (`promotedRows` in `site/model.js`), so a promoted page is an ordinary page with other chart boundaries.

**Rows.** A row is a chart row: per plot and `x`, `launchSum` (`site/model.js`, the one definition of the sum, which the Function imports) over every point of the plot at that `x`. A point without a launch is its own row. For launches, each series is their sum, or `null` when any launch lacks a finite value for it, with a representative `statuses` entry and `launches: {count, unavailable, marks}` counting the launches and their statuses; queued launches are read too, since they make a sum unavailable. `marks` lists, per series, each drawn state as `[state, symbol, launches, reasons, others]`: its exact launch count, its reasons with their launch counts among the series' first `SUM_REASONS` (3) distinct (state, reason) pairs, and the number of launches with other reasons; the full reasons stay in `/launches`. A reason is at most 1,000 bytes, at most 6,000 escaped, so a row of 64 series stays under 1.6 MB. Launches without a value or a drawn status are counted under the state `unavailable` when any series has a value or a drawn status at that `x`, so a missing sum is always marked. The sum is built incrementally across batches (`launchAccumulator`), so neither its size nor the Function's memory grows with its launches. A row that draws nothing (the `indexReport` row filter) is left out. Each plot entry carries `totals`: per unit, `[count, sum of absolute errors, max absolute error]` over the comparisons of every point read for this response, whether or not its sum draws, so chunk totals merge exactly into the chart's error statistics, which use every launch individually (a plot entry may then have no rows). With `raw=1` (the CSV; not combinable with `promote`) rows are the drawn points without a launch and every launch of the page's plots, ordered by `x` then launch index, and there are no `totals`.

Netlify buffers a Function response up to 6 MB ([Functions defaults](https://docs.netlify.com/build/functions/configuration/#default-values)). `plots` returns one page (`offset`, `limit`) of visible charts of one group and benchmark ordered by chart id, with every plot of those charts in id order, each with its rows ordered by `x`. The cursor names a plot and an `x` in that order (`PLOT:X:INDEX` with `raw=1`, the index empty without a launch), so a chart of many plots continues like a single plot; a summed chunk ends after a complete sum. The viewer accepts a page only when all its chunks report one `revision`; otherwise it reads the page again (up to three times), because a write between chunks could move plots between charts. A retry restarts the same page query (same `offset` and `limit`, no cursor); it does not refresh the manifest, whose polling runs independently, so a page whose chart count changed is reconciled on the next manifest poll. A chunk stops at **4 MB**, 20,000 rows, or (summed pages) before a sum, drawn or not, that would read past 200,000 points, and returns `next`, which may follow a sum that drew nothing (a chunk may then have no rows); the client fetches the rest of that plot before rendering. The byte budget applies to the first row too: one point is bounded (§3), and so is a sum, so one row always fits; one sum is read whole however many launches it has (Rodinia Gaussian has about 8,000 at one `x`), and its launches are listed only on request (`/launches`). Points are read 256 per query (both summed and raw pages), so a Function buffers at most one batch of bounded points beyond the response; the remaining worst case is one batch of 256 points of 64 series with 1,000-byte reasons (about 16 MB of raw rows, plus the response). With `all=1`, `group` and `benchmark` are optional and the endpoint returns every plot and row, invisible ones included (§6).

Each chunk is read in one snapshot and carries the run `revision` it was read at. If a later chunk of a page has a different revision than the first, the viewer discards the partial page, refetches the manifest, and retries. Plot pages are not pinned to the summary's revision; the summary's freshness is independent (below).

### Summary

The summary Function computes what the summary section and benchmark-wide error show today. It imports the pure functions of `site/model.js`, which has no imports and no DOM use (`site/model.js:1`; verified to load in plain Node): `comparisonPairs` (line 1), `errorStats` (56), `rankStatistics` and `rankingStats` (88, 161), `preferLogScale` (186). Logic that now sits in components moves there too: the Overview relabeling and percentiles (`site/Charts.jsx:503-545`), the scatter statistics and default scale (`site/Charts.jsx:468,477`), and the CDF default scale (`site/drawing.js:350`). `buildSummary` in `site/model.js` assembles the hosted summary format from them with the sampling rules below; only the Function calls it. The browser shares the statistics helpers, not the summary assembly. The file source still computes its summary in the component from every pair, so the offline viewer keeps full-resolution charts. The hosted viewer decodes the summary format with `summaryCharts`.

**Read**, in one `REPEATABLE READ READ ONLY` transaction, so revision, series metadata, and values come from one snapshot:

1. The run's `id`, `state`, and `revision` by key, and its groups, benchmarks, and series (the pairing rules read roles and units).
2. **One row per point** of the scope's groups: group, benchmark, plot, `x`, and the values of the benchmark's role-tagged series aggregated in SQL into one array in series-id order. The scan uses the §3 `points (group_id)` index and observations by primary key. At about 50 bytes per row, a 450,000-point run is **about 20–25 MB on the wire** (unaggregated, one row per observation, it would be about 50 MB).
3. `non_scaling_params` of the sampled plots only.

**Scopes.** `overview` covers the run's headline groups, or every group when none is headline. `group:<id>` covers one group and `groups:<id>,<id>,...` an explicit subset. A set of groups has one canonical name (`canonicalScope` in `site/model.js`, used by the viewer and by both reads of the Function): `group:<id>` for one group, else `overview` for all groups of a run without headline groups, else `groups:` with the ids in increasing order. In a run with headline groups, `overview` is thus only a request: several headline groups are stored as `groups:<ids>`, a name that says what it covers even if another headline group is declared later. The name is the cache entry, the response's `scope`, and the scope the viewer requests, so every spelling of a set shares one entry and warm hits avoid the database. A run with one declared or one headline group therefore has its Overview under `group:<id>`, with the full group payload. The Function answers `400` for a malformed scope and `404` for an unknown group id. A run has at most 16 groups and thus up to 65,535 subsets, so explicit subsets exist only for runs with at most 6 groups (`MAX_SELECTABLE_GROUPS`), at most 63 scopes; in larger runs any other than the default set and all groups (the run page's Overview) answers `400`, and only those two and the group scopes exist. Curves are labeled per group whenever a scope of several groups has comparisons in more than one. `point_progress` covers the whole run in every scope.

**Exact over all comparisons**, never reduced: comparison count; average and maximum error; P50/P90/P95/P98; per unit, Kendall's τ-b, pairwise ordering accuracy, Spearman's ρ, and error statistics, Pearson's r of log10 and of raw values, and the average ranks of the sampled comparisons' measured and simulated values among all comparisons of the unit; per benchmark (group scopes), comparison count and error statistics; and every chart's default axis scale (`preferLogScale` over all data).

**Sampled deterministically**, per scope:

| Chart | Limit | Rule |
|---|---|---|
| S-curve (signed error by rank) | 1,500 points | ranks 1 and N, plus evenly spaced ranks |
| Error CDF (absolute error) | 1,500 points | smallest and largest, plus evenly spaced ranks |
| Scatter, per unit | 3,000 points | the 1,000 largest absolute errors, the minimum and maximum of actual and prediction, then evenly spaced comparisons ordered by actual |
| Rank card, per unit | the scatter's | the scatter's sample, each point with its exact measured and simulated ranks |

Sampled charts say so ("3,000 of 212,000 comparisons shown").

```json
{
  "rid": 7, "key": "mgpusim.mi300x.2026-11-25-434ad66", "scope": "group:3", "revision": 418,
  "state": "running", "computed_at": "2026-11-25T16:20:05Z", "min_interval": 60, "count": 212000,
  "relabeled": false,
  "groups": [[3, "mi300x", "AMD MI300X"]],
  "stats": [["Average error", "18.2%"], ["Max error", "412%"]],
  "percentiles": [["P50", "9.81%"], ["P90", "41.0%"], ...],
  "series": [["mi300x", "MI300X kernel time", "ns"], ["mgpusim", "MGPUSim kernel time", "ns"]],
  "pairs": [[null, 0, 1]],
  "benchmarks": ["polybench_fdtd2d"],
  "plots": {"17": [0, 0, {"tmax": 10}, "fdtd_step_kernel1"]},
  "samples": {"plot": [17], "x": [64], "launch": [3], "pair": [0], "actual": [57889], "prediction": [79339]},
  "scurve": {"sample": [0], "rank": [118000]},
  "cdf": {"log": true, "sample": [0], "rank": [160500]},
  "scatter": {"ns": {"log": true, "count": 212000, "sample": [0], "stats": [["Kendall’s τ-b", "0.912"], ...],
    "pearson": [0.9731, 0.9412], "measured_rank": [118000.5], "simulated_rank": [131204]}},
  "benchmark_stats": [[0, 212000, [["Average error", "18.2%"], ["Max error", "412%"]]]],
  "weighted": [[0, 14.71, [[0, 14.71, 2, 3, 9.81, 9.81, 14.71, 9.81, 19.6, [], 0, 0]]]],
  "weighted_top": 19.6
}
```

`samples` holds the union of the three samples in columns, and the charts index into it. A sample carries what click-through needs (`plot`, `x`, `launch`, `pair`; `launch` is the launch index, null without one) and, through `plots` (`[group index, benchmark index, non_scaling_params, kernel]`, kernel null for points without a launch), what hover needs (`PointDescription` reads `point.launch`). The full point is loaded on selection. Group indices refer to the summary's own `groups` array (`[id, key, name]` from the same snapshot, in id order), never to the manifest's `group_order`. `series` entries are `[key, name, unit]`. `pairs` lists each comparison once as `[group index, reference series index, simulated series index]`, where the series indices refer to `series`. The group index is `null` unless `relabeled` is true. That happens only in a multi-group Overview, where the same comparison in different groups is a separate curve, as today. `benchmark_stats` entries are `[benchmark index, comparison count, statistics]`, so each benchmark key is serialized once. Per unit, `scatter` has `stats` (the ranking statistics, then the error statistics; `/stats` serves exactly these), `pearson`, `[r of log10 values, r of raw values]` over every comparison of the unit (`pearsonCorrelations` in `site/model.js`; null for fewer than two comparisons or zero variance; the log one skips non-positive values, which pairing already excludes), and, parallel to `sample`, `measured_rank` and `simulated_rank`: each sampled comparison's average rank (ties share it, `averageRanks`) among all `count` comparisons of the unit, one sort per unit and side. The rank card draws the scatter's sample at the one-based ranks on both axes; the file viewer ranks its comparisons with the same functions, and a summary without these fields draws no rank sample and no Pearson entries. `weighted` (README, "Weighted accuracy"; `weightedAccuracy` in `site/model.js`, which the file viewer uses too) has one entry per group of the scope with comparisons, `[group index, weighted error, benchmarks]`, each benchmark `[benchmark index, error, series count, launch count, q1, median, q3, lo, hi, outliers, above, below]` in decreasing error (ties by benchmark key). `error` is the weighted mean; the rest is the box plot (`boxStats`) of the absolute errors of its launches, every comparison of each launch (a point without `launch` is one), unweighted, so the weighted error may lie outside the box: the quartiles interpolated linearly (numpy's default), the whiskers `lo` and `hi` at the least and most launches within 1.5 IQR of the box, and the launches beyond as `outliers`, ascending. `above` and `below` count, exactly over every launch, those beyond the chart's trimmed axis: above `weighted_top`, and below 1% (`WEIGHTED_FLOOR`, exact matches included). `weighted_top` (`weightedTop`, null without comparisons) is the CDF's trimmed edge over every launch error of the scope (`cdfTrim`'s rule: the farther of `TRIM_FLOOR`, 100%, and the `CDF_SHARE`, 98th, percentile by `rankQuantile`, never past the greatest error), raised to the highest Q3, benchmark dot or weighted error so that it never cuts a box or a dot, and rounded up to four significant digits; the file viewer computes the same with the same functions. Everything is exact over every launch (one sort per benchmark), except that a benchmark lists at most `outlierDots(columns)` outliers, `OUTLIER_DOTS` (200) or fewer when the scope has more than 100 benchmark columns (`OUTLIER_DOTS_TOTAL`, 20,000 dots in all; the floor of 2 per column wins, so above 10,000 columns the total is a soft target, at most 2 per column), chosen by rank: evenly spaced, always the least and the most. The file viewer draws the same. Errors have four significant digits, but a box value or outlier stays on its own side of `weighted_top` and of 1%: if rounding would carry it onto or across one, it becomes the nearest four-digit value on its side (the next one above `weighted_top`, `weighted_top` itself, or 0.9999), so the chart draws a launch exactly when its counts leave it inside. The Function groups a run's plots into series by `(group, benchmark, params)` in the same snapshot (`min(id)` per parameter set), so all kernels of a parameter set form one series. A column of the chart links to its benchmark only; there are no series links.

**Byte budget: 2 MB serialized**, well under the 6 MB buffered limit. Worst cases follow from the §3 limits, with JSON escaping at most doubling a key, name, or unit (no control characters): `benchmarks` ≤ 1,000 × 403 bytes ≈ 400 KB; `benchmark_stats` ≤ 1,000 × ≈ 110 bytes ≈ 110 KB; `groups` ≤ 16 × ≈ 830 bytes ≈ 13 KB; `series` ≤ 32 × ≈ 930 bytes ≈ 30 KB; `pairs` ≤ 16 groups × 1,024 × ≈ 12 bytes ≈ 200 KB; per-unit statistics ≤ 32 × ≈ 440 bytes (with `pearson`) ≈ 14 KB; totals and percentiles ≈ 1 KB; `weighted` ≤ 1,000 columns × ≈ 80 bytes plus at most 20,000 outliers × ≈ 9 bytes, plus each column's `above` and `below` counts (≤ 16 bytes) and one `weighted_top` (≈ 25 bytes), ≈ 260 KB + 16 KB in a group scope, and in an Overview of 16 full groups (which has no `benchmark_stats`) ≤ 16,000 × 80 bytes plus 32,000 outliers × 9 bytes plus 16,000 × 16 bytes of counts ≈ 1.55 MB + 0.26 MB. Values kept on their side of an edge still have four digits. The ranks travel with the scatter sample, at most 3,000 × 2 × ≈ 8 bytes ≈ 48 KB per unit, and halve with it; on a synthetic one-unit scope of 500,000 comparisons the full-limit summary grew from 289 KB to 333 KB, and computing it from about 1.07 s to 1.26 s (local Node 26). The exact part is therefore under 1 MB in a group scope, leaving room for samples, but up to about 2.5 MB in that largest Overview, over the budget: such a scope answers `500` (below). The Function measures the complete response, including the envelope and the parameters of the sampled plots, which it reads in the same snapshot. If the response does not fit, it halves every sample limit and samples again. At limit 0 only the exact part remains, which fits by construction except in the largest Overviews above. If a response still exceeds 2 MB (the invariant is broken), the Function returns `500`, logs an error, and caches nothing. Sampling is deterministic and never changes the exact part.

**Program progress.** Each summary includes `program_progress` with the same fields and state precedence as `point_progress`. It groups simulator observations across all calls by group, benchmark, normalized fixed parameters and scaling value. Numbered legacy launch labels are removed using the same rule as Program totals. A configuration completes only when all recorded simulator observations succeed. Producers must publish all launches together or register pending launches. When the producer separately declares `points`, its `total` is the planned configuration count and any shortfall is queued.

**Point progress.** `runs.progress` is written only by `open_run`, `put_points` from the one progress writer, and `finish_run` (§4), so during a run with many parallel writers it stays at its initial value. Every summary therefore carries `point_progress: {total, completed, running, failed, queued}`, counted over **all points of the run** (not only the scope's groups, so the progress card does not change with tabs) in the summary's snapshot and cached with it. A point counts once, by the observations of its benchmark's `simulator_output` series, a missing observation counting as queued: **failed** if any has a state other than `queued` or `running` (also when it has a value), else **running** if any is `running`, else **completed** if every one has a value and no state, else **queued**. Points of benchmarks without a `simulator_output` series are not counted. When the stored `progress` declares `points` (the expected number of points of benchmarks with a `simulator_output` series, i.e. of the points counted here; set by the producer at `open_run` and kept by `finish_run`), points not yet written count as queued: `total` is the larger of `points` and the counted total, and `queued` gains the difference when `points` is larger. Without `points`, producers that write a point only once it has results keep `queued` near 0 and `total` growing; a producer that pre-writes points with simulator state `queued` makes `total` the whole run. On a synthetic 456,000-point run (local Postgres 17; 2 groups, 100 benchmarks, 3,000 plots, one simulator series) the counting query takes about 0.16–0.24 s, against about 0.45 s for the summary's point read, with the §3 indexes only.

### Summary cache

Rule: compute only on request, and recompute only when new data has arrived and the cached result is at least `SUMMARY_MIN_INTERVAL` old. That is one Netlify environment variable (default 60 s) set from the plan-tier answer (§8): 60 s if the tier's database egress allows it, about 10 minutes on Free. The tier gate changes this value, not the design. Nothing is computed on write. A live record that is due is answered at once and recomputed after the response (`context.waitUntil`, [Functions API](https://docs.netlify.com/build/functions/api/)) by the one holder of a short lease per record; there are no other background jobs or locks.

Each scope has one record in the site-wide Netlify Blobs store `getStore({name: "summaries", consistency: "strong"})` under `v1/summary<SUMMARY_FORMAT>/<run id>/<scope>` (the canonical scope; entries of older formats are ignored) ([Netlify Blobs](https://docs.netlify.com/build/data-and-storage/netlify-blobs/); Functions use it without configuration; keys ≤ 600 bytes, metadata ≤ 2 KB). The value is the response body; the metadata is `{key, revision, state, computed_at}`. Step 1 reads the record of the requested scope; when that is not the canonical name, step 2 resolves it in one snapshot with the revision and then reads the canonical record. A live run can declare groups meanwhile, so a record newer than that snapshot is not used: the computation (step 4) resolves the scope again in its own snapshot and starts over (at most three times) if the name changed. A live response carries `ETag: "<rid>-<scope>-<revision computed at>"` and answers a matching `If-None-Match` with `304`.

On each request the Function:

1. Reads the record. If it is `completed` and its `key` matches the request, returns it without touching the database. Only such a **warm** hit avoids the database; a completed run with no record computes its summary (step 4).
2. Otherwise reads the run's state and revision. If the record's revision is current, returns it.
3. Otherwise, if the record is older than that revision and the run is `running` or `failed`, returns it, except an `overview` record to a request that names the groups, which the record may predate; the body states its `revision` and `computed_at`, and the viewer shows "summary as of …". If the record is at least `SUMMARY_MIN_INTERVAL` old and the run is one the viewer will still poll after a refresh (`running`, with `updated_at` within the last 25 minutes: `STALE_MS` in `site/model.js`, the 30 minutes after which the viewer stops polling, less a 5-minute `POLL_MARGIN_MS` so at least one poll follows a refresh of about 10 s), the Function also starts one **background recomputation** before answering (below), so the answer never waits for a computation; for a run the viewer no longer polls or may soon stop polling (`failed`, or `running` but quiet for 25 minutes), which would keep a stale answer, it computes before answering (step 4).
4. Otherwise computes, writes, and returns: when there is no usable record (the first request of a scope, or a record newer than the snapshot), when the record of a run the viewer no longer polls is due, and when the run is `completed`. Requests after a run becomes `completed` bypass the interval until the final summary is stored, so the viewer's final request gets the exact final summary, never a stale live one; overlapping requests may each compute it. These synchronous computations take no lease: a first request does not wait for another instance's.

**Background recomputation.** It runs after the response under `context.waitUntil`, which keeps the Function alive until the work ends, within its execution limit (`handleApi` takes it as `waitUntil`; without one, step 3 computes before answering as in step 4). It first takes the record's lease: a Blobs entry `v1/lease/<record key>` holding `{expires}`, written with `onlyIfNew`, or, when its `expires` has passed, replaced with `onlyIfMatch` on the ETag read, so of concurrent takers exactly one wins. The lease lasts **60 s**, the synchronous Function limit: a holder cannot outlive its lease, so there are never two live holders, and the lease of a crashed computation (about 10 s in production) frees within a minute. Requests that find the lease held answer with the record and start nothing. The holder rereads the record and stops if it changed since the request read it (another holder finished meanwhile); otherwise it computes and writes like step 4, conditionally on the record it reread. It then releases the lease by overwriting it with `{expires: 0}` under `onlyIfMatch` on the ETag its own write returned, so a lease taken over after expiry is left to its new holder; a lease write that returns no ETag is logged and left to expire, without computing. Errors are logged, release the lease, and never affect the response already sent. The viewer converges unchanged (§6), because it keeps polling these runs: a stale body keeps its old `computed_at`, so the next manifest poll that shows newer data re-requests it, and once the background write lands the next request returns the new revision. Convergence depends on that polling, which is why runs the viewer stops polling compute synchronously.

The write uses `onlyIfMatch` with the ETag read in step 1 or 2 (or `onlyIfNew`), so an older computation never overwrites a newer record. If a completed run's write loses, the Function rereads the record: it returns a stored completed result for the same revision, or conditionally publishes its own if the stored revision is older. A lost write for a `running` or `failed` run is dropped; the record catches up after the next interval. **A running run's record is recomputed by at most one background computation at a time per scope** (its lease); only synchronous computations (a first request, a due record of a run the viewer no longer polls, a completed run) may still be duplicated by concurrent requests, bounded by the number of concurrent viewers, which is small. A `failed` run is not terminal (`open_run` can reopen it), so its summary costs one small query per request and follows the interval like a live run.

### Stats

A project page shows a card per run (§6) that needs about 1 KB of the overview summary, so `/stats` returns only that: the run's current `state`, `status` and `ended` (Run status), `revision` and `updated_at` and its group keys in declaration order (`group_keys`, the manifest's `report.groups` keys), taken from the snapshot in which `cachedScope` judged the record (so a record behind the run always comes with the newer `revision`, and the card keeps polling), and under `summary` the overview summary's `revision`, `computed_at`, `count`, `stats`, `percentiles`, `groups`, `point_progress`, `program_progress` and, per unit, the `stats` of `scatter` (entries and order unchanged) and, after them, its `pearson` (`[log, raw]`), without its sample or ranks. A summary without `pearson` projects `{stats}` alone; the summary cache's `SUMMARY_FORMAT` (10) already keeps such older records from being served, so `/stats` needs no format of its own. Project cards and the progress trend use `program_progress` across all groups. The viewer passes `summary` and `group_keys` to the same `runStats` as before. A card's Ranking region shows Spearman's ρ, pairwise accuracy and Pearson r (log) with the raw r in small parentheses, and the trend's Ranking panel adds Pearson r (log) as a third series; like Spearman and Pairwise, both take a run's only unit (a run with several units has a value per unit on its card and none in the trend), and a missing value shows — on the card and leaves a gap in the trend. When the summary is not answered from that snapshot (a completed record served without the database, or a value computed in its own snapshot), the fields come from a first query of the run row and its group keys, made before the cache lookup, if its state and revision are the summary's, and otherwise from the same query repeated after it, so the envelope is never older than the summary. The first query also names the run id when `rid` is absent. `rid` is optional; a given one that is not the run's id answers `409`, as does a run replaced between the two reads. On a synthetic 456,000-point run with one unit (local Postgres 17) it is 728 bytes and takes about 8 ms warm, against the 26 KB manifest and 611 KB overview summary (about 55 ms) that the cards read before; a cold request answers pending in about 20 ms while the background computation takes about 2.2 s. Each further unit adds a few hundred bytes (Pearson about 45 of them).

It is backed by the summary's `overview` record (the same `cachedScope`, key and lease; there is no separate record) and follows the summary cache with one difference: **it never computes before answering** when `waitUntil` is available. A record of the current revision, a completed run's final record, a record younger than `SUMMARY_MIN_INTERVAL`, and a due record of a run the viewer will poll (step 3: `running` and updated within `STALE_MS` less `POLL_MARGIN_MS`; recomputed in the background) are answered from the record. Wherever the summary would compute first (step 4: no record yet, a completed run whose final record is not stored, or a due record of a `failed` or quiet run), `/stats` instead starts the background recomputation (same lease, same reread-and-stop rule; with no record seen, it stops if one appeared) and answers `pending: true` with the run's state. The rule is that a non-pending answer is either current or one the card will poll past, with one exception: a record younger than `SUMMARY_MIN_INTERVAL` is answered as the summary answers it, so if its run then fails or goes quiet the card keeps that record for the visit; the card polls pending answers (§6), and the background write, final for a completed run, ends them. Without `waitUntil` (local serving) it computes before answering like the summary. A background computation that fails is logged and retried by the next poll; a card stops after about three minutes of pending answers.

### Pairs

Summary charts are sampled (above), so an expanded chart zoomed into a dense region would show few points. `/pairs` returns **every comparison** of a scope so the viewer can resample the visible part (§6). It reuses the summary's read (`readScope` in `netlify/lib/api.js`, one `REPEATABLE READ` snapshot) and its pairing: `buildPairs` and `buildSummary` in `site/model.js` share `scopePairs` (`comparisonPairs`, Overview relabeling, and the series, pair, benchmark, and group tables), so "paired" has one definition and `count` equals the summary's `count` at the same revision. The body uses the summary's encoding: `samples` holds all comparisons in `comparisonPairs` order (`plot`, `x`, `pair`, `actual`, `prediction` columns; signed error and unit follow from them and `pairs`/`series`), and `plots` gives `[group index, benchmark index, non_scaling_params]` for every plot they name, which point details and hardware-time bands need. `format` (`PAIRS_FORMAT` in `site/model.js`, now `1`) is required, as for plot pages.

**Paging.** Responses are split at **4 MB** (`PAGE_BYTES`), well under the 6 MB buffered limit. Every page is self-contained: the envelope and the comparison tables (bounded by §3 at under 1 MB), the next run of comparisons, and only the `plots` they name. `offset` is the index of a page's first comparison and `next` the next page's offset, or `null`. **These sizes are synthetic estimates, not measurements of a real run:** on generated data with v5.3.2-like values (about 27 bytes of columns per comparison and about 90 bytes per plot entry): 55,000 comparisons at 1.4 per plot (as in v5.3.2) are about 5 MB in 2 pages; 450,000 comparisons are about 14 MB in 4 pages at 150 per plot, and about 52 MB in 13 pages in the worst case of one comparison per plot. Splitting and serialization take about 0.1 s for 55,000 and 0.4–0.6 s for 450,000 comparisons on top of the summary's read (local Node 22). **Total budget: 64 MB** of serialized pages per scope (`PAIRS_MAX_BYTES`, which the environment variable of the same name can lower), counted with the same page byte accounting. Over it, the Function stops paging, stores a small `{too_large: true}` record in place of the pages (so later requests answer from the cache, like any record, without recomputing), and answers `413`; the viewer keeps the sample and notes "Full data too large; showing the sample".

**Caching.** The first request (no `revision`) follows the summary cache policy (the same code, `cachedScope`) except the background recomputation: a due pairs record is recomputed before answering. The viewer reloads pairs older than the summary it shows (§6), and a stale record replaced in the background while it pages would send its continuations into `503` restarts, so pairs, which load only on a zoom, keep the synchronous path: one Blobs record per run id and canonical scope under `v1/pairs<PAIRS_FORMAT>/<run id>/<scope>`, metadata `{key, revision, state, computed_at}`, recomputed only when the run's revision changed and the record is older than `SUMMARY_MIN_INTERVAL`, final once the run is `completed`, conditional writes, `409` for a replaced `rid`. The record holds all pages, and the request returns the first, naming the canonical `scope` and its `revision`. Continuations send that `scope`, `revision`, and an `offset` from `next`, and are served from the record without the database; if the record has moved to another revision meanwhile, they get `503` and the viewer starts over (at most three times). Responses of a completed run are immutable. Each continuation reads the whole record from Blobs (up to about 52 MB in the worst case above); storing pages as separate keys is deferred until that is measured to matter. Pairs at the summary's interval may be of a different revision than the summary shown during a live run; the viewer then ranks among the pairs' own count.

### Retention and deletion

Runs are kept until someone deletes them. At about 100 MB per run, the 5 GB storage cap of the Free tier (§8) holds about 50 runs, so on that tier old runs must be deleted. The team owner deletes a run by hand: `DELETE FROM cr.runs WHERE key = '...'` (everything cascades), then deletes every Blob key under `v*/<run id>/`. Immutable responses already in the CDN expire on their own.

## 6. Viewer changes and `data.json` compatibility

The viewer gains a data source interface with two implementations:

- **API source**, when the URL has `?run=KEY`. A query string keeps the relative-asset build working without rewrites.
- **File source**: today's behavior, in memory with `indexReport` and the shared statistics helpers, so `npm run dev`, `serve.py`, and static hosting keep working.

A build setting, `VITE_HOSTED=1`, is set only in the Netlify build (`netlify.toml`). The hosted root lists projects. The project and run URLs use query strings, and a run's breadcrumb takes its project from the manifest. Benchmark and chart fragments identify a device and the target within it; the viewer resolves pagination before scrolling. In the default build the root renders the file viewer from `./data.json`.

`Report` consumes the interface:

- Tabs follow `group_order` (groups with a non-zero visible plot count). With more than one group, Overview is selectable without waiting for a count, and shows an empty state if its summary has zero comparisons. Both viewers show one toggle per group above the Overview summary when the run has 2 to 6 groups, at least one of them headline (`site/OverviewGroups.jsx`): every group starts selected (the project page's cards and trend keep the default set of §5), at least one stays selected, and the choice lives for the page session. The selection determines the Overview's scope, and a summary is shown only for the selection it was requested for; with one selected group that is the group's scope. The file source keeps deriving tabs from `indexReport` (`site/App.jsx:244,285-286`).
- `Summary` and the summary drawings in `site/drawing.js` consume the summary object (exact statistics, sampled series) instead of the full pair list.
- An expanded hosted summary chart loads `/pairs` (§5) on its first zoom or pan, once per run id, revision, and scope for all its summary charts, and shows "Loading full data…" while it keeps drawing the sample. Each zoomed view then draws at most the sample's per-chart limit (1,500, 1,500, 3,000, 3,000) of the comparisons in view (`site/resample.js`), chosen by a fixed priority, so panning keeps the points that stay in view and zooming in only adds points: S-curve and CDF ranks in van der Corput order over the global rank (plus both extremes and one rank beyond each end of the view), scatter and rank card by the unit's extremes, then one of the largest errors for every two in a fixed pseudo-random order; the rank card selects by drawn position, its ranks recomputed over every comparison of the unit in the full data with the summary's functions. Ranks and cumulative shares count every comparison, and axes and hardware-time bands stay those of the sample, so a zoomed view magnifies the same chart; the CDF selects by drawn position, so errors below a log axis's floor (exact matches) count as at the floor. The one switch from the server sample to the full data may replace the points in view; stability holds between successive views of the same full data. **Revision rule:** the overlay draws the full data only when its `revision` equals the revision of the summary being drawn, so its comparisons, benchmarks, and groups are exactly the summary's and the manifest's. Pairs at the summary interval can be newer or older during a live run; the overlay then keeps drawing the sample, and when a summary update arrives while it is zoomed, it loads the pairs of the new revision (through the same once-per-revision loader) without another gesture and draws them once the revisions match; superseded responses are ignored. A response older than the summary (the pairs record trailing it within its interval) is dropped from the browser's cache and reloaded up to three times, after 2, 4, and 8 s, while the overlay stays zoomed on that summary; closing the overlay or a newer summary cancels the retries. Because revisions match, the S-curve's rank axis counts the pairs response, which equals the summary's `count`, while error and measurement bounds stay the summary sample's. The zoomed canvas drops only its own pinned details, and only when its drawn points change (not when the full data draws the same points). The browser keeps the pairs of only the latest (run id, revision, scope), by design, so revisiting another scope fetches it again. Reset returns to the server sample. On a failure the overlay keeps the sample and says so. Exact statistics and percentile tables never change. Inline charts and the file viewer never request `/pairs`.
- Benchmark cards take counts from the manifest, rows from `plots` pages, and benchmark-wide error from `benchmark_stats`.
- A sampled point's details show the sample's own values and derived metrics (error, rank, percentile). The panel also fetches `/points/{plot}/{x}` and merges the raw point only if its `revision` equals the summary's; otherwise it shows it separately, labeled as newer. A response for a selection that has since changed is dropped.

Polling, API source only:

- Poll the manifest every 10 s while the run is `running`, not stale, and the tab is visible; every 60 s after 5 minutes without a new revision.
- Stop once the run is stale (`updated_at` more than 30 minutes old; writers heartbeat every 5 minutes) and offer a manual refresh.
- On a new revision, refetch the visible `plots` pages.
- A project page requests `/stats` (§5 Stats) once per run, four at a time, and shows the card as soon as it answers, stale or not ("Statistics as of …"). It requests a run again every 10 s, naming the first answer's `rid`, while the answer is `pending` (the card keeps its loading placeholder and the trend chart its gap) or while its `summary.revision` is behind the run's `revision` and the run is `running` with `updated_at` within `STALE_MS`. It stops when the statistics catch up, when the run stops or goes quiet, and when the page unmounts or the run list changes. A timer armed on the first pending answer gives up after about three minutes (`STATS_PENDING_MS`): it aborts a request in flight (freeing its slot), the card shows "Statistics unavailable", and the run is not requested again. Every request is aborted after 30 s (`STATS_REQUEST_MS`) and then counts as failed. A `404` or `409` ends the run's requests in any state and shows the error. While pending, a timeout, a network error or a `5xx` is retried every 10 s under the same deadline (another `4xx` shows the error). After statistics were shown, any other failure keeps them and polling follows the normal rule; a failed first request shows the error. The project page does not watch tab visibility.
- After every manifest poll, including a `304`, re-request the active summary only if the manifest's revision is greater than the summary's **and** `computed_at + min_interval` has passed, so a run that only heartbeats still catches up. On observing `completed`, fetch the final summary once. On observing `failed` (at load or on a transition) with a manifest revision newer than the summary's, keep that revision as the target and arm one timer for the scope at `computed_at + min_interval` (at least 5 s away); while a response, including a `304`, is still behind the target, re-arm it at the next eligible time, and cancel it when the target is reached or the viewer leaves the run or scope. The manual refresh lets an open viewer discover a reopened run.

Progress and CSV, API source only:

- The hosted progress card follows the summary level, showing `program_progress` in configurations by default or `point_progress` in points for Kernel, with `started_at` from the stored `progress`; it keeps the newest one seen across scopes and shows a placeholder until the first summary arrives, or a static message when the summary request failed. The stored counts are not shown. The file source shows `data.json` `progress`, labelled in configurations. Both layouts show the unit (live caption, and the completed ratio otherwise).
- **Download CSV** in the header pages `plots` (48 plots a page, following continuations, four (group, benchmark) pairs at a time) over the manifest's `group_order` and `plots`, and saves `<run key>.csv` (UTF-8, RFC 4180 quoting, CRLF). It requests `raw=1`, so every launch is its own row. Columns: `benchmark`, `group`, `scaling_param`, `x`, `kernel`, `launch_index` (empty without a launch), then each non-scaling parameter name (union over benchmarks, first appearance in `benchmark_keys` then declaration order; empty where a benchmark lacks it), then for each series key (union, same order) `<series>`, `<series>_state`, `<series>_reason`. A header name (compared as written, after the formula protection below) already used by an earlier column gets the first free suffix `_2`, `_3`, … (a parameter `x` becomes `x_2`; a series `sim_state` next to series `sim` becomes `sim_state_2`, `sim_state_state`, `sim_state_reason`). Numbers print as JavaScript prints them and are never altered; a text field or header starting with `=`, `+`, `-`, `@`, tab, or CR gets a leading `'` so that spreadsheets do not evaluate it. The first failed page aborts the other requests and the export shows the error until it is retried. It contains what the plot pages return, because `all=1` is not built: visible plots only, and in them every launch (drawn or not) and the drawn points without a launch; other points whose only states are `queued` are left out. A launch plot whose launches are all queued is invisible and is left out, like an invisible plot without launches. Pages are not pinned to a revision: a live run exports a snapshot assembled from pages read at possibly different revisions; when a newly visible plot shifts the offsets, a plot that reappears yields only rows beyond the last (`x`, launch index) already exported from it, and the viewer notes the revision range (the manifest's and the pages') when it spans more than one. The CSV is built as an array of page-sized strings joined into one `Blob`, which handles about 455,000 rows in a desktop browser.

Import and export mapping:

| `data.json` | Database |
|---|---|
| `report.title`, `report.description` | `runs.title`, `runs.description` |
| `report.live` | derived on export as `status = 'running'` (Run status); ignored on import (an imported file becomes `completed` unless `--live` is passed) |
| `report.groups.{key}.name`, `.headline` | `groups(key, name, headline)` |
| `progress` (all fields) | `runs.progress` |
| `benchmarks.{key}.scaling_param`, `.promote`, `.promote_breaks`, `.divide_by_x`, `.display_level` | `benchmarks(key, scaling_param, promote, promote_breaks, divide_by_x, display_level)` |
| `benchmarks.{key}.params.{p}.unit` | `params(key = p, unit)` |
| `benchmarks.{key}.values.{s}` `{name, unit, role}` | `series(key = s, name, unit, role)` |
| `data[i].group`, `.benchmark`, `.non_scaling_params`, `.launch.kernel` | `plots(group_id, benchmark_id, params, kernel)` |
| `data[i].x`, `.launch.index` | `points.x`, `points.launch` |
| `data[i].values.{s} = v` (number or null) | `observations(series s, in_values = true, value = v)` |
| `data[i].statuses.{s}` `{state, reason, symbol}` | same observation row's `state`, `reason`, `symbol`; `in_values = false` when `s` is not in `values` |

Export is defined for **completed runs only**, which cannot change while it pages. It reads the manifest, then pages `plots?all=1` without `group` or `benchmark`, over every plot of the run by id, invisible plots included, taking all points of every plot. Round trip is semantic: `export(import(f))` equals `f` up to key order and `data` order, numbers compared as doubles (`1.0` becomes `1`), `report.live` derived from `state`, and empty `statuses` omitted. The result validates against `data.schema.json` unchanged.

## 7. Cost

Rates in Netlify credits ([how credits work](https://docs.netlify.com/manage/accounts-and-billing/billing/billing-for-credit-based-plans/how-credits-work/), [database billing](https://docs.netlify.com/build/data-and-storage/netlify-database/billing-and-usage/)): database compute 10 per compute-unit hour (the database sleeps after 5 idle minutes); database bandwidth, web bandwidth 20 per GB; function compute 10 per GB-hour (1 GB default memory); requests 2 per 10,000; database storage currently free; Netlify Blobs not listed (unverified, §8). The Open Source plan grants 10,000 credits per month.

Assumptions: three runs per month, each about 6 hours, single group, watched live; all figures unmeasured. Which database tier applies to the Open Source plan is unknown (§8), so the summary line depends on it:

| Item | Credits / month |
|---|---|
| Database awake while runs write (1 CU × 6 h × 3 = 18 CU-h) | 180 |
| Database woken by finished-run views (each view revalidates the manifest, which may wake it; plot-page CDN misses; warm summaries come from Blobs; ≤ 8 CU-h) | ≤ 80 |
| Summary reads, `SUMMARY_MIN_INTERVAL` = 60 s: ≤ 360 per watched run × ≈ 22 MB × 3 = ≈ 24 GB | ≈ 480 |
| Function compute (≈ 10 s at 1 GB per computation, ≈ 3 GB-h) | ≈ 30 |
| Web bandwidth and requests | ≤ 60 |
| **Total** | **≈ 650–850** |

Duplicated computations (§5) add to the summary line in proportion to concurrent viewers. Live plot-page refetches also consume database egress; they are unmeasured, sized in §8 risk 6, and on Free may need the same throttling as summaries. An unwatched run costs no summary reads, and a finished run's summary is computed once (overlapping requests may duplicate that computation). **On the Free tier this does not fit**: one watched run reads about 8 GB, over the 5 GB monthly database egress limit. There `SUMMARY_MIN_INTERVAL` must be about 10 minutes (≤ 36 reads, ≈ 0.8 GB per run, ≈ 2.4 GB per month), which brings the total to about 400 credits.

The polling policy (§6) bounds a forgotten tab; without it, a tab polling every 10 s would keep the database awake around the clock, about 7,200 credits per month.

## 8. Risks to verify before implementation

1. **External connections.** Confirm that a GitHub-hosted runner can connect with the copied connection string (only Team Owners can copy a read-write one, [access control](https://docs.netlify.com/build/data-and-storage/netlify-database/access-control/)), that the owner can create the `cr_ingest` login, and whether a pooled endpoint exists. Measure first-connect latency after the database has slept.
2. **Plan tier (gate).** The [database limits](https://docs.netlify.com/build/data-and-storage/netlify-database/billing-and-usage/#limits) list Free, Personal, Pro, and Enterprise, but not Open Source. Per billing period, Free allows 48 compute-unit hours, 5 GB written, and **5 GB of database egress**, with 5 GB of storage; Pro has no compute-unit cap and 100 GB for each. On Free, writes (18 CU-h, ≈ 0.3 GB written) fit, but storage needs retention (§5) and `SUMMARY_MIN_INTERVAL` must be about 10 minutes (§7). Ask Netlify support which column applies before building.
3. **Storage billing.** Database storage is free "for now"; Blobs rates are not published on the credits page. The summary store holds about 1 MB per run. If storage becomes expensive, revive the deferred R2 archive.
4. **Direct-write coupling.** See §4. Revisit if more than a handful of repositories report; a thin write Function could front the same SQL functions without a schema change.
5. **Summary computation time.** A synchronous Function may run for 60 s ([Functions defaults](https://docs.netlify.com/build/functions/configuration/#default-values)). The aggregated read and pairing of 450,000 points takes about 9 s in production for a live run (measured on v5.4.1); live viewers no longer wait for it (§5 background recomputation), and the 60 s lease relies on this limit. If it nears the limit, stream the read; a background Function (≤ 15 minutes) would fit but needs a decision. Longer computations also widen the window in which concurrent requests duplicate work.
6. **Measurements on a synthetic 450,000-point run** in a database branch: `EXPLAIN (ANALYZE, BUFFERS)` of the summary read, plot pages, and manifest counts against the §3 indexes; bytes per summary read (≈ 22 MB) and per live plot-page refetch; summary and page sizes against their budgets; storage per run (≈ 100 MB).
7. **Deploy previews copy production data** ([branching](https://docs.netlify.com/build/data-and-storage/netlify-database/#database-branching)). Confirm the copy is cheap or disable database access for previews. Previews share run ids with production but may diverge, so they cache summaries in a deploy-scoped store (`getDeployStore`), never in `summaries`.

Implementation checklist, before the first real run: a constraint smoke test against the migrated DDL (accepted and rejected `data.json` fixtures; oversize and non-scalar `params`; concurrent first `open_run` calls for one key; `finish_run` repeated and conflicting); a shared fixture test of `plots.visible` against `isMarked`; and the measurements in risk 6.
