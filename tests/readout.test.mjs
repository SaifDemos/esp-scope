import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { statement } from './source.mjs';

const appSource = await readFile(new URL('../app.js', import.meta.url), 'utf8');

function load() {
  const ctx = vm.createContext({});
  vm.runInContext(statement(appSource, 'function readoutFrequency(c, x)'), ctx);
  return ctx.readoutFrequency;
}

test('cursor readout maps the plot position onto the tuned span', () => {
  const f = load();
  const c = { frequency: 2160, rate: 40e6 };
  assert.equal(f(c, 0), 2140);
  assert.equal(f(c, 0.5), 2160);
  assert.equal(f(c, 1), 2180);
});

test('cursor readout stays blank while a frequency is only half typed', () => {
  const f = load();
  assert.equal(f({ frequency: 23, rate: 40e6 }, 0.5), null);
  assert.equal(f({ frequency: NaN, rate: 40e6 }, 0.5), null);
  assert.equal(f({ frequency: 2160, rate: 0 }, 0.5), null);
});
