import {expect, test} from 'vitest';
import {cdfTrim, rankQuantile, scurveTrim, shareUpTo, trimmable} from '../site/drawing.js';
import {preferErrorLog, preferLogScale} from '../site/model.js';

const pairsOf = (errors) => errors.map((signedError, i) => ({id: 'a', signedError, i}));
// 200 errors spread over ±30%, plus two extreme outliers.
const core = Array.from({length: 200}, (_, i) => -30 + (60 * i) / 199);

test('rankQuantile and shareUpTo interpolate sampled ranks among all comparisons', () => {
  const sorted = [1, 2, 3, 4].map((value, i) => ({value, rank: 1 + i * 100}));
  // Rank 200 lies 99% of the way from rank 101 (value 2) to rank 201 (3).
  expect(rankQuantile(sorted, (pair) => pair.value, 0.5, 400)).toBeCloseTo(2.99);
  expect(shareUpTo(sorted, (pair) => pair.value, 2.99, 400)).toBeCloseTo(0.5);
  expect(shareUpTo(sorted, (pair) => pair.value, 0, 400)).toBe(0);
  expect(shareUpTo(sorted, (pair) => pair.value, 9, 400)).toBe(1);
  expect(rankQuantile(sorted, (pair) => pair.value, 1, 400)).toBe(4);
  expect(rankQuantile(pairsOf([5, 1]).sort((a, b) => a.signedError - b.signedError),
    (pair) => pair.signedError, 0.01)).toBe(1);
});

// 1000 errors spread over ±150%.
const wide = Array.from({length: 1000}, (_, i) => -150 + (300 * i) / 999);

test('the trimmed S-curve reaches the farther of P1/P99 and ±100%, within the data', () => {
  // Percentiles inside ±100%: the edges sit at ±100%.
  expect(scurveTrim(pairsOf([...core, 800, -400]))).toEqual([-100, 100]);
  // Percentiles beyond ±100%: the edges sit at them.
  const [low, high] = scurveTrim(pairsOf([...wide, 900, -900]));
  expect(low).toBeLessThan(-140);
  expect(high).toBeGreaterThan(140);
  expect(high).toBeLessThan(150);
  // Never past the data, and 0 stays in view.
  expect(scurveTrim(pairsOf(core))).toEqual([-30, 30]);
  expect(scurveTrim(pairsOf(core.map((e) => e + 50)))[0]).toBe(0);
  expect(trimmable({kind: 'ranked', pairs: pairsOf([...core, 800])})).toBe(true);
  expect(trimmable({kind: 'ranked', pairs: pairsOf(core)})).toBe(false);
  expect(trimmable({kind: 'scatter', pairs: pairsOf(core)})).toBe(false);
});

test('the trimmed CDF ends at the farther of P98 and 100%, within the data', () => {
  expect(cdfTrim(pairsOf([...core, 800, 600]), 202, false)).toBe(100);
  const cap = cdfTrim(pairsOf([...wide, 900]), 1001, false);
  expect(cap).toBeGreaterThan(140);
  expect(cap).toBeLessThan(150);
  expect(cdfTrim(pairsOf(core), 200, false)).toBe(30);
  expect(trimmable({kind: 'cdf', pairs: pairsOf([...core, 800]), log: false})).toBe(true);
  expect(trimmable({kind: 'cdf', pairs: pairsOf(core), log: false})).toBe(false);
});

test('exact matches do not rule out a log CDF axis', () => {
  const errors = [0, 0.1, 0.3, 1, 3, 10, 30, 100];
  expect(preferLogScale(errors)).toBe(false);
  expect(preferErrorLog(errors)).toBe(true);
});
