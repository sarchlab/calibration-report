# SarchLab Calibration Report

Shared result format and reporting for SarchLab simulators. Poros and MGPUSim are the first integration targets.

## Data format

A report publishes one `data.json` at its GitHub Pages site root. See the [JSON Schema](data.schema.json) and the [minimal example](examples/data.json).

- `report` provides the global `title` and `description` for every view, a boolean `live` flag, and the `groups` map of tab IDs to display names. A group may set `headline` to `true`: a project page's run cards and trend then cover only the headline groups. Without any, they cover every group. The run page's Overview starts with every group. An Overview tab appears when there are paired measurements.
- `progress` contains counts for the entire report, in the producer's units of work (the viewer labels them configurations). `total`, `completed`, and `running` are required. `queued` and `unsuccessful` can be supplied when available. `points` optionally declares the expected number of points of benchmarks that have a `simulator_output` series (the points the hosted progress card counts); the hosted viewer counts those not yet written as queued. `started_at` and `updated_at` are ISO 8601 timestamps and can be omitted or set to `null` when unknown.
- `benchmarks` defines each benchmark's scaling parameter, parameter units, and available value series. Each series has a display name and unit. Its optional `role` is `hardware_measurement` or `simulator_output`. An optional `promote` names a non-scaling parameter that the benchmark's charts promote to their X axis by default (see "Promotion" below).
- `data` stores one entry per benchmark configuration. Its `group` selects the tab, and `x` is the scaling parameter's numeric value. Its `non_scaling_params` object contains the other parameter values. A point that measures one kernel launch adds `launch`: `{"kernel": "nw_kernel2", "index": 3}` names the kernel (a non-empty string of at most 200 bytes without control characters) and the call's index among that kernel's calls in the point's case (an integer from 1). `launch` is not a parameter and is not declared in `params`.
- Each point's `values` is an object keyed by the benchmark's series IDs. A number is a measured value in that series' unit. Use `null` for a series with a planned but unavailable result. Omit a series that does not apply to that point. Use an empty string for a dimensionless unit.
- A point may also provide `statuses`, keyed by the same series IDs. For example, `"statuses": {"mgpusim": {"state": "verification_failed", "symbol": "⚠️", "reason": "CPU verification mismatch"}}` explains a null simulator result. Available states are `queued`, `running`, `failed`, `verification_failed`, `timeout`, `memory_limit`, and `unsupported`. The plot overlays a clickable marker for every state except `queued`. The optional `symbol` sets the marker text or emoji. A default marker is used otherwise. If several series have a status at the same X, the chart shows one marker and lists each series when opened. Statuses do not contribute to error statistics.

JSON Schema validates the structure. Producers and consumers also check cross-references:

- Each point names a declared group and benchmark.
- The benchmark's `scaling_param` is declared in `params`.
- Each point's `non_scaling_params` contains exactly the declared parameter names other than the scaling parameter.
- Every series key in a point's `values` or `statuses` is declared in its benchmark's `values`. Status entries describe unavailable results.
- Each combination of group, benchmark, non-scaling parameter values, launch kernel, `x`, and launch index appears at most once. A point without `launch` has neither.
- A plot never mixes points with and without `launch`: launches belong to the plot of their (group, benchmark, parameter values, kernel), and a point without `launch` to the separate plot of its (group, benchmark, parameter values) without a kernel, at most one such point per `x`.
- A benchmark's `promote`, if any, is declared in `params` and is not the scaling parameter.

Within a tab, the renderer makes one plot for each benchmark, non-scaling parameter combination, and launch kernel. Each value key is a curve over `x`. Each benchmark occupies a full-width card. Its series cards wrap into three, two, or one columns as the available content width narrows, with equal widths and heights within that benchmark. Different benchmarks can have different series-card heights. Series cards use the available width beside the sidebar, including when a narrow landscape view opens point details.

### Launches

