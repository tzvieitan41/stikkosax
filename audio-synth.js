/* StikkoSax — Real Multi-Sampled Saxophone & Piano Audio Engine
 * Uses studio-recorded open-licensed samples:
 *   - Alto, Tenor, Soprano & Baritone Saxophones: MTG Solo Saxophones (CC BY 4.0)
 *   - Demo Accompaniment Piano: Versilian VCSL Steinway B Grand Piano (CC0 1.0)
 * Includes warm room reverb, soft limiter, monophonic sax legato, lazy per-sax bank loading,
 * 4 curated demo songs, and real-time microphone pitch detection.
 */
(function (root) {
  'use strict';

  const SAMPLE_BANKS = {
    alto:     [49, 52, 55, 58, 61, 64, 67, 70, 73, 76, 79, 81],
    tenor:    [44, 47, 50, 53, 56, 59, 62, 65, 68, 71, 74, 76],
    soprano:  [56, 59, 62, 65, 68, 71, 74, 77, 80, 83, 86, 88],
    baritone: [37, 40, 43, 46, 49, 52, 55, 58, 61, 64, 67, 69],
    piano:    [36, 40, 44, 48, 52, 56, 60, 64]
  };

  let audioCtx = null;
  let masterDry = null;
  let masterWet = null;
  let masterOut = null;

  // bankName -> Map(midi -> AudioBuffer)
  const decodedBanks = {};
  // bankName -> Promise
  const loadingBanks = {};
  // Active scheduled voices for clean monophonic release & pause stop
  const activeSaxVoices = [];
  const activeOtherVoices = [];

  function getCtx() {
    if (!audioCtx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      audioCtx = new AC();
      setupMasterBus(audioCtx);
    }
    if (audioCtx.state === 'suspended') {
      audioCtx.resume().catch(() => {});
    }
    return audioCtx;
  }

  function setupMasterBus(ctx) {
    // Gentle studio compressor to keep sax & piano glued without clipping on phone speakers
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -10;
    comp.knee.value = 12;
    comp.ratio.value = 3;
    comp.attack.value = 0.008;
    comp.release.value = 0.14;
    comp.connect(ctx.destination);

    masterDry = ctx.createGain();
    masterDry.gain.value = 0.88;
    masterDry.connect(comp);

    // Subtle warm studio room impulse response (~0.85s decay, warm rolled-off highs)
    const conv = ctx.createConvolver();
    conv.buffer = createWarmRoomIR(ctx, 0.85, 2.8);
    masterWet = ctx.createGain();
    masterWet.gain.value = 0.16;
    conv.connect(masterWet);
    masterWet.connect(comp);

    masterOut = ctx.createGain();
    masterOut.gain.value = 1.0;
    masterOut.connect(masterDry);
    masterOut.connect(conv);
  }

  function createWarmRoomIR(ctx, seconds, decay) {
    const sr = ctx.sampleRate;
    const len = Math.floor(sr * seconds);
    const buf = ctx.createBuffer(2, len, sr);
    for (let ch = 0; ch < 2; ch++) {
      const data = buf.getChannelData(ch);
      let lp = 0;
      for (let i = 0; i < len; i++) {
        const env = Math.pow(1 - i / len, decay);
        const white = (Math.random() * 2 - 1) * env;
        // One-pole lowpass so room tail feels wooden & warm, not metallic
        lp = lp * 0.72 + white * 0.28;
        data[i] = lp * 0.55;
      }
    }
    return buf;
  }

  // Preload all MP3 samples for a given instrument bank ('alto'|'tenor'|'soprano'|'baritone'|'piano')
  function preloadBank(bankName) {
    const name = SAMPLE_BANKS[bankName] ? bankName : 'alto';
    if (decodedBanks[name] && decodedBanks[name].size === SAMPLE_BANKS[name].length) {
      return Promise.resolve(true);
    }
    if (loadingBanks[name]) return loadingBanks[name];

    const ctx = getCtx();
    if (!decodedBanks[name]) decodedBanks[name] = new Map();
    const midis = SAMPLE_BANKS[name];

    loadingBanks[name] = Promise.all(
      midis.map(async (m) => {
        if (decodedBanks[name].has(m)) return;
        try {
          const res = await fetch('sounds/' + name + '/m' + m + '.mp3');
          if (!res.ok) return;
          const arr = await res.arrayBuffer();
          const buf = await ctx.decodeAudioData(arr);
          decodedBanks[name].set(m, buf);
        } catch (_) {
          // Offline / decode failure handled gracefully by fallback
        }
      })
    ).then(() => {
      return decodedBanks[name].size > 0;
    });

    return loadingBanks[name];
  }

  function isBankReady(bankName) {
    const name = SAMPLE_BANKS[bankName] ? bankName : 'alto';
    return Boolean(decodedBanks[name] && decodedBanks[name].size > 0);
  }

  function findNearestSample(bankName, targetMidi) {
    const map = decodedBanks[bankName];
    if (!map || !map.size) return null;
    let bestMidi = -1;
    let bestDist = 999;
    for (const m of map.keys()) {
      const d = Math.abs(m - targetMidi);
      if (d < bestDist) {
        bestDist = d;
        bestMidi = m;
      }
    }
    if (bestMidi < 0) return null;
    return { baseMidi: bestMidi, buffer: map.get(bestMidi) };
  }

  function pruneVoices(list, now) {
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i].endAt <= now) list.splice(i, 1);
    }
  }

  // Stop all currently playing / scheduled notes smoothly (called on Pause / Seek)
  function stopAll() {
    if (!audioCtx) return;
    const now = audioCtx.currentTime;
    for (const list of [activeSaxVoices, activeOtherVoices]) {
      for (const v of list) {
        try {
          v.env.gain.cancelScheduledValues(now);
          v.env.gain.setValueAtTime(Math.max(0.0001, v.env.gain.value), now);
          v.env.gain.exponentialRampToValueAtTime(0.0001, now + 0.04);
          v.src.stop(now + 0.05);
        } catch (_) {}
      }
      list.length = 0;
    }
  }

  // Play a real recorded saxophone note (with automatic pitch-shift <= +-1 semitone from nearest sample)
  function playSaxNote(concertMidi, startTime, duration, volume, saxType) {
    const ctx = getCtx();
    const now = startTime != null ? Math.max(ctx.currentTime, startTime) : ctx.currentTime;
    const dur = Math.max(0.09, duration || 0.55);
    const bank = SAMPLE_BANKS[saxType] ? saxType : 'alto';
    const sample = findNearestSample(bank, concertMidi) || findNearestSample('alto', concertMidi);

    // Kick off bank preload in background if not yet cached
    if (!isBankReady(bank)) preloadBank(bank);

    // Monophonic overlap release: gently fade out any sax voice overlapping this new note
    pruneVoices(activeSaxVoices, ctx.currentTime);
    for (const prev of activeSaxVoices) {
      if (prev.startAt <= now && prev.endAt > now) {
        try {
          prev.env.gain.cancelScheduledValues(now);
          prev.env.gain.setValueAtTime(prev.peakGain, now);
          prev.env.gain.exponentialRampToValueAtTime(0.0001, now + 0.045);
          prev.src.stop(now + 0.055);
          prev.endAt = now + 0.055;
        } catch (_) {}
      }
    }

    if (sample && sample.buffer) {
      const src = ctx.createBufferSource();
      src.buffer = sample.buffer;
      const semiDiff = concertMidi - sample.baseMidi;
      src.playbackRate.setValueAtTime(Math.pow(2, semiDiff / 12), now);

      // For long sustained notes (>2.1s), loop the steady middle section smoothly
      const playableDur = sample.buffer.duration / Math.pow(2, semiDiff / 12);
      if (dur > playableDur - 0.25 && sample.buffer.duration > 1.8) {
        src.loop = true;
        src.loopStart = 0.55;
        src.loopEnd = Math.min(sample.buffer.duration - 0.35, 1.85);
      }

      // Warm presence gain (MTG samples have ~11dB headroom -> boost cleanly into master bus)
      const peakGain = (volume != null ? volume : 0.26) * 5.2;
      const env = ctx.createGain();
      env.gain.setValueAtTime(0.0001, now);
      env.gain.linearRampToValueAtTime(peakGain, now + 0.016);
      env.gain.setValueAtTime(peakGain, now + Math.max(0.03, dur - 0.04));
      env.gain.exponentialRampToValueAtTime(0.0001, now + dur + 0.075);

      src.connect(env);
      env.connect(masterOut);
      src.start(now);
      src.stop(now + dur + 0.09);

      activeSaxVoices.push({ src, env, peakGain, startAt: now, endAt: now + dur + 0.09 });
      return;
    }

    // Emergency fallback only during first ~200ms before samples finish decoding
    playFallbackSynthSax(ctx, concertMidi, now, dur, volume != null ? volume : 0.22);
  }

  function playFallbackSynthSax(ctx, concertMidi, now, dur, vol) {
    const freq = 440 * Math.pow(2, (concertMidi - 69) / 12);
    const osc = ctx.createOscillator();
    osc.type = 'sawtooth';
    osc.frequency.setValueAtTime(freq, now);
    const flt = ctx.createBiquadFilter();
    flt.type = 'lowpass';
    flt.frequency.setValueAtTime(Math.min(2200, freq * 3.2), now);
    flt.Q.value = 1.8;
    const env = ctx.createGain();
    env.gain.setValueAtTime(0.0001, now);
    env.gain.linearRampToValueAtTime(vol * 0.7, now + 0.025);
    env.gain.exponentialRampToValueAtTime(0.0001, now + dur + 0.05);
    osc.connect(flt);
    flt.connect(env);
    env.connect(masterOut);
    osc.start(now);
    osc.stop(now + dur + 0.07);
    activeSaxVoices.push({ src: osc, env, peakGain: vol * 0.7, startAt: now, endAt: now + dur + 0.07 });
  }

  // Real Steinway B Grand Piano accompaniment chords for built-in demos
  function playBackingChord(midiNotes, startTime, duration, volume) {
    const ctx = getCtx();
    const now = Math.max(ctx.currentTime, startTime);
    const dur = Math.max(0.2, duration);
    const hasPiano = isBankReady('piano');
    if (!hasPiano) preloadBank('piano');

    pruneVoices(activeOtherVoices, ctx.currentTime);
    const baseGain = (volume != null ? volume : 0.16) / Math.sqrt(Math.max(1, midiNotes.length));

    midiNotes.forEach((m, idx) => {
      // Subtle pianist roll (0..12ms) makes chords sound organic and human
      const t0 = now + idx * 0.004;
      const sample = hasPiano ? findNearestSample('piano', m) : null;

      if (sample && sample.buffer) {
        const src = ctx.createBufferSource();
        src.buffer = sample.buffer;
        src.playbackRate.setValueAtTime(Math.pow(2, (m - sample.baseMidi) / 12), t0);

        // Gently roll off bright attack so accompaniment sits warmly behind the solo sax
        const flt = ctx.createBiquadFilter();
        flt.type = 'lowpass';
        flt.frequency.setValueAtTime(2200, t0);

        const g = baseGain * 2.1;
        const env = ctx.createGain();
        env.gain.setValueAtTime(0.0001, t0);
        env.gain.linearRampToValueAtTime(g, t0 + 0.01);
        env.gain.setValueAtTime(g * 0.85, t0 + Math.max(0.05, dur - 0.08));
        env.gain.exponentialRampToValueAtTime(0.0001, t0 + dur + 0.28);

        src.connect(flt);
        flt.connect(env);
        env.connect(masterOut);
        src.start(t0);
        src.stop(t0 + dur + 0.32);

        activeOtherVoices.push({ src, env, startAt: t0, endAt: t0 + dur + 0.32 });
      } else {
        const osc = ctx.createOscillator();
        const env = ctx.createGain();
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(440 * Math.pow(2, (m - 69) / 12), t0);
        env.gain.setValueAtTime(0.0001, t0);
        env.gain.linearRampToValueAtTime(baseGain * 0.4, t0 + 0.02);
        env.gain.exponentialRampToValueAtTime(0.0001, t0 + dur + 0.08);
        osc.connect(env);
        env.connect(masterOut);
        osc.start(t0);
        osc.stop(t0 + dur + 0.1);
        activeOtherVoices.push({ src: osc, env, startAt: t0, endAt: t0 + dur + 0.1 });
      }
    });
  }

  // Helper to build beat-timed note arrays cleanly (concert pitch MIDI!)
  function seq(bpm, items) {
    const spb = 60 / bpm;
    let beat = 0;
    const notes = [];
    for (const it of items) {
      const [midi, beats] = it;
      if (midi > 0) {
        notes.push({
          t: +(beat * spb).toFixed(3),
          dur: +(beats * spb * 0.92).toFixed(3),
          midi
        });
      }
      beat += beats;
    }
    return { notes, duration: +(beat * spb + 0.8).toFixed(3) };
  }

  function chordSeq(bpm, items) {
    const spb = 60 / bpm;
    let beat = 0;
    const chords = [];
    for (const it of items) {
      const [midis, beats] = it;
      if (midis && midis.length) {
        chords.push({
          t: +(beat * spb).toFixed(3),
          dur: +(beats * spb * 0.94).toFixed(3),
          midis
        });
      }
      beat += beats;
    }
    return chords;
  }

  // Curated built-in demo songs (in CONCERT PITCH so Alto Eb & Tenor Bb transpose accurately!)
  const DEMOS = (function buildDemos() {
    // 1. Midnight Jazz Blues (Concert Bb, 108 BPM — written G on Alto, C on Tenor!)
    const b1 = 108;
    const blues = seq(b1, [
      [58, 0.5], [61, 0.5], [63, 1.0], [64, 0.5], [63, 0.5], [61, 1.0],
      [58, 1.5], [0, 0.5], [58, 0.5], [61, 0.5], [65, 1.0],
      [68, 1.0], [65, 0.5], [64, 0.5], [63, 1.0], [61, 1.0],
      [58, 2.0], [0, 1.0], [61, 0.5], [63, 0.5],
      [67, 1.5], [65, 0.5], [63, 1.0], [61, 1.0],
      [63, 1.5], [61, 0.5], [58, 1.5], [0, 0.5],
      [65, 1.0], [68, 1.0], [70, 1.5], [68, 0.5],
      [65, 1.0], [63, 0.5], [61, 0.5], [58, 2.0],
      [72, 1.0], [70, 1.0], [68, 1.0], [65, 1.0],
      [67, 1.0], [65, 0.5], [63, 0.5], [61, 1.0], [58, 1.0],
      [61, 0.5], [63, 0.5], [65, 1.0], [63, 0.5], [61, 0.5], [58, 2.5]
    ]);
    const bluesChords = chordSeq(b1, [
      [[46,53,56,62], 2], [[46,53,56,62], 2], [[46,53,56,62], 2], [[46,53,56,62], 2],
      [[46,53,56,62], 2], [[46,53,56,62], 2], [[46,53,56,62], 2], [[46,53,56,62], 2],
      [[51,55,58,61], 2], [[51,55,58,61], 2], [[51,55,58,61], 2], [[51,55,58,61], 2],
      [[46,53,56,62], 2], [[46,53,56,62], 2], [[46,53,56,62], 2], [[46,53,56,62], 2],
      [[53,57,60,63], 2], [[53,57,60,63], 2], [[51,55,58,61], 2], [[51,55,58,61], 2],
      [[46,53,56,62], 2], [[53,57,60,63], 2], [[46,53,56,62], 3.5]
    ]);

    // 2. Hatikvah / התקווה (Concert G minor, 84 BPM)
    const b2 = 84;
    const hatikvah = seq(b2, [
      [55, 1], [57, 1], [58, 1], [60, 1],
      [62, 1.5], [62, 0.5], [63, 1], [62, 1],
      [63, 1], [67, 1], [62, 2],
      [60, 1], [60, 1], [58, 1.5], [57, 0.5],
      [57, 1], [58, 1], [55, 2],
      [55, 1], [57, 1], [58, 1], [60, 1],
      [62, 1.5], [62, 0.5], [63, 1], [62, 1],
      [63, 1], [67, 1], [62, 2],
      [60, 1], [60, 1], [58, 1.5], [57, 0.5],
      [57, 1], [58, 1], [55, 2],
      [67, 2], [65, 1], [63, 1],
      [65, 1.5], [63, 0.5], [62, 2],
      [63, 1], [62, 1], [60, 1], [58, 1],
      [60, 1.5], [58, 0.5], [57, 2],
      [62, 1], [62, 1], [63, 1], [62, 1],
      [60, 1], [60, 1], [58, 1], [57, 1],
      [55, 1], [57, 1], [58, 1], [60, 1],
      [62, 1.5], [60, 0.5], [58, 1], [57, 1], [55, 2.5]
    ]);
    const hatikvahChords = chordSeq(b2, [
      [[43,50,55,58], 4], [[43,50,55,58], 4], [[48,55,60,63], 2], [[43,50,55,58], 2],
      [[48,55,60], 2], [[43,50,58], 2], [[50,54,57,60], 2], [[43,50,55], 2],
      [[43,50,55,58], 4], [[43,50,55,58], 4], [[48,55,60,63], 2], [[43,50,55,58], 2],
      [[48,55,60], 2], [[43,50,58], 2], [[50,54,57,60], 2], [[43,50,55], 2],
      [[43,50,55,58], 4], [[46,53,58,62], 4], [[48,55,60,63], 4], [[50,54,57,60], 4],
      [[43,50,55,58], 4], [[48,55,60,63], 4], [[43,50,58], 4], [[50,54,57,60], 4], [[43,50,55], 2.5]
    ]);

    // 3. Autumn Breeze (Concert G minor, 116 BPM)
    const b3 = 116;
    const autumn = seq(b3, [
      [55, 1], [57, 1], [58, 1], [63, 3], [0, 1],
      [53, 1], [55, 1], [57, 1], [62, 3], [0, 1],
      [51, 1], [53, 1], [55, 1], [60, 3], [0, 1],
      [50, 1], [54, 1], [57, 1], [58, 3], [0, 1],
      [62, 1], [63, 1], [65, 1], [67, 3], [0, 1],
      [65, 1], [63, 1], [62, 1], [60, 3], [0, 1],
      [62, 1], [60, 1], [58, 1], [57, 1.5], [58, 0.5], [55, 3]
    ]);
    const autumnChords = chordSeq(b3, [
      [[48,55,58,63], 4], [[48,55,58,63], 3],
      [[46,53,57,62], 4], [[46,53,57,62], 3],
      [[43,51,55,58], 4], [[43,51,55,58], 3],
      [[50,54,57,60], 4], [[43,50,55,58], 3],
      [[48,55,58,63], 4], [[46,53,57,62], 3],
      [[43,51,55,58], 4], [[50,54,57,60], 3],
      [[43,50,55,58], 4], [[50,54,57,60], 2], [[43,50,55,58], 3]
    ]);

    // 4. Warmup Scale & Arpeggio (Concert Eb Major = Written C Major on Alto, 96 BPM)
    const b4 = 96;
    const scale = seq(b4, [
      [51, 1], [53, 1], [55, 1], [56, 1], [58, 1], [60, 1], [62, 1], [63, 1.5], [0, 0.5],
      [63, 1], [62, 1], [60, 1], [58, 1], [56, 1], [55, 1], [53, 1], [51, 1.5], [0, 0.5],
      [51, 1], [55, 1], [58, 1], [63, 1.5], [58, 0.5], [55, 1], [51, 2]
    ]);
    const scaleChords = chordSeq(b4, [
      [[39,46,51,55], 4], [[46,53,58,62], 4], [[39,46,51,55], 2],
      [[39,46,51,55], 4], [[46,53,58,62], 4], [[39,46,51,55], 2],
      [[39,46,51,55], 4], [[39,46,51,55], 4]
    ]);

    return [
      { id: 'demo-blues',    titleHe: 'ג׳אז בלוז ב-Bb',   titleEn: 'Midnight Jazz Blues', bpm: b1, notes: blues.notes,    chords: bluesChords,    duration: blues.duration },
      { id: 'demo-hatikvah', titleHe: 'התקווה',           titleEn: 'Hatikvah',            bpm: b2, notes: hatikvah.notes, chords: hatikvahChords, duration: hatikvah.duration },
      { id: 'demo-autumn',   titleHe: 'רוח סתיו (ג׳אז)',  titleEn: 'Autumn Breeze',       bpm: b3, notes: autumn.notes,   chords: autumnChords,   duration: autumn.duration },
      { id: 'demo-scale',    titleHe: 'סולם ותרגיל אצבוע', titleEn: 'Fingering Warmup',   bpm: b4, notes: scale.notes,    chords: scaleChords,    duration: scale.duration }
    ];
  })();

  // Live microphone pitch detector (lightweight YIN for real-time saxophone practice)
  function createLivePitchDetector(onPitch) {
    let stream = null;
    let source = null;
    let analyser = null;
    let rafId = 0;
    let running = false;
    const buf = new Float32Array(2048);

    function detectPitch(samples, sr) {
      let rms = 0;
      for (let i = 0; i < samples.length; i++) rms += samples[i] * samples[i];
      rms = Math.sqrt(rms / samples.length);
      if (rms < 0.015) return null;

      const minLag = Math.floor(sr / 1200);
      const maxLag = Math.min(samples.length >> 1, Math.ceil(sr / 95));
      const diff = new Float32Array(maxLag + 1);
      const half = samples.length - maxLag;

      for (let tau = 1; tau <= maxLag; tau++) {
        let sum = 0;
        for (let j = 0; j < half; j += 2) {
          const d = samples[j] - samples[j + tau];
          sum += d * d;
        }
        diff[tau] = sum;
      }

      let run = 0;
      let bestTau = -1;
      let bestVal = 0.22;
      for (let tau = 1; tau <= maxLag; tau++) {
        run += diff[tau];
        const cmnd = run > 0 ? (diff[tau] * tau / run) : 1;
        if (tau >= minLag && cmnd < bestVal) {
          bestVal = cmnd;
          bestTau = tau;
        }
      }
      if (bestTau < 0) return null;
      const freq = sr / bestTau;
      const midiFloat = 69 + 12 * Math.log2(freq / 440);
      const midi = Math.round(midiFloat);
      const cents = Math.round((midiFloat - midi) * 100);
      return { freq, midi, cents, rms };
    }

    function loop() {
      if (!running) return;
      analyser.getFloatTimeDomainData(buf);
      const res = detectPitch(buf, getCtx().sampleRate);
      onPitch(res);
      rafId = requestAnimationFrame(loop);
    }

    async function start() {
      if (running) return;
      const ctx = getCtx();
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false }
      });
      source = ctx.createMediaStreamSource(stream);
      analyser = ctx.createAnalyser();
      analyser.fftSize = 2048;
      source.connect(analyser);
      running = true;
      loop();
    }

    function stop() {
      running = false;
      if (rafId) cancelAnimationFrame(rafId);
      rafId = 0;
      if (source) { try { source.disconnect(); } catch (_) {} source = null; }
      if (stream) { stream.getTracks().forEach(t => t.stop()); stream = null; }
      onPitch(null);
    }

    return { start, stop, isRunning: () => running };
  }

  root.SAX_AUDIO = {
    SAMPLE_BANKS,
    getCtx,
    preloadBank,
    isBankReady,
    stopAll,
    playSaxNote,
    playBackingChord,
    DEMOS,
    createLivePitchDetector
  };
})(typeof window !== 'undefined' ? window : globalThis);
