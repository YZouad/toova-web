/**
 * Rectangle decomposition: stack overlapping row/column runs into solid
 * rectangles, emit one centerline through each rectangle's middle.
 */

import { estimateStrokeThickness } from './wallMask';
import type { BinaryMask, PixelSegment } from './types';

function idx(w: number, x: number, y: number): number {
  return y * w + x;
}

function segLen(s: PixelSegment): number {
  return Math.hypot(s.x1 - s.x0, s.y1 - s.y0);
}

function localSupport(seg: PixelSegment, wall: BinaryMask): number {
  const steps = Math.max(4, Math.floor(segLen(seg)));
  let on = 0;
  let total = 0;
  const { width: w, height: h, data } = wall;
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    const x = Math.round(seg.x0 + (seg.x1 - seg.x0) * t);
    const y = Math.round(seg.y0 + (seg.y1 - seg.y0) * t);
    if (x < 0 || y < 0 || x >= w || y >= h) continue;
    total += 1;
    if (data[y * w + x]) on += 1;
  }
  return total > 0 ? on / total : 0;
}

/** Ink support along a centreline between two collinear segments. */
function corridorSupport(
  wall: BinaryMask,
  axis: 'h' | 'v',
  fixed: number,
  lo: number,
  hi: number,
): number {
  const steps = Math.max(2, Math.floor(hi - lo));
  let on = 0;
  let total = 0;
  const { width: w, height: h, data } = wall;
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    const along = lo + (hi - lo) * t;
    const x = Math.round(axis === 'h' ? along : fixed);
    const y = Math.round(axis === 'h' ? fixed : along);
    if (x < 0 || y < 0 || x >= w || y >= h) continue;
    total += 1;
    if (data[y * w + x]) on += 1;
  }
  return total > 0 ? on / total : 0;
}

type Interval = { a: number; b: number };

function rowRuns(data: Uint8Array, w: number, y: number, minLen: number): Interval[] {
  const runs: Interval[] = [];
  let x0 = -1;
  for (let x = 0; x <= w; x += 1) {
    const on = x < w && data[y * w + x]!;
    if (on && x0 < 0) x0 = x;
    if ((!on || x === w) && x0 >= 0) {
      const x1 = x - 1;
      if (x1 - x0 + 1 >= minLen) runs.push({ a: x0, b: x1 });
      x0 = -1;
    }
  }
  return runs;
}

function colRuns(data: Uint8Array, w: number, h: number, x: number, minLen: number): Interval[] {
  const runs: Interval[] = [];
  let y0 = -1;
  for (let y = 0; y <= h; y += 1) {
    const on = y < h && data[idx(w, x, y)]!;
    if (on && y0 < 0) y0 = y;
    if ((!on || y === h) && y0 >= 0) {
      const y1 = y - 1;
      if (y1 - y0 + 1 >= minLen) runs.push({ a: y0, b: y1 });
      y0 = -1;
    }
  }
  return runs;
}

function intervalsOverlap(a: Interval, b: Interval, gapTol: number): boolean {
  return a.a <= b.b + gapTol && b.a <= a.b + gapTol;
}

/** Fraction of [lo,hi] covered by overlapping intervals. */
function coverageOfSpan(lo: number, hi: number, intervals: Interval[]): number {
  const span = hi - lo + 1;
  if (span <= 0) return 0;
  let covered = 0;
  for (let p = lo; p <= hi; p += 1) {
    if (intervals.some((iv) => p >= iv.a && p <= iv.b)) covered += 1;
  }
  return covered / span;
}

/**
 * Horizontal walls: grow a row-run downward only while next rows cover ≥80% of
 * the current span; cap thickness at 2.5× the measured stroke. Emit one H
 * centerline per rectangle when along-axis span ≥ 3× thickness.
 */
