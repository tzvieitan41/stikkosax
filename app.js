/* StikkoSax — Main application controller
 * Coordinates saxophone transposition, SVG fingering diagram, scrolling staff,
 * audio/MIDI/demo playback, on-device melody extraction, mic recording,
 * live mic pitch-matching / wait-for-me mode, and IndexedDB local song cache.
 */
(function () {
  'use strict';

  const APP_VERSION = '0.4.0';
  const MELODY_VERSION = 6; // raise when the melody engine changes: saved songs are analysed again
  const SPEEDS = [1.0, 0.85, 0.75, 0.6, 0.5];
  const OCTAVE_MODES = ['auto', 0, 12, -12];

  const $ = (id) => document.getElementById(id);

  const state = {
    saxType: loadLS('saxType', 'alto'),
    listenMode: 'full',       // 'full' | 'band' (sax instead of the singer) | 'sax' | 'backing'
    speedIdx: 0,
    syncMs: Number(loadLS('saxSync', 0)) || 0,
    showStaff: true,
    showExplorer: true,
    altPrefs: loadJsonLS('saxAltPrefs', {}), // pitchClass (0..11) -> variantId
    octaveModeIdx: 0,         // index into OCTAVE_MODES
    extractMode: 'vocal',     // 'vocal' | 'solo'

    // Current loaded song
    song: null,               // { id, title, source: 'demo'|'midi'|'audio', bpm, duration, concertNotes, chords?, midiTracks?, activeTrack?, audioBuffer?, audioBlob? }
    writtenNotes: [],         // Transposed & octave-fitted notes ready for SVG & staff
    appliedOctaveShift: 0,

    // Playback state
    playing: false,
    curTime: 0,               // Song timeline position (seconds)
    playStartCtxTime: 0,
    playStartSongTime: 0,
    audioSrcNodes: [],
    schedNextNoteIdx: 0,
    schedNextChordIdx: 0,
    schedTimer: 0,
    rafId: 0,

    // A-B Loop
    loopA: null,
    loopB: null,

    // Manual note preview (when paused and user taps note strip)
    previewWrittenMidi: null,

    // Live Mic Pitch Matching / Wait mode
    micDetector: null,
    micActive: false,
    waitMode: false,
    waitingForNoteIdx: -1,
    lastHeardWrittenMidi: null,

    // Mic recording state
    recStream: null,
    recRecorder: null,
    recChunks: [],
    recStartMs: 0,
    recTimer: 0,
    recAnalyser: null,
    recMeterRaf: 0,

    // Worker handle
    worker: null,
    cancelAnalysis: false,
    savedSongs: []
  };

  function loadLS(key, fallback) {
    try {
      const v = localStorage.getItem(key);
      return v !== null ? v : fallback;
    } catch (_) { return fallback; }
  }
  function saveLS(key, val) {
    try { localStorage.setItem(key, String(val)); } catch (_) {}
  }
  function loadJsonLS(key, fallback) {
    try {
      const v = localStorage.getItem(key);
      return v ? JSON.parse(v) : fallback;
    } catch (_) { return fallback; }
  }

  // === IndexedDB Local Song Cache ("My Songs") ===
  const DB_NAME = 'stikkosax-db';
  const DB_STORE = 'songs';
  let dbPromise = null;

  function openDB() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve) => {
      if (!window.indexedDB) return resolve(null);
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(DB_STORE)) {
          db.createObjectStore(DB_STORE, { keyPath: 'id' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    });
    return dbPromise;
  }

  async function dbGetAll() {
    const db = await openDB();
    if (!db) return [];
    return new Promise((resolve) => {
      const tx = db.transaction(DB_STORE, 'readonly');
      const req = tx.objectStore(DB_STORE).getAll();
      req.onsuccess = () => resolve((req.result || []).sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0)));
      req.onerror = () => resolve([]);
    });
  }

  async function dbPut(record) {
    const db = await openDB();
    if (!db) return;
    return new Promise((resolve) => {
      const tx = db.transaction(DB_STORE, 'readwrite');
      tx.objectStore(DB_STORE).put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  }

  async function dbDelete(id) {
    const db = await openDB();
    if (!db) return;
    return new Promise((resolve) => {
      const tx = db.transaction(DB_STORE, 'readwrite');
      tx.objectStore(DB_STORE).delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  }

  // === Visual Components ===
  const saxDiagram = window.SAX_SVG.createSaxDiagram($('saxDiagram'), {
    onKeyClick: () => {
      // Replay current or previewed note using the real recorded saxophone for state.saxType
      const m = getDisplayedWrittenMidi();
      if (m != null) {
        const concert = window.SAX.writtenToConcert(m, state.saxType, 0);
        const playIt = () => window.SAX_AUDIO.playSaxNote(concert, null, 0.7, 0.28, state.saxType);
        if (window.SAX_AUDIO.isBankReady(state.saxType)) playIt();
        else window.SAX_AUDIO.preloadBank(state.saxType).then(playIt);
      }
    }
  });

  const notationView = window.SAX_NOTATION.createNotationView($('notationCanvas'), {
    onSeek: (targetT) => seekTo(targetT)
  });

  // === Toast helper ===
  let toastTimer = 0;
  function showToast(msg) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 2800);
  }

  function fmtTime(sec) {
    const s = Math.max(0, Math.floor(sec || 0));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return m + ':' + (r < 10 ? '0' : '') + r;
  }

  // === Build Chromatic Note Explorer Strip (Bb3=58 .. F#6=90) ===
  function buildNoteStrip() {
    const strip = $('noteStrip');
    strip.innerHTML = '';
    const lang = window.I18N.getLang();
    for (let m = window.SAX.MIN_WRITTEN; m <= window.SAX.MAX_WRITTEN; m++) {
      const info = window.SAX.midiToName(m, lang);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'nkey' + (info.accidental ? ' acc' : '');
      btn.dataset.midi = String(m);
      const topLbl = lang === 'he' ? info.he : info.enNoOct.replace('#', '♯').replace('b', '♭');
      const subLbl = lang === 'he' ? info.en : String(info.oct);
      btn.innerHTML = '<span>' + topLbl + '</span><small>' + subLbl + '</small>';
      btn.addEventListener('click', () => {
        if (state.playing) pausePlayback();
        state.previewWrittenMidi = m;
        const concert = window.SAX.writtenToConcert(m, state.saxType, 0);
        const playIt = () => window.SAX_AUDIO.playSaxNote(concert, null, 0.85, 0.28, state.saxType);
        if (window.SAX_AUDIO.isBankReady(state.saxType)) playIt();
        else window.SAX_AUDIO.preloadBank(state.saxType).then(playIt);
        renderFrame();
      });
      strip.appendChild(btn);
    }
  }

  function highlightStripNote(writtenMidi) {
    const strip = $('noteStrip');
    const prev = strip.querySelector('.nkey.active');
    if (prev && Number(prev.dataset.midi) === writtenMidi) return;
    if (prev) prev.classList.remove('active');
    if (writtenMidi == null) return;
    const target = strip.querySelector('.nkey[data-midi="' + writtenMidi + '"]');
    if (target) {
      target.classList.add('active');
    }
  }

  // === Transposition & Song Preparation ===
  function recomputeWrittenNotes() {
    if (!state.song) {
      state.writtenNotes = [];
      return;
    }
    const mode = OCTAVE_MODES[state.octaveModeIdx];
    const shift = mode === 'auto'
      ? window.SAX.computeBestOctaveShift(state.song.concertNotes, state.saxType, 0)
      : mode;
    state.appliedOctaveShift = shift;

    const written = window.SAX.fitToRange(state.song.concertNotes, state.saxType, shift);
    state.writtenNotes = state.song.concertNotes.map((n, i) => {
      return {
        t: n.t,
        dur: n.dur,
        writtenMidi: written[i],
        vel: n.vel,
        // What the sax really sounds for the fingering on screen
        soundMidi: window.SAX.writtenToConcert(written[i], state.saxType)
      };
    });
    window.SAX_AUDIO.phrase(state.writtenNotes);

    updateOctaveChipText();
    renderFrame();
  }

  function updateOctaveChipText() {
    const t = window.I18N.t;
    const mode = OCTAVE_MODES[state.octaveModeIdx];
    const btn = $('octaveBtn');
    if (mode === 'auto') {
      const s = state.appliedOctaveShift;
      btn.textContent = t('octaveAuto') + (s ? (' (' + (s > 0 ? '+' : '') + (s / 12) + ')') : '');
      btn.classList.toggle('on', false);
    } else {
      btn.textContent = t('octaveLabel') + ': ' + (mode > 0 ? '+1' : (mode < 0 ? '-1' : '0'));
      btn.classList.toggle('on', true);
    }
  }

  function loadSong(songObj, autoPlay) {
    stopPlayback();
    state.song = songObj;
    state.curTime = 0;
    state.loopA = null;
    state.loopB = null;
    state.previewWrittenMidi = null;
    state.waitingForNoteIdx = -1;
    updateLoopUI();

    recomputeWrittenNotes();

    // Update song UI
    const lang = window.I18N.getLang();
    $('songTitle').textContent = songObj.source === 'demo'
      ? (lang === 'he' ? songObj.titleHe : songObj.titleEn)
      : songObj.title;
    $('songStats').textContent =
      (songObj.bpm ? (songObj.bpm + ' ' + window.I18N.t('bpm') + ' · ') : '') +
      songObj.concertNotes.length + ' ' + window.I18N.t('notesCount');

    $('seekRange').max = String(Math.max(0.1, songObj.duration));
    $('seekRange').value = '0';
    $('timeDur').textContent = fmtTime(songObj.duration);
    $('timeCur').textContent = '0:00';

    // Show extraction mode chip for audio songs; MIDI track selector for multi-track MIDI
    $('extractModeBtn').hidden = songObj.source !== 'audio';
    $('listenBandBtn').hidden = !songObj.voiceBuffer;
    if (!songObj.voiceBuffer && state.listenMode === 'band') setListenMode('full');
    const trackSel = $('midiTrackSel');
    if (songObj.source === 'midi' && songObj.midiTracks && songObj.midiTracks.length > 1) {
      trackSel.innerHTML = '';
      songObj.midiTracks.forEach((tr, idx) => {
        const opt = document.createElement('option');
        opt.value = String(idx);
        opt.textContent = window.I18N.t('trackLabel') + ': ' + tr.name + ' (' + tr.notes.length + ')';
        if (idx === songObj.activeTrack) opt.selected = true;
        trackSel.appendChild(opt);
      });
      trackSel.hidden = false;
    } else {
      trackSel.hidden = true;
    }

    renderDemosList();
    renderMySongsList();
    notationView.resize();
    renderFrame();

    if (autoPlay) startPlayback();
  }

  // === Playback Engine ===
  function currentSpeed() { return SPEEDS[state.speedIdx]; }

  function getPlayheadSongTime() {
    if (!state.playing) return state.curTime;
    const ctx = window.SAX_AUDIO.getCtx();
    const elapsed = (ctx.currentTime - state.playStartCtxTime) * currentSpeed();
    return Math.max(0, state.playStartSongTime + elapsed);
  }

  async function startPlayback() {
    if (!state.song || !$('procOverlay').hidden) return;
    if (state.curTime >= state.song.duration - 0.05) state.curTime = 0;
    state.previewWrittenMidi = null;
    state.waitingForNoteIdx = -1;

    // Unlock Web Audio synchronously inside user gesture (required on iPhone Safari)
    const ctx = window.SAX_AUDIO.getCtx();
    state.playing = true;
    updatePlayIcon();

    // Ensure real saxophone & piano sample banks are decoded before scheduling the first note
    const needsSax = state.song.source !== 'audio' || saxPlaysSong();
    const needsPiano = Boolean(state.song.chords) && state.listenMode !== 'sax';
    const waits = [];
    if (needsSax && !window.SAX_AUDIO.isBankReady(state.saxType)) {
      waits.push(window.SAX_AUDIO.preloadBank(state.saxType));
    }
    if (needsPiano && !window.SAX_AUDIO.isBankReady('piano')) {
      waits.push(window.SAX_AUDIO.preloadBank('piano'));
    }
    if (waits.length) {
      await Promise.all(waits);
      if (!state.playing) return; // User paused while loading
    }

    // A moment ahead, so that the song and the voice that cancels its singer start on the same sample
    state.playStartCtxTime = ctx.currentTime + 0.03;
    state.playStartSongTime = state.curTime;

    // Start original audio buffer if audio song and not 'sax' only mode
    startAudioBufferIfNeeded();

    // Find next note & chord indices for real-sample scheduler
    state.schedNextNoteIdx = findFirstIndexAfter(state.song.concertNotes, state.curTime - 0.02);
    state.schedNextChordIdx = state.song.chords
      ? findFirstIndexAfter(state.song.chords, state.curTime - 0.02)
      : 0;

    scheduleTick();
    state.schedTimer = setInterval(scheduleTick, 35);
    loopAnim();
  }

  function startAudioBufferIfNeeded() {
    stopAudioBuffer();
    if (!state.song || state.song.source !== 'audio' || !state.song.audioBuffer) return;
    if (state.listenMode === 'sax') return; // Sax-only plays real sampled extracted melody
    const ctx = window.SAX_AUDIO.getCtx();
    const out = ctx.createGain();
    out.gain.value = state.listenMode === 'band' ? state.song.bandGain || 0.8 : 0.85;
    out.connect(ctx.destination);
    const play = (buffer, level) => {
      const src = ctx.createBufferSource();
      src.buffer = buffer;
      src.playbackRate.value = currentSpeed();
      const gain = ctx.createGain();
      gain.gain.value = level;
      src.connect(gain);
      gain.connect(out);
      try {
        src.start(state.playStartCtxTime, Math.max(0, state.curTime));
      } catch (_) {}
      return src;
    };
    state.audioSrcNodes = [play(state.song.audioBuffer, 1)];
    // The band without the singer: the same song plus the singer's voice upside down
    if (state.song.voiceBuffer && state.listenMode !== 'full') {
      state.audioSrcNodes.push(play(state.song.voiceBuffer, -1));
    }
  }

  function setListenMode(mode) {
    state.listenMode = mode;
    document.querySelectorAll('.listen-bar button').forEach((b) =>
      b.setAttribute('aria-pressed', String(b.dataset.listen === mode))
    );
  }

  // Does the sampled sax play the melody of an audio song in this mode?
  function saxPlaysSong() {
    return state.listenMode === 'sax' || (state.listenMode === 'band' && Boolean(state.song.voiceBuffer));
  }

  // Turn the saved singer (16 bit, mono) into a buffer at the rate of the song, and find the
  // level at which the band sits just under the sax.
  async function attachVoice(song) {
    if (!song.voiceBlob || !song.audioBuffer) return song;
    try {
      const pcm = new Int16Array(await song.voiceBlob.arrayBuffer());
      let voice = new Float32Array(pcm.length);
      for (let i = 0; i < pcm.length; i++) voice[i] = pcm[i] / 32767;
      const rate = song.audioBuffer.sampleRate;
      if (song.voiceRate !== rate) voice = await resampleInWorker(voice, song.voiceRate, rate);
      const buffer = window.SAX_AUDIO.getCtx().createBuffer(1, voice.length, rate);
      buffer.getChannelData(0).set(voice);
      const left = song.audioBuffer.getChannelData(0);
      let sum = 0, count = 0;
      for (let i = 0; i < Math.min(left.length, voice.length); i += 37) {
        sum += (left[i] - voice[i]) * (left[i] - voice[i]);
        count++;
      }
      song.bandGain = Math.max(0.35, Math.min(1.3, 0.12 / (Math.sqrt(sum / Math.max(1, count)) + 1e-4)));
      song.voiceBuffer = buffer;
    } catch (_) {
      // Without the voice the song still plays as it is
    }
    return song;
  }

  function resampleInWorker(samples, from, to) {
    return new Promise((resolve, reject) => {
      const w = new Worker('melody-worker.js');
      w.onmessage = (e) => { w.terminate(); resolve(e.data.result); };
      w.onerror = (e) => { w.terminate(); reject(e); };
      w.postMessage({ cmd: 'resample', samples, from, to }, [samples.buffer]);
    });
  }

  function stopAudioBuffer() {
    for (const src of state.audioSrcNodes) {
      try { src.stop(); } catch (_) {}
      try { src.disconnect(); } catch (_) {}
    }
    state.audioSrcNodes = [];
  }

  function pausePlayback() {
    if (!state.playing) return;
    state.curTime = getPlayheadSongTime();
    state.playing = false;
    stopAudioBuffer();
    window.SAX_AUDIO.stopAll();
    clearInterval(state.schedTimer);
    state.schedTimer = 0;
    cancelAnimationFrame(state.rafId);
    state.rafId = 0;
    updatePlayIcon();
    renderFrame();
  }

  function stopPlayback() {
    pausePlayback();
    state.curTime = 0;
  }

  function seekTo(sec) {
    if (!state.song) return;
    const wasPlaying = state.playing;
    if (wasPlaying) pausePlayback();
    state.curTime = Math.max(0, Math.min(state.song.duration, sec));
    state.previewWrittenMidi = null;
    state.waitingForNoteIdx = -1;
    renderFrame();
    if (wasPlaying) startPlayback();
  }

  function findFirstIndexAfter(arr, t) {
    if (!arr) return 0;
    let lo = 0, hi = arr.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (arr[mid].t < t) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  function scheduleTick() {
    if (!state.playing || !state.song) return;
    const ctx = window.SAX_AUDIO.getCtx();
    const spd = currentSpeed();
    const nowSong = getPlayheadSongTime();

    // Handle A-B loop wrap
    if (state.loopA != null && state.loopB != null && nowSong >= state.loopB) {
      seekTo(state.loopA);
      return;
    }

    // Handle end of song
    if (nowSong >= state.song.duration) {
      pausePlayback();
      state.curTime = 0;
      renderFrame();
      return;
    }

    // If Wait-for-Me mode is active with mic, check if we hit an unmatched note
    if (state.micActive && state.waitMode) {
      const idx = findActiveNoteIndex(state.writtenNotes, nowSong);
      if (idx >= 0 && idx !== state.waitingForNoteIdx) {
        const target = state.writtenNotes[idx];
        const nearStart = (nowSong - target.t) >= 0 && (nowSong - target.t) < 0.14;
        const alreadyMatched = state.lastHeardWrittenMidi === target.writtenMidi;
        if (nearStart && !alreadyMatched) {
          // Hold at note onset until player blows the right note!
          state.waitingForNoteIdx = idx;
          pausePlayback();
          state.curTime = target.t + 0.02;
          renderFrame();
          return;
        }
      }
    }

    const lookAheadSong = 0.18 * spd;
    const horizon = nowSong + lookAheadSong;

    // Schedule real sampled sax notes when needed:
    // - For demos & MIDI: play sax in 'full' and 'sax' modes
    // - For audio files: play sampled sax ONLY in 'sax' mode
    const playSampledSax =
      (state.song.source !== 'audio' && state.listenMode !== 'backing') ||
      (state.song.source === 'audio' && saxPlaysSong());

    if (playSampledSax) {
      const notes = state.writtenNotes;
      while (state.schedNextNoteIdx < notes.length && notes[state.schedNextNoteIdx].t <= horizon) {
        const n = notes[state.schedNextNoteIdx++];
        if (n.t < nowSong - 0.05) continue;
        const whenCtx = state.playStartCtxTime + (n.t - state.playStartSongTime) / spd;
        const durCtx = Math.max(0.09, n.playDur / spd);
        const vol = state.listenMode === 'sax' ? 0.30 : (state.listenMode === 'band' ? 0.23 : 0.27);
        // A slowed recording also sounds lower; next to it the sax has to follow
        const tune = state.song.source === 'audio' && state.listenMode === 'band' ? spd : 1;
        window.SAX_AUDIO.playSaxNote(n.soundMidi, whenCtx, durCtx, vol, state.saxType, Object.assign({ tune }, n));
      }
    }

    // Schedule real Steinway B piano backing chords for built-in demos in 'full' and 'backing' modes
    if (state.song.chords && state.listenMode !== 'sax') {
      const chords = state.song.chords;
      while (state.schedNextChordIdx < chords.length && chords[state.schedNextChordIdx].t <= horizon) {
        const ch = chords[state.schedNextChordIdx++];
        if (ch.t < nowSong - 0.05) continue;
        const whenCtx = state.playStartCtxTime + (ch.t - state.playStartSongTime) / spd;
        const durCtx = Math.max(0.15, ch.dur / spd);
        window.SAX_AUDIO.playBackingChord(ch.midis, whenCtx, durCtx, 0.14);
      }
    }
  }

  function loopAnim() {
    if (!state.playing) return;
    renderFrame();
    state.rafId = requestAnimationFrame(loopAnim);
  }

  function findActiveNoteIndex(notes, t) {
    if (!notes || !notes.length) return -1;
    // Binary search last note with n.t <= t
    let lo = 0, hi = notes.length - 1, ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (notes[mid].t <= t) { ans = mid; lo = mid + 1; }
      else hi = mid - 1;
    }
    if (ans >= 0 && t <= notes[ans].t + notes[ans].dur) return ans;
    return -1;
  }

  function findNextNoteIndex(notes, t, activeIdx) {
    if (!notes || !notes.length) return -1;
    if (activeIdx >= 0) return activeIdx + 1 < notes.length ? activeIdx + 1 : -1;
    const idx = findFirstIndexAfter(notes, t);
    return idx < notes.length ? idx : -1;
  }

  function getDisplayedWrittenMidi() {
    if (state.previewWrittenMidi != null) return state.previewWrittenMidi;
    if (!state.writtenNotes.length) return null;
    const visTime = Math.max(0, getPlayheadSongTime() - state.syncMs / 1000);
    const activeIdx = findActiveNoteIndex(state.writtenNotes, visTime);
    if (activeIdx >= 0) return state.writtenNotes[activeIdx].writtenMidi;
    if (!state.playing && state.curTime === 0) return state.writtenNotes[0].writtenMidi;
    return null;
  }

  // === Main Visual Render Frame (60fps) ===
  function renderFrame() {
    const lang = window.I18N.getLang();
    const t = window.I18N.t;
    const songT = getPlayheadSongTime();
    const visTime = Math.max(0, songT - state.syncMs / 1000);

    // Update scrubber & timestamps
    if (state.song) {
      const pct = Math.min(100, Math.max(0, (songT / Math.max(0.1, state.song.duration)) * 100));
      const seek = $('seekRange');
      seek.value = String(songT);
      seek.style.setProperty('--p', pct.toFixed(2) + '%');
      $('timeCur').textContent = fmtTime(songT);
    }

    // Draw scrolling staff
    notationView.draw(visTime, state.writtenNotes, lang, state.showStaff);

    // Determine active & upcoming note
    let activeWritten = null;
    let activeConcert = null;
    let nextWritten = null;

    if (state.previewWrittenMidi != null) {
      activeWritten = state.previewWrittenMidi;
      activeConcert = window.SAX.writtenToConcert(activeWritten, state.saxType, 0);
    } else if (state.writtenNotes.length) {
      let activeIdx = findActiveNoteIndex(state.writtenNotes, visTime);
      // When paused at 0:00 before pressing play, show first note so stage is immediately educational
      if (activeIdx < 0 && !state.playing && state.curTime === 0) {
        activeIdx = 0;
      }
      if (activeIdx >= 0) {
        activeWritten = state.writtenNotes[activeIdx].writtenMidi;
        activeConcert = state.writtenNotes[activeIdx].soundMidi;
      }
      const nextIdx = findNextNoteIndex(state.writtenNotes, visTime, activeIdx);
      if (nextIdx >= 0) {
        nextWritten = state.writtenNotes[nextIdx].writtenMidi;
      }
    }

    // Update SVG & Note Info Card
    if (activeWritten != null) {
      const pc = ((activeWritten % 12) + 12) % 12;
      const pref = state.altPrefs[pc];
      const fing = window.SAX.getFingering(activeWritten, pref);
      const nextFing = nextWritten != null
        ? window.SAX.getFingering(nextWritten, state.altPrefs[((nextWritten % 12) + 12) % 12])
        : null;

      saxDiagram.setState(fing.keys, nextFing ? nextFing.keys : [], fing.isOpen);
      highlightStripNote(fing.writtenMidi);

      const wInfo = window.SAX.midiToName(fing.writtenMidi, lang);
      const cInfo = activeConcert != null ? window.SAX.midiToName(activeConcert, lang) : null;

      const noteBig = $('noteBig');
      noteBig.classList.remove('is-rest');
      noteBig.textContent = wInfo.display;

      const regTag = $('regTag');
      regTag.hidden = false;
      regTag.textContent = fing.register === 'palm' ? t('regPalm')
        : (fing.register === 'high' ? t('regHigh') : t('regLow'));

      $('noteConcert').innerHTML = cInfo
        ? (t('concert') + ': <b>' + cInfo.en + '</b>')
        : '';

      const desc = window.SAX.describeKeys(fing.keys, lang);
      $('keysLeft').textContent = desc.left || '—';
      $('keysRight').textContent = desc.right || '—';

      // Alternate fingering button (e.g. Side Bb / Bis Bb / 1+1 Bb)
      const altBtn = $('altBtn');
      if (fing.variants.length > 1) {
        const curVar = fing.variants[fing.variantIndex];
        altBtn.hidden = false;
        $('altLabel').textContent = t('altBtn');
        $('altCurrent').textContent = curVar.labelKey ? t(curVar.labelKey) : curVar.id;
        altBtn.dataset.pc = String(pc);
        altBtn.dataset.nextIdx = String((fing.variantIndex + 1) % fing.variants.length);
        altBtn.dataset.midi = String(fing.writtenMidi);
      } else {
        altBtn.hidden = true;
      }
    } else {
      // Rest / Silence between notes: preview upcoming note keys cleanly!
      const nextFing = nextWritten != null
        ? window.SAX.getFingering(nextWritten, state.altPrefs[((nextWritten % 12) + 12) % 12])
        : null;
      saxDiagram.setState([], nextFing ? nextFing.keys : [], false);
      highlightStripNote(null);

      const noteBig = $('noteBig');
      noteBig.classList.add('is-rest');
      noteBig.textContent = t('rest');
      $('regTag').hidden = true;
      $('noteConcert').textContent = '';
      $('keysLeft').textContent = '—';
      $('keysRight').textContent = '—';
      $('altBtn').hidden = true;
    }

    // Next note card
    if (nextWritten != null) {
      const nInfo = window.SAX.midiToName(nextWritten, lang);
      $('nextNoteVal').textContent = nInfo.display;
    } else {
      $('nextNoteVal').textContent = '—';
    }
  }

  function updatePlayIcon() {
    $('playIcon').innerHTML = state.playing
      ? '<path d="M6 5h4v14H6zm8 0h4v14h-4z"/>'
      : '<path d="M8 5.14v14l11-7-11-7z"/>';
  }

  // === File Upload (Audio, Video, or MIDI) ===
  async function handleFile(file) {
    if (!file) return;
    pausePlayback();
    const name = file.name.replace(/\.[^.]+$/, '') || 'Song';
    const isMidiExt = /\.midi?$/i.test(file.name);

    try {
      const buf = await file.arrayBuffer();
      // Check MIDI header magic bytes ('MThd')
      const head = new Uint8Array(buf, 0, Math.min(4, buf.byteLength));
      const isMidiMagic = head.length === 4 &&
        head[0] === 0x4d && head[1] === 0x54 && head[2] === 0x68 && head[3] === 0x64;

      if (isMidiExt || isMidiMagic) {
        const parsed = window.SAX_MIDI.parseMidi(buf);
        if (!parsed.tracks.length) {
          showToast(window.I18N.t('errNoNotes'));
          return;
        }
        const songObj = {
          id: 'midi-' + Date.now(),
          title: name,
          source: 'midi',
          bpm: parsed.bpm,
          duration: parsed.duration,
          midiTracks: parsed.tracks,
          activeTrack: parsed.bestTrackIndex,
          concertNotes: parsed.tracks[parsed.bestTrackIndex].notes,
          savedAt: Date.now()
        };
        await dbPut(songObj);
        await refreshMySongs();
        loadSong(songObj, true);
        return;
      }

      // Otherwise treat as audio/video file
      await processAudioBlob(file, name);
    } catch (err) {
      hideProcOverlay();
      showToast(window.I18N.t('errAudio'));
    }
  }

  async function processAudioBlob(blob, title, songId) {
    pausePlayback();
    // Analysing the open song again keeps the listener's place in it
    const resumeAt = songId && state.song && state.song.id === songId ? state.curTime : 0;
    state.cancelAnalysis = false;
    showProcOverlay(window.I18N.t('decoding'), 5);

    let audioBuffer;
    try {
      const arr = await blob.arrayBuffer();
      const ctx = window.SAX_AUDIO.getCtx();
      audioBuffer = await ctx.decodeAudioData(arr.slice(0));
    } catch (err) {
      hideProcOverlay();
      showToast(window.I18N.t('errAudio'));
      return;
    }

    if (state.cancelAnalysis) { hideProcOverlay(); return; }

    // Trim to 10 minutes max like StikkoDrum to protect iPhone RAM
    const maxSamples = Math.min(audioBuffer.length, Math.floor(audioBuffer.sampleRate * 600));
    const left = audioBuffer.getChannelData(0).slice(0, maxSamples);
    const right = audioBuffer.numberOfChannels > 1
      ? audioBuffer.getChannelData(1).slice(0, maxSamples)
      : null;

    showProcOverlay(window.I18N.t('analyzing'), 10);

    let result;
    try {
      result = await runMelodyExtraction(left, right, audioBuffer.sampleRate, state.extractMode);
    } catch (err) {
      hideProcOverlay();
      if (!state.cancelAnalysis) showToast(window.I18N.t('errAudio'));
      return;
    }

    hideProcOverlay();
    if (state.cancelAnalysis) return;

    if (!result || !result.notes || !result.notes.length) {
      showToast(window.I18N.t('errNoNotes'));
    }

    const songObj = {
      id: songId || 'audio-' + Date.now(),
      title: title,
      source: 'audio',
      bpm: result.bpm,
      duration: Math.min(audioBuffer.duration, 600),
      concertNotes: result.notes || [],
      extractMode: state.extractMode,
      // The classic engine is only a stopgap, so its songs get another chance later
      melodyVersion: /^net/.test(result.engine || '') ? MELODY_VERSION : 0,
      audioBlob: blob,
      voiceBlob: result.voice ? new Blob([result.voice.buffer]) : null,
      voiceRate: audioBuffer.sampleRate,
      savedAt: Date.now()
    };

    // Save in IndexedDB (without non-cloneable AudioBuffer)
    await dbPut(songObj);
    await refreshMySongs();

    // Attach decoded AudioBuffer in memory for instant playback
    loadSong(await attachVoice(Object.assign({}, songObj, { audioBuffer })), false);
    seekTo(resumeAt);
    startPlayback();
  }

  function runMelodyExtraction(left, right, sampleRate, mode) {
    return new Promise((resolve, reject) => {
      // Try Web Worker first when served over http(s); fallback cleanly to inline engine on file:// or single-file preview
      let usedWorker = false;
      if (window.Worker && location.protocol !== 'file:' && !window.__STIKKOSAX_INLINE__) {
        try {
          const w = new Worker('melody-worker.js');
          state.worker = w;
          usedWorker = true;
          w.onmessage = (e) => {
            const msg = e.data;
            if (msg.type === 'progress') {
              $('procBar').style.width = msg.pct + '%';
            } else if (msg.type === 'done') {
              w.terminate();
              state.worker = null;
              resolve(msg.result);
            } else if (msg.type === 'error') {
              w.terminate();
              state.worker = null;
              reject(new Error(msg.message));
            }
          };
          w.onerror = () => {
            w.terminate();
            state.worker = null;
            // Fallback inline
            runInline();
          };
          const transfers = [left.buffer];
          if (right) transfers.push(right.buffer);
          w.postMessage({ cmd: 'extract', left, right, sampleRate, mode }, transfers);
        } catch (_) {
          usedWorker = false;
        }
      }

      function runInline() {
        setTimeout(() => {
          try {
            const res = window.MELODY_ENGINE.extractMelody(left, right, sampleRate, mode, (pct) => {
              $('procBar').style.width = pct + '%';
            });
            resolve(res);
          } catch (err) {
            reject(err);
          }
        }, 30);
      }

      if (!usedWorker) runInline();
    });
  }

  function showProcOverlay(text, pct) {
    $('procText').textContent = text;
    $('procBar').style.width = (pct || 0) + '%';
    $('procOverlay').hidden = false;
  }
  function hideProcOverlay() {
    $('procOverlay').hidden = true;
  }

  // === Microphone Song Recording (Record -> Analyze, like StikkoDrum) ===
  async function startMicRecording() {
    pausePlayback();
    stopLiveMic();
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      state.recStream = stream;
      state.recChunks = [];
      const mr = new MediaRecorder(stream);
      state.recRecorder = mr;
      mr.ondataavailable = (e) => { if (e.data && e.data.size > 0) state.recChunks.push(e.data); };
      mr.onstop = async () => {
        const blob = new Blob(state.recChunks, { type: mr.mimeType || 'audio/webm' });
        cleanupRecording();
        const stamp = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        await processAudioBlob(blob, (window.I18N.getLang() === 'he' ? 'הקלטה ' : 'Recording ') + stamp);
      };
      mr.start();

      // Live volume meter
      const ctx = window.SAX_AUDIO.getCtx();
      const src = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      src.connect(analyser);
      state.recAnalyser = analyser;
      const meterBuf = new Uint8Array(analyser.frequencyBinCount);

      state.recStartMs = Date.now();
      $('recTime').textContent = '0:00';
      $('recOverlay').hidden = false;
      state.recTimer = setInterval(() => {
        $('recTime').textContent = fmtTime((Date.now() - state.recStartMs) / 1000);
      }, 250);

      function drawMeter() {
        if (!state.recAnalyser) return;
        state.recAnalyser.getByteTimeDomainData(meterBuf);
        let maxDev = 0;
        for (let i = 0; i < meterBuf.length; i++) {
          const d = Math.abs(meterBuf[i] - 128);
          if (d > maxDev) maxDev = d;
        }
        $('recMeterBar').style.width = Math.min(100, Math.round((maxDev / 64) * 100)) + '%';
        state.recMeterRaf = requestAnimationFrame(drawMeter);
      }
      drawMeter();
    } catch (_) {
      showToast(window.I18N.t('errMic'));
    }
  }

  function stopMicRecording() {
    if (state.recRecorder && state.recRecorder.state !== 'inactive') {
      state.recRecorder.stop();
    } else {
      cleanupRecording();
    }
  }

  function cleanupRecording() {
    $('recOverlay').hidden = true;
    clearInterval(state.recTimer);
    cancelAnimationFrame(state.recMeterRaf);
    state.recAnalyser = null;
    if (state.recStream) {
      state.recStream.getTracks().forEach(t => t.stop());
      state.recStream = null;
    }
    state.recRecorder = null;
  }

  // === Live Microphone Pitch Feedback & Wait-for-Me ===
  async function toggleLiveMic() {
    if (state.micActive) {
      stopLiveMic();
      return;
    }
    try {
      if (!state.micDetector) {
        state.micDetector = window.SAX_AUDIO.createLivePitchDetector(onLivePitch);
      }
      await state.micDetector.start();
      state.micActive = true;
      $('micBar').hidden = false;
      $('micMatchBtn').setAttribute('aria-pressed', 'true');
      $('micMatchLabel').textContent = window.I18N.t('micMatchOn');
    } catch (_) {
      showToast(window.I18N.t('errMic'));
    }
  }

  function stopLiveMic() {
    if (state.micDetector) state.micDetector.stop();
    state.micActive = false;
    state.lastHeardWrittenMidi = null;
    state.waitingForNoteIdx = -1;
    $('micBar').hidden = true;
    $('micMatchBtn').setAttribute('aria-pressed', 'false');
    $('micMatchLabel').textContent = window.I18N.t('micMatch');
  }

  function onLivePitch(res) {
    const lang = window.I18N.getLang();
    const noteEl = $('micNoteVal');
    const centsEl = $('micCents');
    if (!res) {
      state.lastHeardWrittenMidi = null;
      noteEl.textContent = window.I18N.t('micSilent');
      noteEl.classList.remove('matched');
      centsEl.textContent = '';
      return;
    }

    const heardWritten = window.SAX.foldToRange(
      window.SAX.concertToWritten(res.midi, state.saxType, 0)
    ).writtenMidi;
    state.lastHeardWrittenMidi = heardWritten;

    const info = window.SAX.midiToName(heardWritten, lang);
    const targetWritten = getDisplayedWrittenMidi();
    const isMatch = targetWritten != null && (heardWritten === targetWritten || (heardWritten % 12) === (targetWritten % 12));

    noteEl.textContent = info.display + (isMatch ? (' ✓') : '');
    noteEl.classList.toggle('matched', isMatch);
    centsEl.textContent = (res.cents >= 0 ? '+' : '') + res.cents + 'c';

    // If we paused in Wait-for-Me mode and player hit the right note, resume smoothly!
    if (state.waitMode && state.waitingForNoteIdx >= 0 && !state.playing && isMatch) {
      const target = state.writtenNotes[state.waitingForNoteIdx];
      if (target) {
        state.curTime = target.t + Math.min(0.15, target.dur * 0.4);
        startPlayback();
      }
    }
  }

  // === Render Demo & My Songs Strips ===
  function renderDemosList() {
    const list = $('demoList');
    const lang = window.I18N.getLang();
    list.innerHTML = '';
    for (const d of window.SAX_AUDIO.DEMOS) {
      const pill = document.createElement('div');
      pill.className = 'song-pill' + (state.song && state.song.id === d.id ? ' cur' : '');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'open';
      const title = lang === 'he' ? d.titleHe : d.titleEn;
      btn.innerHTML = '<span class="nm">' + title + '</span><span class="mt">' + d.bpm + ' BPM · ' + d.notes.length + ' ' + window.I18N.t('notesCount') + '</span>';
      btn.addEventListener('click', () => {
        loadSong({
          id: d.id,
          title: title,
          titleHe: d.titleHe,
          titleEn: d.titleEn,
          source: 'demo',
          bpm: d.bpm,
          duration: d.duration,
          concertNotes: d.notes,
          chords: d.chords
        }, true);
      });
      pill.appendChild(btn);
      list.appendChild(pill);
    }
  }

  async function refreshMySongs() {
    state.savedSongs = await dbGetAll();
    renderMySongsList();
  }

  function renderMySongsList() {
    const sec = $('mySongsSec');
    const list = $('mySongsList');
    if (!state.savedSongs.length) {
      sec.hidden = true;
      return;
    }
    sec.hidden = false;
    list.innerHTML = '';
    for (const s of state.savedSongs) {
      const pill = document.createElement('div');
      pill.className = 'song-pill' + (state.song && state.song.id === s.id ? ' cur' : '');
      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'open';
      openBtn.innerHTML = '<span class="nm">' + escapeHtml(s.title) + '</span><span class="mt">' +
        (s.source === 'midi' ? 'MIDI' : 'Audio') + ' · ' + s.concertNotes.length + ' ' + window.I18N.t('notesCount') + '</span>';
      openBtn.addEventListener('click', async () => {
        if (s.source === 'audio' && s.audioBlob && (s.melodyVersion || 0) < MELODY_VERSION && navigator.onLine !== false) {
          pausePlayback();
          state.extractMode = s.extractMode || 'vocal';
          $('extractModeBtn').textContent = window.I18N.t(state.extractMode === 'vocal' ? 'modeVocal' : 'modeSolo');
          await processAudioBlob(s.audioBlob, s.title, s.id);
        } else if (s.source === 'audio' && s.audioBlob) {
          showProcOverlay(window.I18N.t('decoding'), 45);
          try {
            const arr = await s.audioBlob.arrayBuffer();
            const audioBuffer = await window.SAX_AUDIO.getCtx().decodeAudioData(arr.slice(0));
            const ready = await attachVoice(Object.assign({}, s, { audioBuffer }));
            hideProcOverlay();
            loadSong(ready, true);
          } catch (_) {
            hideProcOverlay();
            loadSong(s, true);
          }
        } else {
          loadSong(s, true);
        }
      });

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'del';
      delBtn.textContent = '×';
      delBtn.addEventListener('click', async () => {
        await dbDelete(s.id);
        await refreshMySongs();
      });

      pill.appendChild(openBtn);
      pill.appendChild(delBtn);
      list.appendChild(pill);
    }
  }

  function escapeHtml(str) {
    return String(str).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  // === A-B Loop UI ===
  function updateLoopUI() {
    const t = window.I18N.t;
    const btn = $('loopBtn');
    const lbl = $('loopLabel');
    const band = $('loopBand');
    if (state.loopA != null && state.loopB != null && state.song) {
      btn.setAttribute('aria-pressed', 'true');
      lbl.textContent = t('loopOn');
      const dur = Math.max(0.1, state.song.duration);
      band.style.left = (state.loopA / dur * 100) + '%';
      band.style.width = Math.max(1, ((state.loopB - state.loopA) / dur * 100)) + '%';
      band.hidden = false;
    } else if (state.loopA != null) {
      btn.setAttribute('aria-pressed', 'true');
      lbl.textContent = t('loopSetEnd');
      band.hidden = true;
    } else {
      btn.setAttribute('aria-pressed', 'false');
      lbl.textContent = t('loop');
      band.hidden = true;
    }
  }

  // === Apply i18n across all UI labels ===
  function applyI18n() {
    const t = window.I18N.t;
    const lang = window.I18N.getLang();
    document.documentElement.lang = lang;
    document.documentElement.dir = t('dir');

    $('appTitle').textContent = t('appName');
    $('appTagline').textContent = t('tagline');
    $('saxAltoBtn').textContent = t('alto');
    $('saxTenorBtn').textContent = t('tenor');
    $('saxSopranoBtn').textContent = t('soprano');
    $('saxBariBtn').textContent = t('baritone');
    $('staffToggleBtn').textContent = t('staffToggle');
    $('explorerToggleBtn').textContent = t('explorerToggle');
    $('lblNowPlaying').textContent = t('nowPlaying');
    $('lblNextNote').textContent = t('nextNote');
    $('lblHandL').textContent = t('lh');
    $('lblHandR').textContent = t('rh');
    $('lblMicHearing').textContent = t('micHearing');
    $('lblWaitMode').textContent = t('waitMode');
    $('lblRecTitle').textContent = t('recTitle');
    $('lblRecHint').textContent = t('recHint');
    $('recStopBtn').textContent = t('recStop');
    $('procCancelBtn').textContent = t('cancel');
    $('lblSpeed').textContent = t('speed');
    $('micMatchLabel').textContent = state.micActive ? t('micMatchOn') : t('micMatch');
    $('listenFullBtn').textContent = t('listenFull');
    $('listenBandBtn').textContent = t('listenBand');
    $('listenSaxBtn').textContent = t('listenSax');
    $('listenBackBtn').textContent = t('listenBacking');
    $('lblChooseFile').textContent = t('chooseFile');
    $('lblRecordMic').textContent = t('recordMic');
    $('lblDemosTitle').textContent = t('demosTitle');
    $('lblMySongs').textContent = t('mySongs');
    $('lblMySongsNote').textContent = t('mySongsNote');
    $('lblSync').textContent = t('sync');
    $('syncResetBtn').textContent = t('syncReset');
    $('lblSyncHint').textContent = t('syncHint');
    $('extractModeBtn').textContent = state.extractMode === 'vocal' ? t('modeVocal') : t('modeSolo');

    $('helpTitle').textContent = t('helpTitle');
    $('help1').innerHTML = t('help1');
    $('help2').innerHTML = t('help2');
    $('help3').innerHTML = t('help3');
    $('help4').innerHTML = t('help4');
    $('helpOkBtn').textContent = t('helpOk');

    saxDiagram.setLabels(t('lh'), t('rh'), t('octKey'), t('openNote'));
    updateOctaveChipText();
    updateLoopUI();
    buildNoteStrip();
    renderDemosList();
    renderMySongsList();
    if (state.song && state.song.source === 'demo') {
      $('songTitle').textContent = lang === 'he' ? state.song.titleHe : state.song.titleEn;
    }
    renderFrame();
  }

  // === Bind Events ===
  function bindEvents() {
    // Language switcher
    const langSel = $('langSel');
    langSel.value = window.I18N.getLang();
    langSel.addEventListener('change', () => {
      window.I18N.setLang(langSel.value);
      applyI18n();
    });

    // Sax type buttons
    document.querySelectorAll('.sax-bar button').forEach((btn) => {
      const id = btn.dataset.sax;
      btn.setAttribute('aria-pressed', String(id === state.saxType));
      btn.addEventListener('click', () => {
        state.saxType = id;
        saveLS('saxType', id);
        document.querySelectorAll('.sax-bar button').forEach((b) =>
          b.setAttribute('aria-pressed', String(b.dataset.sax === id))
        );
        window.SAX_AUDIO.preloadBank(id);
        recomputeWrittenNotes();
      });
    });

    // Staff & Explorer toggles
    $('staffToggleBtn').addEventListener('click', () => {
      state.showStaff = !state.showStaff;
      $('staffToggleBtn').setAttribute('aria-pressed', String(state.showStaff));
      renderFrame();
    });
    $('explorerToggleBtn').addEventListener('click', () => {
      state.showExplorer = !state.showExplorer;
      $('explorerToggleBtn').setAttribute('aria-pressed', String(state.showExplorer));
      $('explorerWrap').hidden = !state.showExplorer;
    });

    // Alternate fingering cycle button
    $('altBtn').addEventListener('click', () => {
      const btn = $('altBtn');
      const pc = Number(btn.dataset.pc);
      const midi = Number(btn.dataset.midi);
      const nextIdx = Number(btn.dataset.nextIdx);
      const variants = window.SAX.FINGERINGS[midi];
      if (!variants || !variants[nextIdx]) return;
      state.altPrefs[pc] = variants[nextIdx].id;
      saveLS('saxAltPrefs', JSON.stringify(state.altPrefs));
      renderFrame();
    });

    // Octave mode cycle
    $('octaveBtn').addEventListener('click', () => {
      state.octaveModeIdx = (state.octaveModeIdx + 1) % OCTAVE_MODES.length;
      recomputeWrittenNotes();
    });

    // Audio extraction mode switch (Vocal vs Solo) — re-analyzes loaded audio cleanly
    $('extractModeBtn').addEventListener('click', async () => {
      state.extractMode = state.extractMode === 'vocal' ? 'solo' : 'vocal';
      $('extractModeBtn').textContent = window.I18N.t(state.extractMode === 'vocal' ? 'modeVocal' : 'modeSolo');
      if (state.song && state.song.source === 'audio' && state.song.audioBlob) {
        await processAudioBlob(state.song.audioBlob, state.song.title, state.song.id);
      }
    });

    // MIDI track switcher
    $('midiTrackSel').addEventListener('change', () => {
      if (!state.song || state.song.source !== 'midi') return;
      const idx = Number($('midiTrackSel').value);
      const tr = state.song.midiTracks[idx];
      if (!tr) return;
      state.song.activeTrack = idx;
      state.song.concertNotes = tr.notes;
      $('songStats').textContent =
        (state.song.bpm ? (state.song.bpm + ' ' + window.I18N.t('bpm') + ' · ') : '') +
        tr.notes.length + ' ' + window.I18N.t('notesCount');
      recomputeWrittenNotes();
    });

    // Timeline seek
    $('seekRange').addEventListener('input', (e) => {
      seekTo(Number(e.target.value));
    });

    // Transport buttons
    $('playBtn').addEventListener('click', () => {
      if (state.playing) pausePlayback();
      else startPlayback();
    });
    $('backBtn').addEventListener('click', () => seekTo(getPlayheadSongTime() - 5));
    $('restartBtn').addEventListener('click', () => seekTo(0));

    // Speed cycle
    $('speedBtn').addEventListener('click', () => {
      const wasPlaying = state.playing;
      const pos = getPlayheadSongTime();
      if (wasPlaying) pausePlayback();
      state.speedIdx = (state.speedIdx + 1) % SPEEDS.length;
      const sp = currentSpeed();
      $('speedVal').textContent = sp + '×';
      $('speedBtn').classList.toggle('on', sp !== 1);
      state.curTime = pos;
      if (wasPlaying) startPlayback();
    });

    // A-B Loop
    $('loopBtn').addEventListener('click', () => {
      if (!state.song) return;
      const now = getPlayheadSongTime();
      if (state.loopA == null) {
        state.loopA = now;
      } else if (state.loopB == null) {
        if (now > state.loopA + 0.5) {
          state.loopB = now;
        } else {
          state.loopB = Math.min(state.song.duration, state.loopA + 4);
        }
      } else {
        state.loopA = null;
        state.loopB = null;
      }
      updateLoopUI();
    });

    // Live Mic Listen & Wait mode
    $('micMatchBtn').addEventListener('click', toggleLiveMic);
    $('waitModeChk').addEventListener('change', (e) => {
      state.waitMode = e.target.checked;
      state.waitingForNoteIdx = -1;
    });

    // Listening mode buttons
    document.querySelectorAll('.listen-bar button').forEach((btn) => {
      btn.addEventListener('click', () => {
        setListenMode(btn.dataset.listen);
        if (state.playing && state.song && state.song.source === 'audio') {
          const pos = getPlayheadSongTime();
          pausePlayback();
          state.curTime = pos;
          startPlayback();
        }
      });
    });

    // File input & mic recording
    $('fileInput').addEventListener('change', (e) => {
      const file = e.target.files && e.target.files[0];
      e.target.value = '';
      if (file) handleFile(file);
    });
    $('recordBtn').addEventListener('click', startMicRecording);
    $('recStopBtn').addEventListener('click', stopMicRecording);
    $('procCancelBtn').addEventListener('click', () => {
      state.cancelAnalysis = true;
      if (state.worker) {
        state.worker.terminate();
        state.worker = null;
      }
      hideProcOverlay();
      if (state.song && state.song.source === 'audio') { // the open song keeps the notes it had
        state.extractMode = state.song.extractMode || 'vocal';
        $('extractModeBtn').textContent = window.I18N.t(state.extractMode === 'vocal' ? 'modeVocal' : 'modeSolo');
      }
    });

    // Bluetooth sync slider
    const syncRange = $('syncRange');
    syncRange.value = String(state.syncMs);
    $('syncVal').textContent = (state.syncMs > 0 ? '+' : '') + state.syncMs + ' ms';
    syncRange.addEventListener('input', () => {
      state.syncMs = Number(syncRange.value);
      saveLS('saxSync', state.syncMs);
      $('syncVal').textContent = (state.syncMs > 0 ? '+' : '') + state.syncMs + ' ms';
      renderFrame();
    });
    $('syncResetBtn').addEventListener('click', () => {
      state.syncMs = 0;
      syncRange.value = '0';
      saveLS('saxSync', 0);
      $('syncVal').textContent = '0 ms';
      renderFrame();
    });

    // Help modal
    $('helpBtn').addEventListener('click', () => { $('helpModal').hidden = false; });
    $('helpOkBtn').addEventListener('click', () => { $('helpModal').hidden = true; });
    $('helpModal').addEventListener('click', (e) => {
      if (e.target === $('helpModal')) $('helpModal').hidden = true;
    });

    // Keyboard shortcuts (Space = Play/Pause, Left/Right = Seek)
    window.addEventListener('keydown', (e) => {
      if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT')) return;
      if (e.code === 'Space') {
        e.preventDefault();
        if (state.playing) pausePlayback(); else startPlayback();
      } else if (e.code === 'ArrowLeft') {
        seekTo(getPlayheadSongTime() - 3);
      } else if (e.code === 'ArrowRight') {
        seekTo(getPlayheadSongTime() + 3);
      }
    });
  }

  // === Initialize ===
  async function init() {
    bindEvents();
    applyI18n();
    await refreshMySongs();

    // Load first demo song right away so user sees an alive, playable sax immediately
    const first = window.SAX_AUDIO.DEMOS[0];
    const lang = window.I18N.getLang();
    loadSong({
      id: first.id,
      title: lang === 'he' ? first.titleHe : first.titleEn,
      titleHe: first.titleHe,
      titleEn: first.titleEn,
      source: 'demo',
      bpm: first.bpm,
      duration: first.duration,
      concertNotes: first.notes,
      chords: first.chords
    }, false);

    // Preload real saxophone & piano samples in background for instant acoustic playback
    window.SAX_AUDIO.preloadBank(state.saxType);
    window.SAX_AUDIO.preloadBank('piano');

    // Register Service Worker when served over http(s)
    if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
      navigator.serviceWorker.register('sw.js').catch(() => {});
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  window.STIKKOSAX = { version: APP_VERSION, state };
})();
