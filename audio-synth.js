/* StikkoSax — Real Multi-Sampled Saxophone & Piano Audio Engine
 * Uses studio-recorded open-licensed samples:
 *   - Alto, Tenor, Soprano & Baritone Saxophones: MTG Solo Saxophones (CC BY 4.0)
 *   - Demo Accompaniment Piano: Versilian VCSL Steinway B Grand Piano (CC0 1.0)
 * Includes warm room reverb, soft limiter, slurred phrasing, two blowing strengths, vibrato,
 * click-free sustain loops, lazy per-sax bank loading,
 * 4 curated demo songs, and real-time microphone pitch detection.
 */
(function (root) {
  'use strict';

  // f = loud layer (every semitone), p = soft layer (every second semitone), m = piano
  const span = (layer, from, to, step) => {
    const out = [];
    for (let m = from; m <= to; m += step) out.push(layer + m);
    return out;
  };
  const SAMPLE_BANKS = {
    alto:     span('f', 49, 81, 1).concat(span('p', 49, 81, 2)),
    tenor:    span('f', 44, 76, 1).concat(span('p', 44, 76, 2)),
    soprano:  span('f', 56, 88, 1).concat(span('p', 56, 88, 2)),
    baritone: span('f', 36, 69, 1).concat(span('p', 36, 68, 2)),
    piano:    span('m', 36, 64, 4)
  };

  let audioCtx = null;
  let masterDry = null;
  let masterWet = null;
  let masterOut = null;

  // bankName -> Map(sample id -> { buffer, loopStart, loopEnd })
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
    // Decoded saxes are ~30 MB each, so only the one in use stays in memory
    if (name !== 'piano') {
      for (const other of Object.keys(decodedBanks)) {
        if (other !== name && other !== 'piano' && !loadingBanks[other]) delete decodedBanks[other];
      }
    }
    const bank = decodedBanks[name];

    loadingBanks[name] = Promise.all(
      SAMPLE_BANKS[name].map(async (id) => {
        if (bank.has(id)) return;
        try {
          const res = await fetch('sounds/' + name + '/' + id + '.mp3');
          if (!res.ok) return;
          const buffer = await ctx.decodeAudioData(await res.arrayBuffer());
          bank.set(id, name === 'piano' ? { buffer } : bakeLoop(ctx, buffer, Number(id.slice(1))));
        } catch (_) {
          // Offline / decode failure: a neighbouring sample covers for this one
        }
      })
    ).then(() => {
      delete loadingBanks[name]; // lets a later call fetch whatever failed
      return bank.size > 0;
    });

    return loadingBanks[name];
  }

  // Make the steady part of a note loop without a click: find the loop length that lines up
  // with the waveform, then crossfade the end of the loop into the audio before its start.
  function bakeLoop(ctx, buffer, midi) {
    const sr = buffer.sampleRate;
    const x = buffer.getChannelData(0);
    const fade = Math.floor(0.14 * sr);
    let end = x.length - Math.floor(0.12 * sr);
    const period = sr / (440 * Math.pow(2, (midi - 69) / 12));
    const roughStart = Math.max(Math.floor(0.45 * sr), end - Math.floor(1.7 * sr));
    if (end - roughStart < 0.4 * sr || roughStart < fade) return { buffer };

    let start = roughStart, best = -Infinity;
    for (let s = roughStart; s < roughStart + period * 6; s++) {
      let xy = 0, xx = 1e-9, yy = 1e-9;
      for (let i = 0; i < fade; i += 7) {
        const u = x[end - fade + i], v = x[s - fade + i];
        xy += u * v; xx += u * u; yy += v * v;
      }
      const c = xy / Math.sqrt(xx * yy);
      if (c > best) { best = c; start = s; }
    }
    const rms = (at) => {
      let e = 1e-9;
      for (let i = at - fade; i < at; i++) e += x[i] * x[i];
      return Math.sqrt(e / fade);
    };
    // The player gets a little softer over time; even that out inside the loop
    const lift = Math.min(1.6, Math.max(0.7, rms(start) / rms(end)));
    const src = x.slice(start - fade, start);
    for (let i = start; i < end; i++) x[i] *= 1 + (lift - 1) * (i - start) / (end - start);
    const corr = Math.max(0, best);
    for (let i = 0; i < fade; i++) {
      const w = (i + 1) / fade;
      const norm = 1 / Math.sqrt(w * w + (1 - w) * (1 - w) + 2 * w * (1 - w) * corr);
      const at = end - fade + i;
      x[at] = (x[at] * (1 - w) + src[i] * w) * norm;
    }
    return { buffer, loopStart: start / sr, loopEnd: end / sr };
  }

  function isBankReady(bankName) {
    const name = SAMPLE_BANKS[bankName] ? bankName : 'alto';
    return Boolean(decodedBanks[name] && decodedBanks[name].size > 0 && !loadingBanks[name]);
  }

  function findNearestSample(bankName, targetMidi, layer) {
    const bank = decodedBanks[bankName];
    if (!bank || !bank.size) return null;
    let bestId = null;
    let bestDist = 999;
    for (const id of bank.keys()) {
      // The other layer is used only when nothing in the wanted one is close
      const d = Math.abs(Number(id.slice(1)) - targetMidi) + (id[0] === layer ? 0 : 4);
      if (d < bestDist) {
        bestDist = d;
        bestId = id;
      }
    }
    return Object.assign({ baseMidi: Number(bestId.slice(1)) }, bank.get(bestId));
  }

  // Decide how a player would phrase the line: which notes are slurred, how long each one
  // really sounds, and how loud it is. Adds { legato, playDur, dyn } to every note.
  function phrase(notes) {
    let line = 0;
    for (let i = 0; i < notes.length; i++) {
      const n = notes[i], prev = notes[i - 1], next = notes[i + 1];
      const gapIn = prev ? n.t - (prev.t + prev.dur) : 9;
      const gapOut = next ? next.t - (n.t + n.dur) : 9;
      line = gapIn > 0.25 ? 0 : line + 1;
      n.legato = Boolean(prev) && gapIn < 0.13 && prev.soundMidi !== n.soundMidi && line % 8 !== 0;
      n.playDur = gapOut < 0.13 && next.soundMidi !== n.soundMidi ? next.t - n.t : n.dur;
      if (n.vel != null) {
        n.dyn = Math.min(1, Math.max(0.15, n.vel));
      } else {
        // Lean into long and rising notes, ease off on short passing ones
        const rise = prev && gapIn < 0.25 ? Math.max(-7, Math.min(7, n.soundMidi - prev.soundMidi)) : 0;
        n.dyn = Math.min(1, Math.max(0.3, 0.62 + rise * 0.025 + Math.min(0.16, (n.dur - 0.3) * 0.16) + (line === 0 ? 0.06 : 0)));
      }
    }
    return notes;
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

  // Play a real recorded saxophone note.
  // opts: { legato: slurred from the previous note, dyn: 0..1 how hard it is blown,
  //         tune: pitch ratio, to stay in tune with a recording that is slowed down }
  function playSaxNote(concertMidi, startTime, duration, volume, saxType, opts) {
    const ctx = getCtx();
    const now = startTime != null ? Math.max(ctx.currentTime, startTime) : ctx.currentTime;
    const dur = Math.max(0.09, duration || 0.55);
    const bank = SAMPLE_BANKS[saxType] ? saxType : 'alto';
    const dyn = opts && opts.dyn != null ? opts.dyn : 0.7;
    const vol = volume != null ? volume : 0.26;
    const sample = findNearestSample(bank, concertMidi, dyn < 0.5 ? 'p' : 'f');

    if (!isBankReady(bank)) preloadBank(bank);

    // One player, one note at a time: fade out whatever still sounds
    pruneVoices(activeSaxVoices, ctx.currentTime);
    let slurFrom = null;
    for (const prev of activeSaxVoices) {
      if (prev.startAt < now && prev.endAt > now) {
        if (prev.midi !== concertMidi) slurFrom = prev;
        const fade = opts && opts.legato ? 0.05 : 0.03;
        try {
          prev.env.gain.cancelScheduledValues(now);
          prev.env.gain.setValueAtTime(prev.peakGain, now);
          prev.env.gain.linearRampToValueAtTime(0, now + fade);
          prev.src.stop(now + fade + 0.01);
          prev.endAt = now + fade + 0.01;
        } catch (_) {}
      }
    }

    if (!sample) {
      playFallbackSynthSax(ctx, concertMidi, now, dur, vol);
      return;
    }

    const legato = Boolean(opts && opts.legato && slurFrom);
    const src = ctx.createBufferSource();
    src.buffer = sample.buffer;
    const rate = Math.pow(2, (concertMidi - sample.baseMidi) / 12) * ((opts && opts.tune) || 1);
    if (legato) {
      // The pitch bends into place as the fingers move
      const dir = slurFrom.midi < concertMidi ? -1 : 1;
      src.playbackRate.setValueAtTime(rate * Math.pow(2, dir * 0.35 / 12), now);
      src.playbackRate.exponentialRampToValueAtTime(rate, now + 0.045);
    } else {
      src.playbackRate.setValueAtTime(rate, now);
    }
    if (sample.loopEnd) {
      src.loop = true;
      src.loopStart = sample.loopStart;
      src.loopEnd = sample.loopEnd;
    }

    // Softer breath gives a darker tone, not only a quieter one
    const tone = ctx.createBiquadFilter();
    tone.type = 'lowpass';
    tone.Q.value = 0.5;
    tone.frequency.value = 3200 + 11000 * dyn * dyn;

    const peakGain = vol * 5.2 * (0.55 + 0.6 * dyn);
    const env = ctx.createGain();
    const attack = legato ? 0.05 : 0.006;
    const release = 0.09;
    env.gain.setValueAtTime(0, now);
    env.gain.linearRampToValueAtTime(peakGain, now + attack);
    env.gain.setValueAtTime(peakGain, now + Math.max(attack, dur));
    env.gain.linearRampToValueAtTime(0, now + Math.max(attack, dur) + release);
    const endAt = now + Math.max(attack, dur) + release + 0.01;

    // Held notes warm up into a gentle vibrato
    if (dur > 0.55) {
      const lfo = ctx.createOscillator();
      const depth = ctx.createGain();
      const from = now + 0.3;
      lfo.frequency.value = 4.9 + Math.random() * 0.5;
      depth.gain.setValueAtTime(0, from);
      depth.gain.linearRampToValueAtTime(rate * 0.0055, from + 0.55); // ~ +-10 cents
      lfo.connect(depth);
      depth.connect(src.playbackRate);
      lfo.start(from);
      lfo.stop(endAt);
    }

    src.connect(tone);
    tone.connect(env);
    env.connect(masterOut);
    // A slurred note skips the recorded tongue attack
    src.start(now, legato ? 0.16 : 0);
    src.stop(endAt);
    activeSaxVoices.push({ src, env, peakGain, midi: concertMidi, startAt: now, endAt });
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
    activeSaxVoices.push({ src: osc, env, peakGain: vol * 0.7, midi: concertMidi, startAt: now, endAt: now + dur + 0.07 });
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
      const sample = hasPiano ? findNearestSample('piano', m, 'm') : null;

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
    phrase,
    playSaxNote,
    playBackingChord,
    DEMOS,
    createLivePitchDetector
  };
})(typeof window !== 'undefined' ? window : globalThis);