function horizontalRectangles(mask: BinaryMask, thickness: number): PixelSegment[] {
  const { width: w, height: h, data } = mask;
  const minPixel = Math.max(2, Math.ceil(thickness * 0.5));
  const gapTol = Math.max(1, Math.ceil(thickness * 0.25));
  const minAlong = Math.max(4, Math.ceil(thickness * 3));
  const maxThick = Math.max(thickness + 2, Math.ceil(thickness * 2.5));
  const minCoverage = 0.8;

  const used = new Uint8Array(w * h);
  const segments: PixelSegment[] = [];

  for (let y = 0; y < h; y += 1) {
    const runs = rowRuns(data, w, y, minPixel);
    for (const run of runs) {
      let claimed = 0;
      let total = 0;
      for (let x = run.a; x <= run.b; x += 1) {
        total += 1;
        if (used[idx(w, x, y)]) claimed += 1;
      }
      if (claimed / total > 0.5) continue;

      // Seed span stays fixed — we do not expand into perpendicular walls.
      const seedLo = run.a;
      const seedHi = run.b;
      let y0 = y;
      let y1 = y;

      for (let ny = y + 1; ny < h; ny += 1) {
        if (ny - y0 + 1 > maxThick) break;
        const nextRuns = rowRuns(data, w, ny, minPixel).filter((r) =>
          intervalsOverlap({ a: seedLo, b: seedHi }, r, gapTol),
        );
        if (!nextRuns.length) break;
        if (coverageOfSpan(seedLo, seedHi, nextRuns) < minCoverage) break;
        // Stop if the next row only covers via short side stubs (T-junction),
        // not a full-thickness continuation of the wall.
        const longest = Math.max(...nextRuns.map((r) => r.b - r.a + 1));
        if (longest < (seedHi - seedLo + 1) * 0.5) break;
        y1 = ny;
      }

      const thick = y1 - y0 + 1;
      const along = seedHi - seedLo + 1;
      if (along < minAlong) continue;
      if (thick > along * 0.75 && along < thickness * 6) continue;

      for (let yy = y0; yy <= y1; yy += 1) {
        for (let xx = seedLo; xx <= seedHi; xx += 1) {
          if (data[idx(w, xx, yy)]) used[idx(w, xx, yy)] = 1;
        }
      }

      const yMid = (y0 + y1) / 2;
      segments.push({
        x0: seedLo,
        x1: seedHi,
        y0: yMid,
        y1: yMid,
        thickness: thick,
      });
    }
  }
  return segments;
}

function verticalRectangles(mask: BinaryMask, thickness: number): PixelSegment[] {
  const { width: w, height: h, data } = mask;
  const minPixel = Math.max(2, Math.ceil(thickness * 0.5));
  const gapTol = Math.max(1, Math.ceil(thickness * 0.25));
  const minAlong = Math.max(4, Math.ceil(thickness * 3));
  const maxThick = Math.max(thickness + 2, Math.ceil(thickness * 2.5));
  const minCoverage = 0.8;

  const used = new Uint8Array(w * h);
  const segments: PixelSegment[] = [];

  for (let x = 0; x < w; x += 1) {
    const runs = colRuns(data, w, h, x, minPixel);
    for (const run of runs) {
      let claimed = 0;
      let total = 0;
      for (let y = run.a; y <= run.b; y += 1) {
        total += 1;
        if (used[idx(w, x, y)]) claimed += 1;
      }
      if (claimed / total > 0.5) continue;

      const seedLo = run.a;
      const seedHi = run.b;
      let x0 = x;
      let x1 = x;

      for (let nx = x + 1; nx < w; nx += 1) {
        if (nx - x0 + 1 > maxThick) break;
        const nextRuns = colRuns(data, w, h, nx, minPixel).filter((r) =>
          intervalsOverlap({ a: seedLo, b: seedHi }, r, gapTol),
        );
        if (!nextRuns.length) break;
        if (coverageOfSpan(seedLo, seedHi, nextRuns) < minCoverage) break;
        const longest = Math.max(...nextRuns.map((r) => r.b - r.a + 1));
        if (longest < (seedHi - seedLo + 1) * 0.5) break;
        x1 = nx;
      }

      const thick = x1 - x0 + 1;
      const along = seedHi - seedLo + 1;
      if (along < minAlong) continue;
      if (thick > along * 0.75 && along < thickness * 6) continue;

      for (let xx = x0; xx <= x1; xx += 1) {
        for (let yy = seedLo; yy <= seedHi; yy += 1) {
          if (data[idx(w, xx, yy)]) used[idx(w, xx, yy)] = 1;
        }
      }

      const xMid = (x0 + x1) / 2;
      segments.push({
        x0: xMid,
        x1: xMid,
        y0: seedLo,
        y1: seedHi,
        thickness: thick,
      });
    }
  }
  return segments;
}