Points with `launch` are kernel launches, and a benchmark chart sums them per kernel: a plot of a kernel draws, at each X, the sum over that kernel's launches there, for each series. If any launch at that X lacks a valid value for a series (null, missing, or unavailable), that series' sum is unavailable at that X: the chart leaves it out and draws the status marker of its launches, whose message counts them (for example `Simulated · Failed · 2 of 40 launches`). Launches without a value or a drawn status (missing, or queued) are counted as `Unavailable` when the sum draws at that X (any series has a value or a drawn status there), so a missing sum is always marked; an X whose launches have neither in any series draws nothing, like a queued point. "Show in chart" for such a launch opens the sum's details. A marker lists at most three distinct reasons per series (over all its states), with exact launch counts per state, and counts the launches with other reasons; the launch list has every reason. The point details of a sum list the launch count, how many launches each unavailable sum lacks, and, on request, every launch at that X with each series' value or status and reason, then the sum; a sum that draws no point opens its details from its status marker; the hosted viewer loads that list when it is opened. Summary statistics, the S-curve, the CDF, the scatter, each chart's error statistics, the Overview, and the CSV export use every launch individually, never the sums; a chart's error statistics count every launch of the chart, whether or not its sum draws. The CSV has `kernel` and `launch_index` columns and includes every launch of each exported (visible) plot, drawn or not; a plot whose launches are all queued is not exported, like an invisible plot without launches. The hosted launch list reads the revision of its chart: if the run changed since the chart loaded, it says so and asks for a refresh. Runs written before launches were a point property keep `launch` as an ordinary parameter.

### Promotion

A benchmark's charts can promote one non-scaling parameter P to their X axis. Each chart then covers the plots that differ only in P (the other parameters and the kernel fixed), and each of its points is one such plot: at X = that plot's value of P, each series is the slope of an ordinary least-squares line fitted to the plot's (summed) values over the scaling parameter, using the X values where the value is valid. A plot with fewer than 2 such values (or a single distinct X) has no slope for that series. A numeric P gets a numeric X axis; any other P gets a categorical axis with its values in natural sort order (`2` before `10`), whose points are not connected by lines. Each distinct typed value is its own category (`true` and `"true"`, `1` and `"1"` differ); values whose text collides are labelled by their JSON. The Y axis reads `slope of <series> vs <scaling parameter>` with the unit `<value unit>/<scaling unit>` when units exist. A slope's point details give each series' slope, intercept, and point count, and the points it was fitted to. Each benchmark card has an **X axis** selector: `Scaling parameter` or `Slope by <parameter>` for each non-scaling parameter. The choice applies to that benchmark in every group of the open report until the page reloads; without one, the benchmark's `promote` applies, and without that, no parameter is promoted. A chart link names its promotion, and "Show in chart" opens a summary point in its unpromoted chart. Promotion changes only benchmark charts: statistics are unchanged.

## Pagination and large reports

Device views show 10 benchmarks per page and 6 parameter series per benchmark by default. Each level has page buttons, a direct page-number field (Enter or blur to apply), and a page-size selector. Benchmark page sizes are 5, 10, 20 or 50; series page sizes are 6, 12, 24 or 48. Changing the page size keeps the first visible item on the resulting page. All benchmark and series pages remain accessible.

Page numbers and sizes are remembered independently for each device and each benchmark while the report is open. Live updates retain valid page numbers and clamp pages that no longer exist to the last available page, including for inactive devices. Later growth does not restore an obsolete page number. Only the visible benchmark and series pages mount plots. Leaving a selected plot's page closes its details.

Pagination never changes the summary population: device and Overview summaries use all eligible comparisons, and benchmark-wide error uses every eligible comparison in that benchmark. The renderer builds a device/benchmark/series index once per data revision, computes exact Kendall statistics in O(n log n) time with tie-aware Fenwick counts, and avoids passing large arrays as function arguments. Input remains one schema-compatible `data.json`; no producer-side summary or pagination files are needed.

## Accuracy summary

The Overview aggregates the qualified comparisons of the selected groups. When a report has two to six groups and at least one of them is a headline group, a row of toggles above the Overview summary, one per group, selects them for the whole summary: all charts and all statistics. Every group starts selected, at least one stays selected, and the selection lasts while the page is open. A project page's run cards and trend always use the headline groups (every group when none is headline); a card names the groups when they are not all of the run's, and its points count the whole run. Each group's own tab shows only its own comparisons. Both views include a ranked signed-error plot, a cumulative distribution of absolute relative error, and a measured-versus-simulated scatter plot. A comparison requires two positive measurements at the same point and one declared hardware series with the same unit as the simulator series. Ambiguous hardware references are omitted. The S-curve uses signed error, `(simulated - measured) / min(simulated, measured)`. The CDF takes the absolute value of the same error.

The S-curve's X axis is the percentile of cases: rank `r` of `N` comparisons sits at `100·(r − 1)/(N − 1)`%. It is ticked at the quartiles, or every 5% when there is room, with the matching case rank as a smaller second line under each tick. `N` is the full comparison count even when a hosted summary draws a sample. Point details still give the case rank.

The CDF's **X log** button switches its error axis between linear and logarithmic scale. Its default is the automatic choice (below, or the hosted summary's), and like the other scale buttons the choice is kept per summary scope while the page is open. On a log axis, exact matches sit at the left edge.

