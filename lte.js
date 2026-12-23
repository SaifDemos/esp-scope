'use strict';
// Receive-only LTE FDD/TDD cell detection: PSS, SSS and MIB (3GPP TS 36.211 / 36.212).
// Input: interleaved float I/Q as returned by radio.capture(). No DOM access.
const LTE = (() => {
  const FS = 1.92e6;
  // Useful-symbol starts relative to the PSS. TDD sends PSS in subframe 1, after SSS and PBCH.
  const MODES = {
    FDD: { sss: 137, pbch: [138, 275, 412, 549] },
    TDD: { sss: 412, pbch: [-1234, -1097, -960, -823] },
  };
  const PERM = [1, 17, 9, 25, 5, 21, 13, 29, 3, 19, 11, 27, 7, 23, 15, 31,
    0, 16, 8, 24, 4, 20, 12, 28, 2, 18, 10, 26, 6, 22, 14, 30];

  function fft(re, im, inverse = false) {
    const n = re.length;
    for (let i = 1, j = 0; i < n; i++) {
      let bit = n >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) {
        [re[i], re[j]] = [re[j], re[i]];
        [im[i], im[j]] = [im[j], im[i]];
      }
    }
    for (let len = 2; len <= n; len *= 2) {
      const a = ((inverse ? 2 : -2) * Math.PI) / len;
      for (let j = 0; j < len / 2; j++) {
        const wr = Math.cos(a * j),
          wi = Math.sin(a * j);
        for (let k = j; k < n; k += len) {
          const l = k + len / 2,
            tr = re[l] * wr - im[l] * wi,
            ti = re[l] * wi + im[l] * wr;
          re[l] = re[k] - tr;
          im[l] = im[k] - ti;
          re[k] += tr;
          im[k] += ti;
        }
      }
    }
  }

  // Shift by -offsetHz, low-pass, and resample to 1.92 MS/s.
  function downsample(iq, rate, offsetHz = 0) {
    const n = iq.length / 2,
      step = rate / FS,
      half = 100,
      cut = 700e3 / rate;
    let meanI = 0,
      meanQ = 0;
    for (let i = 0; i < n; i++) {
      meanI += iq[2 * i] / n;
      meanQ += iq[2 * i + 1] / n;
    }
    const xr = new Float64Array(n),
      xi = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const a = (-2 * Math.PI * offsetHz * i) / rate,
        c = Math.cos(a),
        s = Math.sin(a),
        r = iq[2 * i] - meanI,
        q = iq[2 * i + 1] - meanQ;
      xr[i] = r * c - q * s;
      xi[i] = r * s + q * c;
    }
    const m = Math.floor(n / step),
      re = new Float64Array(m),
      im = new Float64Array(m);
    for (let k = 0; k < m; k++) {
      const pos = k * step,
        lo = Math.max(0, Math.ceil(pos - half)),
        hi = Math.min(n - 1, Math.floor(pos + half));
      for (let i = lo; i <= hi; i++) {
        const d = i - pos,
          x = 2 * cut * d,
          h = 2 * cut * (x ? Math.sin(Math.PI * x) / (Math.PI * x) : 1) * (0.54 + 0.46 * Math.cos((Math.PI * d) / half));
        re[k] += h * xr[i];
        im[k] += h * xi[i];
      }
    }
    return { re, im };
  }

  const carrier = (k) => (k < 31 ? k - 31 : k - 30); // 62 sync subcarriers

  // PSS in time (128 samples), normalised, with a trial frequency offset.
  function pssTime(n2, cfo) {
    const u = [25, 29, 34][n2],
      re = new Float64Array(128),
      im = new Float64Array(128);
    let energy = 0;
    for (let t = 0; t < 128; t++) {
      for (let k = 0; k < 62; k++) {
        const m = k < 31 ? k * (k + 1) : (k + 1) * (k + 2),
          a = (-Math.PI * u * m) / 63 + (2 * Math.PI * carrier(k) * t) / 128;
        re[t] += Math.cos(a);
        im[t] += Math.sin(a);
      }
      const a = (2 * Math.PI * cfo * t) / FS,
        r = re[t];
      re[t] = r * Math.cos(a) - im[t] * Math.sin(a);
      im[t] = r * Math.sin(a) + im[t] * Math.cos(a);
      energy += re[t] ** 2 + im[t] ** 2;
    }
    const g = 1 / Math.sqrt(energy);
    return { re: re.map((v) => v * g), im: im.map((v) => v * g) };
  }

  const SIZE = 4096,
    CFOS = Array.from({ length: 61 }, (_, i) => -75000 + i * 2500);
  let refs;
  function references() {
    if (refs) return refs;
    refs = [];
    for (let n2 = 0; n2 < 3; n2++)
      for (const cfo of CFOS) {
        const t = pssTime(n2, cfo),
          re = new Float64Array(SIZE),
          im = new Float64Array(SIZE);
        re.set(t.re);
        im.set(t.im);
        fft(re, im);
        refs.push({ n2, cfo, re, im });
      }
    return refs;
  }

  // Strongest PSS in one downsampled burst.
  function findPss(x) {
    const n = x.re.length,
      xr = new Float64Array(SIZE),
      xi = new Float64Array(SIZE);
    xr.set(x.re);
    xi.set(x.im);
    fft(xr, xi);
    const edge = Math.round((560e3 / FS) * SIZE);
    for (let k = edge + 1; k < SIZE - edge; k++) xr[k] = xi[k] = 0;
    const yr = xr.slice(),
      yi = xi.slice();
    fft(yr, yi, true);
    const sum = new Float64Array(n + 1);
    for (let i = 0; i < n; i++) sum[i + 1] = sum[i] + (yr[i] ** 2 + yi[i] ** 2) / SIZE ** 2;
    let best = { score: 0, lag: 0, n2: 0, cfo: 0 };
    const cr = new Float64Array(SIZE),
      ci = new Float64Array(SIZE);
    for (const ref of references()) {
      for (let k = 0; k < SIZE; k++) {
        cr[k] = xr[k] * ref.re[k] + xi[k] * ref.im[k];
        ci[k] = xi[k] * ref.re[k] - xr[k] * ref.im[k];
      }
      fft(cr, ci, true);
      for (let lag = 0; lag <= n - 128; lag++) {
        const score = (cr[lag] ** 2 + ci[lag] ** 2) / SIZE ** 2 / (sum[lag + 128] - sum[lag] + 1e-12);
        if (score > best.score) best = { score, lag, n2: ref.n2, cfo: ref.cfo };
      }
    }
    return best;
  }

  // Refine timing and frequency around a hit (the two PSS halves give the residual).
  function refine(x, n2, cfoGuess) {
    let best;
    const ref = pssTime(n2, cfoGuess);
    for (let lag = 0; lag <= x.re.length - 128; lag++) {
      let ar = 0, ai = 0, br = 0, bi = 0, e = 1e-12;
      for (let t = 0; t < 128; t++) {
        const r = x.re[lag + t],
          i = x.im[lag + t],
          pr = r * ref.re[t] + i * ref.im[t],
          pi = i * ref.re[t] - r * ref.im[t];
        if (t < 64) { ar += pr; ai += pi; } else { br += pr; bi += pi; }
        e += r * r + i * i;
      }
      const score = ((ar + br) ** 2 + (ai + bi) ** 2) / e;
      if (!best || score > best.score) {
        const phase = Math.atan2(bi * ar - br * ai, br * ar + bi * ai);
        best = { score, lag, n2, cfo: cfoGuess + (phase * FS) / (2 * Math.PI * 64) };
      }
    }
    return best;
  }

  // 72 (or 62) subcarriers of the symbol starting at `start`, after CFO removal.
  function symbol(x, start, cfo, half) {
    const re = new Float64Array(128),
      im = new Float64Array(128);
    for (let t = 0; t < 128; t++) {
      const a = (-2 * Math.PI * cfo * (start + t)) / FS,
        c = Math.cos(a),
        s = Math.sin(a);
      re[t] = x.re[start + t] * c - x.im[start + t] * s;
      im[t] = x.re[start + t] * s + x.im[start + t] * c;
    }
    fft(re, im);
    const out = [];
    for (let k = -half; k <= half; k++) if (k) out.push([re[(k + 128) % 128], im[(k + 128) % 128]]);
    return out;
  }

  function mseq(taps) {
    const x = [0, 0, 0, 0, 1];
    for (let i = 0; i < 26; i++) x.push(taps.reduce((s, t) => s ^ x[i + t], 0));
    return x.map((b) => 1 - 2 * b);
  }
  const S = mseq([2, 0]),
    C = mseq([3, 0]),
    Z = mseq([4, 2, 1, 0]);
  function sss(n1, n2, subframe) {
    const qp = Math.floor(n1 / 30),
      q = Math.floor((n1 + (qp * (qp + 1)) / 2) / 30),
      mp = n1 + (q * (q + 1)) / 2,
      m0 = mp % 31,
      m1 = (m0 + Math.floor(mp / 31) + 1) % 31,
      [a, b] = subframe === 0 ? [m0, m1] : [m1, m0];
    const d = new Array(62);
    for (let n = 0; n < 31; n++) {
      d[2 * n] = S[(n + a) % 31] * C[(n + n2) % 31];
      d[2 * n + 1] = S[(n + b) % 31] * C[(n + n2 + 3) % 31] * Z[(n + a) % 31];
    }
    return d;
  }

  // Rank all 168 cell groups, summing over the hits.
  function rankGroups(hits, n2, gap) {
    const total = new Float64Array(168);
    let used = 0;
    const u = [25, 29, 34][n2];
    for (const { x, lag, cfo } of hits) {
      if (lag < gap) continue;
      used++;
      const p = symbol(x, lag, cfo, 31),
        s = symbol(x, lag - gap, cfo, 31);
      const h = p.map(([r, i], k) => {
        const m = k < 31 ? k * (k + 1) : (k + 1) * (k + 2),
          a = (Math.PI * u * m) / 63;
        return [r * Math.cos(a) - i * Math.sin(a), r * Math.sin(a) + i * Math.cos(a)];
      });
      const z = s.map(([r, i], k) => {
        let hr = 0, hi = 0;
        for (let j = Math.max(0, k - 1); j <= Math.min(61, k + 1); j++) {
          hr += h[j][0];
          hi += h[j][1];
        }
        return [r * hr + i * hi, i * hr - r * hi];
      });
      const norm = Math.sqrt(62 * z.reduce((e, [r, i]) => e + r * r + i * i, 0)) + 1e-12;
      for (let n1 = 0; n1 < 168; n1++) {
        let best = 0;
        for (const sf of [0, 5]) {
          const d = sss(n1, n2, sf);
          let r = 0, i = 0;
          for (let k = 0; k < 62; k++) {
            r += d[k] * z[k][0];
            i += d[k] * z[k][1];
          }
          best = Math.max(best, Math.hypot(r, i) / norm);
        }
        total[n1] += best;
      }
    }
    const groups = [...total.keys()].sort((a, b) => total[b] - total[a]);
    return { groups, quality: used ? total[groups[0]] / used : 0 };
  }

  function gold(init, length) {
    const n = 1600 + length + 31,
      a = new Uint8Array(n),
      b = new Uint8Array(n);
    a[0] = 1;
    for (let i = 0; i < 31; i++) b[i] = (init >>> i) & 1;
    for (let i = 0; i + 31 < n; i++) {
      a[i + 31] = a[i + 3] ^ a[i];
      b[i + 31] = b[i + 3] ^ b[i + 2] ^ b[i + 1] ^ b[i];
    }
    return Uint8Array.from({ length }, (_, i) => a[i + 1600] ^ b[i + 1600]);
  }

  // Channel of one antenna port across the 72 central subcarriers.
  function channel(sym, pci, port, l) {
    const v = [0, 3, 3, 0][port],
      c = gold(1024 * (14 + l + 1) * (2 * pci + 1) + 2 * pci + 1, 440),
      freq = (i) => (i < 36 ? i - 36 : i - 35),
      pilots = [];
    for (let m = 0; m < 12; m++) {
      const k = 6 * m + ((v + pci) % 6),
        pr = 1 - 2 * c[2 * (104 + m)],
        pi = 1 - 2 * c[2 * (104 + m) + 1],
        [r, i] = sym[k];
      pilots.push([freq(k), (r * pr + i * pi) / 2, (i * pr - r * pi) / 2]);
    }
    return Array.from({ length: 72 }, (_, k) => {
      const f = freq(k);
      let j = 0;
      while (j < 10 && pilots[j + 1][0] < f) j++;
      const [f0, r0, i0] = pilots[j],
        [f1, r1, i1] = pilots[j + 1],
        t = (f - f0) / (f1 - f0);
      return [r0 + (r1 - r0) * t, i0 + (i1 - i0) * t];
    });
  }

  function viterbi(llr) {
    const parity = (v) => {
      let p = 0;
      for (; v; v &= v - 1) p ^= 1;
      return p;
    };
    const out = Array.from({ length: 128 }, (_, reg) => [0o133, 0o171, 0o165].map((g) => 1 - 2 * parity(reg & g)));
    let metric = new Float64Array(64);
    const back = [];
    for (let t = 0; t < 120; t++) {
      const next = new Float64Array(64).fill(-Infinity),
        from = new Uint8Array(64);
      for (let s = 0; s < 64; s++)
        for (let bit = 0; bit < 2; bit++) {
          const reg = (bit << 6) | s,
            o = out[reg],
            m = metric[s] + o[0] * llr[0][t % 40] + o[1] * llr[1][t % 40] + o[2] * llr[2][t % 40],
            to = reg >> 1;
          if (m > next[to]) {
            next[to] = m;
            from[to] = s;
          }
        }
      metric = next;
      back.push(from);
    }
    let s = metric.indexOf(Math.max(...metric));
    const bits = new Array(120);
    for (let t = 119; t >= 0; t--) {
      bits[t] = s >> 5;
      s = back[t][s];
    }
    return bits.slice(40, 80);
  }

  function crc16(bits) {
    let r = 0;
    for (const b of bits) {
      const top = ((r >> 15) ^ b) & 1;
      r = (r << 1) & 0xffff;
      if (top) r ^= 0x1021;
    }
    return r;
  }

  // Try to decode the MIB from the PBCH that follows a subframe-0 PSS.
  function fits(x, lag, mode) {
    const { pbch } = MODES[mode];
    return lag + pbch[0] >= 0 && lag + pbch[3] + 128 <= x.re.length;
  }

  function decodeMib(x, lag, cfo, pci, mode = 'FDD') {
    if (!fits(x, lag, mode)) return null;
    const syms = MODES[mode].pbch.map((o) => symbol(x, lag + o, cfo, 36));
    const h = [0, 1, 2, 3].map((p) => channel(syms[p < 2 ? 0 : 1], pci, p, p < 2 ? 0 : 1));
    const res = [];
    syms.forEach((sym, l) => {
      for (let k = 0; k < 72; k++) if (l > 1 || k % 3 !== pci % 3) res.push({ y: sym[k], h: h.map((p) => p[k]) });
    });
    const scramble = gold(pci, 1920);
    const mulConj = (a, b) => [a[0] * b[0] + a[1] * b[1], a[1] * b[0] - a[0] * b[1]]; // a * conj(b)
    for (const ports of [1, 2, 4]) {
      const soft = [];
      if (ports === 1) for (const re of res) soft.push(...mulConj(re.y, re.h[0]));
      else
        for (let i = 0; i < 240; i += 2) {
          const [a, b] = [res[i], res[i + 1]],
            [p, q] = ports === 2 ? [0, 1] : i % 4 === 0 ? [0, 2] : [1, 3];
          const u = mulConj(a.y, a.h[p]), v = mulConj(b.h[q], b.y),
            w = mulConj(b.y, b.h[p]), z = mulConj(a.h[q], a.y);
          soft.push(u[0] + v[0], u[1] + v[1], w[0] - z[0], w[1] - z[1]);
        }
      for (let segment = 0; segment < 4; segment++) {
        const rm = new Float64Array(120);
        for (let n = 0; n < 480; n++) rm[n % 120] += soft[n] * (1 - 2 * scramble[480 * segment + n]);
        const llr = [new Float64Array(40), new Float64Array(40), new Float64Array(40)];
        let at = 0;
        for (let stream = 0; stream < 3; stream++)
          for (const col of PERM)
            for (let row = 0; row < 2; row++) {
              const idx = row * 32 + col;
              if (idx >= 24) llr[stream][idx - 24] = rm[at++];
            }
        const bits = viterbi(llr);
        const mask = { 1: 0, 2: 0xffff, 4: 0x5555 }[ports];
        const got = bits.slice(24).reduce((v, b) => (v << 1) | b, 0);
        if ((crc16(bits.slice(0, 24)) ^ mask) !== got) continue;
        const num = (from, len) => bits.slice(from, from + len).reduce((v, b) => (v << 1) | b, 0);
        const bandwidth = [1.4, 3, 5, 10, 15, 20][num(0, 3)];
        if (bandwidth === undefined) continue; // spare bits may be in use, so they are not checked
        return { bandwidthMhz: bandwidth, ports, sfn: num(6, 8) * 4 + segment };
      }
    }
    return null;
  }

  // bursts: array of Float32Array I/Q; offsetHz: carrier minus tuned frequency.
  async function analyze(bursts, rate, offsetHz = 0, progress = () => {}) {
    const pause = () => new Promise((r) => setTimeout(r, 0));
    const hits = [];
    for (let i = 0; i < bursts.length; i++) {
      const x = downsample(bursts[i], rate, offsetHz);
      hits.push({ x, ...findPss(x) });
      progress(`Searching sync signal ${i + 1}/${bursts.length}`);
      await pause();
    }
    const strong = hits.filter((h) => h.score > 0.32).sort((a, b) => b.score - a.score);
    const weight = (n2) => strong.filter((h) => h.n2 === n2).reduce((s, h) => s + h.score ** 2, 0);
    const n2 = [0, 1, 2].sort((a, b) => weight(b) - weight(a))[0];
    const same = strong.filter((h) => h.n2 === n2);
    if (same.length < 3) return { found: false, hits: same.length };
    const sorted = same.slice(0, 10).map((h) => h.cfo).sort((a, b) => a - b);
    const cfo0 = sorted[sorted.length >> 1];
    const result = { found: true, hits: same.length, n2, cfoHz: cfo0, score: same[0].score, mib: null };

    // One PSS can be mistaken for one shifted by a subcarrier: try all three.
    for (const shift of [0, -15000, 15000]) {
      progress('Reading cell ID and MIB');
      await pause();
      const fine = same.map((h) => ({ x: h.x, ...refine(h.x, n2, cfo0 + shift) })).sort((a, b) => b.score - a.score);
      const ranked = Object.keys(MODES)
        .map((mode) => ({ mode, ...rankGroups(fine.slice(0, 40), n2, MODES[mode].sss) }))
        .sort((a, b) => b.quality - a.quality);
      if (shift === 0) result.sssGuess = 3 * ranked[0].groups[0] + n2;
      // SSS ranking first; if that fails, let the MIB checksum test every group.
      for (const all of [false, true])
        for (const { mode, groups } of ranked) {
          const usable = fine.filter((h) => fits(h.x, h.lag, mode)).slice(0, all ? 6 : 30);
          const votes = new Map();
          for (const hit of usable) {
            for (const n1 of all ? groups.slice(6) : groups.slice(0, 6)) {
              const pci = 3 * n1 + n2;
              let mib = null;
              for (const d of [0, -350, 350])
                if ((mib = decodeMib(hit.x, hit.lag, hit.cfo + d, pci, mode))) break;
              if (!mib) continue;
              // Two bursts must agree, so a chance checksum match is not reported.
              const id = `${pci}/${mib.bandwidthMhz}/${mib.ports}`;
              votes.set(id, (votes.get(id) ?? 0) + 1);
              if (votes.get(id) >= 2) return { ...result, pci, mib, mode, cfoHz: hit.cfo };
            }
            await pause();
          }
        }
    }
    return result;
  }

  // Find flat blocks with a standard LTE occupied width in a power spectrum (dB).
  function findBlocks(db, startMhz, binMhz) {
    const w = Math.max(1, Math.round(0.15 / binMhz)),
      smooth = db.map((_, i) => {
        const s = db.slice(Math.max(0, i - w), i + w + 1).sort((a, b) => a - b);
        return s[s.length >> 1];
      });
    const floor = [...smooth].sort((a, b) => a - b)[Math.floor(smooth.length * 0.05)];
    const found = [];
    for (let above = 5; above <= 26; above += 1.5) {
      let from = -1;
      for (let i = 0; i <= smooth.length; i++) {
        const on = i < smooth.length && smooth[i] > floor + above;
        if (on && from < 0) from = i;
        if (!on && from >= 0) {
          // Blocks cut by the window edge have unknown width.
          if (from > 0 && i < smooth.length) {
            const width = (i - from) * binMhz,
              nominal = [4.5, 9, 13.5, 18].find((v) => Math.abs(width - v) < 0.7);
            const centre = startMhz + ((from + i) / 2) * binMhz;
            if (nominal)
              found.push({ centre: Math.round(centre * 10) / 10, width: nominal, error: Math.abs(width - nominal) });
          }
          from = -1;
        }
      }
    }
    found.sort((a, b) => b.width - a.width || a.error - b.error);
    return found.filter((b, i) => !found.slice(0, i).some((o) => Math.abs(o.centre - b.centre) < (o.width + b.width) / 2 - 0.5));
  }

  return { analyze, findBlocks, downsample, findPss, decodeMib, sss, gold, crc16, fft };
})();
if (typeof module !== 'undefined') module.exports = LTE;