/**
 * Second pass: keep short full-thickness pieces that sit on an accepted wall's
 * axis line or touch a perpendicular wall (piers between openings).
 */
function shortAxisPieces(
  mask: BinaryMask,
  thickness: number,
  accepted: PixelSegment[],
  covered: Uint8Array,
): PixelSegment[] {
  const { width: w, height: h, data } = mask;
  const minPixel = Math.max(2, Math.ceil(thickness * 0.5));
  const minAlong = Math.max(4, Math.ceil(thickness * 3));
  const minShort = Math.max(3, Math.ceil(thickness * 0.75));
  const maxThick = Math.max(thickness + 2, Math.ceil(thickness * 2.5));
  const axisTol = Math.max(2, thickness);
  const out: PixelSegment[] = [];

  const acceptedH = accepted.filter((s) => Math.abs(s.y0 - s.y1) < 1);
  const acceptedV = accepted.filter((s) => Math.abs(s.x0 - s.x1) < 1);

  // Short horizontals (including stubs whose long seed was partly covered by a
  // perpendicular wall in the main pass).
  const usedH = new Uint8Array(w * h);
  for (let y = 0; y < h; y += 1) {
    for (const run of rowRuns(data, w, y, minShort)) {
      const along = run.b - run.a + 1;
      let uncovered = 0;
      let claimed = 0;
      for (let x = run.a; x <= run.b; x += 1) {
        if (covered[idx(w, x, y)] || usedH[idx(w, x, y)]) claimed += 1;
        else uncovered += 1;
      }
      // Skip if still long enough that the main pass should have taken it, or
      // if almost nothing remains uncovered.
      if (uncovered >= minAlong) continue;
      if (uncovered < minShort) continue;
      if (claimed / along > 0.85) continue;

      let y0 = y;
      let y1 = y;
      for (let ny = y + 1; ny < h && ny - y0 + 1 <= maxThick; ny += 1) {
        const next = rowRuns(data, w, ny, minShort).filter((r) =>
          intervalsOverlap(run, r, 1),
        );
        if (coverageOfSpan(run.a, run.b, next) < 0.8) break;
        y1 = ny;
      }
      const thick = y1 - y0 + 1;
      if (thick < thickness * 0.5 || thick > maxThick) continue;
      // Reject vertical-wall cross-sections mistaken for short horizontals.
      if (thick > along * 0.75) continue;
      const yMid = (y0 + y1) / 2;

      const onAcceptedAxis = acceptedH.some(
        (s) => Math.abs((s.y0 + s.y1) / 2 - yMid) <= axisTol,
      );
      const touchesVert = acceptedV.some((s) => {
        const vx = (s.x0 + s.x1) / 2;
        const vy0 = Math.min(s.y0, s.y1);
        const vy1 = Math.max(s.y0, s.y1);
        // Must sit at a vertical end (pier), not a row through the vertical body.
        const atEnd =
          Math.abs(yMid - vy0) <= axisTol * 2 || Math.abs(yMid - vy1) <= axisTol * 2;
        const extendsOut = run.a < vx - axisTol || run.b > vx + axisTol;
        return (
          atEnd &&
          extendsOut &&
          yMid >= vy0 - axisTol &&
          yMid <= vy1 + axisTol &&
          (Math.abs(vx - run.a) <= axisTol * 2 || Math.abs(vx - run.b) <= axisTol * 2)
        );
      });
      if (!onAcceptedAxis && !touchesVert) continue;

      for (let yy = y0; yy <= y1; yy += 1) {
        for (let xx = run.a; xx <= run.b; xx += 1) {
          if (data[idx(w, xx, yy)]) {
            usedH[idx(w, xx, yy)] = 1;
            covered[idx(w, xx, yy)] = 1;
          }
        }
      }
      out.push({ x0: run.a, x1: run.b, y0: yMid, y1: yMid, thickness: thick });
    }
  }

  // Short verticals (including stubs partly covered by a horizontal wall).
  const usedV = new Uint8Array(w * h);
  for (let x = 0; x < w; x += 1) {
    for (const run of colRuns(data, w, h, x, minShort)) {
      const along = run.b - run.a + 1;
      let uncovered = 0;
      let claimed = 0;
      for (let y = run.a; y <= run.b; y += 1) {
        if (covered[idx(w, x, y)] || usedV[idx(w, x, y)]) claimed += 1;
        else uncovered += 1;
      }
      if (uncovered >= minAlong) continue;
      if (uncovered < minShort) continue;
      if (claimed / along > 0.85) continue;

      let x0 = x;
      let x1 = x;
      for (let nx = x + 1; nx < w && nx - x0 + 1 <= maxThick; nx += 1) {
        const next = colRuns(data, w, h, nx, minShort).filter((r) =>
          intervalsOverlap(run, r, 1),
        );
        if (coverageOfSpan(run.a, run.b, next) < 0.8) break;
        x1 = nx;
      }
      const thick = x1 - x0 + 1;
      if (thick < thickness * 0.5 || thick > maxThick) continue;
      if (thick > along * 0.75) continue;
      const xMid = (x0 + x1) / 2;

      const onAcceptedAxis = acceptedV.some(
        (s) => Math.abs((s.x0 + s.x1) / 2 - xMid) <= axisTol,
      );
      const touchesHoriz = acceptedH.some((s) => {
        const hy = (s.y0 + s.y1) / 2;
        const hx0 = Math.min(s.x0, s.x1);
        const hx1 = Math.max(s.x0, s.x1);
        const atEnd =
          Math.abs(xMid - hx0) <= axisTol * 2 || Math.abs(xMid - hx1) <= axisTol * 2;
        const extendsOut = run.a < hy - axisTol || run.b > hy + axisTol;
        return (
          atEnd &&
          extendsOut &&
          xMid >= hx0 - axisTol &&
          xMid <= hx1 + axisTol &&
          (Math.abs(hy - run.a) <= axisTol * 2 || Math.abs(hy - run.b) <= axisTol * 2)
        );
      });
      if (!onAcceptedAxis && !touchesHoriz) continue;

      for (let xx = x0; xx <= x1; xx += 1) {
        for (let yy = run.a; yy <= run.b; yy += 1) {
          if (data[idx(w, xx, yy)]) {
            usedV[idx(w, xx, yy)] = 1;
            covered[idx(w, xx, yy)] = 1;
          }
        }
      }
      out.push({ x0: xMid, x1: xMid, y0: run.a, y1: run.b, thickness: thick });
    }
  }

  return out;
}

