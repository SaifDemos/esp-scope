'use strict';
// "Cell scan" panel: find LTE-shaped blocks, record them, decode PSS/SSS/MIB.
// Receive only. Uses radio, config(), paused, loop() and loopDone from app.js.
(() => {
  const SCAN_RATE = 40e6,
    RECORD_RATE = 16e6;
  let busy = false,
    cancel = false,
    recording = [];
  const note = (text) => ($('cellStatus').textContent = text);

  function buttons() {
    const usable = connected && !busy;
    $('cellScan').disabled = $('cellCheck').disabled = !usable;
    $('cellStop').disabled = !busy;
    $('cellSave').disabled = busy || !recording.length;
  }

  async function capture(frequency, rate, bandwidth) {
    if (cancel || !connected || !paused) throw Error('Scan stopped.');
    if (!radio.rxRates.includes(rate)) throw Error(`This receiver has no ${rate / 1e6} MS/s mode.`);
    // The viewer shortens bursts after a serial error and keeps them short. Cell
    // decoding needs full ones, so ask for full length again and drop short bursts.
    for (let attempt = 0; attempt < 5; attempt++) {
      radio.captureSamples = null;
      const f = await radio.capture({ ...config(), frequency, rate, bits: 8, fft: 1024, bandwidth, gainMode, trigger: { mode: 'free' } });
      if (f.iq.length / 2 >= radio.maxSamples) return f.iq;
    }
    throw Error('The serial link keeps damaging full-length bursts. Reconnect the board and try again.');
  }

  // Average power spectrum (dB) of a few bursts, lowest frequency first.
  async function power(frequency) {
    const n = 1024,
      sum = new Float64Array(n);
    for (let burst = 0; burst < 3; burst++) {
      const iq = await capture(frequency, SCAN_RATE, 0);
      for (let at = 0; at + n <= iq.length / 2; at += n) {
        const re = new Float64Array(n),
          im = new Float64Array(n);
        for (let i = 0; i < n; i++) {
          const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n);
          re[i] = iq[2 * (at + i)] * w;
          im[i] = iq[2 * (at + i) + 1] * w;
        }
        LTE.fft(re, im);
        for (let i = 0; i < n; i++) sum[i] += re[(i + n / 2) % n] ** 2 + im[(i + n / 2) % n] ** 2;
      }
    }
    sum[n / 2] = (sum[n / 2 - 2] + sum[n / 2 + 2]) / 2; // hide the DC spike
    return Array.from(sum, (v) => 10 * Math.log10(v + 1e-12));
  }

  function addRow(text) {
    const li = document.createElement('li');
    li.textContent = text;
    $('cellResults').append(li);
    return li;
  }

  async function check(centre, width) {
    const tuned = Math.round(centre),
      bursts = [];
    const count = Number($('cellBursts').value) || 100;
    for (let i = 0; i < count; i++) {
      bursts.push(await capture(tuned, RECORD_RATE, 12));
      note(`${centre} MHz: recording ${i + 1}/${count}`);
    }
    recording = bursts;
    const r = await LTE.analyze(bursts, RECORD_RATE, (centre - tuned) * 1e6, (t) => {
      if (cancel) throw Error('Scan stopped.');
      note(`${centre} MHz: ${t}`);
    });
    const label = `${centre} MHz${width ? ` (${width} MHz block)` : ''}`;
    if (!r.found) addRow(`${label}: no LTE sync signal`);
    else if (!r.mib) addRow(`${label}: LTE sync signal found, MIB not decoded (cell ID guess ${r.sssGuess}, unconfirmed; TDD needs 300+ bursts)`);
    else
      addRow(
        `${label}: LTE ${r.mode} cell ${r.pci}, ${r.mib.bandwidthMhz} MHz, ${r.mib.ports} antenna port(s), ` +
          `frame ${r.mib.sfn}, clock offset ${(r.cfoHz / 1000).toFixed(1)} kHz ✓`,
      );
  }

  async function job(work) {
    if (busy || !connected) return;
    if (pano.running) return note('Stop the sweep first.');
    if (pano.active) exitPanorama();
    busy = true;
    cancel = false;
    buttons();
    const wasPaused = paused;
    try {
      paused = true;
      await loopDone;
      state();
      await work();
      note('Done.');
    } catch (e) {
      note(e?.message || String(e));
    } finally {
      busy = false;
      paused = wasPaused || !connected;
      state();
      buttons();
      if (!paused) loop();
    }
  }

  $('cellScan').onclick = () =>
    job(async () => {
      const start = Number($('cellStart').value),
        stop = Number($('cellTo').value);
      if (!(start < stop) || stop - start > 200) throw Error('Choose a range of at most 200 MHz.');
      $('cellResults').replaceChildren();
      const blocks = [];
      for (let f = start; ; f += 16) {
        const tuned = Math.round(Math.min(f + 8, stop));
        note(`Looking for blocks around ${tuned} MHz`);
        for (const b of LTE.findBlocks(await power(tuned), tuned - 20, SCAN_RATE / 1e6 / 1024))
          if (b.centre >= start && b.centre <= stop && !blocks.some((o) => Math.abs(o.centre - b.centre) < 2))
            blocks.push(b);
        if (f + 16 >= stop) break;
      }
      if (!blocks.length) throw Error('No LTE-shaped blocks found. Try "Check one frequency".');
      blocks.sort((a, b) => a.centre - b.centre);
      for (const b of blocks) await check(b.centre, b.width);
    });
  $('cellCheck').onclick = () => job(() => check(Math.round(Number($('cellOne').value) * 10) / 10));
  $('cellStop').onclick = () => {
    cancel = true;
    note('Stopping…');
  };
  // Last recording as a NumPy array (bursts, samples, I/Q) with the chip's raw Q sign.
  $('cellSave').onclick = () => {
    const samples = Math.min(...recording.map((b) => b.length / 2));
    const data = new Int8Array(recording.length * samples * 2);
    recording.forEach((iq, b) => {
      for (let i = 0; i < samples; i++) {
        data[2 * (b * samples + i)] = Math.round(iq[2 * i] * 128);
        data[2 * (b * samples + i) + 1] = Math.round(-iq[2 * i + 1] * 128);
      }
    });
    let head = `{'descr': '|i1', 'fortran_order': False, 'shape': (${recording.length}, ${samples}, 2), }`;
    head = head.padEnd(Math.ceil((head.length + 11) / 64) * 64 - 11) + '\n';
    const bytes = new Uint8Array([147, 78, 85, 77, 80, 89, 1, 0, head.length & 255, head.length >> 8, ...new TextEncoder().encode(head)]);
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([bytes, data]));
    a.download = 'bursts.npy';
    a.click();
    URL.revokeObjectURL(a.href);
  };
  setInterval(buttons, 500);
})();