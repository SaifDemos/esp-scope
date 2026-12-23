import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';

const appSource = await readFile(new URL('../app.js', import.meta.url), 'utf8');
const start = appSource.indexOf('function clamp(');
const end = appSource.indexOf('function syncNumberPair');
assert.ok(start > 0 && end > start);

const ctx = vm.createContext({});
vm.runInContext(
  appSource.slice(start, end) +
    '\nthis.normalizeMemory=normalizeMemory;this.parseMemories=parseMemories;this.serializeMemories=serializeMemories;this.mergeMemories=mergeMemories;',
  ctx,
);

test('normalizeMemory stores frequency, span, filter, gain and a trimmed label', () => {
  const m = ctx.normalizeMemory({
    label: '  APRS  ',
    frequency: '144.6',
    rate: 80000000,
    bandwidth: 0,
    gainMode: 'MANUAL',
    gain: 42,
  }, 100, 6000);
  assert.equal(m.label, 'APRS');
  assert.equal(m.frequency, 145);
  assert.equal(m.rate, 80000000);
  assert.equal(m.bandwidth, 0);
  assert.equal(m.gainMode, 'MANUAL');
  assert.equal(m.gain, 42);
  assert.ok(m.id);
  assert.equal(ctx.normalizeMemory({ frequency: 9999 }, 100, 6000).frequency, 6000);
  assert.equal(ctx.normalizeMemory(null), null);
  assert.equal(ctx.normalizeMemory({ label: '  ', frequency: 2412 }).label, '2412 MHz');
});

test('serializeMemories and parseMemories round-trip through JSON', () => {
  const list = [
    { id: 'a', label: 'Wi-Fi 6', frequency: 2442, rate: 40000000, bandwidth: 20, gainMode: 'MANUAL', gain: 30 },
    { id: 'b', label: '5.5', frequency: 5500, rate: 80000000, bandwidth: 0, gainMode: 'HARDWARE', gain: 40 },
  ];
  const parsed = ctx.parseMemories(ctx.serializeMemories(list), 100, 6000);
  assert.equal(parsed.length, 2);
  assert.deepEqual(
    Array.from(parsed, (m) => [m.id, m.label, m.frequency, m.rate, m.bandwidth, m.gainMode, m.gain]),
    list.map((m) => [m.id, m.label, m.frequency, m.rate, m.bandwidth, m.gainMode, m.gain]),
  );
  assert.equal(ctx.parseMemories('not json'), null);
  assert.equal(ctx.parseMemories('{"foo":1}'), null);
});

test('parseMemories skips bad entries and deduplicates ids; mergeMemories updates in place', () => {
  const parsed = ctx.parseMemories({
    memories: [
      { id: 'x', label: 'One', frequency: 2412 },
      { id: 'x', label: 'Two', frequency: 2442 },
      { label: null, frequency: 'bad' },
    ],
  }, 100, 6000);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].id, 'x');
  assert.equal(parsed[1].id, 'x-2');
  const merged = ctx.mergeMemories([parsed[0], parsed[1]], [{ id: 'x', label: 'Updated', frequency: 2452 }]);
  assert.equal(merged.length, 2);
  assert.equal(merged[0].label, 'Updated');
  assert.equal(merged[0].frequency, 2452);
  assert.equal(merged[1].id, 'x-2');
});
