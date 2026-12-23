import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const LTE = createRequire(import.meta.url)('../lte.js');

// Build a synthetic 20 MHz-carrier centre (sync + CRS + PBCH) at 16 MS/s.
function makeBursts({ pci, ports, bandwidthCode, offsetHz, count, noise, seed, tdd = false }) {
  let s = seed;
  const rand = () => ((s = (s * 48271) % 2147483647) / 2147483647);
  const gauss = () => Math.sqrt(-2 * Math.log(rand())) * Math.cos(2 * Math.PI * rand());
  const n2 = pci % 3, n1 = Math.floor(pci / 3);
  const gains = [[1, 0], [0.3, 0.7], [-0.6, 0.4], [0.5, -0.5]];
  const mul = (a, b) => [a[0] * b[0] - a[1] * b[1], a[0] * b[1] + a[1] * b[0]];
  const pbch = (sfn) => {
    const bits = [];
    const push = (v, n) => { for (let i = n - 1; i >= 0; i--) bits.push((v >> i) & 1); };
    push(bandwidthCode, 3); push(0, 3); push(sfn >> 2, 8); push(0, 10);
    push(LTE.crc16(bits) ^ { 1: 0, 2: 0xffff, 4: 0x5555 }[ports], 16);
    const streams = [0o133, 0o171, 0o165].map((g) =>
      bits.map((_, k) => {
        let p = 0;
        for (let j = 0; j < 7; j++) p ^= ((g >> (6 - j)) & 1) & bits[(k - j + 40) % 40];
        return p;
      }));
    const perm = [1, 17, 9, 25, 5, 21, 13, 29, 3, 19, 11, 27, 7, 23, 15, 31, 0, 16, 8, 24, 4, 20, 12, 28, 2, 18, 10, 26, 6, 22, 14, 30];
    const circ = [];
    for (const st of streams) for (const c of perm) for (let r = 0; r < 2; r++) if (r * 32 + c >= 24) circ.push(st[r * 32 + c - 24]);
    const scr = LTE.gold(pci, 1920);
    const b = Array.from({ length: 480 }, (_, i) => circ[i % 120] ^ scr[(sfn % 4) * 480 + i]);
    return Array.from({ length: 240 }, (_, i) => [(1 - 2 * b[2 * i]) / Math.SQRT2, (1 - 2 * b[2 * i + 1]) / Math.SQRT2]);
  };
  // List of symbols: start time (1.92 MS/s units, relative to PSS) and [freqIndex, value] pairs.
  const symbols = (sfn, subframe) => {
    const sync = (values) => values.map((v, k) => [k < 31 ? k - 31 : k - 30, mul(v, gains[0])]);
    const u = [25, 29, 34][n2];
    const pss = Array.from({ length: 62 }, (_, k) => {
      const a = (-Math.PI * u * (k < 31 ? k * (k + 1) : (k + 1) * (k + 2))) / 63;
      return [Math.cos(a), Math.sin(a)];
    });
    const out = [[0, sync(pss)], [tdd ? -412 : -137, sync(LTE.sss(n1, n2, subframe).map((v) => [v, 0]))]];
    if (subframe !== 0) return out;
    const data = pbch(sfn);
    const x = Array.from({ length: 4 }, () => Array.from({ length: 72 }, () => [0, 0]));
    let at = 0;
    const res = [];
    for (let l = 0; l < 4; l++) for (let k = 0; k < 72; k++) if (l > 1 || k % 3 !== pci % 3) res.push([l, k]);
    const add = (l, k, v, port) => { const w = mul(v, gains[port]); x[l][k][0] += w[0]; x[l][k][1] += w[1]; };
    for (let i = 0; i < 240; i += 2) {
      const [a, b] = [res[i], res[i + 1]];
      if (ports === 1) { add(...a, data[i], 0); add(...b, data[i + 1], 0); }
      else {
        const [p, q] = ports === 2 ? [0, 1] : i % 4 === 0 ? [0, 2] : [1, 3];
        const g = Math.SQRT1_2, x0 = data[i].map((v) => v * g), x1 = data[i + 1].map((v) => v * g);
        add(...a, x0, p); add(...b, x1, p);
        add(...a, [-x1[0], x1[1]], q); add(...b, [x0[0], -x0[1]], q);
      }
      at += 2;
    }
    for (let port = 0; port < ports; port++) {
      const l = port < 2 ? 0 : 1, v = [0, 3, 3, 0][port];
      const c = LTE.gold(1024 * (14 + l + 1) * (2 * pci + 1) + 2 * pci + 1, 440);
      for (let m = 0; m < 12; m++)
        add(l, 6 * m + ((v + pci) % 6), [(1 - 2 * c[2 * (104 + m)]) * Math.SQRT1_2, (1 - 2 * c[2 * (104 + m) + 1]) * Math.SQRT1_2], port);
    }
    (tdd ? [-1234, -1097, -960, -823] : [138, 275, 412, 549]).forEach((start, l) => out.push([start, x[l].map((v, k) => [k < 36 ? k - 36 : k - 35, v])]));
    return out;
  };
  return Array.from({ length: count }, (_, b) => {
    const n = 16380, iq = new Float32Array(2 * n);
    const phase = rand() * 9600 - 100; // PSS position, 1.92 MS/s units, within 5 ms
    const sfn = Math.floor(rand() * 1024), subframe = rand() < 0.5 ? 0 : 5;
    for (const [start, carriers] of symbols(sfn, subframe)) {
      const t0 = ((phase + start) * 25) / 3; // in 16 MS/s samples
      const from = Math.max(0, Math.ceil(t0 - (9 * 25) / 3)), to = Math.min(n, Math.floor(t0 + (128 * 25) / 3));
      for (const [k, v] of carriers)
        for (let i = from; i < to; i++) {
          const a = (2 * Math.PI * k * 15000 * (i - t0)) / 16e6;
          iq[2 * i] += (v[0] * Math.cos(a) - v[1] * Math.sin(a)) / 60;
          iq[2 * i + 1] += (v[0] * Math.sin(a) + v[1] * Math.cos(a)) / 60;
        }
    }
    for (let i = 0; i < n; i++) {
      const a = (2 * Math.PI * offsetHz * i) / 16e6;
      const re = iq[2 * i] + noise * gauss(), im = iq[2 * i + 1] + noise * gauss();
      iq[2 * i] = re * Math.cos(a) - im * Math.sin(a);
      iq[2 * i + 1] = re * Math.sin(a) + im * Math.cos(a);
    }
    return iq;
  });
}

