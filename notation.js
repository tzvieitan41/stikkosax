/* StikkoSax — Smooth 60fps scrolling look-ahead treble clef staff
 * Renders written saxophone notes flowing right-to-left past a fixed playhead,
 * showing ~3 seconds ahead so the player can anticipate finger changes.
 */
(function (root) {
  'use strict';

  // Diatonic step offset from C4 (MIDI 60 = step 0) for treble clef staff positioning.
  // E4 (64, step 2) = bottom staff line; F5 (77, step 10) = top staff line.
  // Pitch class -> [diatonicStepInOctave, accidental] matching SAX_PREFER_SHARP
  const PC_STAFF = [
    [0, ''],   // C
    [0, '♯'],  // C#
    [1, ''],   // D
    [2, '♭'],  // Eb
    [2, ''],   // E
    [3, ''],   // F
    [3, '♯'],  // F#
    [4, ''],   // G
    [4, '♯'],  // G#
    [5, ''],   // A
    [6, '♭'],  // Bb
    [6, '']    // B
  ];

  function midiToStaffStep(writtenMidi) {
    const m = Math.round(writtenMidi);
    const oct = Math.floor(m / 12) - 1; // C4 = 60 -> oct 4
    const pc = ((m % 12) + 12) % 12;
    const [stepInOct, acc] = PC_STAFF[pc];
    // Step 0 = C4, step 2 = E4 (bottom line), step 10 = F5 (top line)
    return {
      step: (oct - 4) * 7 + stepInOct,
      acc
    };
  }

  function createNotationView(canvas, options) {
    const opts = options || {};
    const ctx = canvas.getContext('2d');
    let dpr = Math.min(window.devicePixelRatio || 1, 2);
    let width = 0;
    let height = 0;
    let lastTime = 0;
    let lastNotes = [];
    let lastLang = 'he';
    let lastShowStaff = true;
    let lastSelected = -1;
    let boxes = []; // where the notes were drawn, for taps
    let pxPerSec = opts.pxPerSec || 125;

    function resize() {
      const rect = canvas.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      width = rect.width;
      height = rect.height;
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
    }

    // selected: index of the note being edited, or -1
    function draw(curTime, writtenNotes, lang, showStaff, selected) {
      lastTime = curTime;
      lastNotes = writtenNotes || [];
      lastLang = lang || 'he';
      lastShowStaff = showStaff !== false;
      lastSelected = selected == null ? -1 : selected;
      boxes = [];

      if (!width || !height) resize();
      if (!width || !height) return;

      ctx.save();
      ctx.scale(dpr, dpr);
      ctx.clearRect(0, 0, width, height);

      // Subtle dark studio gradient background
      const bg = ctx.createLinearGradient(0, 0, 0, height);
      bg.addColorStop(0, '#131824');
      bg.addColorStop(1, '#0f131d');
      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, width, height);

      const playheadX = Math.round(width * 0.24);
      const staffSpacing = Math.max(9, Math.min(12.5, height * 0.115)); // distance between staff lines
      const halfStep = staffSpacing / 2;
      // Middle staff line = B4 (step 6). Place slightly below center to leave room for palm keys above.
      const b4Y = height * 0.56;

      function stepToY(step) {
        return b4Y - (step - 6) * halfStep;
      }

      // Draw 5 staff lines (E4=2, G4=4, B4=6, D5=8, F5=10)
      if (lastShowStaff) {
        ctx.strokeStyle = 'rgba(255,255,255,0.14)';
        ctx.lineWidth = 1;
        for (const s of [2, 4, 6, 8, 10]) {
          const y = Math.round(stepToY(s)) + 0.5;
          ctx.beginPath();
          ctx.moveTo(0, y);
          ctx.lineTo(width, y);
          ctx.stroke();
        }

        // Stylized Treble Clef glyph at left edge
        ctx.save();
        ctx.fillStyle = 'rgba(245,165,36,0.45)';
        ctx.font = Math.round(staffSpacing * 4.4) + 'px serif';
        ctx.textBaseline = 'middle';
        ctx.fillText('𝄞', 8, b4Y + staffSpacing * 0.3);
        ctx.restore();
      } else {
        // Minimal horizon rail when staff hidden
        ctx.strokeStyle = 'rgba(255,255,255,0.08)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(0, height * 0.5);
        ctx.lineTo(width, height * 0.5);
        ctx.stroke();
      }

      // Draw subtle beat grid ticks (1-second / beat visual pulse)
      const secStart = Math.floor(curTime - playheadX / pxPerSec);
      const secEnd = Math.ceil(curTime + (width - playheadX) / pxPerSec);
      ctx.strokeStyle = 'rgba(255,255,255,0.045)';
      ctx.lineWidth = 1;
      for (let s = secStart; s <= secEnd; s++) {
        if (s < 0) continue;
        const x = Math.round(playheadX + (s - curTime) * pxPerSec) + 0.5;
        ctx.beginPath();
        ctx.moveTo(x, 8);
        ctx.lineTo(x, height - 8);
        ctx.stroke();
      }

      // Playhead vertical line
      ctx.save();
      const phGrad = ctx.createLinearGradient(0, 0, 0, height);
      phGrad.addColorStop(0, 'rgba(245,165,36,0.15)');
      phGrad.addColorStop(0.5, 'rgba(245,165,36,0.95)');
      phGrad.addColorStop(1, 'rgba(245,165,36,0.15)');
      ctx.strokeStyle = phGrad;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(playheadX, 4);
      ctx.lineTo(playheadX, height - 4);
      ctx.stroke();
      ctx.restore();

      // Draw notes visible in window
      const minVisT = curTime - (playheadX + 80) / pxPerSec;
      const maxVisT = curTime + (width - playheadX + 80) / pxPerSec;

      for (let i = 0; i < lastNotes.length; i++) {
        const n = lastNotes[i];
        const endT = n.t + n.dur;
        if (endT < minVisT) continue;
        if (n.t > maxVisT) break;

        const x1 = playheadX + (n.t - curTime) * pxPerSec;
        const w = Math.max(22, n.dur * pxPerSec - 3);
        const { step, acc } = midiToStaffStep(n.writtenMidi);
        const rawY = lastShowStaff ? stepToY(step) : height * 0.5;
        const y = Math.max(15, Math.min(height - 15, rawY));

        const isActive = curTime >= n.t && curTime <= endT;
        const isPast = endT < curTime;
        const isPalm = n.writtenMidi >= 86;
        const isOct = n.writtenMidi >= 74 && n.writtenMidi < 86;

        // Ledger lines if outside standard staff (E4=2 .. F5=10)
        if (lastShowStaff) {
          ctx.strokeStyle = isActive ? 'rgba(245,165,36,0.65)' : 'rgba(255,255,255,0.22)';
          ctx.lineWidth = 1.1;
          if (step <= 0) {
            for (let ls = 0; ls >= step; ls -= 2) {
              const ly = Math.round(stepToY(ls)) + 0.5;
              if (ly <= height - 4) {
                ctx.beginPath();
                ctx.moveTo(x1 - 5, ly);
                ctx.lineTo(x1 + 18, ly);
                ctx.stroke();
              }
            }
          } else if (step >= 12) {
            for (let ls = 12; ls <= step; ls += 2) {
              const ly = Math.round(stepToY(ls)) + 0.5;
              if (ly >= 4) {
                ctx.beginPath();
                ctx.moveTo(x1 - 5, ly);
                ctx.lineTo(x1 + 18, ly);
                ctx.stroke();
              }
            }
          }
        }

        // Duration ribbon / pill
        const pillH = Math.max(15, Math.min(18, staffSpacing * 1.48));
        const r = pillH / 2;

        boxes.push({ i, x: x1, w, y });

        ctx.save();
        if (isActive) {
          ctx.shadowColor = 'rgba(245,165,36,0.55)';
          ctx.shadowBlur = 12;
          ctx.fillStyle = '#f5a524';
        } else if (isPast) {
          ctx.fillStyle = 'rgba(138,148,170,0.24)';
        } else if (isPalm) {
          ctx.fillStyle = 'rgba(249,115,22,0.34)';
        } else if (isOct) {
          ctx.fillStyle = 'rgba(245,165,36,0.28)';
        } else {
          ctx.fillStyle = 'rgba(56,189,248,0.24)';
        }

        roundRect(ctx, x1, y - r, w, pillH, r);
        ctx.fill();

        if (!isActive && !isPast) {
          ctx.strokeStyle = isPalm ? 'rgba(249,115,22,0.75)' : (isOct ? 'rgba(245,165,36,0.7)' : 'rgba(56,189,248,0.65)');
          ctx.lineWidth = 1.2;
          ctx.stroke();
        }
        ctx.restore();

        if (i === lastSelected) {
          ctx.strokeStyle = '#eef2f9';
          ctx.lineWidth = 2;
          roundRect(ctx, x1 - 3, y - r - 3, w + 6, pillH + 6, r + 3);
          ctx.stroke();
        }

        // Note label inside or beside pill
        const info = root.SAX.midiToName(n.writtenMidi, lastLang);
        const shortName = lastLang === 'he' ? info.he : (info.enNoOct.replace('#', '♯').replace('b', '♭'));
        ctx.save();
        ctx.font = (isActive ? '700 ' : '600 ') + '11px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
        ctx.textBaseline = 'middle';
        ctx.textAlign = 'left';
        ctx.fillStyle = isActive ? '#171005' : (isPast ? 'rgba(220,226,238,0.45)' : '#eef2f9');
        ctx.fillText(shortName, x1 + 6, y + 0.5);
        ctx.restore();
      }

      // Left/right edge fade masks for polish
      const fadeL = ctx.createLinearGradient(0, 0, 26, 0);
      fadeL.addColorStop(0, '#10141f');
      fadeL.addColorStop(1, 'rgba(16,20,31,0)');
      ctx.fillStyle = fadeL;
      ctx.fillRect(0, 0, 26, height);

      const fadeR = ctx.createLinearGradient(width - 28, 0, width, 0);
      fadeR.addColorStop(0, 'rgba(16,20,31,0)');
      fadeR.addColorStop(1, '#10141f');
      ctx.fillStyle = fadeR;
      ctx.fillRect(width - 28, 0, 28, height);

      ctx.restore();
    }

    function roundRect(c, x, y, w, h, r) {
      const rr = Math.min(r, w / 2, h / 2);
      c.beginPath();
      c.moveTo(x + rr, y);
      c.lineTo(x + w - rr, y);
      c.quadraticCurveTo(x + w, y, x + w, y + rr);
      c.lineTo(x + w, y + h - rr);
      c.quadraticCurveTo(x + w, y + h, x + w - rr, y + h);
      c.lineTo(x + rr, y + h);
      c.quadraticCurveTo(x, y + h, x, y + h - rr);
      c.lineTo(x, y + rr);
      c.quadraticCurveTo(x, y, x + rr, y);
      c.closePath();
    }

    // Tap/click on staff seeks to clicked time; also tells which note was hit, if any
    if (opts.onSeek) {
      canvas.style.cursor = 'pointer';
      canvas.addEventListener('click', (e) => {
        const rect = canvas.getBoundingClientRect();
        const clickX = e.clientX - rect.left;
        const playheadX = rect.width * 0.24;
        const targetT = Math.max(0, lastTime + (clickX - playheadX) / pxPerSec);
        const clickY = e.clientY - rect.top;
        let hit = -1, near = 22;
        for (const b of boxes) {
          const off = Math.abs(clickY - b.y);
          if (clickX >= b.x - 4 && clickX <= b.x + b.w + 4 && off < near) { near = off; hit = b.i; }
        }
        opts.onSeek(targetT, hit);
      });
    }

    function handleResize() {
      resize();
      draw(lastTime, lastNotes, lastLang, lastShowStaff, lastSelected);
    }

    window.addEventListener('resize', handleResize);
    if (typeof ResizeObserver !== 'undefined' && canvas.parentElement) {
      const ro = new ResizeObserver(handleResize);
      ro.observe(canvas.parentElement);
    }

    return {
      resize,
      draw,
      setZoom(v) { pxPerSec = v; }
    };
  }

  root.SAX_NOTATION = { createNotationView, midiToStaffStep };
})(typeof window !== 'undefined' ? window : globalThis);