/** Mark covered using the segment's own measured thickness (not global half). */
function coveredBySegment(covered: Uint8Array, mask: BinaryMask, s: PixelSegment): void {
  const { width: w } = mask;
  const horiz = Math.abs(s.y0 - s.y1) < 1;
  const vert = Math.abs(s.x0 - s.x1) < 1;
  const half = Math.max(1, (s.thickness ?? 4) / 2);
  const xmin = Math.floor(Math.min(s.x0, s.x1) - (vert ? half : 0));
  const xmax = Math.ceil(Math.max(s.x0, s.x1) + (vert ? half : 0));
  const ymin = Math.floor(Math.min(s.y0, s.y1) - (horiz ? half : 0));
  const ymax = Math.ceil(Math.max(s.y0, s.y1) + (horiz ? half : 0));
  for (let y = Math.max(0, ymin); y < Math.min(mask.height, ymax + 1); y += 1) {
    for (let x = Math.max(0, xmin); x < Math.min(mask.width, xmax + 1); x += 1) {
      if (horiz) {
        const cy = (s.y0 + s.y1) / 2;
        if (
          x >= Math.min(s.x0, s.x1) &&
          x <= Math.max(s.x0, s.x1) &&
          Math.abs(y - cy) <= half
        ) {
          covered[idx(w, x, y)] = 1;
        }
      } else if (vert) {
        const cx = (s.x0 + s.x1) / 2;
        if (
          y >= Math.min(s.y0, s.y1) &&
          y <= Math.max(s.y0, s.y1) &&
          Math.abs(x - cx) <= half
        ) {
          covered[idx(w, x, y)] = 1;
        }
      }
    }
  }
}

