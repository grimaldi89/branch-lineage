/**
 * Computes the graph "lanes" (columns).
 *
 * Input: commits in order (newest first), each {h, p: [parents]}.
 * Output per row: { col, color, segs: [{x1, x2, c, from, to, tail}] }
 *   - segs describe the lines between the center of this row and the next one,
 *     in lane units (x1 = lane on the current row, x2 = lane on the next one).
 *   - c = color index (-1 = base branch).
 *   - from/to = hashes connected by the segment (used to dim/highlight).
 *   - tail = the segment continues beyond the loaded range.
 *
 * If mainTip is given (and loaded), lane 0 is reserved for the base branch's
 * first-parent line, so it is always drawn straight on the left.
 */
(function (root) {
  'use strict';

  function computeLayout(commits, mainTip) {
    const index = new Map();
    commits.forEach((c, i) => index.set(c.h, i));

    const lanes = []; // { h: expected hash, c: color, o: origin hash, pending }
    let colorSeq = 0;
    const rows = new Array(commits.length);
    let maxLanes = 1;

    if (mainTip && index.has(mainTip)) lanes[0] = { h: mainTip, c: -1, o: null, pending: true };

    const firstFree = () => {
      for (let k = 0; k < lanes.length; k++) if (!lanes[k]) return k;
      return lanes.length;
    };
    const findLane = (h) => {
      for (let k = 0; k < lanes.length; k++) if (lanes[k] && lanes[k].h === h) return k;
      return -1;
    };

    // Segments of row i run from its center to the next row's, so they are written when the next
    // commit's lane is known: from the lane state right after row i, before row i + 1 changes it.
    // One pass, and no copy of the lane state per row, so memory grows with the segments drawn,
    // not with rows x lanes twice over.
    const emit = (i, row, fromNode, links, nextH, nextCol) => {
      const h = commits[i].h;
      const tail = nextH === null;
      const endX = (k, l) => (!tail && l.h === nextH ? nextCol : k);
      const segs = [];
      for (let k = 0; k < lanes.length; k++) {
        const l = lanes[k];
        if (!l || l.pending) continue;
        const own = fromNode.has(k);
        segs.push({ x1: own ? row.col : k, x2: endX(k, l), c: l.c, from: own ? h : l.o, to: l.h, tail });
      }
      for (const k of links) {
        const l = lanes[k];
        segs.push({ x1: row.col, x2: endX(k, l), c: l.c, from: h, to: l.h, tail });
      }
      row.segs = segs;
    };

    let prev = null; // { i, row, fromNode, links } of the row whose segments are still to write
    for (let i = 0; i < commits.length; i++) {
      const cm = commits[i];
      let col = findLane(cm.h);
      if (prev) emit(prev.i, prev.row, prev.fromNode, prev.links, cm.h, col);
      if (col === -1) {
        col = firstFree();
        lanes[col] = { h: cm.h, c: colorSeq++, o: null };
      }
      const color = lanes[col].c;
      // Other lanes waiting for this commit converge here.
      for (let k = 0; k < lanes.length; k++) if (k !== col && lanes[k] && lanes[k].h === cm.h) lanes[k] = null;

      const fromNode = new Set();
      const links = [];
      if (cm.p.length === 0) {
        lanes[col] = null;
      } else {
        lanes[col] = { h: cm.p[0], c: color, o: cm.h };
        fromNode.add(col);
        for (let j = 1; j < cm.p.length; j++) {
          const ph = cm.p[j];
          if (ph === cm.p[0]) continue;
          let k = findLane(ph);
          if (k === -1) {
            k = firstFree();
            lanes[k] = { h: ph, c: colorSeq++, o: cm.h };
            fromNode.add(k);
          } else if (lanes[k].pending) {
            lanes[k] = { h: ph, c: lanes[k].c, o: cm.h };
            fromNode.add(k);
          } else {
            links.push(k);
          }
        }
      }
      while (lanes.length && !lanes[lanes.length - 1]) lanes.pop();

      const row = { col, color, segs: null };
      rows[i] = row;
      prev = { i, row, fromNode, links };
      maxLanes = Math.max(maxLanes, lanes.length, col + 1);
    }
    if (prev) emit(prev.i, prev.row, prev.fromNode, prev.links, null, -1);

    return { rows, maxLanes, index };
  }

  if (typeof module !== 'undefined' && module.exports) module.exports = { computeLayout };
  else root.ForkLayout = { computeLayout };
})(typeof self !== 'undefined' ? self : this);