The S-curve and CDF have a **Full | Trimmed** switch, Trimmed by default and kept per summary scope like the scale buttons. A trimmed edge sits at the farther of a percentile and 100% error, but never past the data: the S-curve spans from the farther of P1 and −100% to the farther of P99 and +100% (0 stays in view), and the CDF ends at the farther of P98 and 100%. Cases beyond a trimmed edge are clipped, and a corner note gives the share of cases strictly beyond it with the extreme value, such as "0.8% above · max +786%" or "1% below · min -242%"; on a hosted sample, cases between two sampled ranks are estimated by interpolation. The switch is hidden when the trimmed range would leave no case out.

The S-curve's **Y log factor** button switches its error axis to a signed log factor: an error `e` is the factor `1 + |e|/100` between simulated and measured values, plotted as `sign(e)·log10(factor)` (that is, `log10(simulated / measured)`). The axis is continuous through 1×; ticks above it read `N× slower` (simulator overestimates) and below it `N× faster`, with as many digits as distinct ticks need near parity; bare `1×` marks parity only. The default stays linear, and the choice is kept per summary scope while the page is open.

The scatter plot can switch both axes to logarithmic scale. It reports Kendall’s tau-b, pairwise ordering accuracy among pairs with distinct measured values, and Spearman’s rho using average ranks for ties.

For a positive axis with at least three distinct values, the default scale minimizes the variance of adjacent gaps after normalizing the axis to the same span. Ties and axes with nonpositive values use a linear scale. The CDF's choice ignores exact matches (zero error), which sit at the left edge of a log axis. Manual scale selections are kept during live refreshes. The scatter plot applies the same scale to both axes.


## Weighted accuracy

Each group's summary also shows a weighted benchmark error, which counts benchmarks equally however many parameter sets, sizes and launches each one has. It is computed from the absolute value of the same per-comparison error, separately for every comparison of a simulator series against its hardware series:

1. An **x error** is the mean absolute error of a series' launches at one x, each launch counting equally. A point without `launch` is one launch.
2. A **series** is one parameter set (`non_scaling_params`) of one benchmark in one group, with every kernel's launches pooled. Its error is the mean of its x errors, each x counting equally. The promoted parameter does not change it.
3. A **benchmark error** is the mean of its series' errors.
4. The group's **weighted error** is the mean of its benchmark errors.

Comparisons that are not valid are skipped, and an x, series or benchmark without any valid comparison is left out instead of counting as zero.

The chart, **Benchmark error (weighted)**, sits under the other summary charts in each group's tab, and the Overview shows one per selected group, each with its own number. Its columns are the benchmarks, ordered by error: a large dot for the benchmark's error, a strip of small translucent dots for its series' errors, and a dashed line at the group's weighted error, which the title also shows. The error axis is linear from 0, or logarithmic when the errors span orders of magnitude. A benchmark with more than 200 series draws 200 of them, evenly spaced by rank from its least to its most error (fewer when a summary has more than 100 benchmark columns, aiming at 20,000 dots in all, but always at least those two, so the total can exceed 20,000 above 10,000 columns); its error and the group's still count every series. Hovering a large dot names the benchmark, its series count, how many of them it draws when that is fewer, and its error; hovering a small dot names the series' parameters and error. Clicking a large dot opens the benchmark; clicking a small dot opens the first chart of its parameter set as the benchmark shows it by default, or the benchmark when that chart draws nothing of the series' unit (a promoted chart whose series have one x each has no slope to draw). The weighted error appears only on this chart: statistics, the S-curve, the CDF, project cards, the trend and `/stats` stay per comparison and unweighted. Both viewers draw the same dots. The hosted viewer gets them in its summary, with the parameters of the drawn series only; if those would take more than half of the room the rest of the summary leaves in its size budget (parameters may be 2 kB each), it leaves them out, and hovering a small dot then shows only its error and clicking it opens the benchmark. A hosted series dot asks the server for the chart of its plot. When several drawn series of a column have the same error, a series tooltip says how many more share it.
## Expanded charts

