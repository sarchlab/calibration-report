import {describe, expect, it} from 'vitest';
import {axisStep, completedShare, tickLabel, trendRuns, niceStep, rankingDomain, runStats, shortLabels} from '../site/ProjectRuns.jsx';

const summary = {
  count: 3,
  stats: [['Average error', '44.22%'], ['Max error', '568.27%']],
  percentiles: [['P50', '32.6%'], ['P90', '95.4%'], ['P95', '131%'], ['P98', '186%']],
  scatter: {
    cycles: {
      stats: [
        ['Kendall’s τ-b', '0.7079'],
        ['Pairwise ordering accuracy', '85.23% (1,290/1,514)'],
        ['Spearman’s ρ', '0.8744'],
      ],
      pearson: [0.94891, 0.99887],
    },
  },
  point_progress: {total: 40, completed: 12, running: 0, failed: 0, queued: 28},
  program_progress: {total: 10, completed: 7, running: 1, failed: 0, queued: 2},
  computed_at: '2026-11-29T12:00:00Z',
};

describe('runStats', () => {
  it('picks the card statistics and parses them for the chart', () => {
    const stats = runStats(summary);
    expect(stats.errors).toEqual([
      ['P50', '32.6%'], ['P90', '95.4%'], ['P98', '186%'], ['Average error', '44.22%'],
    ]);
    expect(stats.units).toEqual([
      {unit: 'cycles', spearman: '0.8744', pairwise: '85.23%', pearsonLog: '0.9489', pearsonRaw: '0.9989'},
    ]);
    expect(stats.points.completed).toBe(7);
    expect(stats.computedAt).toBe('2026-11-29T12:00:00Z');
    expect(stats.numbers).toEqual({
      P50: 32.6, P90: 95.4, P98: 186, Average: 44.22, Spearman: 0.8744, Pairwise: 85.23, Pearson: 0.9489,
    });
  });

  it('never presents launch counts as configurations in the trend', () => {
    const stats = new Map([['a', runStats(summary)], ['b', runStats({...summary, program_progress: undefined})]]);
    const runs = trendRuns([{key: 'b'}, {key: 'a'}], stats);
    expect(runs.map((r) => r.points)).toEqual([summary.program_progress, null]);
  });

  it('keeps the configurations of a run without comparisons', () => {
    const stats = runStats({count: 0, stats: [], percentiles: [], scatter: {}, program_progress: summary.program_progress});
    expect(stats.count).toBe(0);
    expect(stats.points.total).toBe(10);
    expect(stats.units).toEqual([]);
  });

  it('names the covered groups unless every manifest group is among them', () => {
    const covering = (...keys) => ({...summary, groups: keys.map((key, i) => [i, key, key.toUpperCase()])});
    expect(runStats(covering('a', 'b'), ['b', 'a']).covers).toBeNull();
    expect(runStats(covering('b'), ['a', 'b']).covers).toBe('B');
    // The summary may be older or newer than the manifest.
    const stats = runStats(covering('b', 'c'), ['a', 'b']);
    expect(stats.covers).toBe('B, C');
    expect(stats.points).toEqual(summary.program_progress);
    expect(runStats(covering('a', 'b', 'c'), ['a', 'b']).covers).toBeNull();
  });

  it('charts no ranking when several units have their own', () => {
    const two = {...summary, scatter: {a: summary.scatter.cycles, b: summary.scatter.cycles}};
    const stats = runStats(two);
    expect(stats.units.map((u) => u.unit)).toEqual(['a', 'b']);
    expect(stats.numbers.Spearman).toBeNull();
    expect(stats.numbers.Pairwise).toBeNull();
    expect(stats.numbers.Pearson).toBeNull();
  });

  it('leaves Pearson out of a summary without it, and null for no value', () => {
    const older = {...summary, scatter: {cycles: {stats: summary.scatter.cycles.stats}}};
    const stats = runStats(older);
    expect(stats.units[0].pearsonLog).toBeUndefined();
    expect(stats.numbers.Pearson).toBeNull();
    const none = runStats({...summary, scatter: {cycles: {...summary.scatter.cycles, pearson: [null, 0.5]}}});
    expect(none.units[0].pearsonLog).toBe('—');
    expect(none.numbers.Pearson).toBeNull();
  });

  it('leaves a missing ranking as null', () => {
    const none = {...summary, scatter: {cycles: {stats: [['Pairwise ordering accuracy', '—']]}}};
    expect(runStats(none).numbers.Pairwise).toBeNull();
  });
});

