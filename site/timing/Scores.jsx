import {useMemo} from 'react';

export const missing = '—';
export const number = (n) => Number.isFinite(n) ? Number(n.toPrecision(5)).toString() : missing;
export const sign = (n) => n > 0 ? '+' : '';
export const percent = (n, signed = false) => Number.isFinite(n)
  ? (signed ? sign(n) : '') + n.toFixed(2) + '%' : missing;

export function download(name, type, text) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], {type}));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

export function Scores({stats, rows, metric}) {
  const reasons = useMemo(() => Map.groupBy(rows.filter((r) => r.reason), (r) => r.reason), [rows]);
  return (
    <section className="tm-score tm-panel" aria-label="Timing scores">
      <dl>
        {[
          ['Average error', percent(stats.average)],
          ['P50', percent(stats.p50)],
          ['P90', percent(stats.p90)],
          ['Median bias', percent(stats.bias, true)],
          ['Paired', stats.paired.toLocaleString('en-US') + ' / ' + stats.planned.toLocaleString('en-US')],
        ].map(([name, value]) => <div key={name}><dt>{name}</dt><dd>{value}</dd></div>)}
      </dl>
      <div className="tm-foot">
        {stats.paired > 0 && <span>{stats.over15.toLocaleString('en-US')} above 1.5× · {stats.over2.toLocaleString('en-US')} above 2×</span>}
        {Array.from(reasons, ([reason, items]) => <span key={reason}>{reason.replaceAll('_', ' ')} ({items.length.toLocaleString('en-US')})</span>)}
        {!stats.planned && metric === 'steady' && <span>No steady range declared</span>}
        <details className="tm-help">
          <summary>How are errors calculated?</summary>
          <p>For each matched {metric === 'steady' ? 'curve' : metric === 'elapsed' || metric === 'dispatch' ? 'configuration' : 'fresh-start condition'},
            compute 100 × (simulation − hardware) / min(simulation, hardware).
            Positive means slower. Average is the arithmetic mean of absolute errors.
            P50 and P90 select the sorted absolute error at rank ⌈p × N⌉.
            Median bias uses signed errors and averages the middle two for even N.</p>
          {stats.paired > 0 && stats.paired <= 12 && <p>Sorted absolute errors · {rows.map((r) => r.error)
            .filter(Number.isFinite).map(Math.abs).sort((a, b) => a - b).map((v) => percent(v)).join(' · ')}</p>}
          <p>Each eligible result counts once. Repetitions estimate a time. Unscored results count toward coverage only.
            The weighted chart below gives equal weight to benchmarks within each group.</p>
        </details>
      </div>
    </section>
  );
}
