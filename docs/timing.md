# Timing accuracy

A run can publish one timing snapshot alongside its dispatch report. Use **Timing accuracy** to see the results by metric, benchmark and wait policy. Open any row for hardware P10–P90, raw trials and timing boundaries. Export CSV for that selection or Timing JSON for the whole snapshot. A copied link includes the current selection and open case.

## Preview

* `?timing=pilot` uses [MI300X hardware observations](../site/timing/pilot.json). Each grid and wait policy has 16 processes with three shuffled native batch lengths. Each process also ran a marker-instrumented batch at each length. The pilot includes the corresponding control costs. The grid label gives groups × threads per group. All 384 batches were warm. The report has no first-use or equivalent simulated host interval. The marker cross-check measures agreement between two hardware methods and contributes zero simulator pairs.
* `?timing=example` uses [synthetic measurements and predictions](../site/timing/example.js). The steady errors are +10%, −20%, +5% and +60%. The average absolute error is 23.75%. Nearest-rank P50 is the second sorted magnitude, 10%. Median signed bias is +7.5%.

## Measurements and scoring

| Selection | One result per | Hardware and simulation each report |
| --- | --- | --- |
| Steady cost | Fixed curve | Median of (T(high) − T(low)) / (high − low), subtracting inside each process |
| Program elapsed | Configuration including work count | Median time from submission through the original completion wait |
| First use | Fresh-start condition | Median of directly measured first launches in independent processes |

For time estimates H and S, signed percent error is 100 × (S − H) / min(S, H). Positive is slower. The average is the arithmetic mean of the magnitudes. P50 and P90 use the magnitude at sorted one-based rank ceil(p × N). The signed median averages the two middle entries for even N. Thresholds count absolute errors strictly over 50% and 100%. Repetitions contribute to each estimate and never to its weight. The weighted chart first averages sizes within each curve and then averages curves within a benchmark and benchmarks within the timing snapshot.

Keep the benchmark's original waits, overlap, host work and queue behavior. Use simulated virtual time at matching boundaries. CP dispatch durations, marker controls and launch sums cannot substitute for a missing elapsed prediction. Neither an intercept nor an average over a batch measures first use. For applications with a repeated timestep, count the whole timestep as the unit.

An incomplete or nonpositive estimate remains unscored. Its case stays in coverage. The shorter-range check uses the count immediately preceding the low endpoint. Both hardware checks show the median absolute paired percentage difference using the same denominator as the error. Hardware spread and agreement never shrink the reported error.

## Publishing a snapshot

Add the optional top-level `timing` object to [data.json](../data.schema.json). Use the [pilot](../site/timing/pilot.json) as an example. Each snapshot covers one device, protocol, reference revision and work unit. The document fixes the measurement start, stop, preparation and strictly increasing positive integer counts. An optional range declares two of these counts in ascending order. Omit it when only elapsed or first-use measurements are available.

Each planned condition needs a benchmark, display label, wait policy and unique contract ID. The producer must derive this identity independently for each side from the same measurement specification, including the device, input, kernel binary, shape, runtime path, fences, warm state, waits, endpoint definitions, count schedule and estimator version. Keep the reference revision stable across simulator releases. The viewer checks exact ID equality and cannot infer how a producer timed a run.

Each side supplies its contract ID and optionally the following fields.

* `batches` gives one array of integer or fractional nanoseconds per independent process, ordered by the declared counts. Use null at a missing count. An incomplete pair invalidates that curve's estimate. Other complete counts remain usable.
* `first` gives fresh first-use times in nanoseconds. A single deterministic prediction is sufficient.
* `reason` excludes that side from all scores. Use it for failed output verification, unsupported boundaries or a pending prediction. Use `exclusions` keyed by `first`, `steady` or `elapsed` to exclude specific metrics, for example an unstable reference.
* Optional case-level `markerCosts` supplies GPU-marker costs in ns per work unit, in hardware repetition order. The producer checks session quality before publishing.

The Python importer accepts the same file. With a streaming writer, call `writer.put_timing(snapshot)` before finishing the run. Use one publisher per physical run. The hosted backend accepts complete replacements up to 2 MiB of PostgreSQL JSON text while the run is running. It stores snapshots separately and deletes them with their run. The manifest only advertises availability. The timing page reads a snapshot with `GET /api/v1/runs/{key}/timing?rid={run_id}`. Reload to see a newer snapshot. Dispatch progress, summaries and their cached revisions stay independent.

For release comparisons, load the earlier timing JSON in **Compare with an earlier report**. The browser checks the measurement contract and reference and recomputes both averages and P50s over the same matched, scored cases only. It counts unmatched cases and excluded pairs separately. Historical project trends continue to use their original dispatch data.

## Existing measurements

Open **All dispatch sums** in a hosted physical run, or `?run=KEY&timing=dispatch`. This independent view includes every written configuration of benchmarks with exactly one hardware and one simulation series in ns. The read-only dispatch endpoint groups all stored rows by the same normalized program key and scaling value as the Program view. A missing launch prevents a partial sum. Any recorded failure or queue state excludes that configuration from the score, even if it retained a diagnostic time.

The overview includes all groups by default. Each cell represents one configuration. The scatter, rankings, error distribution and statistics use every eligible pair in the selected groups and benchmarks. Pagination affects only the table. The CSV exports all filtered rows, including unscored states. Open a configuration to read its individual dispatches in stored order, in pages pinned to its revision. The per-kernel index does not establish execution order across kernels.

The data endpoint pins each request to the physical run ID. One consistent snapshot supplies all sums. Curve metadata is read separately for compactness. The explorer supports up to 100,000 configurations and 4 MiB per response. It reports an error rather than sampling when the budget is exceeded. Producer-declared work for which no rows have been written cannot be plotted. The original run page still tracks that work.

### MI300X v5.8.1 complete hardware plan

For this physical run, **Include v1.4 hardware for pending cases** adds the launch medians from the [public release reference](https://github.com/sarchlab/mgpusim/blob/d367d0a07b685a21bd332c6f541d39ab0b70833d/gpu_perf_scripts/calibration/release/mi300x-v1.4.json.gz). The URL flag is `&reference=v1.4`. Only this opt-in view fetches the pinned 3.9 MB gzip from GitHub. A browser worker checks its integrity and reads one series at a time. No run data is submitted to GitHub.

The join checks the run, device and release commit, then matches group, canonical benchmark, scaling axis, typed fixed parameters and X. It verifies count and hardware sum for every written configuration and reconciles both declared totals. Missing simulator results stay pending. Any mismatch stops the overlay. The **Recorded cases only** view is independent of this reference and remains available. The supplementary plan does not alter the database.