function touchesAccepted(
  s: PixelSegment,
  accepted: PixelSegment[],
  pad: number,
): boolean {
  const sx0 = Math.min(s.x0, s.x1) - pad;
  const sx1 = Math.max(s.x0, s.x1) + pad;
  const sy0 = Math.min(s.y0, s.y1) - pad;
  const sy1 = Math.max(s.y0, s.y1) + pad;
  for (const a of accepted) {
    const ax0 = Math.min(a.x0, a.x1);
    const ax1 = Math.max(a.x0, a.x1);
    const ay0 = Math.min(a.y0, a.y1);
    const ay1 = Math.max(a.y0, a.y1);
    if (sx0 <= ax1 && sx1 >= ax0 && sy0 <= ay1 && sy1 >= ay0) return true;
  }
  return false;
}

function diagonalLeftovers(
  mask: BinaryMask,
  covered: Uint8Array,
  minLen: number,
  accepted: PixelSegment[],
): PixelSegment[] {
  const { width: w, height: h, data } = mask;
  const visited = new Uint8Array(data.length);
  const segments: PixelSegment[] = [];
  const neighbors = [
    [-1, 0],
    [1, 0],
    [0, -1],
    [0, 1],
    [-1, -1],
    [1, 1],
    [-1, 1],
    [1, -1],
  ];
  const touchPad = Math.max(2, Math.ceil(minLen / 6));

  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const i = idx(w, x, y);
      if (!data[i] || covered[i] || visited[i]) continue;
      const stack = [[x, y]];
      visited[i] = 1;
      let minX = x;
      let maxX = x;
      let minY = y;
      let maxY = y;
      let count = 0;

      while (stack.length) {
        const [cx, cy] = stack.pop()!;
        count += 1;
        minX = Math.min(minX, cx);
        maxX = Math.max(maxX, cx);
        minY = Math.min(minY, cy);
        maxY = Math.max(maxY, cy);
        for (const [dx, dy] of neighbors) {
          const nx = cx + dx;
          const ny = cy + dy;
          if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
          const ni = idx(w, nx, ny);
          if (!data[ni] || covered[ni] || visited[ni]) continue;
          visited[ni] = 1;
          stack.push([nx, ny]);
        }
      }

      if (count < minLen) continue;
      const bw = maxX - minX + 1;
      const bh = maxY - minY + 1;
      const aspect = Math.max(bw, bh) / Math.max(1, Math.min(bw, bh));
      if (aspect < 2.5) continue;
      // Prefer axis-aligned leftovers as H/V; reject thick blobs (runaway CCs).
      const maxLeftoverThick = Math.max(8, Math.ceil(minLen / 3) * 2.5);
      let cand: PixelSegment | null = null;
      if (bh <= 3 || (bw / bh >= 3 && bh <= maxLeftoverThick)) {
        cand = {
          x0: minX,
          x1: maxX,
          y0: (minY + maxY) / 2,
          y1: (minY + maxY) / 2,
          thickness: bh,
          confidence: 0.55,
        };
      } else if (bw <= 3 || (bh / bw >= 3 && bw <= maxLeftoverThick)) {
        cand = {
          x0: (minX + maxX) / 2,
          x1: (minX + maxX) / 2,
          y0: minY,
          y1: maxY,
          thickness: bw,
          confidence: 0.55,
        };
      }
      // Discard edge-sliver leftovers that touch an already-accepted wall.
      if (cand && !touchesAccepted(cand, accepted, touchPad)) {
        segments.push(cand);
      }
    }
  }
  return segments;
}

function preferAxis(a: PixelSegment, b: PixelSegment, axis: 'h' | 'v'): number {
  const aLen = segLen(a);
  const bLen = segLen(b);
  const aThick = a.thickness ?? 0;
  const bThick = b.thickness ?? 0;
  // Prefer thicker; on a tie prefer longer.
  if (aThick !== bThick) return aThick > bThick ? (axis === 'h' ? a.y0 : a.x0) : axis === 'h' ? b.y0 : b.x0;
  return aLen >= bLen ? (axis === 'h' ? a.y0 : a.x0) : axis === 'h' ? b.y0 : b.x0;
}

