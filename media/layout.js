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

    for (let i = 0; i < commits.length; i++) {
      const cm = commits[i];
      let col = findLane(cm.h);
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

      rows[i] = {
        col,
        color,
        after: lanes.map((l) => (l ? { h: l.h, c: l.c, o: l.o, pending: !!l.pending } : null)),
        fromNode,
        links,
      };
      maxLanes = Math.max(maxLanes, lanes.length, col + 1);
    }

    // Second pass: turn the lane state into drawable segments.
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const next = rows[i + 1];
      const nextH = next ? commits[i + 1].h : null;
      const segs = [];
      const endX = (k, l) => (next && l.h === nextH ? next.col : k);
      row.after.forEach((l, k) => {
        if (!l || l.pending) return;
        const x1 = row.fromNode.has(k) ? row.col : k;
        segs.push({ x1, x2: endX(k, l), c: l.c, from: row.fromNode.has(k) ? commits[i].h : l.o, to: l.h, tail: !next });
      });
      for (const k of row.links) {
        const l = row.after[k];
        segs.push({ x1: row.col, x2: endX(k, l), c: l.c, from: commits[i].h, to: l.h, tail: !next });
      }
      row.segs = segs;
      delete row.after;
      delete row.fromNode;
      delete row.links;
    }

    return { rows, maxLanes, index };
  }

  if (typeof module !== 'undefined' && module.exports) module.exports = { computeLayout };
  else root.ForkLayout = { computeLayout };
})(typeof self !== 'undefined' ? self : this);
