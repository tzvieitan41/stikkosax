/* StikkoSax — Neural melody extraction (runs inside melody-worker.js)
 *   1. Lead separation: Open-Unmix pulls the singer out of the band ('vocal' mode)
 *   2. Basic Pitch network: how likely each of 88 notes is, 86 times a second
 *   3. Viterbi: the single most plausible melody line through those notes
 * Everything runs on the device through onnxruntime-web (vendor/).
 */
(function (root) {
  'use strict';

  const SR = 22050, HOP = 256, WIN = 43844, FRAMES = 172, OVERLAP = 30;
  const LO = 43, HI = 91, K = HI - LO + 1; // candidate notes, concert MIDI
  const SEP_SR = 44100, SEP_FFT = 4096, SEP_HOP = 1024, SEP_BINS = SEP_FFT / 2 + 1;
  const SEP_CHUNK = 512, SEP_PAD = 32; // STFT frames: ~12 s, with context on both sides

  // In-place radix-2 FFT with cached twiddles
  const twiddles = {};
  function fft(re, im) {
    const n = re.length;
    if (!twiddles[n]) {
      const c = new Float32Array(n / 2), s = new Float32Array(n / 2);
      for (let i = 0; i < n / 2; i++) {
        c[i] = Math.cos(2 * Math.PI * i / n);
        s[i] = -Math.sin(2 * Math.PI * i / n);
      }
      twiddles[n] = { c, s };
    }
    const { c, s } = twiddles[n];
    for (let i = 1, j = 0; i < n; i++) {
      let bit = n >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) {
        let t = re[i]; re[i] = re[j]; re[j] = t;
        t = im[i]; im[i] = im[j]; im[j] = t;
      }
    }
    for (let len = 2; len <= n; len <<= 1) {
      const half = len >> 1, step = n / len;
      for (let i = 0; i < n; i += len) {
        for (let k = 0, w = 0; k < half; k++, w += step) {
          const p = i + k, q = p + half;
          const xr = re[q] * c[w] - im[q] * s[w];
          const xi = re[q] * s[w] + im[q] * c[w];
          re[q] = re[p] - xr; im[q] = im[p] - xi;
          re[p] += xr; im[p] += xi;
        }
      }
    }
  }

  function hann(n) {
    const w = new Float32Array(n);
    for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / n);
    return w;
  }

  // Windowed-sinc resampler (no aliasing from cymbals into the melody range)
  function resample(x, from, to) {
    if (from === to) return x;
    const ratio = from / to, cut = Math.min(1, to / from) * 0.94;
    const reach = Math.ceil(12 / cut), phases = 128, taps = reach * 2;
    const table = new Float32Array((phases + 1) * taps);
    for (let p = 0; p <= phases; p++) {
      for (let i = 0; i < taps; i++) {
        const d = i - reach + 1 - p / phases;
        const a = Math.PI * d * cut;
        const w = Math.abs(d) < reach ? 0.5 + 0.5 * Math.cos(Math.PI * d / reach) : 0;
        table[p * taps + i] = (Math.abs(a) < 1e-6 ? 1 : Math.sin(a) / a) * cut * w;
      }
    }
    const out = new Float32Array(Math.floor(x.length / ratio));
    for (let i = 0; i < out.length; i++) {
      const pos = i * ratio, at = Math.floor(pos);
      const row = Math.round((pos - at) * phases) * taps;
      let sum = 0;
      for (let k = 0; k < taps; k++) {
        const j = at - reach + 1 + k;
        if (j >= 0 && j < x.length) sum += x[j] * table[row + k];
      }
      out[i] = sum;
    }
    return out;
  }

  // Open-Unmix: estimate the lead's magnitude, keep the mix's phase. Returns mono at SEP_SR.
  async function separate(ort, session, left, right, onPart) {
    const len = left.length, total = Math.ceil(len / SEP_HOP) + 1;
    const win = hann(SEP_FFT), pad = SEP_FFT / 2;
    const out = new Float32Array(len + SEP_FFT), norm = new Float32Array(len + SEP_FFT);
    const re = new Float32Array(SEP_FFT), im = new Float32Array(SEP_FFT);

    for (let from = 0; from < total; from += SEP_CHUNK) {
      const first = from - SEP_PAD, T = SEP_CHUNK + SEP_PAD * 2;
      const mag = new Float32Array(2 * SEP_BINS * T);
      const mre = new Float32Array(SEP_BINS * T), mim = new Float32Array(SEP_BINS * T);
      for (let t = 0; t < T; t++) {
        const at = (first + t) * SEP_HOP - pad;
        // Two real channels in one complex FFT
        for (let i = 0; i < SEP_FFT; i++) {
          const j = at + i, inside = j >= 0 && j < len;
          re[i] = inside ? left[j] * win[i] : 0;
          im[i] = inside ? right[j] * win[i] : 0;
        }
        fft(re, im);
        for (let b = 0; b < SEP_BINS; b++) {
          const c = (SEP_FFT - b) % SEP_FFT;
          const lr = 0.5 * (re[b] + re[c]), li = 0.5 * (im[b] - im[c]);
          const rr = 0.5 * (im[b] + im[c]), ri = 0.5 * (re[c] - re[b]);
          mag[b * T + t] = Math.hypot(lr, li);
          mag[(SEP_BINS + b) * T + t] = Math.hypot(rr, ri);
          mre[b * T + t] = 0.5 * (lr + rr);
          mim[b * T + t] = 0.5 * (li + ri);
        }
      }
      const res = await session.run({
        [session.inputNames[0]]: new ort.Tensor('float32', mag, [1, 2, SEP_BINS, T])
      });
      const est = res[session.outputNames[0]].data;
      for (let t = SEP_PAD; t < SEP_PAD + SEP_CHUNK && first + t < total; t++) {
        for (let b = 0; b < SEP_BINS; b++) {
          const l = b * T + t, r = (SEP_BINS + b) * T + t;
          const v = est[l] * est[l] + est[r] * est[r];
          const m = mag[l] * mag[l] + mag[r] * mag[r] + 1e-9;
          const gain = Math.min(1, Math.sqrt(v / m));
          re[b] = mre[l] * gain;
          im[b] = -mim[l] * gain; // conjugate: inverse through the forward FFT
          if (b > 0 && b < SEP_BINS - 1) {
            re[SEP_FFT - b] = re[b];
            im[SEP_FFT - b] = -im[b];
          }
        }
        fft(re, im);
        const at = (first + t) * SEP_HOP; // out is shifted by pad
        for (let i = 0; i < SEP_FFT && at + i < out.length; i++) {
          out[at + i] += re[i] / SEP_FFT * win[i];
          norm[at + i] += win[i] * win[i];
        }
      }
      if (onPart) onPart(Math.min(1, (from + SEP_CHUNK) / total));
    }
    const lead = new Float32Array(len);
    for (let i = 0; i < len; i++) lead[i] = norm[i + pad] > 1e-3 ? out[i + pad] / norm[i + pad] : 0;
    return lead;
  }

  // Basic Pitch over overlapping 2 s windows
  async function noteProbabilities(ort, session, x, onPart) {
    const step = WIN - OVERLAP * HOP, T = Math.ceil(x.length / HOP);
    const note = new Float32Array(T * K), onset = new Float32Array(T * K);
    for (let s = -(OVERLAP / 2) * HOP; s < x.length; s += step) {
      const w = new Float32Array(WIN);
      for (let i = Math.max(0, -s); i < WIN && s + i < x.length; i++) w[i] = x[s + i];
      const res = await session.run({ [session.inputNames[0]]: new ort.Tensor('float32', w, [1, WIN, 1]) });
      const n = res['StatefulPartitionedCall:1'].data, o = res['StatefulPartitionedCall:2'].data;
      const f0 = Math.round(s / HOP);
      for (let f = OVERLAP / 2; f < FRAMES - OVERLAP / 2; f++) {
        const t = f0 + f;
        if (t < 0 || t >= T) continue;
        for (let k = 0; k < K; k++) {
          note[t * K + k] = n[f * 88 + k + LO - 21];
          onset[t * K + k] = o[f * 88 + k + LO - 21];
        }
      }
      if (onPart) onPart(Math.min(1, (s + step) / x.length));
    }
    return { T, note, onset };
  }

  // How loud each candidate note is in every frame, summed over its first six harmonics
  function harmonicLoudness(x, T) {
    const n = 4096, w = hann(n), out = new Float32Array(T * K);
    const re = new Float32Array(n), im = new Float32Array(n), mag = new Float32Array(n / 2 + 1);
    for (let t = 0; t < T; t += 2) {
      for (let i = 0; i < n; i++) {
        const j = t * HOP + i - n / 2;
        re[i] = j >= 0 && j < x.length ? x[j] * w[i] : 0;
      }
      im.fill(0);
      fft(re, im);
      for (let i = 0; i <= n / 2; i++) mag[i] = Math.hypot(re[i], im[i]);
      for (let k = 0; k < K; k++) {
        const f = 440 * Math.pow(2, (LO + k - 69) / 12);
        let sum = 0;
        for (let h = 1; h <= 6; h++) {
          const c = f * h * n / SR, r = Math.max(1, c * 0.025);
          let p = 0;
          for (let i = Math.floor(c - r); i <= Math.ceil(c + r) && i <= n / 2; i++) if (mag[i] > p) p = mag[i];
          sum += p * Math.pow(0.8, h - 1);
        }
        out[t * K + k] = sum;
        if (t + 1 < T) out[(t + 1) * K + k] = sum;
      }
    }
    return out;
  }

  // Weights of the melody search. high: pull towards the top voice, needed when the band is still there.
  const SEARCH = {
    clean: { rest: -1.8, jump: 7, loud: 0.4, high: 0.6, onset: 2, again: 0.7, gate: 0.1 },
    band:  { rest: -1.4, jump: 8, loud: 0.4, high: 2.0, onset: 3, again: 0.7, gate: 0.05 }
  };

  function findMelody(probs, loud, opt) {
    const { T, note, onset } = probs;
    if (!T) return [];
    const S = K + 1; // the last state is silence
    const peak = new Float32Array(T);
    for (let t = 0; t < T; t++) {
      let m = 1e-9;
      for (let k = 0; k < K; k++) m = Math.max(m, loud[t * K + k]);
      peak[t] = m;
    }
    const ref = peak.slice().sort()[Math.floor(T * 0.9)];
    let score = new Float64Array(S), prev = new Float64Array(S);
    const back = new Uint8Array(T * S);
    for (let t = 0; t < T; t++) {
      const swap = prev; prev = score; score = swap;
      let best = 0;
      for (let k = 1; k < S; k++) if (prev[k] > prev[best]) best = k;
      const quiet = peak[t] / ref < opt.gate ? -3 : 0;
      for (let k = 0; k < S; k++) {
        const i = t * K + k;
        const fit = k === K ? opt.rest : Math.log(0.02 + note[i]) +
          opt.loud * Math.log(0.05 + loud[i] / peak[t]) + opt.high * k / K + quiet;
        const jump = prev[best] - opt.jump + (k < K ? opt.onset * onset[i] : 0);
        const stays = prev[k] >= jump;
        score[k] = (stays ? prev[k] : jump) + fit;
        back[t * S + k] = stays ? k : best;
      }
    }
    let k = 0;
    for (let i = 1; i < S; i++) if (score[i] > score[k]) k = i;
    const path = new Uint8Array(T);
    for (let t = T - 1; t >= 0; t--) { path[t] = k; k = back[t * S + k]; }

    const notes = [], sec = HOP / SR;
    for (let t = 1, s = 0; t <= T; t++) {
      let cut = t === T || path[t] !== path[s];
      if (!cut && path[s] < K && t - s > 8) {
        const i = t * K + path[s]; // the same pitch played again
        cut = onset[i] > opt.again && onset[i] >= onset[i - K] && (t + 1 >= T || onset[i] > onset[i + K]);
      }
      if (!cut) continue;
      if (path[s] < K && (t - s) * sec >= 0.08) {
        notes.push({ t: +(s * sec).toFixed(3), dur: +((t - s) * sec).toFixed(3), midi: LO + path[s] });
      }
      s = t;
    }
    return notes;
  }

  // A note an octave away from everything around it is almost always an overtone, not the tune.
  // Bring it back when an octave shift lands it among its neighbours.
  function foldStrayOctaves(notes) {
    const around = (i) => {
      const near = [];
      for (let j = Math.max(0, i - 4); j <= Math.min(notes.length - 1, i + 4); j++) {
        if (j !== i && Math.abs(notes[j].t - notes[i].t) < 4) near.push(notes[j].midi);
      }
      near.sort((a, b) => a - b);
      return near.length >= 4 ? near[near.length >> 1] : null;
    };
    return notes.map((n, i) => {
      const mid = around(i);
      if (mid == null || Math.abs(n.midi - mid) < 11) return n;
      const midi = n.midi + (n.midi > mid ? -12 : 12);
      return Math.abs(midi - mid) <= 5 ? Object.assign({}, n, { midi }) : n;
    });
  }

  // A very short note that leads straight into (or out of) a neighbour a step away is the voice
  // sliding between pitches. On the saxophone that would be a wrong note, so the neighbour takes it.
  function absorbSlides(notes, maxDur) {
    const out = notes.map((n) => Object.assign({}, n));
    for (let i = 0; i < out.length; i++) {
      const n = out[i];
      if (n.dur >= maxDur) continue;
      const prev = out[i - 1], next = out[i + 1];
      const toPrev = prev && n.t - (prev.t + prev.dur) < 0.03 ? Math.abs(n.midi - prev.midi) : 99;
      const toNext = next && next.t - (n.t + n.dur) < 0.03 ? Math.abs(n.midi - next.midi) : 99;
      if (Math.min(toPrev, toNext) > 2) continue;
      if (toNext <= toPrev) {
        next.dur = +(next.t + next.dur - n.t).toFixed(3);
        next.t = n.t;
      } else {
        prev.dur = +(n.t + n.dur - prev.t).toFixed(3);
      }
      out.splice(i--, 1);
    }
    return out;
  }

  // How hard each note was sung, 0..1, so the saxophone can follow the singer's dynamics
  function addDynamics(notes, loud, T) {
    const level = notes.map((n) => {
      const a = Math.floor(n.t * SR / HOP), b = Math.min(T, Math.ceil((n.t + n.dur) * SR / HOP));
      let sum = 0;
      for (let t = a; t < b; t++) {
        let m = 0;
        for (let k = 0; k < K; k++) m = Math.max(m, loud[t * K + k]);
        sum += m;
      }
      return 20 * Math.log10(sum / Math.max(1, b - a) + 1e-6);
    });
    const ref = level.slice().sort((a, b) => a - b)[Math.floor(level.length * 0.85)];
    notes.forEach((n, i) => { n.vel = +Math.max(0.3, Math.min(1, 0.85 + (level[i] - ref) * 0.035)).toFixed(2); });
    return notes;
  }

  // Share of the song in which the separated voice carries real weight.
  // Measured: 0-0.02 without a singer, 0.57 and up with one.
  function voicePresence(voice, left, right) {
    const blk = 2205;
    let heard = 0, voiced = 0;
    for (let i = 0; i + blk <= voice.length; i += blk) {
      let v = 0, m = 0;
      for (let j = i; j < i + blk; j++) {
        const mid = 0.5 * (left[j] + right[j]);
        v += voice[j] * voice[j];
        m += mid * mid;
      }
      if (m < 1e-3) continue;
      heard++;
      if (v > 0.1 * m) voiced++;
    }
    return heard ? voiced / heard : 0;
  }

  // models: { pitch, lead? } onnxruntime sessions. onProgress: 0..100
  // Returns { notes, voice }: voice is the singer alone at sampleRate, or null when nobody sings.
  async function extract(ort, models, left, right, sampleRate, mode, onProgress) {
    let mono = null, singer = null, opt = SEARCH.clean, base = 5;
    if (mode === 'vocal' && models.lead) {
      const l = resample(left, sampleRate, SEP_SR);
      const r = right ? resample(right, sampleRate, SEP_SR) : l;
      const voice = await separate(ort, models.lead, l, r, (p) => onProgress(5 + 65 * p));
      if (voicePresence(voice, l, r) > 0.1) {
        mono = resample(voice, SEP_SR, SR);
        singer = resample(voice, SEP_SR, sampleRate);
      }
      base = 70;
    }
    if (!mono) { // no singer (or no separator): look for the top voice in the full mix
      const mix = right ? left.map((v, i) => 0.5 * (v + right[i])) : left;
      mono = resample(mix, sampleRate, SR);
      if (mode === 'vocal') opt = SEARCH.band;
    }
    const probs = await noteProbabilities(ort, models.pitch, mono, (p) => onProgress(base + (92 - base) * p));
    const loud = harmonicLoudness(mono, probs.T);
    const notes = absorbSlides(foldStrayOctaves(findMelody(probs, loud, opt)), 0.12);
    return { notes: addDynamics(notes, loud, probs.T), voice: singer };
  }

  root.MELODY_NET = { extract, separate, resample, noteProbabilities, harmonicLoudness, findMelody, foldStrayOctaves, absorbSlides, SEARCH };
})(typeof self !== 'undefined' ? self : globalThis);
