import {expect, test} from 'vitest';
import {cdfAxis, cdfTrim, countUpTo, drawChart, rankQuantile, scurveTrim, trimmable} from '../site/drawing.js';
import {preferErrorLog, preferLogScale} from '../site/model.js';

const pairsOf = (errors) => errors.map((signedError, i) => ({id: 'a', signedError, i}));
// 200 errors spread over ±30%, plus two extreme outliers.
const core = Array.from({length: 200}, (_, i) => -30 + (60 * i) / 199);

const byValue = (pair) => pair.value;
const signed = (pair) => pair.signedError;
const absolute = (pair) => Math.abs(pair.signedError);

test('rankQuantile interpolates sampled ranks among all comparisons', () => {
  const sorted = [1, 2, 3, 4].map((value, i) => ({value, rank: 1 + i * 133}));
  // Rank 200 lies 66/133 of the way from rank 134 (value 2) to rank 267 (3).
  expect(rankQuantile(sorted, byValue, 0.5, 400)).toBeCloseTo(2 + 66 / 133);
  expect(rankQuantile(sorted, byValue, 1, 400)).toBe(4);
  expect(rankQuantile(pairsOf([5, 1]).sort((a, b) => a.signedError - b.signedError), signed, 0.01)).toBe(1);
});

test('countUpTo counts known ranks exactly and estimates only a sample gap', () => {
  // Sampled ranks 1, 134, 267, 400 of 400; 132 unknown ranks lie in each gap.
  const sorted = [1, 2, 3, 4].map((value, i) => ({value, rank: 1 + i * 133}));
  expect(countUpTo(sorted, byValue, 0, false, 400)).toBe(0);
  expect(countUpTo(sorted, byValue, 9, false, 400)).toBe(400);
  // At a sampled value: strict leaves it out, non-strict counts it.
  expect(countUpTo(sorted, byValue, 2, false, 400)).toBe(134);
  expect(countUpTo(sorted, byValue, 2, true, 400)).toBe(1 + 132);
  // Halfway through a gap: half its unknown ranks.
  expect(countUpTo(sorted, byValue, 2.5, false, 400)).toBe(134 + 66);
  // A hosted percentile edge leaves about its percentile beyond it.
  const big = Array.from({length: 1500}, (_, i) => ({value: i, rank: 1 + Math.round((i * 99999) / 1499)}));
  const high = rankQuantile(big, byValue, 0.99, 100000);
  expect(1 - countUpTo(big, byValue, high, false, 100000) / 100000).toBeCloseTo(0.01, 4);
  const low = rankQuantile(big, byValue, 0.01, 100000);
  expect(countUpTo(big, byValue, low, true, 100000) / 100000).toBeCloseTo(0.01, 4);
});