Every chart (S-curve, CDF, scatter, and every benchmark chart, including summed and promoted charts) has an expand button at its top right. It opens the same chart full screen, redrawn at window size, with the same scale buttons, hover previews, and point details. Inside the overlay the mouse wheel or a two-finger pinch zooms around the pointer or pinch midpoint (moving the midpoint while pinching pans), dragging with a mouse or one finger pans, and double-click, double-tap or **Reset zoom** restores the full view; a tap still selects a point. The overlay handles touch itself: its chart opts out of the browser's pinch, scroll and double-tap zoom, and the rest of the overlay allows scrolling but not native zoom, while the page outside it is unchanged; zooming works in each axis's own scale, so a log axis zooms by decades. The S-curve zooms only its error axis and the CDF only its error axis; scatter and benchmark charts zoom both. Marks outside the view are clipped and cannot be selected. Zooming, panning, or changing a scale clears point details, and changing a scale discards the zoom. A live data update keeps the overlay open and its zoom, and clears its point details as elsewhere. Pinned details open inside the overlay, so Tab stays within it; Escape closes them first, then the overlay. A double-click or double-tap resets the zoom without pinning or unpinning a point by its second click or tap, and does nothing when the chart is not zoomed. Hosted summary charts are drawn from a server sample; the first zoom or pan in an expanded summary chart loads every comparison of that view ("Loading full data…"), after which each zoomed view is redrawn from the comparisons inside it, at most as many as the sample, chosen so that panning keeps the points that stay in view and zooming in only adds points. The switch from the sample to the full data happens once and can replace the points in view; the stability holds between later views of the same full data. The full data is drawn only when its revision equals the summary's; during a live run it may differ, and then the sample stays until a summary update reaches that revision, when a zoomed overlay loads and draws the full data of the new revision without another gesture (full data older than the summary is reloaded a few times while zoomed). A scope whose full data exceeds 64 MB keeps the sample, noting "Full data too large; showing the sample". The S-curve's rank axis and the CDF fractions count every comparison of the full data (as many as the summary counts, at the same revision), while the error and measurement bounds of the axes and the hardware-time bands stay those of the sample. A pinned point stays pinned when the full data draws the same points. Reset zoom returns to the sample; if loading fails, the sample stays. The browser keeps the full data of only the latest scope, so returning to another tab's scope loads it again. Inline charts do not zoom.

## Point details

Hover over a point in a benchmark plot, S-curve, CDF, or scatter plot for a compact preview of its measurements and error. Click, tap, or use keyboard navigation for full details. Details separate the benchmark and GPU header, measured and simulated values, error metrics, and configuration. Comparison plots show signed error with its direction; the S-curve includes rank and the CDF includes absolute error and cumulative fraction (labeled CDF percentile). Values use the same units as the axes.

Desktop reserves a permanent 360px right sidebar plus gutters. Device views show their three accuracy-summary charts stacked in that sidebar; Overview keeps its summary charts in the main area and shows the report's existing run statistics in the sidebar. Selecting a point replaces the sidebar content with full details, and dismissing it restores the summaries or statistics without changing the report width.

Narrow screens (820px or less) and touch-first devices keep summaries and run statistics in the page. Selecting a point opens a 300px sidebar in landscape, reserving width until dismissed, or a bottom panel occupying at most half the viewport in portrait. While the portrait panel is open, extra space at the end of the page lets even the last chart scroll above it. Opening a landscape sidebar keeps the selected chart in view after cards rewrap; Close and Escape also reveal its chart after restoring the width. Point navigation does not scroll the page. Panel content scrolls independently while the navigation controls remain visible. Touch targets include a 28 CSS-pixel radius around each point; the nearest point is selected. The compact `<` and `>` buttons move one point; `<<` and `>>` move ten points. Navigation wraps around both ends, including for series with fewer than ten points, and includes overlapping points. The `×` button closes details; all buttons have English accessible labels and hover titles. Selecting another point updates the sole panel without an intermediate resize; hovering other plots does not replace a pinned selection. Tap the selected point again, click or tap outside its plot and panel, or use Close to dismiss.

Keyboard users can Tab to a chart and use arrow keys, Home, or End to inspect points. Tab from a selected chart enters the details panel; Left/Right and Home/End also browse while its content is focused. Tabbing away keeps selected details open. Escape dismisses details and returns focus to the selected chart, as Close does. Switching views, changing scales or themes, or receiving changed live data clears the selection; unchanged live polling preserves it.

## Validation

Run `npm test` for the React interaction and statistics checks plus the Python static-server checks. The statistics tests compare tied and randomized inputs to the quadratic definition and check exact counts at 455,291 pairs. Pagination tests cover both levels, unchanged summary populations, device switching, point-detail cleanup and live-update clamping. The UI tests render real React and Mantine components in jsdom with a mocked canvas drawing context; verify actual hover, mobile tapping, layout, scrolling, and pinch zoom in a browser as well. `npm run build` verifies the production bundle.

## Build and hosting

The viewer uses React and Mantine for UI and state, with the existing Canvas plots and statistical calculations kept in separate modules. Node.js 22.22.2+ on the 22.x line, 24.15.0+ on the 24.x line, or Node.js 26+, and Python 3.9+ for the optional live server are supported.

