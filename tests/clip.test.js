import {expect, test} from 'vitest';
import {cdfCore, percentileView, rankQuantile, scurveCore} from '../site/drawing.js';
import {preferErrorLog, preferLogScale} from '../site/model.js';

const pairsOf = (errors) => errors.map((signedError, i) => ({id: 'a', signedError, i}));
// 200 errors spread over ±30%, plus two extreme outliers.
const core = Array.from({length: 200}, (_, i) => -30 + (60 * i) / 199);

test('rankQuantile reads sampled ranks among all comparisons', () => {
  const sorted = [1, 2, 3, 4].map((value, i) => ({value, rank: 1 + i * 100}));
  expect(rankQuantile(sorted, (pair) => pair.value, 0.5, 400)).toBe(3);
  expect(rankQuantile(sorted, (pair) => pair.value, 1, 400)).toBe(4);
  expect(rankQuantile(pairsOf([5, 1]).sort((a, b) => a.signedError - b.signedError),
    (pair) => pair.signedError, 0.01)).toBe(1);
});

test('the S-curve percentile view spans P1–P99 and is the default only with outliers', () => {
  const pairs = pairsOf([...core, 800, -400]);
  const [low, high] = scurveCore(pairs);
  expect(low).toBeLessThan(-25);
  expect(low).toBeGreaterThan(-31);
  expect(high).toBeGreaterThan(25);
  expect(high).toBeLessThan(31);
  expect(percentileView({kind: 'ranked', pairs})).toEqual({available: true, preferred: true});
  expect(percentileView({kind: 'ranked', pairs: pairsOf(core)})).toEqual({available: true, preferred: false});
  // The range keeps 0 (1×) in view.
  expect(scurveCore(pairsOf(core.map((e) => e + 100)))[0]).toBe(0);
  expect(percentileView({kind: 'scatter', pairs}).available).toBe(false);
});

test('the CDF percentile view ends at the 98th percentile', () => {
  const pairs = pairsOf([...core, 800, 600]);
  const cap = cdfCore(pairs, pairs.length, false);
  expect(cap).toBeGreaterThan(25);
  expect(cap).toBeLessThan(31);
  expect(percentileView({kind: 'cdf', pairs, log: false}).preferred).toBe(true);
  expect(percentileView({kind: 'cdf', pairs: pairsOf(core), log: false}).preferred).toBe(false);
});

test('exact matches do not rule out a log CDF axis', () => {
  const errors = [0, 0.1, 0.3, 1, 3, 10, 30, 100];
  expect(preferLogScale(errors)).toBe(false);
  expect(preferErrorLog(errors)).toBe(true);
});