function mergeCollinear(
  segments: PixelSegment[],
  thickness: number,
  wall: BinaryMask,
): PixelSegment[] {
  const tol = Math.max(thickness / 2, 2);
  const gapTol = Math.max(2, thickness * 0.5);

  const horiz = segments.filter((s) => Math.abs(s.y0 - s.y1) < 1 && Math.abs(s.x0 - s.x1) >= 1);
  const vert = segments.filter((s) => Math.abs(s.x0 - s.x1) < 1 && Math.abs(s.y0 - s.y1) >= 1);
  const diag = segments.filter((s) => !horiz.includes(s) && !vert.includes(s));

  const mergeAxis = (list: PixelSegment[], axis: 'h' | 'v'): PixelSegment[] => {
    list.sort((a, b) =>
      axis === 'h' ? a.y0 - b.y0 || a.x0 - b.x0 : a.x0 - b.x0 || a.y0 - b.y0,
    );
    const merged: PixelSegment[] = [];
    for (const s of list) {
      let found = false;
      for (let i = 0; i < merged.length; i += 1) {
        const m = merged[i]!;
        const sameLine =
          axis === 'h' ? Math.abs(m.y0 - s.y0) <= tol : Math.abs(m.x0 - s.x0) <= tol;
        if (!sameLine) continue;
        const mLo = axis === 'h' ? Math.min(m.x0, m.x1) : Math.min(m.y0, m.y1);
        const mHi = axis === 'h' ? Math.max(m.x0, m.x1) : Math.max(m.y0, m.y1);
        const sLo = axis === 'h' ? Math.min(s.x0, s.x1) : Math.min(s.y0, s.y1);
        const sHi = axis === 'h' ? Math.max(s.x0, s.x1) : Math.max(s.y0, s.y1);
        const gap = Math.max(0, Math.max(sLo - mHi, mLo - sHi));
        const touching = sLo <= mHi + gapTol && sHi >= mLo - gapTol;
        const fixed = preferAxis(m, s, axis);
        // Ink-supported merge: join collinear pieces whenever the corridor is solid.
        const inkOk =
          gap <= 1 ||
          corridorSupport(
            wall,
            axis,
            fixed,
            Math.min(mHi, sHi) + 1,
            Math.max(mLo, sLo) - 1,
          ) >= 0.9;
        if (!touching && !inkOk) continue;

        const lo = Math.min(mLo, sLo);
        const hi = Math.max(mHi, sHi);
        const thick = Math.max(m.thickness ?? 0, s.thickness ?? 0);
        const candidate: PixelSegment =
          axis === 'h'
            ? { x0: lo, x1: hi, y0: fixed, y1: fixed, thickness: thick }
            : { x0: fixed, x1: fixed, y0: lo, y1: hi, thickness: thick };
        const bestIn = Math.max(localSupport(m, wall), localSupport(s, wall));
        if (localSupport(candidate, wall) + 0.02 < bestIn) continue;
        merged[i] = candidate;
        found = true;
        break;
      }
      if (!found) merged.push({ ...s });
    }
    return merged;
  };

  return [...mergeAxis(horiz, 'h'), ...mergeAxis(vert, 'v'), ...diag];
}

