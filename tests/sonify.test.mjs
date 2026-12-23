import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';

const appSource = await readFile(new URL('../app.js', import.meta.url), 'utf8');

function loadFns() {
  const ctx = vm.createContext({ performance, Math, Number });
  // grab helpers
  const clampStart = appSource.indexOf('function clamp(n, min, max)');
  const clampEnd = appSource.indexOf('function syncNumberPair');
  const sonStart = appSource.indexOf('function sonifyFreqHz');
  const sonEnd = appSource.indexOf('const sonify = {');
  assert.ok(clampStart > 0 && sonStart > 0 && sonEnd > sonStart);
  vm.runInContext(appSource.slice(clampStart, clampEnd) + '\n' + appSource.slice(sonStart, sonEnd) +
    '\nthis.clamp=clamp;this.sonifyFreqHz=sonifyFreqHz;this.sonifyLevel=sonifyLevel;', ctx);
  return ctx;
}

test('sonifyFreqHz maps span position to audible pitch monotonically', () => {
  const c = loadFns();
  const left = c.sonifyFreqHz(0);
  const mid = c.sonifyFreqHz(0.5);
  const right = c.sonifyFreqHz(1);
  assert.equal(left, 180);
  assert.equal(right, 2200);
  assert.ok(mid > left && mid < right);
  // log mapping: midpoint should be geometric mean
  assert.ok(Math.abs(mid - Math.sqrt(180 * 2200)) < 1e-6);
  // clamp out of range
  assert.equal(c.sonifyFreqHz(-1), 180);
  assert.equal(c.sonifyFreqHz(2), 2200);
});

test('sonifyLevel gates by squelch and scales strength to 0..1', () => {
  const c = loadFns();
  assert.equal(c.sonifyLevel(-100, -90, -120), 0); // below squelch
  assert.equal(c.sonifyLevel(-90, -90, -120), 0);  // at squelch
  assert.ok(c.sonifyLevel(-75, -90, -120) > 0);
  assert.ok(c.sonifyLevel(-75, -90, -120) < 1);
  assert.equal(c.sonifyLevel(-60, -90, -120), 1);  // full scale at/above squelch+denom
  assert.equal(c.sonifyLevel(NaN, -90, -120), 0);
});

test('sonifyLevel uses a minimum denominator to avoid divide-by-zero', () => {
  const c = loadFns();
  const v = c.sonifyLevel(-80, -80, -80);
  assert.equal(v, 0);
  const v2 = c.sonifyLevel(-74, -80, -80); // denom clamped to 6
  assert.ok(v2 > 0 && v2 <= 1);
});