describe('shortLabels', () => {
  it('strips the shared prefix at a separator', () => {
    expect(shortLabels(['mgpusim-mi300x-v5.3.2', 'mgpusim-mi300x-v5.3.4'])).toEqual(['v5.3.2', 'v5.3.4']);
    expect(shortLabels(['run-10', 'run-11'])).toEqual(['10', '11']);
    expect(shortLabels(['alpha', 'beta'])).toEqual(['alpha', 'beta']);
  });
});

describe('niceStep', () => {
  it('rounds up to 1, 2, 2.5 or 5 times a power of ten', () => {
    expect(niceStep(52.7)).toBe(100);
    expect(niceStep(46)).toBe(50);
    expect(niceStep(0.21)).toBe(0.25);
    expect(niceStep(20)).toBe(20);
    expect(niceStep(0)).toBe(1);
  });
});

describe('rankingDomain', () => {
  it('zooms to the values on round ticks within −1–1', () => {
    const near = (actual, expected) => actual.forEach((n, i) => expect(n).toBeCloseTo(expected[i], 9));
    near(rankingDomain([0.941, 0.8744, 0.9150, 0.8523]), [0.8, 1, 0.05]);
    near(rankingDomain([1, 1]), [0.98, 1, 0.01]);
    near(rankingDomain([-0.2, 0.6]), [-0.5, 1, 0.5]);
    near(rankingDomain([-1, 1]), [-1, 1, 1]);
    expect(rankingDomain([])).toEqual([0, 1, 0.25]);
  });
});

describe('axisStep', () => {
  it('keeps count axes at whole steps', () => {
    expect(axisStep(1, true)).toBe(1);
    expect(axisStep(10, true)).toBe(3);
    expect(axisStep(456280, true)).toBe(200000);
    expect(axisStep(1)).toBe(0.25);
  });
});

describe('tickLabel', () => {
  it('drops float noise to the step\'s decimals', () => {
    expect(tickLabel(0.15000000000000002, 0.05)).toBe('0.15');
    expect(tickLabel(7.5, 2.5)).toBe('7.5');
    expect(tickLabel(100, 50)).toBe('100');
  });
});

describe('trendRuns', () => {
  const run = (key, started) => ({key, title: key, progress: {started_at: started}});
  it('keeps loading and failed runs as empty columns, drops confirmed no-comparison runs', () => {
    const runs = [run('c', '2026-11-03T00:00:00Z'), run('b', '2026-11-02T00:00:00+05:00'), run('a', '2026-11-01T00:00:00Z'), run('z', null)];
    const stats = new Map([
      ['a', runStats(summary)],
      ['b', {error: 'HTTP 500'}],
      ['z', runStats({...summary, count: 0, stats: [], percentiles: [], scatter: {}})],
    ]);
    const trend = trendRuns(runs, stats);
    expect(trend.map((r) => r.key)).toEqual(['a', 'b', 'c']);
    expect(trend[0].numbers.P50).toBe(32.6);
    expect(trend[1].numbers.P50).toBeNull();
    expect(trend[1].points).toBeNull();
    expect(trend[2].numbers.Spearman).toBeNull();
  });
});

describe('completedShare', () => {
  it('formats the completed share like the run cards', () => {
    expect(completedShare(55186, 453341)).toBe('12.2%');
    expect(completedShare(5, 5)).toBe('100%');
    expect(completedShare(0, 0)).toBe('—');
  });
});
