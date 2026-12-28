/* StikkoSax — Zero-dependency Standard MIDI File (.mid) parser
 * Supports Type 0 & Type 1 SMF, full tempo maps, running status,
 * track names, automatic melody track selection, and monophonic lead reduction.
 */
(function (root) {
  'use strict';

  function parseMidi(arrayBuffer) {
    const view = new DataView(arrayBuffer);
    const bytes = new Uint8Array(arrayBuffer);
    let pos = 0;

    function readStr(n) {
      let s = '';
      for (let i = 0; i < n && pos + i < bytes.length; i++) {
        s += String.fromCharCode(bytes[pos + i]);
      }
      pos += n;
      return s;
    }
    function readU32() { const v = view.getUint32(pos); pos += 4; return v; }
    function readU16() { const v = view.getUint16(pos); pos += 2; return v; }
    function readVLQ() {
      let val = 0;
      for (let i = 0; i < 4 && pos < bytes.length; i++) {
        const b = bytes[pos++];
        val = (val << 7) | (b & 0x7f);
        if ((b & 0x80) === 0) break;
      }
      return val;
    }

    if (readStr(4) !== 'MThd') {
      throw new Error('Not a valid MIDI file (missing MThd)');
    }
    const headerLen = readU32();
    const format = readU16();
    const numTracks = readU16();
    const division = readU16();
    pos = 8 + headerLen;

    const tpq = (division & 0x8000) ? 480 : division;
    const tempos = [{ tick: 0, usPerBeat: 500000 }]; // Default 120 BPM
    const rawTracks = [];

    for (let tr = 0; tr < numTracks && pos + 8 <= bytes.length; tr++) {
      const chunkId = readStr(4);
      const chunkLen = readU32();
      const chunkEnd = Math.min(bytes.length, pos + chunkLen);
      if (chunkId !== 'MTrk') {
        pos = chunkEnd;
        continue;
      }

      let tick = 0;
      let runningStatus = 0;
      let trackName = '';
      const active = new Map(); // key: ch*128 + note -> { tick, vel }
      const notes = [];
      let isDrumOnly = true;
      let hasNotes = false;

      while (pos < chunkEnd) {
        tick += readVLQ();
        if (pos >= chunkEnd) break;
        let status = bytes[pos];
        if (status < 0x80) {
          status = runningStatus;
        } else {
          pos++;
          if (status < 0xf0) runningStatus = status;
        }

        if (status === 0xff) {
          // Meta event
          const metaType = bytes[pos++];
          const len = readVLQ();
          if (metaType === 0x51 && len === 3) {
            const us = (bytes[pos] << 16) | (bytes[pos + 1] << 8) | bytes[pos + 2];
            tempos.push({ tick, usPerBeat: us });
          } else if (metaType === 0x03 && len > 0) {
            let nm = '';
            for (let k = 0; k < len && pos + k < chunkEnd; k++) {
              const c = bytes[pos + k];
              if (c >= 32 && c < 127) nm += String.fromCharCode(c);
            }
            if (nm.trim()) trackName = nm.trim();
          }
          pos += len;
        } else if (status === 0xf0 || status === 0xf7) {
          const len = readVLQ();
          pos += len;
        } else {
          const type = status & 0xf0;
          const ch = status & 0x0f;
          if (type === 0x90 || type === 0x80) {
            const note = bytes[pos++];
            const vel = bytes[pos++];
            const key = ch * 128 + note;
            if (type === 0x90 && vel > 0) {
              hasNotes = true;
              if (ch !== 9) isDrumOnly = false;
              if (ch !== 9) {
                active.set(key, { tick, vel, note, ch });
              }
            } else {
              const st = active.get(key);
              if (st) {
                notes.push({
                  startTick: st.tick,
                  endTick: Math.max(st.tick + 1, tick),
                  midi: st.note,
                  vel: st.vel / 127,
                  ch: st.ch
                });
                active.delete(key);
              }
            }
          } else if (type === 0xc0 || type === 0xd0) {
            pos += 1;
          } else {
            pos += 2;
          }
        }
      }
      // Close hanging notes
      for (const st of active.values()) {
        notes.push({
          startTick: st.tick,
          endTick: Math.max(st.tick + tpq / 2, tick),
          midi: st.note,
          vel: st.vel / 127,
          ch: st.ch
        });
      }

      if (hasNotes && !isDrumOnly && notes.length > 0) {
        rawTracks.push({
          index: rawTracks.length,
          name: trackName || ('Track ' + (tr + 1)),
          notes
        });
      }
      pos = chunkEnd;
    }

    // Build tempo map sorted by tick
    tempos.sort((a, b) => a.tick - b.tick);
    const tempoMap = [];
    let accSec = 0;
    let prevTick = 0;
    let curUs = 500000;
    for (const tm of tempos) {
      if (tm.tick > prevTick) {
        accSec += ((tm.tick - prevTick) / tpq) * (curUs / 1e6);
      }
      curUs = tm.usPerBeat;
      prevTick = tm.tick;
      tempoMap.push({ tick: tm.tick, sec: accSec, usPerBeat: curUs });
    }

    function tickToSec(t) {
      let entry = tempoMap[0];
      for (let i = 1; i < tempoMap.length; i++) {
        if (tempoMap[i].tick <= t) entry = tempoMap[i];
        else break;
      }
      return entry.sec + ((t - entry.tick) / tpq) * (entry.usPerBeat / 1e6);
    }

    const bpm = Math.round(60e6 / (tempoMap[0] ? tempoMap[0].usPerBeat : 500000));

    // Convert tracks to seconds & reduce polyphonic tracks to top-voice melody for saxophone
    let maxDur = 0;
    const tracks = rawTracks.map((tr) => {
      const converted = tr.notes
        .map(n => {
          const t = tickToSec(n.startTick);
          const end = tickToSec(n.endTick);
          if (end > maxDur) maxDur = end;
          return {
            t: +t.toFixed(3),
            dur: +Math.max(0.06, end - t).toFixed(3),
            midi: n.midi,
            vel: n.vel
          };
        })
        .sort((a, b) => a.t - b.t || b.midi - a.midi);

      const mono = toMonophonicLead(converted);
      const score = scoreMelodyTrack(tr.name, converted, mono);
      return {
        index: tr.index,
        name: tr.name,
        notes: mono,
        rawCount: converted.length,
        score
      };
    });

    tracks.sort((a, b) => b.score - a.score);
    const bestTrackIndex = tracks.length ? 0 : -1;

    return {
      format,
      bpm,
      duration: +(maxDur + 0.5).toFixed(3),
      tracks,
      bestTrackIndex
    };
  }

  // Keep highest pitch when chords hit simultaneously (ideal for melody/sax)
  function toMonophonicLead(notes) {
    const out = [];
    for (let i = 0; i < notes.length; i++) {
      const n = notes[i];
      const prev = out[out.length - 1];
      if (prev && Math.abs(n.t - prev.t) < 0.04) {
        if (n.midi > prev.midi) {
          prev.midi = n.midi;
          prev.dur = n.dur;
        }
        continue;
      }
      // Trim previous overlapping note cleanly so sax stays monophonic
      if (prev && prev.t + prev.dur > n.t) {
        prev.dur = +Math.max(0.05, n.t - prev.t - 0.01).toFixed(3);
      }
      out.push({ t: n.t, dur: n.dur, midi: n.midi, vel: n.vel });
    }
    return out;
  }

  function scoreMelodyTrack(name, raw, mono) {
    let score = 0;
    const low = (name || '').toLowerCase();
    if (/sax|alto|tenor|soprano|melody|vocal|voice|lead|solo|flute|clarinet|trumpet/.test(low)) score += 60;
    if (/bass|drum|perc|kick|pad|chord|comp|accomp/.test(low)) score -= 45;
    // Prefer tracks that are naturally monophonic
    const monoRatio = mono.length / Math.max(1, raw.length);
    score += monoRatio * 35;
    // Prefer melody register (MIDI 52..84)
    let avgMidi = 0;
    for (const n of mono) avgMidi += n.midi;
    avgMidi /= Math.max(1, mono.length);
    if (avgMidi >= 54 && avgMidi <= 82) score += 25;
    if (avgMidi < 46) score -= 35;
    // Prefer tracks with meaningful note count
    score += Math.min(25, mono.length * 0.25);
    return score;
  }

  root.SAX_MIDI = { parseMidi };
})(typeof window !== 'undefined' ? window : globalThis);