/** Collapse parallel double-traced edges of the same thick wall into one centerline. */
function mergeParallelDuplicates(
  segments: PixelSegment[],
  thickness: number,
  wall: BinaryMask,
): PixelSegment[] {
  const sepTol = Math.max(thickness * 1.25, 4);
  const overlapMin = 0.5;

  const mergeAxis = (list: PixelSegment[], axis: 'h' | 'v'): PixelSegment[] => {
    const out: PixelSegment[] = [];
    const used = new Uint8Array(list.length);
    for (let i = 0; i < list.length; i += 1) {
      if (used[i]) continue;
      let cur = { ...list[i]! };
      used[i] = 1;
      let changed = true;
      while (changed) {
        changed = false;
        for (let j = 0; j < list.length; j += 1) {
          if (used[j]) continue;
          const o = list[j]!;
          const curAxis = axis === 'h' ? (cur.y0 + cur.y1) / 2 : (cur.x0 + cur.x1) / 2;
          const oAxis = axis === 'h' ? (o.y0 + o.y1) / 2 : (o.x0 + o.x1) / 2;
          const sep = Math.abs(curAxis - oAxis);
          if (sep > sepTol || sep < 0.5) continue;
          const curLo = axis === 'h' ? Math.min(cur.x0, cur.x1) : Math.min(cur.y0, cur.y1);
          const curHi = axis === 'h' ? Math.max(cur.x0, cur.x1) : Math.max(cur.y0, cur.y1);
          const oLo = axis === 'h' ? Math.min(o.x0, o.x1) : Math.min(o.y0, o.y1);
          const oHi = axis === 'h' ? Math.max(o.x0, o.x1) : Math.max(o.y0, o.y1);
          const overlap = Math.min(curHi, oHi) - Math.max(curLo, oLo);
          const minSpan = Math.min(curHi - curLo, oHi - oLo);
          if (overlap < minSpan * overlapMin) continue;

          const curT = cur.thickness ?? thickness;
          const oT = o.thickness ?? thickness;
          // Clear space between faces: absorb a parallel frame into a thicker wall
          // when the gap between faces is under one wall thickness (counter vanity).
          const faceGap = sep - (curT + oT) / 2;
          const absorbFrame =
            overlap >= minSpan * 0.8 &&
            faceGap >= 0 &&
            faceGap < Math.max(curT, oT) &&
            Math.max(curT, oT) >= Math.min(curT, oT) * 1.2;

          const lo = Math.min(curLo, oLo);
          const hi = Math.max(curHi, oHi);
          // Keep the thicker/longer segment's axis — never average with a sliver.
          const mid = preferAxis(cur, o, axis);
          const thick = absorbFrame
            ? Math.max(curT, oT)
            : Math.max(curT, oT, sep + 1) || thickness;
          const candidate: PixelSegment =
            axis === 'h'
              ? { x0: lo, x1: hi, y0: mid, y1: mid, thickness: thick }
              : { x0: mid, x1: mid, y0: lo, y1: hi, thickness: thick };
          if (!absorbFrame) {
            const bestIn = Math.max(localSupport(cur, wall), localSupport(o, wall));
            if (localSupport(candidate, wall) + 0.02 < bestIn) continue;
          }
          cur = candidate;
          used[j] = 1;
          changed = true;
        }
      }
      out.push(cur);
    }
    return out;
  };

  const horiz = segments.filter((s) => Math.abs(s.y0 - s.y1) < 1);
  const vert = segments.filter((s) => Math.abs(s.x0 - s.x1) < 1);
  const other = segments.filter(
    (s) => Math.abs(s.y0 - s.y1) >= 1 && Math.abs(s.x0 - s.x1) >= 1,
  );
  return [...mergeAxis(horiz, 'h'), ...mergeAxis(vert, 'v'), ...other];
}

/**
 * Pair parallel double-outline (hatched) walls into one mid-axis wall when they
 * share ≥80% overlap, a consistent separation, and ink between them.
 */
