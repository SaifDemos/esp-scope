import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';

const appSource = await readFile(new URL('../app.js', import.meta.url), 'utf8');

function loadFns() {
  const ctx = vm.createContext({ performance, Math, Number });
  const clampStart = appSource.indexOf('function clamp(n, min, max)');
  const clampEnd = appSource.indexOf('function syncNumberPair');
  const panoStart = appSource.indexOf('const PANO_STEP_FRAC');
  const panoEnd = appSource.indexOf('const sonify = {');
  assert.ok(clampStart > 0 && panoStart > 0 && panoEnd > panoStart);
  vm.runInContext(
    appSource.slice(clampStart, clampEnd) + '\n' +
      appSource.slice(panoStart, panoEnd) + '\n' +
      'this.clamp=clamp;this.panoramaCenters=panoramaCenters;this.stitchPanorama=stitchPanorama;this.panoramaFrequencyAt=panoramaFrequencyAt;this.panoramaDisplayRange=panoramaDisplayRange;this.expandPanoRows=expandPanoRows;',
    ctx,
  );
  return ctx;
}

test('panoramaCenters produces increasing whole-MHz steps of about 0.75 x span within range', () => {
  const c = loadFns();
  const centers = c.panoramaCenters(2400, 2484, 80, 100, 6000);
  assert.ok(centers.length >= 2);
  assert.ok(centers[0] >= 2400 && centers[0] <= 2410, 'first center covers start');
  assert.ok(centers.every((n) => Number.isInteger(n) && n >= 100 && n <= 6000));
  for (let i = 1; i < centers.length; i++) {
    const step = centers[i] - centers[i - 1];
    assert.ok(step >= 50 && step <= 65, `step ${step} should be ~0.75*80=60 MHz`);
  }
  // start/stop clamped to firmware range
  const clamped = c.panoramaCenters(100, 600, 80, 200, 500);
  assert.ok(clamped.every((n) => n >= 200 && n <= 500));
});

test('stitchPanorama keeps only middle slices and tiles them without seams', () => {
  const c = loadFns();
  const n = 1000, span = 80; // 80 MHz span, 0.08 MHz/bin
  const make = (center, level) => ({ centerMHz: center, rate: span * 1e6, spectrum: new Float32Array(n).fill(level), fresh: true });
  const centers = c.panoramaCenters(2400, 2520, span, 100, 6000);
  const captures = centers.map((mhz) => make(mhz, -40 + centers.indexOf(mhz)));
  const { spectrum, coverage } = c.stitchPanorama(captures, 2400, 2520, 1200);
  assert.equal(spectrum.length, 1200);
  assert.equal(coverage.length, 1200);
  assert.ok(Array.from(coverage).every((v) => v === 1), 'no gaps when all steps are fresh');
  assert.ok(Array.from(spectrum).every(Number.isFinite));
  // near left edge should come from first capture (-40), near right edge from last
  assert.equal(spectrum[10], -40);
  assert.equal(spectrum[1190], -40 + centers.length - 1);
});

test('stitchPanorama leaves NaN gaps for failed or stale steps, never old data', () => {
  const c = loadFns();
  const n = 1000, span = 80;
  const good = (center, level) => ({ centerMHz: center, rate: span * 1e6, spectrum: new Float32Array(n).fill(level), fresh: true });
  const bad = (center) => ({ centerMHz: center, rate: span * 1e6, spectrum: new Float32Array(n).fill(-10), fresh: false });
  const captures = [good(2400, -50), bad(2460), good(2520, -30)];
  const { spectrum, coverage } = c.stitchPanorama(captures, 2400, 2520, 1200);
  // middle region covered only by the bad capture -> NaN and coverage 0
  assert.equal(coverage[600], 0);
  assert.ok(Number.isNaN(spectrum[600]));
  // left and right regions keep fresh data; stale -10 leak never appears
  assert.equal(spectrum[100], -50);
  assert.equal(spectrum[1100], -30);
  assert.ok(Array.from(spectrum).every((v) => Number.isNaN(v) || v < -9), 'no stale strong signal leaked');
});

test('panoramaFrequencyAt maps click position to frequency within start/stop', () => {
  const c = loadFns();
  assert.equal(c.panoramaFrequencyAt(0, 2400, 2500), 2400);
  assert.equal(c.panoramaFrequencyAt(0.5, 2400, 2500), 2450);
  assert.equal(c.panoramaFrequencyAt(1, 2400, 2500), 2500);
  assert.equal(c.panoramaFrequencyAt(-1, 2400, 2500), 2400);
  assert.equal(c.panoramaFrequencyAt(2, 2400, 2500), 2500);
});

test('panoramaDisplayRange covers the sweep range rather than the capture span', () => {
  const c = loadFns();
  const d = c.panoramaDisplayRange(2100, 2200);
  assert.equal(d.frequency, 2150);
  assert.equal(d.rate, 100e6);
  // Axis endpoints from axisTicks formula: center +/- rate/2
  assert.equal(d.frequency - d.rate / 2e6, 2100);
  assert.equal(d.frequency + d.rate / 2e6, 2200);
});

test('expandPanoRows repeats each sweep by rowHeight and preserves gaps', () => {
  const c = loadFns();
  const a = new Float32Array([1, 2]), b = new Float32Array([3, 4]);
  const rows = c.expandPanoRows([{ spectrum: a }, null, { spectrum: b }], 10, 3);
  assert.equal(rows.length, 9);
  assert.deepEqual(Array.from(rows.slice(0, 3)), [a, a, a]);
  assert.deepEqual(Array.from(rows.slice(3, 6)), [null, null, null]);
  assert.deepEqual(Array.from(rows.slice(6, 9)), [b, b, b]);
  // clipped to panel height
  assert.equal(c.expandPanoRows([{ spectrum: a }, { spectrum: b }], 5, 4).length, 5);
  assert.equal(c.expandPanoRows([{ spectrum: a }], 0, 4).length, 0);
  // accepts plain spectrum rows for older callers
  assert.equal(c.expandPanoRows([a], 2, 2)[1], a);
});
