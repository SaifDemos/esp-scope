import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';

const appSource = await readFile(new URL('../app.js', import.meta.url), 'utf8');

function loadFns() {
  const ctx = vm.createContext({ performance });
  const start = appSource.indexOf('function makeLut(stops)');
  const end = appSource.indexOf('let activePalette = waterfallPalette');
  assert.ok(start > 0 && end > start);
  vm.runInContext(
    appSource.slice(start, end) +
      '\nthis.makeLut=makeLut;this.makeLut32=makeLut32;this.WATERFALL_THEMES=WATERFALL_THEMES;this.waterfallPalette=waterfallPalette;',
    ctx,
  );
  return ctx;
}

test('classic waterfall theme keeps the original LUT stops and background', () => {
  const c = loadFns();
  const p = c.waterfallPalette('classic');
  assert.equal(p.background, '#11191e');
  assert.equal(p.lut.length, 256);
  assert.equal(p.lut32.length, 256);
  assert.deepEqual(Array.from(p.lut[0]), [3, 8, 23]);
  assert.deepEqual(Array.from(p.lut[255]), [255, 244, 228]);
  // original mid stop (index 128 of 0-255 maps to t=3.5137 between stops 3 and 4)
  // stop3=[30,139,181], stop4=[66,213,174] => [48,177,177]
  assert.deepEqual(Array.from(p.lut[128]), [48, 177, 177]);
});

test('WebSDR theme is dark with purple/pink/yellow-white progression', () => {
  const c = loadFns();
  const p = c.waterfallPalette('websdr');
  assert.equal(p.background, '#000014');
  assert.deepEqual(Array.from(p.lut[0]), [0, 0, 0]);
  // low end stays dark/navy-purple, not bright
  const low = Array.from(p.lut[40]);
  assert.ok(low[2] > low[0] + 10, `low end should be bluish/purple: ${low}`);
  assert.ok(low[0] < 60 && low[1] < 40, `low end should be dark: ${low}`);
  // mid goes magenta/pink
  const mid = Array.from(p.lut[150]);
  assert.ok(mid[0] > 120 && mid[2] > 80, `mid should be pink/magenta: ${mid}`);
  assert.ok(mid[0] >= mid[1], `mid should lean pink not green: ${mid}`);
  // strong end is near yellow-white
  const hi = Array.from(p.lut[255]);
  assert.ok(hi[0] >= 250 && hi[1] >= 250 && hi[2] >= 250, `strong should be near white: ${hi}`);
});

test('waterfallPalette falls back to classic for unknown names', () => {
  const c = loadFns();
  assert.equal(c.waterfallPalette('nope').name, 'classic');
  assert.equal(c.waterfallPalette('nope').background, '#11191e');
});