function pairHatchedOutlines(
  segments: PixelSegment[],
  wall: BinaryMask,
  thickness: number,
): PixelSegment[] {
  const sepMin = Math.max(thickness * 0.8, 4);
  const sepMax = Math.max(thickness * 4, 20);
  const overlapMin = 0.8;

  const minPairLen = Math.max(8, thickness * 3);
  const pairAxis = (list: PixelSegment[], axis: 'h' | 'v'): PixelSegment[] => {
    const used = new Uint8Array(list.length);
    const out: PixelSegment[] = [];
    for (let i = 0; i < list.length; i += 1) {
      if (used[i]) continue;
      const a = list[i]!;
      const aAxis = axis === 'h' ? (a.y0 + a.y1) / 2 : (a.x0 + a.x1) / 2;
      const aLo = axis === 'h' ? Math.min(a.x0, a.x1) : Math.min(a.y0, a.y1);
      const aHi = axis === 'h' ? Math.max(a.x0, a.x1) : Math.max(a.y0, a.y1);
      if (aHi - aLo < minPairLen) {
        out.push(a);
        used[i] = 1;
        continue;
      }
      let bestJ = -1;
      let bestSep = Infinity;
      for (let j = i + 1; j < list.length; j += 1) {
        if (used[j]) continue;
        const b = list[j]!;
        const bAxis = axis === 'h' ? (b.y0 + b.y1) / 2 : (b.x0 + b.x1) / 2;
        const sep = Math.abs(aAxis - bAxis);
        if (sep < sepMin || sep > sepMax) continue;
        const bLo = axis === 'h' ? Math.min(b.x0, b.x1) : Math.min(b.y0, b.y1);
        const bHi = axis === 'h' ? Math.max(b.x0, b.x1) : Math.max(b.y0, b.y1);
        if (bHi - bLo < minPairLen) continue;
        const overlap = Math.min(aHi, bHi) - Math.max(aLo, bLo);
        const minSpan = Math.min(aHi - aLo, bHi - bLo);
        if (overlap < minSpan * overlapMin) continue;
        // Hatch fill between outlines — not empty, not a solid thick wall.
        const mid = (aAxis + bAxis) / 2;
        const lo = Math.max(aLo, bLo);
        const hi = Math.min(aHi, bHi);
        const between = corridorSupport(wall, axis, mid, lo, hi);
        if (between < 0.35 || between >= 0.9) continue;
        if (sep < bestSep) {
          bestSep = sep;
          bestJ = j;
        }
      }
      if (bestJ >= 0) {
        const b = list[bestJ]!;
        const bAxis = axis === 'h' ? (b.y0 + b.y1) / 2 : (b.x0 + b.x1) / 2;
        const bLo = axis === 'h' ? Math.min(b.x0, b.x1) : Math.min(b.y0, b.y1);
        const bHi = axis === 'h' ? Math.max(b.x0, b.x1) : Math.max(b.y0, b.y1);
        const mid = (aAxis + bAxis) / 2;
        const lo = Math.min(aLo, bLo);
        const hi = Math.max(aHi, bHi);
        const thick = Math.max(a.thickness ?? 0, b.thickness ?? 0, bestSep);
        out.push(
          axis === 'h'
            ? { x0: lo, x1: hi, y0: mid, y1: mid, thickness: thick }
            : { x0: mid, x1: mid, y0: lo, y1: hi, thickness: thick },
        );
        used[i] = 1;
        used[bestJ] = 1;
      } else {
        out.push(a);
        used[i] = 1;
      }
    }
    return out;
  };

  const horiz = segments.filter((s) => Math.abs(s.y0 - s.y1) < 1);
  const vert = segments.filter((s) => Math.abs(s.x0 - s.x1) < 1);
  const other = segments.filter(
    (s) => Math.abs(s.y0 - s.y1) >= 1 && Math.abs(s.x0 - s.x1) >= 1,
  );
  return [...pairAxis(horiz, 'h'), ...pairAxis(vert, 'v'), ...other];
}

export function vectorizeWalls(wall: BinaryMask, thicknessHint?: number): PixelSegment[] {
  const thickness = Math.max(2, thicknessHint ?? estimateStrokeThickness(wall));
  const minLen = Math.max(4, thickness * 3);

  // Prefer the longer axis first so a thick wall is claimed as one rectangle.
  const horiz = horizontalRectangles(wall, thickness);
  const covered = new Uint8Array(wall.data.length);
  for (const s of horiz) coveredBySegment(covered, wall, s);

  // Mask already-covered pixels for the vertical pass.
  const remainData = wall.data.slice();
  for (let i = 0; i < remainData.length; i += 1) {
    if (covered[i]) remainData[i] = 0;
  }
  const remainMask: BinaryMask = { width: wall.width, height: wall.height, data: remainData };
  const vert = verticalRectangles(remainMask, thickness);
  for (const s of vert) coveredBySegment(covered, wall, s);

  const accepted = [...horiz, ...vert];

  // Short piers between openings (shorter than 3× thickness).
  const shorts = shortAxisPieces(wall, thickness, accepted, covered);

  const diags = diagonalLeftovers(wall, covered, minLen, accepted);

  let all = mergeCollinear([...horiz, ...vert, ...shorts, ...diags], thickness, wall);
  all = mergeParallelDuplicates(all, thickness, wall);
  all = pairHatchedOutlines(all, wall, thickness);
  // Keep short pier pieces that survived the second pass.
  const shortMin = Math.max(3, thickness * 0.75);
  all = all.filter((s) => {
    const len = segLen(s);
    if (len >= minLen * 0.85) return true;
    return len >= shortMin && (s.thickness ?? 0) >= thickness * 0.5;
  });
  for (const s of all) {
    if (s.thickness == null) s.thickness = thickness;
  }
  // Never emit a centerline that does not sit on wall ink.
  all = all.filter((s) => localSupport(s, wall) >= 0.8);
  return all;
}
