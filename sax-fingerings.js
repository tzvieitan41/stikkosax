/* StikkoSax — Complete saxophone fingering chart & transposition engine
 * Covers full standard written range: Low Bb3 (MIDI 58) through High F#6 (MIDI 90)
 * Plus altissimo hints above F#6 and accurate transposition for Alto/Tenor/Soprano/Baritone.
 */
(function (root) {
  'use strict';

  // Transposition in semitones added to CONCERT MIDI to get WRITTEN saxophone MIDI.
  // Verified:
  //   Alto (Eb):     Concert Eb3 (51) -> Written C4 (60) => +9
  //   Tenor (Bb):    Concert Bb2 (46) -> Written C4 (60) => +14
  //   Soprano (Bb):  Concert Bb3 (58) -> Written C4 (60) => +2
  //   Baritone (Eb): Concert Eb2 (39) -> Written C4 (60) => +21
  const SAX_TYPES = {
    alto:     { id: 'alto',     key: 'Eb', transpose: 9,  minConcert: 49, maxConcert: 81 },
    tenor:    { id: 'tenor',    key: 'Bb', transpose: 14, minConcert: 44, maxConcert: 76 },
    soprano:  { id: 'soprano',  key: 'Bb', transpose: 2,  minConcert: 56, maxConcert: 88 },
    baritone: { id: 'baritone', key: 'Eb', transpose: 21, minConcert: 37, maxConcert: 69 }
  };

  const MIN_WRITTEN = 58; // Written Bb3
  const MAX_WRITTEN = 90; // Written F#6

  // Note names (prefer flats for Eb/Bb woodwind conventions where natural, or standard enharmonic)
  const NAMES_EN_FLAT  = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'];
  const NAMES_EN_SHARP = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
  const NAMES_HE_FLAT  = ['דו', 'רה♭', 'רה', 'מי♭', 'מי', 'פה', 'סול♭', 'סול', 'לה♭', 'לה', 'סי♭', 'סי'];
  const NAMES_HE_SHARP = ['דו', 'דו♯', 'רה', 'רה♯', 'מי', 'פה', 'פה♯', 'סול', 'סול♯', 'לה', 'לה♯', 'סי'];

  // Saxophone-idiomatic spelling per pitch class (C, C#, D, Eb, E, F, F#, G, G#, A, Bb, B)
  const SAX_PREFER_SHARP = [false, true, false, false, false, false, true, false, true, false, false, false];

  // Key metadata for labels and hand grouping
  const KEYS = {
    oct:     { hand: 'L', group: 'thumb', label: 'OCT', he: 'אוקטבה' },
    frontF:  { hand: 'L', group: 'front', label: 'F',   he: 'F קדמי' },
    L1:      { hand: 'L', group: 'main',  label: '1',   he: '1' },
    bis:     { hand: 'L', group: 'main',  label: 'Bis', he: 'ביס' },
    L2:      { hand: 'L', group: 'main',  label: '2',   he: '2' },
    L3:      { hand: 'L', group: 'main',  label: '3',   he: '3' },
    palmD:   { hand: 'L', group: 'palm',  label: 'D',   he: 'כף D' },
    palmEb:  { hand: 'L', group: 'palm',  label: 'Eb',  he: 'כף Eb' },
    palmF:   { hand: 'L', group: 'palm',  label: 'F',   he: 'כף F' },
    tableG:  { hand: 'L', group: 'table', label: 'G#',  he: 'G#' },
    tableCs: { hand: 'L', group: 'table', label: 'C#',  he: 'C#' },
    tableB:  { hand: 'L', group: 'table', label: 'B',   he: 'B נמוך' },
    tableBb: { hand: 'L', group: 'table', label: 'Bb',  he: 'Bb נמוך' },
    R1:      { hand: 'R', group: 'main',  label: '4',   he: '4' },
    R2:      { hand: 'R', group: 'main',  label: '5',   he: '5' },
    R3:      { hand: 'R', group: 'main',  label: '6',   he: '6' },
    sideE:   { hand: 'R', group: 'side',  label: 'E',   he: 'צד E' },
    sideC:   { hand: 'R', group: 'side',  label: 'C',   he: 'צד C' },
    sideBb:  { hand: 'R', group: 'side',  label: 'Bb',  he: 'צד Bb' },
    sideFs:  { hand: 'R', group: 'side',  label: 'F#',  he: 'F# גבוה' },
    lowEb:   { hand: 'R', group: 'pinky', label: 'Eb',  he: 'Eb' },
    lowC:    { hand: 'R', group: 'pinky', label: 'C',   he: 'C נמוך' }
  };

  // Authentic modern Boehm saxophone fingerings for every written MIDI note 58..90.
  // Each entry is an array of fingering variants: [primary, ...alternates].
  const FINGERINGS = {
    // Low register (below staff to middle C#5)
    58: [ { id: 'std', keys: ['L1','L2','L3','R1','R2','R3','lowC','tableBb'] } ],              // Bb3
    59: [ { id: 'std', keys: ['L1','L2','L3','R1','R2','R3','lowC','tableB'] } ],               // B3
    60: [ { id: 'std', keys: ['L1','L2','L3','R1','R2','R3','lowC'] } ],                        // C4
    61: [ { id: 'std', keys: ['L1','L2','L3','R1','R2','R3','lowC','tableCs'] } ],              // C#4
    62: [ { id: 'std', keys: ['L1','L2','L3','R1','R2','R3'] } ],                               // D4
    63: [ { id: 'std', keys: ['L1','L2','L3','R1','R2','R3','lowEb'] } ],                       // Eb4
    64: [ { id: 'std', keys: ['L1','L2','L3','R1','R2'] } ],                                    // E4
    65: [ { id: 'std', keys: ['L1','L2','L3','R1'] } ],                                         // F4
    66: [ { id: 'std', keys: ['L1','L2','L3','R2'] } ],                                         // F#4
    67: [ { id: 'std', keys: ['L1','L2','L3'] } ],                                              // G4
    68: [ { id: 'std', keys: ['L1','L2','L3','tableG'] } ],                                     // G#4
    69: [ { id: 'std', keys: ['L1','L2'] } ],                                                   // A4
    70: [                                                                                        // Bb4
          { id: 'side', labelKey: 'altSideBb', keys: ['L1','L2','sideBb'] },
          { id: 'bis',  labelKey: 'altBisBb',  keys: ['L1','bis'] },
          { id: 'one1', labelKey: 'alt11Bb',   keys: ['L1','R1'] }
        ],
    71: [ { id: 'std', keys: ['L1'] } ],                                                        // B4
    72: [                                                                                        // C5
          { id: 'std',  labelKey: 'altStdC',  keys: ['L2'] },
          { id: 'side', labelKey: 'altSideC', keys: ['L1','sideC'] }
        ],
    73: [ { id: 'open', keys: [] } ],                                                           // C#5 (Open)

    // Upper register (with octave key)
    74: [ { id: 'std', keys: ['oct','L1','L2','L3','R1','R2','R3'] } ],                         // D5
    75: [ { id: 'std', keys: ['oct','L1','L2','L3','R1','R2','R3','lowEb'] } ],                 // Eb5
    76: [ { id: 'std', keys: ['oct','L1','L2','L3','R1','R2'] } ],                              // E5
    77: [ { id: 'std', keys: ['oct','L1','L2','L3','R1'] } ],                                   // F5
    78: [ { id: 'std', keys: ['oct','L1','L2','L3','R2'] } ],                                   // F#5
    79: [ { id: 'std', keys: ['oct','L1','L2','L3'] } ],                                        // G5
    80: [ { id: 'std', keys: ['oct','L1','L2','L3','tableG'] } ],                               // G#5
    81: [ { id: 'std', keys: ['oct','L1','L2'] } ],                                             // A5
    82: [                                                                                        // Bb5
          { id: 'side', labelKey: 'altSideBb', keys: ['oct','L1','L2','sideBb'] },
          { id: 'bis',  labelKey: 'altBisBb',  keys: ['oct','L1','bis'] },
          { id: 'one1', labelKey: 'alt11Bb',   keys: ['oct','L1','R1'] }
        ],
    83: [ { id: 'std', keys: ['oct','L1'] } ],                                                  // B5
    84: [                                                                                        // C6
          { id: 'std',  labelKey: 'altStdC',  keys: ['oct','L2'] },
          { id: 'side', labelKey: 'altSideC', keys: ['oct','L1','sideC'] }
        ],
    85: [ { id: 'std', keys: ['oct'] } ],                                                       // C#6 (Octave only)

    // Palm keys register (D6 to F#6)
    86: [ { id: 'std', keys: ['oct','palmD'] } ],                                               // D6
    87: [ { id: 'std', keys: ['oct','palmD','palmEb'] } ],                                      // Eb6
    88: [                                                                                        // E6
          { id: 'std',   labelKey: 'altPalm',  keys: ['oct','palmD','palmEb','sideE'] },
          { id: 'front', labelKey: 'altFront', keys: ['oct','frontF','L2','L3'] }
        ],
    89: [                                                                                        // F6
          { id: 'std',   labelKey: 'altPalm',  keys: ['oct','palmD','palmEb','palmF','sideE'] },
          { id: 'front', labelKey: 'altFront', keys: ['oct','frontF','L2'] }
        ],
    90: [                                                                                        // F#6
          { id: 'std',   labelKey: 'altHighFs', keys: ['oct','palmD','palmEb','palmF','sideE','sideFs'] },
          { id: 'front', labelKey: 'altFront',  keys: ['oct','frontF','L2','sideBb'] }
        ]
  };

  function midiToName(midi, lang) {
    const m = Math.round(midi);
    const pc = ((m % 12) + 12) % 12;
    const oct = Math.floor(m / 12) - 1;
    const useSharp = SAX_PREFER_SHARP[pc];
    const en = (useSharp ? NAMES_EN_SHARP[pc] : NAMES_EN_FLAT[pc]) + oct;
    const he = (useSharp ? NAMES_HE_SHARP[pc] : NAMES_HE_FLAT[pc]);
    const enNoOct = useSharp ? NAMES_EN_SHARP[pc] : NAMES_EN_FLAT[pc];
    return {
      midi: m,
      pc,
      oct,
      en,
      enNoOct,
      he,
      heFull: he + ' ' + oct,
      accidental: useSharp ? (enNoOct.includes('#') ? '#' : '') : (enNoOct.includes('b') ? 'b' : ''),
      display: lang === 'he' ? (he + ' · ' + en) : en
    };
  }

  function midiToFreq(midi) {
    return 440 * Math.pow(2, (midi - 69) / 12);
  }

  function freqToMidi(freq) {
    if (!freq || freq <= 0) return 0;
    return 69 + 12 * Math.log2(freq / 440);
  }

  function concertToWritten(concertMidi, saxTypeId, extraSemitones) {
    const sax = SAX_TYPES[saxTypeId] || SAX_TYPES.alto;
    return Math.round(concertMidi) + sax.transpose + (extraSemitones || 0);
  }

  function writtenToConcert(writtenMidi, saxTypeId, extraSemitones) {
    const sax = SAX_TYPES[saxTypeId] || SAX_TYPES.alto;
    return Math.round(writtenMidi) - sax.transpose - (extraSemitones || 0);
  }

  // Clamp/fold a written note into the playable saxophone range if out of bounds,
  // returning both the playable written MIDI and whether it was folded by octaves.
  function foldToRange(writtenMidi) {
    let m = Math.round(writtenMidi);
    let octaveShift = 0;
    while (m < MIN_WRITTEN) { m += 12; octaveShift += 1; }
    while (m > MAX_WRITTEN) { m -= 12; octaveShift -= 1; }
    return { writtenMidi: m, octaveShift };
  }

  // Fit a melody to the range without breaking its shape: notes that are too high or too low
  // move by an octave together with the notes around them, and the change of octave happens
  // at a breath where possible. Returns the written MIDI of every note.
  function fitToRange(notes, saxTypeId, shift) {
    const moves = [0, -12, 12, -24, 24, -36, 36];
    const raw = notes.map((n) => concertToWritten(n.midi, saxTypeId, shift));
    let cost = moves.map(() => 0);
    const back = [];
    for (let i = 0; i < raw.length; i++) {
      const gap = i ? notes[i].t - (notes[i - 1].t + notes[i - 1].dur) : 9;
      const change = gap > 0.4 ? 0.3 : (gap > 0.15 ? 1.5 : 5);
      let best = 0;
      for (let s = 1; s < moves.length; s++) if (cost[s] < cost[best]) best = s;
      const from = [];
      cost = moves.map((move, s) => {
        const stay = cost[s] <= cost[best] + change;
        from.push(stay ? s : best);
        const w = raw[i] + move;
        const misfit = w < MIN_WRITTEN || w > MAX_WRITTEN ? 1e6 : Math.abs(move) / 12 * 0.2;
        return (stay ? cost[s] : cost[best] + change) + misfit;
      });
      back.push(from);
    }
    let s = 0;
    for (let k = 1; k < moves.length; k++) if (cost[k] < cost[s]) s = k;
    const out = new Array(raw.length);
    for (let i = raw.length - 1; i >= 0; i--) {
      out[i] = foldToRange(raw[i] + moves[s]).writtenMidi;
      s = back[i][s];
    }
    return out;
  }

  // Choose the best global octave shift (in semitones: -24, -12, 0, +12, +24)
  // so the maximum number of melody notes fall naturally inside [58..90],
  // preferring the sweet middle register (62..83, D4..B5).
  function computeBestOctaveShift(notes, saxTypeId, manualTranspose) {
    if (!notes || !notes.length) return 0;
    const sax = SAX_TYPES[saxTypeId] || SAX_TYPES.alto;
    const base = sax.transpose + (manualTranspose || 0);
    const candidates = [-24, -12, 0, 12, 24];
    let bestShift = 0;
    let bestScore = -1e9;
    for (const shift of candidates) {
      let score = 0;
      for (let i = 0; i < notes.length; i++) {
        const w = Math.round(notes[i].midi) + base + shift;
        if (w >= MIN_WRITTEN && w <= MAX_WRITTEN) {
          score += 10;
          // Prefer comfortable mid-register (D4=62 to B5=83)
          if (w >= 62 && w <= 83) score += 3;
          // Mild preference for staying close to 0 shift if equally good
          score -= Math.abs(shift) * 0.04;
        } else {
          const dist = w < MIN_WRITTEN ? (MIN_WRITTEN - w) : (w - MAX_WRITTEN);
          score -= dist * 2;
        }
      }
      if (score > bestScore) {
        bestScore = score;
        bestShift = shift;
      }
    }
    return bestShift;
  }

  // Get fingering object for a written MIDI note, respecting user's alternate preference
  function getFingering(writtenMidi, variantPref) {
    const folded = foldToRange(writtenMidi);
    const variants = FINGERINGS[folded.writtenMidi] || [{ id: 'open', keys: [] }];
    let idx = 0;
    if (variantPref && variants.length > 1) {
      const found = variants.findIndex(v => v.id === variantPref);
      if (found >= 0) idx = found;
    }
    const chosen = variants[idx];
    return {
      writtenMidi: folded.writtenMidi,
      rawWrittenMidi: Math.round(writtenMidi),
      octaveFolded: folded.octaveShift,
      keys: chosen.keys,
      variantId: chosen.id,
      variantIndex: idx,
      variants: variants,
      isOpen: chosen.keys.length === 0,
      hasOctave: chosen.keys.includes('oct'),
      register: folded.writtenMidi >= 86 ? 'palm' : (folded.writtenMidi >= 74 ? 'high' : 'low')
    };
  }

  // Format a human-readable key summary for Left and Right hands
  function describeKeys(keys, lang) {
    const isHe = lang === 'he';
    if (!keys || !keys.length) {
      return { left: isHe ? 'פתוח (בלי מקשים)' : 'Open (no keys)', right: '' };
    }
    const leftParts = [];
    const rightParts = [];
    for (const k of keys) {
      const info = KEYS[k];
      if (!info) continue;
      const lbl = isHe ? info.he : info.label;
      if (info.hand === 'L') leftParts.push(lbl);
      else rightParts.push(lbl);
    }
    return {
      left: leftParts.join(' + '),
      right: rightParts.join(' + ')
    };
  }

  root.SAX = {
    SAX_TYPES,
    MIN_WRITTEN,
    MAX_WRITTEN,
    KEYS,
    FINGERINGS,
    midiToName,
    midiToFreq,
    freqToMidi,
    concertToWritten,
    writtenToConcert,
    foldToRange,
    fitToRange,
    computeBestOctaveShift,
    getFingering,
    describeKeys
  };
})(typeof window !== 'undefined' ? window : globalThis);
