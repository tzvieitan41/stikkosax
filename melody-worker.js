/* StikkoSax — On-device audio melody extraction engine (runs in Web Worker or inline)
 * Extracts a clean monophonic melody (concert MIDI notes with start time & duration)
 * from any audio file or microphone recording using:
 *   1. Stereo center-channel emphasis (in 'vocal' mode) + biquad bandpass filtering
 *   2. Downsampling to 16 kHz for fast mobile performance
 *   3. YIN pitch estimation (CMNDF + parabolic interpolation)
 *   4. Octave-jump smoothing + energy-onset note segmentation + tempo estimation
 */
(function (root) {
  'use strict';

  const TARGET_SR = 16000;

  // Biquad filter (highpass or lowpass) in-place on Float32Array
  function biquadFilter(buf, sr, type, freq, q) {
    const w0 = 2 * Math.PI * freq / sr;
    const cosW0 = Math.cos(w0);
    const sinW0 = Math.sin(w0);
    const alpha = sinW0 / (2 * (q || 0.7071));

    let b0, b1, b2, a0, a1, a2;
    if (type === 'highpass') {
      b0 = (1 + cosW0) / 2;
      b1 = -(1 + cosW0);
      b2 = (1 + cosW0) / 2;
      a0 = 1 + alpha;
      a1 = -2 * cosW0;
      a2 = 1 - alpha;
    } else {
      b0 = (1 - cosW0) / 2;
      b1 = 1 - cosW0;
      b2 = (1 - cosW0) / 2;
      a0 = 1 + alpha;
      a1 = -2 * cosW0;
      a2 = 1 - alpha;
    }
    b0 /= a0; b1 /= a0; b2 /= a0;
    a1 /= a0; a2 /= a0;

    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    const out = new Float32Array(buf.length);
    for (let i = 0; i < buf.length; i++) {
      const x0 = buf[i];
      const y0 = b0 * x0 + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
      out[i] = y0;
      x2 = x1; x1 = x0;
      y2 = y1; y1 = y0;
    }
    return out;
  }

  // Downsample mono Float32Array to TARGET_SR using box averaging anti-alias
  function downsample(input, srcSr, dstSr) {
    if (srcSr === dstSr) return new Float32Array(input);
    const ratio = srcSr / dstSr;
    const outLen = Math.floor(input.length / ratio);
    const out = new Float32Array(outLen);
    for (let i = 0; i < outLen; i++) {
      const start = Math.floor(i * ratio);
      const end = Math.min(input.length, Math.floor((i + 1) * ratio));
      let sum = 0;
      for (let j = start; j < end; j++) sum += input[j];
      out[i] = sum / Math.max(1, end - start);
    }
    return out;
  }

  // Soft center-channel emphasis for stereo songs (boosts center-panned vocal/lead,
  // reduces wide-panned guitars/pads while preserving mono recordings safely).
  function mixToLead(left, right, mode) {
    const len = left.length;
    const out = new Float32Array(len);
    if (!right || mode !== 'vocal') {
      if (!right) {
        out.set(left);
      } else {
        for (let i = 0; i < len; i++) out[i] = 0.5 * (left[i] + right[i]);
      }
      return out;
    }
    // Check if stereo actually differs; if nearly mono, just return mid
    let diffSum = 0;
    const step = Math.max(1, Math.floor(len / 4000));
    for (let i = 0; i < len; i += step) diffSum += Math.abs(left[i] - right[i]);
    if (diffSum < 1e-3) {
      for (let i = 0; i < len; i++) out[i] = 0.5 * (left[i] + right[i]);
      return out;
    }
    // Mid-Side soft weighting in 20ms blocks
    const blk = 512;
    for (let i = 0; i < len; i += blk) {
      const end = Math.min(len, i + blk);
      let midE = 1e-8, sideE = 1e-8;
      for (let j = i; j < end; j++) {
        const m = 0.5 * (left[j] + right[j]);
        const s = 0.5 * (left[j] - right[j]);
        midE += m * m;
        sideE += s * s;
      }
      // Attenuate blocks dominated by wide stereo accompaniment
      const centerRatio = midE / (midE + sideE * 1.4);
      const gain = 0.35 + 0.65 * centerRatio;
      for (let j = i; j < end; j++) {
        out[j] = 0.5 * (left[j] + right[j]) * gain;
      }
    }
    return out;
  }

  // YIN pitch estimator on a single frame
  function yinFrame(frame, sr, minLag, maxLag, threshold, diffBuf, cmndBuf) {
    const halfLen = frame.length - maxLag;
    if (halfLen < 64) return { freq: 0, conf: 0 };

    diffBuf[0] = 0;
    for (let tau = 1; tau <= maxLag; tau++) {
      let sum = 0;
      for (let j = 0; j < halfLen; j++) {
        const d = frame[j] - frame[j + tau];
        sum += d * d;
      }
      diffBuf[tau] = sum;
    }

    cmndBuf[0] = 1;
    let runningSum = 0;
    for (let tau = 1; tau <= maxLag; tau++) {
      runningSum += diffBuf[tau];
      cmndBuf[tau] = runningSum > 0 ? (diffBuf[tau] * tau / runningSum) : 1;
    }

    // Find first local minimum below threshold
    let tauEst = -1;
    for (let tau = minLag; tau <= maxLag; tau++) {
      if (cmndBuf[tau] < threshold) {
        while (tau + 1 <= maxLag && cmndBuf[tau + 1] < cmndBuf[tau]) tau++;
        tauEst = tau;
        break;
      }
    }

    // Fallback: global minimum if reasonably harmonic
    if (tauEst === -1) {
      let bestVal = 0.36;
      for (let tau = minLag; tau <= maxLag; tau++) {
        if (cmndBuf[tau] < bestVal) {
          bestVal = cmndBuf[tau];
          tauEst = tau;
        }
      }
    }

    if (tauEst === -1) return { freq: 0, conf: 0 };

    // Parabolic interpolation around tauEst
    let betterTau = tauEst;
    if (tauEst > 1 && tauEst < maxLag) {
      const s0 = cmndBuf[tauEst - 1];
      const s1 = cmndBuf[tauEst];
      const s2 = cmndBuf[tauEst + 1];
      const denom = 2 * (2 * s1 - s2 - s0);
      if (Math.abs(denom) > 1e-9) {
        const delta = (s2 - s0) / denom;
        if (Math.abs(delta) < 1) betterTau = tauEst + delta;
      }
    }

    const conf = Math.max(0, Math.min(1, 1 - cmndBuf[tauEst]));
    return { freq: sr / betterTau, conf };
  }

  function freqToMidiFloat(freq) {
    return freq > 0 ? (69 + 12 * Math.log2(freq / 440)) : 0;
  }

  function medianOf(arr) {
    if (!arr.length) return 0;
    const s = arr.slice().sort((a, b) => a - b);
    const mid = s.length >> 1;
    return s.length % 2 ? s[mid] : 0.5 * (s[mid - 1] + s[mid]);
  }

  function extractMelody(left, right, sampleRate, mode, onProgress) {
    const isVocal = mode !== 'solo';
    if (onProgress) onProgress(5);

    // 1. Mix & downsample
    const lead = mixToLead(left, right, isVocal ? 'vocal' : 'solo');
    let sig = downsample(lead, sampleRate, TARGET_SR);
    if (onProgress) onProgress(15);

    // 2. Bandpass filter to isolate melodic range & kill kick/cymbals
    const hpFreq = isVocal ? 130 : 88;
    const lpFreq = isVocal ? 1750 : 2100;
    sig = biquadFilter(sig, TARGET_SR, 'highpass', hpFreq, 0.707);
    sig = biquadFilter(sig, TARGET_SR, 'lowpass', lpFreq, 0.707);
    if (onProgress) onProgress(25);

    // 3. Frame-by-frame YIN pitch tracking
    const hop = 320;          // 20 ms at 16 kHz
    const frameSize = 1024;   // 64 ms window
    const minFreq = isVocal ? 135 : 95;
    const maxFreq = isVocal ? 1050 : 1250;
    const minLag = Math.max(8, Math.floor(TARGET_SR / maxFreq));
    const maxLag = Math.min(frameSize - 128, Math.ceil(TARGET_SR / minFreq));
    const threshold = isVocal ? 0.16 : 0.14;

    const numFrames = Math.max(0, Math.floor((sig.length - frameSize) / hop));
    const midis = new Float32Array(numFrames);
    const confs = new Float32Array(numFrames);
    const rmsArr = new Float32Array(numFrames);

    const frame = new Float32Array(frameSize);
    const diffBuf = new Float32Array(maxLag + 2);
    const cmndBuf = new Float32Array(maxLag + 2);

    const progressStep = Math.max(1, Math.floor(numFrames / 40));

    for (let f = 0; f < numFrames; f++) {
      const offset = f * hop;
      let energy = 0;
      for (let j = 0; j < frameSize; j++) {
        const v = sig[offset + j];
        frame[j] = v;
        energy += v * v;
      }
      const rms = Math.sqrt(energy / frameSize);
      rmsArr[f] = rms;

      if (rms > 1e-4) {
        const res = yinFrame(frame, TARGET_SR, minLag, maxLag, threshold, diffBuf, cmndBuf);
        if (res.freq > 0 && res.conf > 0.55) {
          midis[f] = freqToMidiFloat(res.freq);
          confs[f] = res.conf;
        }
      }
      if (onProgress && (f % progressStep === 0)) {
        onProgress(25 + Math.round((f / Math.max(1, numFrames)) * 60));
      }
    }

    // 4. Adaptive silence gate based on 85th percentile loudness
    const sortedRms = Array.from(rmsArr).sort((a, b) => a - b);
    const p85 = sortedRms[Math.floor(sortedRms.length * 0.85)] || 0.01;
    const rmsGate = Math.max(1e-4, p85 * 0.12);

    for (let f = 0; f < numFrames; f++) {
      if (rmsArr[f] < rmsGate || confs[f] < 0.60) {
        midis[f] = 0;
      }
    }

    // 5. Median filter (5-frame = 100ms window) to remove 1-2 frame octave glitches
    const smooth = new Float32Array(numFrames);
    for (let f = 0; f < numFrames; f++) {
      const win = [];
      for (let k = Math.max(0, f - 2); k <= Math.min(numFrames - 1, f + 2); k++) {
        if (midis[k] > 0) win.push(midis[k]);
      }
      smooth[f] = win.length >= 3 ? medianOf(win) : 0;
    }

    // Fix isolated octave flips vs running melodic center
    const voiced = [];
    for (let f = 0; f < numFrames; f++) if (smooth[f] > 0) voiced.push(smooth[f]);
    const globalMed = voiced.length ? medianOf(voiced) : 64;
    for (let f = 1; f < numFrames - 1; f++) {
      if (smooth[f] <= 0) continue;
      if (smooth[f - 1] > 0 && smooth[f + 1] > 0) {
        const avgNeighbor = 0.5 * (smooth[f - 1] + smooth[f + 1]);
        const diff = smooth[f] - avgNeighbor;
        if (Math.abs(Math.abs(diff) - 12) < 1.5) {
          smooth[f] -= Math.sign(diff) * 12;
        }
      } else if (Math.abs(smooth[f] - globalMed) > 17) {
        if (smooth[f] - globalMed > 11) smooth[f] -= 12;
        else if (globalMed - smooth[f] > 11) smooth[f] += 12;
      }
    }
    if (onProgress) onProgress(90);

    // 6. Segment contiguous pitch frames into musical notes with onset re-articulation
    const hopSec = hop / TARGET_SR;
    const rawNotes = [];
    let curStart = -1;
    let curPitches = [];
    let curPeakRms = 0;
    let lastSemi = -1;

    function flushNote(endFrame) {
      if (curStart < 0 || !curPitches.length) return;
      const dur = (endFrame - curStart) * hopSec;
      if (dur >= 0.085) {
        const med = Math.round(medianOf(curPitches));
        rawNotes.push({
          t: +(curStart * hopSec).toFixed(3),
          dur: +dur.toFixed(3),
          midi: med,
          vel: Math.min(1, curPeakRms / Math.max(1e-4, p85))
        });
      }
      curStart = -1;
      curPitches = [];
      curPeakRms = 0;
      lastSemi = -1;
    }

    for (let f = 0; f < numFrames; f++) {
      const m = smooth[f];
      if (m <= 0) {
        flushNote(f);
        continue;
      }
      const semi = Math.round(m);
      const isEnergyAttack = f > 1 && curPitches.length >= 4 &&
        rmsArr[f] > rmsArr[f - 1] * 1.65 && rmsArr[f] > p85 * 0.35;

      if (curStart < 0) {
        curStart = f;
        curPitches = [m];
        curPeakRms = rmsArr[f];
        lastSemi = semi;
      } else if (Math.abs(semi - lastSemi) >= 1 && Math.abs(m - medianOf(curPitches)) > 0.65) {
        // Pitch changed to a new semitone
        flushNote(f);
        curStart = f;
        curPitches = [m];
        curPeakRms = rmsArr[f];
        lastSemi = semi;
      } else if (isEnergyAttack) {
        // Same pitch re-articulated (tongued again)
        flushNote(f);
        curStart = f;
        curPitches = [m];
        curPeakRms = rmsArr[f];
        lastSemi = semi;
      } else {
        curPitches.push(m);
        if (rmsArr[f] > curPeakRms) curPeakRms = rmsArr[f];
      }
    }
    flushNote(numFrames);

    // 7. Merge ultra-tiny gaps (<55ms) between identical notes caused by brief breath/consonant
    const notes = [];
    for (let i = 0; i < rawNotes.length; i++) {
      const n = rawNotes[i];
      const prev = notes[notes.length - 1];
      if (prev && prev.midi === n.midi && (n.t - (prev.t + prev.dur)) < 0.055) {
        prev.dur = +((n.t + n.dur) - prev.t).toFixed(3);
      } else {
        notes.push(n);
      }
    }

    // 8. Estimate BPM from inter-onset intervals
    const bpm = estimateBpm(notes);
    if (onProgress) onProgress(100);

    return {
      notes,
      bpm,
      duration: +(left.length / sampleRate).toFixed(3)
    };
  }

  function estimateBpm(notes) {
    if (!notes || notes.length < 4) return 100;
    const bins = new Float32Array(200); // BPM 60..199
    for (let i = 1; i < notes.length; i++) {
      const dt = notes[i].t - notes[i - 1].t;
      if (dt < 0.15 || dt > 1.8) continue;
      let bpm = 60 / dt;
      while (bpm < 65) bpm *= 2;
      while (bpm > 175) bpm /= 2;
      const b = Math.round(bpm);
      if (b >= 60 && b < 200) {
        bins[b] += 1;
        if (b > 60) bins[b - 1] += 0.5;
        if (b < 199) bins[b + 1] += 0.5;
      }
    }
    let bestBpm = 100, bestScore = 0;
    for (let b = 65; b <= 175; b++) {
      if (bins[b] > bestScore) {
        bestScore = bins[b];
        bestBpm = b;
      }
    }
    return bestBpm;
  }

  // Export for direct inline use (fallback/preview)
  root.MELODY_ENGINE = { extractMelody };

  // Load a big file, preferring the copy the Service Worker already keeps
  async function openModel(url) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(url + ' ' + res.status);
    return self.ort.InferenceSession.create(new Uint8Array(await res.arrayBuffer()), { executionProviders: ['wasm'] });
  }

  function toInt16(x) {
    const out = new Int16Array(x.length);
    for (let i = 0; i < x.length; i++) out[i] = Math.max(-1, Math.min(1, x[i])) * 32767;
    return out;
  }

  async function extractWithNetwork(msg, onProgress) {
    importScripts('vendor/ort.wasm.min.js', 'melody-net.js');
    self.ort.env.wasm.wasmPaths = new URL('vendor/', self.location.href).href;
    self.ort.env.wasm.numThreads = 1;
    const models = { pitch: await openModel('models/basic-pitch.onnx') };
    if (msg.mode !== 'solo') {
      // Without the separator the melody search still works on the full mix, only less exactly
      try { models.lead = await openModel('models/lead.onnx'); } catch (_) {}
    }
    onProgress(5);
    const { notes, voice } = await self.MELODY_NET.extract(self.ort, models, msg.left, msg.right, msg.sampleRate,
      msg.mode === 'solo' ? 'solo' : 'vocal', onProgress);
    return {
      notes,
      bpm: estimateBpm(notes),
      duration: +(msg.left.length / msg.sampleRate).toFixed(3),
      engine: models.lead ? 'net+lead' : 'net',
      voice: voice && toInt16(voice)
    };
  }

  // Web Worker message handler
  if (typeof self !== 'undefined' && typeof self.postMessage === 'function' && typeof window === 'undefined') {
    self.onmessage = async function (e) {
      const msg = e.data;
      if (msg && msg.cmd === 'resample') { // a saved voice on a phone that now runs at another rate
        importScripts('melody-net.js');
        const out = self.MELODY_NET.resample(msg.samples, msg.from, msg.to);
        self.postMessage({ type: 'done', result: out }, [out.buffer]);
        return;
      }
      if (!msg || msg.cmd !== 'extract') return;
      const onProgress = (pct) => self.postMessage({ type: 'progress', pct });
      try {
        let result;
        try {
          result = await extractWithNetwork(msg, onProgress);
        } catch (err) {
          // Old phone or first use without internet: the classic YIN engine needs no model
          result = extractMelody(msg.left, msg.right, msg.sampleRate, msg.mode, onProgress);
          result.engine = 'yin: ' + String(err && err.message || err);
        }
        self.postMessage({ type: 'done', result }, result.voice ? [result.voice.buffer] : []);
      } catch (err) {
        self.postMessage({ type: 'error', message: String(err && err.message || err) });
      }
    };
  }
})(typeof self !== 'undefined' ? self : globalThis);
