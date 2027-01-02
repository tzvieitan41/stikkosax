/* StikkoSax — slows a recording down without lowering its pitch (WSOLA).
 * Drum hits and other attacks pass at their own speed and only the sound between them is
 * stretched, otherwise a slow drum sounds smeared or doubled.
 * Works in small pieces while the song plays, so no second copy of the song is kept in memory.
 * The singer can be taken out on the way: subtract the separated voice before stretching.
 */
(function (root) {
  'use strict';

  const FRAME_SEC = 0.06;  // long enough to hold a bass note together
  const SEARCH_SEC = 0.012; // how far a frame may move to fit the sound before it
  const COARSE = 4;        // first search on every 4th sample, then refine
  const BLOCK = 256;       // attacks are looked for in blocks of this many samples
  const ATTACK = 2.5;      // an attack is this many times louder (high frequencies) than what was before it

  // channels: Float32Array per channel. subtract: mono voice to remove, or null.
  // start: song position in seconds. speed: 0.25..1
  function createStretcher(channels, subtract, rate, speed, start) {
    const hop = Math.round(rate * FRAME_SEC / 2);
    const size = hop * 2;
    const reach = Math.round(rate * SEARCH_SEC);
    const count = channels.length;
    const fade = new Float32Array(hop); // rising half of a Hann window; the falling half is 1 - fade
    for (let i = 0; i < hop; i++) fade[i] = 0.5 - 0.5 * Math.cos(Math.PI * (i + 0.5) / hop);

    // Fixed points between the song (from) and what is heard (to), in samples. Around an attack
    // (half > 0) both run at the same speed, and the time is made up before the next point.
    const first = start * rate;
    let point = { from: first, to: 0, half: 0 }, nextPoint = point;
    let k = -1;
    let prev = 0;
    let tails = channels.map(() => new Float32Array(hop));
    const want = new Float32Array(hop);
    const area = new Float32Array(hop + reach * 2);

    function readMono(from, out) {
      for (let i = 0; i < out.length; i++) {
        const p = from + i;
        let v = 0;
        for (let c = 0; c < count; c++) v += channels[c][p] || 0;
        out[i] = v / count - (subtract ? subtract[p] || 0 : 0);
      }
    }

    function blockEnergy(b) {
      let e = 0, last = null;
      for (let p = b * BLOCK; p < (b + 1) * BLOCK; p++) {
        let v = subtract ? -count * (subtract[p] || 0) : 0;
        for (let c = 0; c < count; c++) v += channels[c][p] || 0;
        if (last !== null) e += (v - last) * (v - last);
        last = v;
      }
      return e;
    }

    // The next attack after a point, or just a point one second later when there is none
    function findPoint(after) {
      const gap = hop * 3, limit = after.from + rate;
      const a = Math.ceil((after.from + gap) / BLOCK), b = Math.floor(limit / BLOCK);
      const energy = [];
      for (let i = a - 10; i < b + 1; i++) energy.push(blockEnergy(i));
      const loud = energy.reduce((x, y) => x + y, 0) / energy.length;
      let hit = -1, strength = 0;
      for (let i = 10; i < energy.length; i++) {
        if (hit >= 0 && (i - hit) * BLOCK > gap) break;
        let before = 1e-7;
        for (let j = i - 9; j < i - 1; j++) before += energy[j] / 8;
        const up = energy[i] / before;
        if (up > ATTACK && energy[i] > loud && energy[i] > strength * 1.5) { hit = i; strength = energy[i]; }
      }
      const from = hit < 0 ? limit : (a - 10 + hit) * BLOCK;
      return { from, to: (from - first) / speed, half: hit < 0 ? 0 : hop };
    }

    // Which moment of the song is heard at output sample `to`
    function songPosition(to) {
      while (to > nextPoint.to - nextPoint.half) {
        point = nextPoint;
        nextPoint = findPoint(point);
      }
      if (to <= point.to + point.half) return point.from + (to - point.to) * (point.half ? 1 : speed);
      const a = point.from + point.half, b = nextPoint.from - nextPoint.half;
      const c = point.to + point.half, d = nextPoint.to - nextPoint.half;
      return a + (to - c) * (b - a) / (d - c);
    }

    function nearAttack(to) {
      return point.half > 0 && to <= point.to + point.half;
    }

    function likeness(offset, step) {
      let xy = 0, yy = 1e-9;
      for (let i = 0; i < hop; i += step) {
        const y = area[offset + i];
        xy += want[i] * y;
        yy += y * y;
      }
      return xy / Math.sqrt(yy);
    }

    // The start of the next frame near `target` that best continues the frame before it
    function findFrame(target) {
      readMono(prev + hop, want);
      readMono(target - reach, area);
      let best = reach, top = -Infinity;
      for (let o = 0; o <= reach * 2; o += COARSE) {
        const s = likeness(o, COARSE);
        if (s > top) { top = s; best = o; }
      }
      const around = best;
      top = -Infinity;
      for (let o = Math.max(0, around - COARSE); o <= Math.min(reach * 2, around + COARSE); o++) {
        const s = likeness(o, 2);
        if (s > top) { top = s; best = o; }
      }
      return target - reach + best;
    }

    function addFrame(out, at) {
      // The middle of every frame sits where it belongs in the song, so notes stay on time
      const target = Math.round(songPosition((k + 1) * hop)) - hop;
      const from = k < 0 || nearAttack((k + 1) * hop) ? target : findFrame(target);
      for (let c = 0; c < count; c++) {
        const x = channels[c], tail = tails[c], o = out && out[c];
        for (let i = 0; i < hop; i++) {
          const p = from + i;
          if (o) o[at + i] = tail[i] + fade[i] * ((x[p] || 0) - (subtract ? subtract[p] || 0 : 0));
          const q = p + hop;
          tail[i] = (1 - fade[i]) * ((x[q] || 0) - (subtract ? subtract[q] || 0 : 0));
        }
      }
      prev = from;
      k++;
    }

    addFrame(null, 0); // the frame before the start, so that the first sample is already whole

    return {
      hop,
      // The next `hops` * hop samples of every channel
      next(hops) {
        const out = channels.map(() => new Float32Array(hops * hop));
        for (let i = 0; i < hops; i++) addFrame(out, i * hop);
        return out;
      }
    };
  }

  root.SAX_STRETCH = { createStretcher };
})(typeof window !== 'undefined' ? window : globalThis);