```sh
npm ci
npm run build
```

`npm run build` generates the standalone static website in `dist/`. It bundles the UI dependencies locally; no Node.js server or CDN is needed to view it. The build does not read or bundle report data. The viewer fetches `./data.json` at runtime. Rebuilding empties `dist/`, including any copied `data.json`: keep the original export outside `dist/` and re-copy it after each build when using static hosting or `npm run preview`.

- **GitHub Pages or any static host:** publish the contents of `dist/` together with your exported `data.json` at the same level as `index.html`. Asset URLs are relative, so a project subpath works as well as a domain root. Build once and reuse the same viewer for different reports.
- **Live hosting with external data:** after building, run `python3 serve.py --data-dir /path/to/export --port 8000`. The server serves `dist/` and reads the external `data.json` on every request, so an exporter can continue updating that file. Add `--bind 0.0.0.0` or a specific interface address when access from another device is needed. Rebuild after UI edits; the server reads the current build on each request.
- **Local production preview:** copy your report to `dist/data.json`, then run `npm run preview`.
- **UI development:** place or symlink your report at `site/data.json`, then run `npm run dev` for hot reload. This local data file is ignored by Git and is not copied into the production build.

The viewer reads only `data.json`. With `report.live: true`, it shows a live indicator and fetches the file every ten seconds without navigating. Static snapshots load once. Plots display numeric measurements and omit points and series that have no measurements.

## Repository scope

Simulator repositories own benchmark collection, simulation orchestration, and adapters that export this format. This repository owns the format, viewer, and live HTTP server.

## Hosted backend (partial)

A hosted backend is described in [docs/backend-design.md](docs/backend-design.md); its status line lists what is built and what is deferred. It uses Netlify Database for storage, takes live writes from runners, computes summaries on the server and serves data in pages. The built parts are:

- **Database:** `netlify/database/migrations/0001_calibration_reports.sql` creates the `cr` schema, the four ingest functions, and the `cr_ingest` role (`EXECUTE` only).
- **Writer:** `clients/python/calibration_report_writer.py` needs only `psycopg` 3. It provides a buffered `Writer`, `finish_run`, and a command-line importer:

  ```sh
  pip install "psycopg[binary]"
  CALIBRATION_REPORT_DSN=postgresql://... python3 clients/python/calibration_report_writer.py import data.json --project mgpusim --run KEY [--live]
  ```

  Without `--live`, the importer finishes the run as completed. Use `--project` (or `Writer(dsn, run_key, project="mgpusim")`) to select a registered project. Run keys still identify runs across the site. Imports without a project continue to work and enter Unassigned.
- **Read API:** Netlify Functions under `/api/v1/runs` serve the run list, manifests, plot pages, single points and cached summaries. The Functions use the same statistics helpers in `site/model.js` as the browser; the hosted viewer decodes the server's sampled summary format rather than computing it.
- **Projects:** `0002_projects.sql` adds the project catalog, with MGPUSim and Poros as initial projects. It assigns existing runs with recognized keys or titles to those projects and preserves other runs under Unassigned. A database owner can add projects to `cr.projects` with a URL key and display name.
- **Declared points:** `0003_declared_points.sql` lets `progress` carry `points`, the declared number of points of the run's benchmarks with a `simulator_output` series.
- **Headline groups:** `0004_headline_groups.sql` stores each group's `headline` flag, which is fixed when the group is first declared.
- **Hosted viewer:** The hosted homepage lists projects. `?project=KEY` lists a project's runs and `?run=KEY` opens a run. The breadcrumb links back to the project and homepage. Benchmark headings and chart controls have permalinks which select the right view and page when opened. The default non-hosted homepage still reads `./data.json`. Its progress card counts the run's written points by simulator state (`point_progress` in the summary), plus declared points not yet written as queued, and **Download CSV** builds one CSV in the browser from plot pages: every visible point without a launch and every launch of a visible plot.

Database tests need a throwaway PostgreSQL 17 and are skipped without one:

```sh
docker run -d --name crpg -e POSTGRES_PASSWORD=pg -p 55432:5432 postgres:17
CR_TEST_DSN=postgresql://postgres:pg@localhost:55432/postgres npm test
docker rm -f crpg
```

`CR_PYTHON` can name a Python that has `psycopg` (default `python3`). To preview the hosted viewer without Netlify, run `VITE_HOSTED=1 npm run build`. Then run `NETLIFY_DB_URL=<dsn> node scripts/serve-hosted.mjs 8888`. The script serves `dist/` and the API, and caches summaries in memory.