test('beyond counts are exact with ties at the edge and with complete data', () => {
  // One case far below, 30 exactly at -100%: only the one is below the edge.
  const ties = pairsOf([-400, ...Array(30).fill(-100), ...Array(169).fill(0)]);
  const [low] = scurveTrim(ties);
  expect(low).toBe(-100);
  const ranked = [...ties].sort((a, b) => a.signedError - b.signedError);
  expect(countUpTo(ranked, signed, low, true) / ranked.length).toBe(0.005);
  // Complete data: one of three cases beyond 100%.
  const {sorted} = cdfAxis(pairsOf([0, 0, 800]), false);
  expect(1 - countUpTo(sorted, absolute, 100) / sorted.length).toBeCloseTo(1 / 3);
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

test('a log CDF whose axis starts past the cap is not trimmed', () => {
  // Mostly exact matches: the log axis starts at 1000%, right of 100%.
  const pairs = pairsOf([...Array(197).fill(0), 1000, 10000, 100000]);
  expect(cdfAxis(pairs, true).left).toBe(1000);
  expect(cdfTrim(pairs, 200, true)).toBeNull();
  expect(trimmable({kind: 'cdf', pairs, log: true})).toBe(false);
});

test('exact matches do not rule out a log CDF axis', () => {
  const errors = [0, 0.1, 0.3, 1, 3, 10, 30, 100];
  expect(preferLogScale(errors)).toBe(false);
  expect(preferErrorLog(errors)).toBe(true);
});

// Draws a trimmed chart on a recording context: its corner notes, its result,
// and the visible extent of every mark drawn inside the plot's clip (each
// path point, widened by an arc's radius, cut by the current clip).
function draw(spec) {
  const texts = [];
  const marks = [];
  const clips = [];
  let saved = [];
  let pending = null;
  const target = {};
  const record = (x, y, r = 0) => {
    const clip = clips.at(-1);
    if (!clip) return;
    marks.push({
      left: Math.max(x - r, clip.left),
      right: Math.min(x + r, clip.right),
      top: Math.max(y - r, clip.top),
      bottom: Math.min(y + r, clip.bottom),
    });
  };
  const context = new Proxy(target, {
    get(_, name) {
      if (name === 'measureText') return (text) => ({width: String(text).length * 5});
      if (name === 'fillText') return (text) => texts.push(String(text));
      if (name === 'save') return () => saved.push(clips.length);
      if (name === 'restore') return () => (clips.length = saved.pop() ?? 0);
      if (name === 'rect') return (x, y, w, h) => (pending = {left: x, right: x + w, top: y, bottom: y + h});
      if (name === 'clip')
        return () => {
          const outer = clips.at(-1) ?? {left: -Infinity, right: Infinity, top: -Infinity, bottom: Infinity};
          clips.push({
            left: Math.max(outer.left, pending.left),
            right: Math.min(outer.right, pending.right),
            top: Math.max(outer.top, pending.top),
            bottom: Math.min(outer.bottom, pending.bottom),
          });
        };
      if (name === 'moveTo' || name === 'lineTo') return (x, y) => record(x, y);
      if (name === 'arc') return (x, y, r) => record(x, y, r);
      if (name in target) return target[name];
      return () => {};
    },
    set(_, name, value) {
      target[name] = value;
      return true;
    },
  });
  const canvas = document.createElement('canvas');
  canvas.getContext = () => context;
  const theme = {grid: '#ddd', label: '#333', palette: ['#078'], roles: new Map()};
  const result = drawChart(canvas, {colors: new Map(), clip: true, ...spec}, theme, {});
  return {notes: texts.filter((text) => text.includes(' · ')), marks, result};
}
const notes = (spec) => draw(spec).notes;

test('trimmed charts note the exact share beyond each edge, with min below and max above', () => {
  const ties = pairsOf([-400, ...Array(30).fill(-100), ...Array(168).fill(0), 786]);
  expect(notes({kind: 'ranked', pairs: ties})).toEqual(['0.5% above · max +786%', '0.5% below · min -400%']);
  const cdf = pairsOf([...core, 800, 600]);
  expect(notes({kind: 'cdf', pairs: cdf, log: false})).toEqual(['1% beyond · max 800%']);
});

test('the log-factor S-curve keeps ties at its trimmed edge inside', () => {
  const pairs = pairsOf([...Array(197).fill(0), 130, 130, 800]);
  expect(scurveTrim(pairs)[1]).toBe(130);
  expect(notes({kind: 'ranked', pairs, factor: true})).toEqual(['0.5% above · max 9× slower']);
});

test('a share beyond too small for one decimal reads <0.1%', () => {
  const pairs = pairsOf([...Array.from({length: 9999}, (_, i) => (i % 100) - 50), 5000]);
  expect(notes({kind: 'cdf', pairs, log: false})).toEqual(['<0.1% beyond · max 5k%']);
});

test('nothing beyond a trimmed edge is painted', () => {
  // CDF: the step at 101% lies past the edge at 100%.
  const cdf = draw({kind: 'cdf', pairs: pairsOf([0, 0, 101]), log: false});
  expect(cdf.result.axes.x.domain[1]).toBe(100);
  const right = cdf.result.axes.x.range[1];
  expect(Math.max(...cdf.marks.map((mark) => mark.right))).toBeLessThanOrEqual(right);
  // S-curve: the dot at +101% lies past the top edge at +100%.
  const ranked = draw({kind: 'ranked', pairs: pairsOf([...Array(198).fill(0), 50, 101])});
  expect(ranked.result.axes.y.domain[1]).toBe(100);
  const top = Math.min(...ranked.result.axes.y.range);
  expect(Math.min(...ranked.marks.map((mark) => mark.top))).toBeGreaterThanOrEqual(top);
  // An untrimmed chart keeps its padding: the largest error is drawn.
  const full = draw({kind: 'cdf', pairs: pairsOf([0, 0, 101]), log: false, clip: false});
  expect(full.result.axes.x.domain[1]).toBeGreaterThan(101);
});

test('an exact percentile rank gives its own value, even after a large gap', () => {
  const edge = 130.29999999999998;
  const pairs = pairsOf([...Array(197).fill(-900), edge, 800, 900]);
  expect(scurveTrim(pairs)[1]).toBe(edge);
  expect(notes({kind: 'ranked', pairs})).toContain('1% above · max +900%');
});

test('cases beyond a cutting CDF edge are not selectable', () => {
  const {result} = draw({kind: 'cdf', pairs: pairsOf([0, 0, 100.00000001]), log: false});
  expect(result.axes.x.domain[1]).toBe(100);
  expect(result.hitPoints).toHaveLength(2);
});
