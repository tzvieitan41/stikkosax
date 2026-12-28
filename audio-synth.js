/* StikkoSax — Warm Web Audio Saxophone Synthesizer, Backing Accompaniment & Curated Demos
 * Zero external audio files required: synthesizes a warm reed-formant saxophone tone,
 * gentle Rhodes/bass accompaniment for built-in demos, and real-time mic pitch detection.
 */
(function (root) {
  'use strict';

  let audioCtx = null;

  function getCtx() {
    if (!audioCtx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      audioCtx = new AC();
    }
    if (audioCtx.state === 'suspended') {
      audioCtx.resume().catch(() => {});
    }
    return audioCtx;
  }

  // Play a warm, reed-like saxophone note at a given AudioContext time & duration
  function playSaxNote(concertMidi, startTime, duration, volume) {
    const ctx = getCtx();
    const now = startTime != null ? Math.max(ctx.currentTime, startTime) : ctx.currentTime;
    const dur = Math.max(0.08, duration || 0.45);
    const vol = volume != null ? volume : 0.24;
    const freq = 440 * Math.pow(2, (concertMidi - 69) / 12);

    // Dual oscillators: sawtooth (reed richness) + triangle (warm fundamental)
    const osc1 = ctx.createOscillator();
    const osc2 = ctx.createOscillator();
    osc1.type = 'sawtooth';
    osc2.type = 'triangle';
    osc1.frequency.setValueAtTime(freq, now);
    osc2.frequency.setValueAtTime(freq, now);
    osc2.detune.setValueAtTime(3.5, now);

    // Subtle saxophone vibrato on notes longer than 0.35s
    if (dur > 0.35) {
      const lfo = ctx.createOscillator();
      const lfoGain = ctx.createGain();
      lfo.frequency.setValueAtTime(5.4, now);
      lfoGain.gain.setValueAtTime(0, now);
      lfoGain.gain.linearRampToValueAtTime(freq * 0.006, now + Math.min(0.28, dur * 0.5));
      lfo.connect(lfoGain);
      lfoGain.connect(osc1.frequency);
      lfoGain.connect(osc2.frequency);
      lfo.start(now);
      lfo.stop(now + dur + 0.08);
    }

    // Formant / brass warm lowpass filter with expressive breath swell
    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.Q.setValueAtTime(2.6, now);
    const peakCutoff = Math.min(3400, Math.max(950, freq * 3.8));
    filter.frequency.setValueAtTime(peakCutoff * 0.55, now);
    filter.frequency.exponentialRampToValueAtTime(peakCutoff, now + 0.055);
    filter.frequency.exponentialRampToValueAtTime(peakCutoff * 0.78, now + dur);

    // Body resonance peak around ~720 Hz
    const body = ctx.createBiquadFilter();
    body.type = 'peaking';
    body.frequency.setValueAtTime(720, now);
    body.Q.setValueAtTime(1.4, now);
    body.gain.setValueAtTime(4.5, now);

    const mix1 = ctx.createGain();
    const mix2 = ctx.createGain();
    mix1.gain.value = 0.52;
    mix2.gain.value = 0.48;

    const env = ctx.createGain();
    env.gain.setValueAtTime(0.0001, now);
    env.gain.linearRampToValueAtTime(vol, now + 0.032);
    env.gain.setValueAtTime(vol * 0.88, now + Math.max(0.04, dur - 0.05));
    env.gain.exponentialRampToValueAtTime(0.0001, now + dur + 0.06);

    osc1.connect(mix1);
    osc2.connect(mix2);
    mix1.connect(filter);
    mix2.connect(filter);
    filter.connect(body);
    body.connect(env);
    env.connect(ctx.destination);

    osc1.start(now);
    osc2.start(now);
    osc1.stop(now + dur + 0.08);
    osc2.stop(now + dur + 0.08);
  }

  // Soft warm accompaniment chord / bass pulse for built-in demo songs
  function playBackingChord(midiNotes, startTime, duration, volume) {
    const ctx = getCtx();
    const now = Math.max(ctx.currentTime, startTime);
    const dur = Math.max(0.15, duration);
    const vol = (volume || 0.075) / Math.max(1, midiNotes.length);

    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(900, now);
    filter.connect(ctx.destination);

    for (const m of midiNotes) {
      const osc = ctx.createOscillator();
      const env = ctx.createGain();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(440 * Math.pow(2, (m - 69) / 12), now);
      env.gain.setValueAtTime(0.0001, now);
      env.gain.linearRampToValueAtTime(vol, now + 0.025);
      env.gain.exponentialRampToValueAtTime(0.0001, now + dur + 0.05);
      osc.connect(env);
      env.connect(filter);
      osc.start(now);
      osc.stop(now + dur + 0.07);
    }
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
          dur: +(beats * spb * 0.90).toFixed(3),
          midi
        });
      }
      beat += beats;
    }
    return { notes, duration: +(beat * spb + 0.6).toFixed(3) };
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
          dur: +(beats * spb * 0.92).toFixed(3),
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
      // Pickup + Bar 1-2 (Bb7)
      [58, 0.5], [61, 0.5], [63, 1.0], [64, 0.5], [63, 0.5], [61, 1.0],
      [58, 1.5], [0, 0.5], [58, 0.5], [61, 0.5], [65, 1.0],
      // Bar 3-4 (Bb7)
      [68, 1.0], [65, 0.5], [64, 0.5], [63, 1.0], [61, 1.0],
      [58, 2.0], [0, 1.0], [61, 0.5], [63, 0.5],
      // Bar 5-6 (Eb7)
      [67, 1.5], [65, 0.5], [63, 1.0], [61, 1.0],
      [63, 1.5], [61, 0.5], [58, 1.5], [0, 0.5],
      // Bar 7-8 (Bb7)
      [65, 1.0], [68, 1.0], [70, 1.5], [68, 0.5],
      [65, 1.0], [63, 0.5], [61, 0.5], [58, 2.0],
      // Bar 9-12 Turnaround (F7 -> Eb7 -> Bb7)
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

    // 2. Hatikvah / התקווה (Concert G minor, 84 BPM — written E minor on Alto, A minor on Tenor)
    const b2 = 84;
    const hatikvah = seq(b2, [
      // Kol od balevav penima
      [55, 1], [57, 1], [58, 1], [60, 1],
      [62, 1.5], [62, 0.5], [63, 1], [62, 1],
      [63, 1], [67, 1], [62, 2],
      [60, 1], [60, 1], [58, 1.5], [57, 0.5],
      [57, 1], [58, 1], [55, 2],
      // Nefesh yehudi homiya
      [55, 1], [57, 1], [58, 1], [60, 1],
      [62, 1.5], [62, 0.5], [63, 1], [62, 1],
      [63, 1], [67, 1], [62, 2],
      [60, 1], [60, 1], [58, 1.5], [57, 0.5],
      [57, 1], [58, 1], [55, 2],
      // Od lo avda tikvatenu
      [67, 2], [65, 1], [63, 1],
      [65, 1.5], [63, 0.5], [62, 2],
      [63, 1], [62, 1], [60, 1], [58, 1],
      [60, 1.5], [58, 0.5], [57, 2],
      // Lihyot am chofshi be'artzenu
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

    // 3. Autumn Breeze (Flowing Jazz Standard, Concert G minor, 116 BPM)
    const b3 = 116;
    const autumn = seq(b3, [
      [55, 1], [57, 1], [58, 1], [63, 3], [0, 1],
      [53, 1], [55, 1], [57, 1], [62, 3], [0, 1],
      [51, 1], [53, 1], [55, 1], [60, 3], [0, 1],
      [50, 1], [54, 1], [57, 1], [58, 3], [0, 1],
      // Higher reprise showing octave key + upper register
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
      // Arpeggio up & down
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

  // Live microphone pitch detector (autocorrelation / YIN lightweight for real-time feedback)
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

      // Lightweight YIN for 95Hz..1200Hz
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
    getCtx,
    playSaxNote,
    playBackingChord,
    DEMOS,
    createLivePitchDetector
  };
})(typeof window !== 'undefined' ? window : globalThis);