for (const [pci, ports, code, mhz] of [[315, 2, 5, 20], [41, 4, 3, 10], [200, 1, 2, 5]])
  test(`decodes cell ${pci}, ${mhz} MHz, ${ports} port(s)`, async () => {
    const bursts = makeBursts({ pci, ports, bandwidthCode: code, offsetHz: 22500, count: 60, noise: 0.12, seed: pci });
    const r = await LTE.analyze(bursts, 16e6, 0);
    assert.equal(r.pci, pci);
    assert.equal(r.mib.bandwidthMhz, mhz);
    assert.equal(r.mib.ports, ports);
  });

test('decodes a TDD cell', async () => {
  const bursts = makeBursts({ pci: 41, ports: 2, bandwidthCode: 5, offsetHz: 22500, count: 300, noise: 0.12, seed: 5, tdd: true });
  const r = await LTE.analyze(bursts, 16e6, 0);
  assert.equal(r.mode, 'TDD');
  assert.equal(r.pci, 41);
  assert.equal(r.mib.bandwidthMhz, 20);
});

test('drops a narrow block that overlaps a wide one', () => {
  const db = Array.from({ length: 1024 }, (_, i) => {
    const f = 2140 + (i * 40) / 1024;
    return f > 2151 && f < 2155.5 ? -34 : f >= 2155.5 && f < 2169 ? -42 : -60;
  });
  assert.deepEqual(LTE.findBlocks(db, 2140, 40 / 1024).map((b) => b.width), [18]);
});

test('reports nothing for noise', async () => {
  const bursts = Array.from({ length: 30 }, (_, b) => {
    let s = b + 1;
    return Float32Array.from({ length: 32760 }, () => ((s = (s * 48271) % 2147483647) / 2147483647 - 0.5) * 0.4);
  });
  assert.equal((await LTE.analyze(bursts, 16e6)).found, false);
});

test('finds a standard-width block next to a weaker plateau', () => {
  const db = Array.from({ length: 1024 }, (_, i) => {
    const f = 2140 + (i * 40) / 1024;
    return f > 2151 && f < 2169 ? -38 : f >= 2169 && f < 2174 ? -49 : -57;
  });
  assert.ok(LTE.findBlocks(db, 2140, 40 / 1024).some((b) => Math.abs(b.centre - 2160) < 0.2 && b.width === 18));
});
