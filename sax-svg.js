/* StikkoSax — Crisp interactive SVG saxophone fingering diagram
 * Player-perspective layout:
 *   Upper stack = Left Hand (Octave thumb, Palm D/Eb/F on left, Main 1-2-3 + Bis + Front F center, Pinky table G#/C#/B/Bb on left)
 *   Lower stack = Right Hand (Main 4-5-6 center, Side E/C/Bb/F# on right, Pinky Eb/C on right)
 * Supports active pressed keys (warm glowing gold) + upcoming look-ahead ghost keys (soft cyan outline).
 */
(function (root) {
  'use strict';

  const SVG_NS = 'http://www.w3.org/2000/svg';

  function el(tag, attrs, parent) {
    const node = document.createElementNS(SVG_NS, tag);
    if (attrs) {
      for (const k in attrs) node.setAttribute(k, attrs[k]);
    }
    if (parent) parent.appendChild(node);
    return node;
  }

  function createSaxDiagram(container, options) {
    const opts = options || {};
    container.innerHTML = '';

    const svg = el('svg', {
      viewBox: '0 0 264 384',
      class: 'sax-svg',
      direction: 'ltr',
      role: 'img',
      'aria-label': 'Saxophone fingering diagram'
    }, container);

    // Defs: brushed brass tube gradient, pearl sheen, active gold glow
    const defs = el('defs', null, svg);

    const brassGrad = el('linearGradient', { id: 'saxBrass', x1: '0%', y1: '0%', x2: '100%', y2: '0%' }, defs);
    el('stop', { offset: '0%',   'stop-color': '#25211b' }, brassGrad);
    el('stop', { offset: '28%',  'stop-color': '#383022' }, brassGrad);
    el('stop', { offset: '55%',  'stop-color': '#2b251c' }, brassGrad);
    el('stop', { offset: '100%', 'stop-color': '#1b1814' }, brassGrad);

    const activeGrad = el('radialGradient', { id: 'keyGold', cx: '38%', cy: '32%', r: '68%' }, defs);
    el('stop', { offset: '0%',   'stop-color': '#ffe599' }, activeGrad);
    el('stop', { offset: '52%',  'stop-color': '#f5a524' }, activeGrad);
    el('stop', { offset: '100%', 'stop-color': '#c77706' }, activeGrad);

    const pearlGrad = el('radialGradient', { id: 'keyPearl', cx: '35%', cy: '30%', r: '70%' }, defs);
    el('stop', { offset: '0%',   'stop-color': '#30384a' }, pearlGrad);
    el('stop', { offset: '100%', 'stop-color': '#1d2230' }, pearlGrad);

    const glowFilter = el('filter', { id: 'goldGlow', x: '-40%', y: '-40%', width: '180%', height: '180%' }, defs);
    el('feGaussianBlur', { stdDeviation: '4.5', result: 'blur' }, glowFilter);
    const merge = el('feMerge', null, glowFilter);
    el('feMergeNode', { in: 'blur' }, merge);
    el('feMergeNode', { in: 'SourceGraphic' }, merge);

    // Subtle saxophone body silhouette behind the key stacks
    const bodyGroup = el('g', { class: 'sax-body', 'pointer-events': 'none' }, svg);
    // Neck curve hint at top
    el('path', {
      d: 'M132 10 C132 10 132 24 132 34',
      stroke: '#3a3225',
      'stroke-width': '16',
      'stroke-linecap': 'round',
      fill: 'none',
      opacity: '0.55'
    }, bodyGroup);
    // Main central body tube
    el('rect', {
      x: '106', y: '32', width: '52', height: '304', rx: '24',
      fill: 'url(#saxBrass)',
      stroke: 'rgba(245,165,36,0.16)',
      'stroke-width': '1.2'
    }, bodyGroup);
    // Subtle lower bow & bell flare silhouette
    el('path', {
      d: 'M106 320 C106 356 120 374 146 374 C174 374 188 354 192 328 L206 328 C200 364 180 382 146 382 C114 382 96 360 96 320 Z',
      fill: 'url(#saxBrass)',
      opacity: '0.45'
    }, bodyGroup);

    // Hand divider between Left Hand (top) and Right Hand (bottom)
    el('line', {
      x1: '26', y1: '202', x2: '238', y2: '202',
      stroke: 'rgba(255,255,255,0.09)',
      'stroke-dasharray': '3 4',
      'stroke-width': '1'
    }, bodyGroup);

    // Subtle section labels (updated by setLabels for i18n)
    const lblLH = el('text', { x: '248', y: '188', class: 'sax-zone-lbl', 'text-anchor': 'end' }, svg);
    const lblRH = el('text', { x: '16',  y: '220', class: 'sax-zone-lbl', 'text-anchor': 'start' }, svg);
    lblLH.textContent = 'LH';
    lblRH.textContent = 'RH';

    const keyEls = {};

    function addKey(id, shapeTag, shapeAttrs, labelText, labelX, labelY, extraClass) {
      const g = el('g', {
        class: 'sax-key ' + (extraClass || ''),
        'data-key': id
      }, svg);
      el(shapeTag, shapeAttrs, g);
      if (labelText) {
        const t = el('text', {
          x: String(labelX),
          y: String(labelY),
          class: 'sax-key-lbl',
          'text-anchor': 'middle',
          'dominant-baseline': 'central'
        }, g);
        t.textContent = labelText;
      }
      if (opts.onKeyClick) {
        g.style.cursor = 'pointer';
        g.addEventListener('click', () => opts.onKeyClick(id));
      }
      keyEls[id] = g;
      return g;
    }

    // === LEFT HAND (Upper Stack) ===

    // Octave key (Left thumb, upper-left prominent pill)
    addKey('oct', 'rect', {
      x: '22', y: '24', width: '58', height: '26', rx: '13'
    }, 'OCT', 51, 37, 'sax-key-oct');

    // Front F key (above L1)
    addKey('frontF', 'ellipse', {
      cx: '132', cy: '48', rx: '12', ry: '8'
    }, 'F', 132, 48, 'sax-key-small');

    // Left Hand Main Pearls: 1, Bis, 2, 3
    addKey('L1', 'circle', { cx: '132', cy: '80', r: '16' }, '1', 132, 80, 'sax-key-main');
    addKey('bis', 'circle', { cx: '132', cy: '105', r: '8.5' }, 'B♭', 132, 105, 'sax-key-bis');
    addKey('L2', 'circle', { cx: '132', cy: '132', r: '16' }, '2', 132, 132, 'sax-key-main');
    addKey('L3', 'circle', { cx: '132', cy: '172', r: '16' }, '3', 132, 172, 'sax-key-main');

    // Left Hand Palm Keys (D, Eb, F — ergonomic teardrops on upper-left)
    addKey('palmF',  'rect', { x: '50', y: '64',  width: '28', height: '18', rx: '9', transform: 'rotate(-16 64 73)' },  'F',  64, 73,  'sax-key-palm');
    addKey('palmEb', 'rect', { x: '34', y: '86',  width: '30', height: '18', rx: '9', transform: 'rotate(-16 49 95)' },  'E♭', 49, 95,  'sax-key-palm');
    addKey('palmD',  'rect', { x: '58', y: '104', width: '28', height: '18', rx: '9', transform: 'rotate(-16 72 113)' }, 'D',  72, 113, 'sax-key-palm');

    // Left Hand Pinky Table (G#, C#, B, Bb — classic 4-key spatula cluster on mid-left)
    addKey('tableG',  'rect', { x: '32', y: '142', width: '48', height: '16', rx: '6' }, 'G♯', 56, 150, 'sax-key-table');
    addKey('tableCs', 'rect', { x: '22', y: '161', width: '28', height: '16', rx: '5' }, 'C♯', 36, 169, 'sax-key-table');
    addKey('tableB',  'rect', { x: '52', y: '161', width: '28', height: '16', rx: '5' }, 'B',  66, 169, 'sax-key-table');
    addKey('tableBb', 'rect', { x: '32', y: '180', width: '48', height: '16', rx: '6' }, 'B♭', 56, 188, 'sax-key-table');

    // === RIGHT HAND (Lower Stack) ===

    // Right Hand Main Pearls: 4, 5, 6
    addKey('R1', 'circle', { cx: '132', cy: '234', r: '16' }, '4', 132, 234, 'sax-key-main');
    addKey('R2', 'circle', { cx: '132', cy: '274', r: '16' }, '5', 132, 274, 'sax-key-main');
    addKey('R3', 'circle', { cx: '132', cy: '314', r: '16' }, '6', 132, 314, 'sax-key-main');

    // Right Hand Side Keys (E, C, Bb stacked on mid-right + High F# below)
    addKey('sideE',  'rect', { x: '184', y: '214', width: '36', height: '18', rx: '9' }, 'E',  202, 223, 'sax-key-side');
    addKey('sideC',  'rect', { x: '188', y: '238', width: '36', height: '18', rx: '9' }, 'C',  206, 247, 'sax-key-side');
    addKey('sideBb', 'rect', { x: '184', y: '262', width: '36', height: '18', rx: '9' }, 'B♭', 202, 271, 'sax-key-side');
    addKey('sideFs', 'rect', { x: '176', y: '288', width: '34', height: '17', rx: '8' }, 'F♯', 193, 296.5, 'sax-key-side');

    // Right Hand Pinky Keys (Eb, Low C at lower-right)
    addKey('lowEb', 'rect', { x: '176', y: '320', width: '44', height: '18', rx: '8' }, 'E♭', 198, 329, 'sax-key-pinky');
    addKey('lowC',  'rect', { x: '176', y: '344', width: '44', height: '19', rx: '8' }, 'C',  198, 353.5, 'sax-key-pinky');

    // Open-note halo ring (subtle indicator when C#5 is played with 0 keys pressed)
    const openBadge = el('g', { class: 'sax-open-badge', opacity: '0' }, svg);
    el('rect', { x: '84', y: '188', width: '96', height: '28', rx: '14', fill: 'rgba(245,165,36,0.18)', stroke: '#f5a524', 'stroke-width': '1.5' }, openBadge);
    const openTxt = el('text', { x: '132', y: '202', class: 'sax-open-txt', 'text-anchor': 'middle', 'dominant-baseline': 'central' }, openBadge);
    openTxt.textContent = 'OPEN';

    let lastActiveSig = '';
    let lastNextSig = '';

    function setState(activeKeys, nextKeys, isOpen) {
      const actSet = new Set(activeKeys || []);
      const nxtSet = new Set(nextKeys || []);
      const actSig = (activeKeys || []).join(',') + (isOpen ? '|O' : '');
      const nxtSig = (nextKeys || []).join(',');
      if (actSig === lastActiveSig && nxtSig === lastNextSig) return;
      lastActiveSig = actSig;
      lastNextSig = nxtSig;

      for (const id in keyEls) {
        const g = keyEls[id];
        const isAct = actSet.has(id);
        const isNextOnly = !isAct && nxtSet.has(id);
        g.classList.toggle('active', isAct);
        g.classList.toggle('next', isNextOnly);
      }
      openBadge.setAttribute('opacity', isOpen ? '1' : '0');
    }

    function setLabels(lhText, rhText, octText, openText) {
      lblLH.textContent = lhText || 'LH';
      lblRH.textContent = rhText || 'RH';
      const octLabel = keyEls.oct && keyEls.oct.querySelector('.sax-key-lbl');
      if (octLabel && octText) octLabel.textContent = octText;
      if (openText) openTxt.textContent = openText;
    }

    return {
      svg,
      setState,
      setLabels
    };
  }

  root.SAX_SVG = { createSaxDiagram };
})(typeof window !== 'undefined' ? window : globalThis);
