/**
 * Wall graph: bounded axis snap, T-junction extension, gap candidates between
 * real walls only, wall-mask support filter.
 */

import type { BinaryMask, PixelGap, PixelGraph, PixelSegment } from './types';

function isHorizontal(s: PixelSegment): boolean {
  return Math.abs(s.y0 - s.y1) < 2;
}

function isVertical(s: PixelSegment): boolean {
  return Math.abs(s.x0 - s.x1) < 2;
}

function segLen(s: PixelSegment): number {
  return Math.hypot(s.x1 - s.x0, s.y1 - s.y0);
}

function median(nums: number[]): number {
  if (!nums.length) return 4;
  const s = [...nums].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

function clusterValues(values: number[], snapPx: number): number[] {
  const sorted = [...values].sort((a, b) => a - b);
  const centers: number[] = [];
  for (const v of sorted) {
    const near = centers.find((c) => Math.abs(c - v) <= snapPx);
    if (near !== undefined) {
      const i = centers.indexOf(near);
      centers[i] = (near * 2 + v) / 3;
    } else {
      centers.push(v);
    }
  }
  return centers;
}

function snapToCluster(v: number, centers: number[], maxMove: number): number {
  let best = v;
  let dMin = Infinity;
  for (const c of centers) {
    const d = Math.abs(c - v);
    if (d < dMin) {
      dMin = d;
      best = c;
    }
  }
  if (dMin > maxMove) return v;
  return best;
}

/**
 * Snap only the axis position. Endpoints stay put — they move only via
 * extendTowardPerpendicular onto a wall that actually reaches that point.
 */
function snapSegmentBounded(
  s: PixelSegment,
  xClusters: number[],
  yClusters: number[],
): PixelSegment {
  const maxMove = Math.max(1, (s.thickness ?? 4) / 2);
  if (isHorizontal(s)) {
    const y = snapToCluster((s.y0 + s.y1) / 2, yClusters, maxMove);
    return { ...s, y0: y, y1: y };
  }
  if (isVertical(s)) {
    const x = snapToCluster((s.x0 + s.x1) / 2, xClusters, maxMove);
    return { ...s, x0: x, x1: x };
  }
  return { ...s };
}

interface Junction {
  x: number;
  y: number;
}

function segmentIntersection(a: PixelSegment, b: PixelSegment): { x: number; y: number } | null {
  const ah = isHorizontal(a);
  const av = isVertical(a);
  const bh = isHorizontal(b);
  const bv = isVertical(b);
  if (ah && bv) {
    const y = a.y0;
    const x = b.x0;
    if (
      x >= Math.min(a.x0, a.x1) - 1 &&
      x <= Math.max(a.x0, a.x1) + 1 &&
      y >= Math.min(b.y0, b.y1) - 1 &&
      y <= Math.max(b.y0, b.y1) + 1
    ) {
      return { x, y };
    }
  }
  if (av && bh) {
    const x = a.x0;
    const y = b.y0;
    if (
      y >= Math.min(a.y0, a.y1) - 1 &&
      y <= Math.max(a.y0, a.y1) + 1 &&
      x >= Math.min(b.x0, b.x1) - 1 &&
      x <= Math.max(b.x0, b.x1) + 1
    ) {
      return { x, y };
    }
  }
  return null;
}

function collectJunctions(segments: PixelSegment[], snapPx: number): Junction[] {
  const junctions: Junction[] = [];
  const add = (x: number, y: number) => {
    const j = junctions.find((p) => Math.hypot(p.x - x, p.y - y) <= snapPx);
    if (!j) junctions.push({ x, y });
  };
  for (const s of segments) {
    add(s.x0, s.y0);
    add(s.x1, s.y1);
  }
  for (let i = 0; i < segments.length; i += 1) {
    for (let j = i + 1; j < segments.length; j += 1) {
      const pt = segmentIntersection(segments[i]!, segments[j]!);
      if (pt) add(pt.x, pt.y);
    }
  }
  return junctions;
}

function splitAtJunctions(seg: PixelSegment, junctions: Junction[], snapPx: number): PixelSegment[] {
  const horiz = isHorizontal(seg);
  const vert = isVertical(seg);
  if (!horiz && !vert) return [seg];

  const lo = horiz ? Math.min(seg.x0, seg.x1) : Math.min(seg.y0, seg.y1);
  const hi = horiz ? Math.max(seg.x0, seg.x1) : Math.max(seg.y0, seg.y1);
  const cuts: number[] = [lo, hi];

  for (const j of junctions) {
    if (horiz) {
      if (Math.abs(j.y - seg.y0) <= snapPx && j.x > lo + snapPx && j.x < hi - snapPx) {
        cuts.push(j.x);
      }
    } else if (vert) {
      if (Math.abs(j.x - seg.x0) <= snapPx && j.y > lo + snapPx && j.y < hi - snapPx) {
        cuts.push(j.y);
      }
    }
  }
  cuts.sort((a, b) => a - b);

  const parts: PixelSegment[] = [];
  for (let i = 0; i < cuts.length - 1; i += 1) {
    const a0 = cuts[i]!;
    const a1 = cuts[i + 1]!;
    if (a1 - a0 < 2) continue;
    parts.push(
      horiz
        ? { ...seg, x0: a0, x1: a1, y0: seg.y0, y1: seg.y1 }
        : { ...seg, y0: a0, y1: a1, x0: seg.x0, x1: seg.x1 },
    );
  }
  return parts.length ? parts : [seg];
}

function extendTowardPerpendicular(segments: PixelSegment[], snapPx: number): PixelSegment[] {
  const horiz = segments.filter(isHorizontal);
  const vert = segments.filter(isVertical);
  const other = segments.filter((s) => !isHorizontal(s) && !isVertical(s));

  const extendOne = (s: PixelSegment): PixelSegment => {
    const reach = Math.max(snapPx * 2, (s.thickness ?? 4) * 1.5);
    if (isHorizontal(s)) {
      const y = (s.y0 + s.y1) / 2;
      let x0 = Math.min(s.x0, s.x1);
      let x1 = Math.max(s.x0, s.x1);
      for (const v of vert) {
        const vx = (v.x0 + v.x1) / 2;
        const vy0 = Math.min(v.y0, v.y1);
        const vy1 = Math.max(v.y0, v.y1);
        if (y < vy0 - snapPx || y > vy1 + snapPx) continue;
        if (vx < x0 && x0 - vx <= reach) x0 = vx;
        if (vx > x1 && vx - x1 <= reach) x1 = vx;
      }
      return { ...s, x0, x1, y0: y, y1: y };
    }
    if (isVertical(s)) {
      const x = (s.x0 + s.x1) / 2;
      let y0 = Math.min(s.y0, s.y1);
      let y1 = Math.max(s.y0, s.y1);
      for (const h of horiz) {
        const hy = (h.y0 + h.y1) / 2;
        const hx0 = Math.min(h.x0, h.x1);
        const hx1 = Math.max(h.x0, h.x1);
        if (x < hx0 - snapPx || x > hx1 + snapPx) continue;
        if (hy < y0 && y0 - hy <= reach) y0 = hy;
        if (hy > y1 && hy - y1 <= reach) y1 = hy;
      }
      return { ...s, x0: x, x1: x, y0, y1 };
    }
    return s;
  };

  return [...horiz.map(extendOne), ...vert.map(extendOne), ...other];
}

function mergeCollinearOnLine(segments: PixelSegment[], snapPx: number): PixelSegment[] {
  const horiz = segments.filter(isHorizontal);
  const vert = segments.filter(isVertical);
  const other = segments.filter((s) => !isHorizontal(s) && !isVertical(s));

  const mergeLine = (list: PixelSegment[], axis: 'h' | 'v'): PixelSegment[] => {
    const byLine = new Map<number, PixelSegment[]>();
    for (const s of list) {
      const key = Math.round(axis === 'h' ? (s.y0 + s.y1) / 2 : (s.x0 + s.x1) / 2);
      const bucket = byLine.get(key) ?? [];
      bucket.push(s);
      byLine.set(key, bucket);
    }

    const out: PixelSegment[] = [];
    for (const [, segs] of byLine) {
      const intervals = segs.map((s) =>
        axis === 'h'
          ? { lo: Math.min(s.x0, s.x1), hi: Math.max(s.x0, s.x1), s }
          : { lo: Math.min(s.y0, s.y1), hi: Math.max(s.y0, s.y1), s },
      );
      intervals.sort((a, b) => a.lo - b.lo);
      let cur = intervals[0];
      if (!cur) continue;
      for (let i = 1; i < intervals.length; i += 1) {
        const nxt = intervals[i]!;
        // Only merge overlapping/touching — never fill opening gaps here.
        const gapTol = Math.max(2, Math.min(snapPx, (cur.s.thickness ?? 4) * 0.5));
        if (nxt.lo <= cur.hi + gapTol) {
          cur = {
            lo: cur.lo,
            hi: Math.max(cur.hi, nxt.hi),
            s: {
              ...cur.s,
              thickness: Math.max(cur.s.thickness ?? 0, nxt.s.thickness ?? 0),
            },
          };
        } else {
          out.push(
            axis === 'h'
              ? {
                  x0: cur.lo,
                  x1: cur.hi,
                  y0: (cur.s.y0 + cur.s.y1) / 2,
                  y1: (cur.s.y0 + cur.s.y1) / 2,
                  thickness: cur.s.thickness,
                }
              : {
                  x0: (cur.s.x0 + cur.s.x1) / 2,
                  x1: (cur.s.x0 + cur.s.x1) / 2,
                  y0: cur.lo,
                  y1: cur.hi,
                  thickness: cur.s.thickness,
                },
          );
          cur = nxt;
        }
      }
      out.push(
        axis === 'h'
          ? {
              x0: cur.lo,
              x1: cur.hi,
              y0: (cur.s.y0 + cur.s.y1) / 2,
              y1: (cur.s.y0 + cur.s.y1) / 2,
              thickness: cur.s.thickness,
            }
          : {
              x0: (cur.s.x0 + cur.s.x1) / 2,
              x1: (cur.s.x0 + cur.s.x1) / 2,
              y0: cur.lo,
              y1: cur.hi,
              thickness: cur.s.thickness,
            },
      );
    }
    return out;
  };

  return [...mergeLine(horiz, 'h'), ...mergeLine(vert, 'v'), ...other];
}

/**
 * Sample wall ink along a corridor; return positions where ink is ON.
 * Used to split gap candidates at interior wall crossings.
 */
function corridorInkCuts(
  wall: BinaryMask | undefined,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): number[] {
  if (!wall) return [];
  const steps = Math.max(4, Math.floor(Math.hypot(x1 - x0, y1 - y0)));
  const { width: w, height: h, data } = wall;
  const cuts: number[] = [];
  let inInk = false;
  let inkStart = -1;
  for (let i = 1; i < steps; i += 1) {
    const t = i / steps;
    const x = Math.round(x0 + (x1 - x0) * t);
    const y = Math.round(y0 + (y1 - y0) * t);
    if (x < 0 || y < 0 || x >= w || y >= h) continue;
    const on = !!data[y * w + x];
    if (on && !inInk) {
      inInk = true;
      inkStart = i;
    } else if (!on && inInk) {
      inInk = false;
      // Cut at the middle of the ink run.
      cuts.push(((inkStart + i) / 2) / steps);
    }
  }
  return cuts;
}

/** First wall-ink position along a→b as a 0..1 fraction, or null if empty. */
function firstInkAlong(
  wall: BinaryMask | undefined,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): number | null {
  if (!wall) return null;
  const steps = Math.max(4, Math.floor(Math.hypot(x1 - x0, y1 - y0)));
  const { width: w, height: h, data } = wall;
  for (let i = 1; i < steps; i += 1) {
    const t = i / steps;
    const x = Math.round(x0 + (x1 - x0) * t);
    const y = Math.round(y0 + (y1 - y0) * t);
    if (x < 0 || y < 0 || x >= w || y >= h) continue;
    if (data[y * w + x]) return t;
  }
  return null;
}

/**
 * Gaps only between two real walls (≥ minWallLen) on the same axis line.
 * Limits are in wall-thickness units. Each gap records neighbour segment indices
 * via segA / segB placeholders filled after id assignment.
 */
function detectGapsOnAxis(
  segments: PixelSegment[],
  axis: 'h' | 'v',
  minGap: number,
  maxGap: number,
  minWallLen: number,
  lineTol: number,
  wall?: BinaryMask,
  perpSegs: PixelSegment[] = [],
): Array<Omit<PixelGap, 'id'> & { left?: PixelSegment; right?: PixelSegment }> {
  const coords = segments.map((s) => (axis === 'h' ? (s.y0 + s.y1) / 2 : (s.x0 + s.x1) / 2));
  const centers = clusterValues(coords, lineTol);
  const groups = new Map<number, PixelSegment[]>();
  for (const s of segments) {
    const raw = axis === 'h' ? (s.y0 + s.y1) / 2 : (s.x0 + s.x1) / 2;
    let best = centers[0] ?? raw;
    let dMin = Infinity;
    for (const c of centers) {
      const d = Math.abs(c - raw);
      if (d < dMin) {
        dMin = d;
        best = c;
      }
    }
    const list = groups.get(best) ?? [];
    list.push(s);
    groups.set(best, list);
  }

  const gaps: Array<Omit<PixelGap, 'id'> & { left?: PixelSegment; right?: PixelSegment }> = [];
  for (const [, segs] of groups) {
    const intervals = segs
      .map((s) =>
        axis === 'h'
          ? { a: Math.min(s.x0, s.x1), b: Math.max(s.x0, s.x1), s }
          : { a: Math.min(s.y0, s.y1), b: Math.max(s.y0, s.y1), s },
      )
      .filter((iv) => iv.b - iv.a >= minWallLen);
    intervals.sort((x, y) => x.a - y.a);
    for (let i = 0; i < intervals.length - 1; i += 1) {
      const gapLen = intervals[i + 1]!.a - intervals[i]!.b;
      if (gapLen < minGap || gapLen > maxGap) continue;
      const a0 = intervals[i]!.b;
      const a1 = intervals[i + 1]!.a;
      const leftOrig = intervals[i]!.s;
      const rightOrig = intervals[i + 1]!.s;
      const fixed =
        axis === 'h'
          ? ((leftOrig.y0 + leftOrig.y1) / 2 + (rightOrig.y0 + rightOrig.y1) / 2) / 2
          : ((leftOrig.x0 + leftOrig.x1) / 2 + (rightOrig.x0 + rightOrig.x1) / 2) / 2;

      // Collect cut points from perpendicular walls and interior ink.
      const cuts = new Set<number>([0, 1]);
      for (const p of perpSegs) {
        if (axis === 'h') {
          const px = (p.x0 + p.x1) / 2;
          const py0 = Math.min(p.y0, p.y1);
          const py1 = Math.max(p.y0, p.y1);
          if (fixed < py0 - lineTol || fixed > py1 + lineTol) continue;
          if (px <= a0 + 1 || px >= a1 - 1) continue;
          cuts.add((px - a0) / (a1 - a0));
        } else {
          const py = (p.y0 + p.y1) / 2;
          const px0 = Math.min(p.x0, p.x1);
          const px1 = Math.max(p.x0, p.x1);
          if (fixed < px0 - lineTol || fixed > px1 + lineTol) continue;
          if (py <= a0 + 1 || py >= a1 - 1) continue;
          cuts.add((py - a0) / (a1 - a0));
        }
      }
      const gx0 = axis === 'h' ? a0 : fixed;
      const gy0 = axis === 'h' ? fixed : a0;
      const gx1 = axis === 'h' ? a1 : fixed;
      const gy1 = axis === 'h' ? fixed : a1;
      for (const t of corridorInkCuts(wall, gx0, gy0, gx1, gy1)) {
        if (t > 0.05 && t < 0.95) cuts.add(t);
      }

      const ordered = [...cuts].sort((a, b) => a - b);
      for (let c = 0; c < ordered.length - 1; c += 1) {
        const t0 = ordered[c]!;
        const t1 = ordered[c + 1]!;
        const subLen = (t1 - t0) * gapLen;
        if (subLen < minGap) continue;
        // Skip sub-spans that are mostly wall ink (junction body).
        const sx0 = gx0 + (gx1 - gx0) * t0;
        const sy0 = gy0 + (gy1 - gy0) * t0;
        const sx1 = gx0 + (gx1 - gx0) * t1;
        const sy1 = gy0 + (gy1 - gy0) * t1;
        // If the whole sub-span is solid ink, skip; otherwise emit.
        if (wall) {
          const steps = Math.max(4, Math.floor(subLen));
          let on = 0;
          for (let k = 1; k < steps; k += 1) {
            const t = k / steps;
            const x = Math.round(sx0 + (sx1 - sx0) * t);
            const y = Math.round(sy0 + (sy1 - sy0) * t);
            if (x >= 0 && y >= 0 && x < wall.width && y < wall.height && wall.data[y * wall.width + x]) {
              on += 1;
            }
          }
          if (on / Math.max(1, steps - 1) >= 0.5) continue;
        }
        // Neighbours = walls that actually touch THIS cut span's ends
        // (not the original far walls of the uncut candidate).
        const endTol = Math.max(lineTol, 4);
        let touchLeft: PixelSegment | undefined;
        let touchRight: PixelSegment | undefined;
        const startAlong = axis === 'h' ? Math.min(sx0, sx1) : Math.min(sy0, sy1);
        const endAlong = axis === 'h' ? Math.max(sx0, sx1) : Math.max(sy0, sy1);
        for (const s of segs) {
          const sLo = axis === 'h' ? Math.min(s.x0, s.x1) : Math.min(s.y0, s.y1);
          const sHi = axis === 'h' ? Math.max(s.x0, s.x1) : Math.max(s.y0, s.y1);
          const sAxis = axis === 'h' ? (s.y0 + s.y1) / 2 : (s.x0 + s.x1) / 2;
          if (Math.abs(sAxis - fixed) > endTol) continue;
          if (Math.abs(sHi - startAlong) <= endTol) touchLeft = s;
          if (Math.abs(sLo - endAlong) <= endTol) touchRight = s;
        }
        // Prefer walls touching this cut; fall back to the original pair only
        // when the cut did not move the ends (no junction/ink split).
        const uncut = Math.abs(t0) < 1e-6 && Math.abs(t1 - 1) < 1e-6;
        gaps.push({
          x0: sx0,
          y0: sy0,
          x1: sx1,
          y1: sy1,
          left: touchLeft ?? (uncut ? leftOrig : undefined),
          right: touchRight ?? (uncut ? rightOrig : undefined),
        });
      }
    }
  }
  return gaps;
}

/**
 * Opening candidates between a wall end and a facing perpendicular wall
 * (corner doors). Bridging extends the wall segment to the junction.
 * Stops at the first wall ink instead of rejecting the whole candidate.
 */
function detectCornerGaps(
  horiz: PixelSegment[],
  vert: PixelSegment[],
  minGap: number,
  maxGap: number,
  wall?: BinaryMask,
): Array<Omit<PixelGap, 'id'> & { left: PixelSegment; right: PixelSegment }> {
  const gaps: Array<Omit<PixelGap, 'id'> & { left: PixelSegment; right: PixelSegment }> = [];
  const lineTol = Math.max(2, minGap);

  // Horizontal wall ends facing a vertical wall.
  for (const h of horiz) {
    const y = (h.y0 + h.y1) / 2;
    const hx0 = Math.min(h.x0, h.x1);
    const hx1 = Math.max(h.x0, h.x1);
    for (const end of ['lo', 'hi'] as const) {
      for (const v of vert) {
        const vx = (v.x0 + v.x1) / 2;
        const vy0 = Math.min(v.y0, v.y1);
        const vy1 = Math.max(v.y0, v.y1);
        if (y < vy0 - lineTol || y > vy1 + lineTol) continue;
        const gap = end === 'lo' ? hx0 - vx : vx - hx1;
        if (gap < minGap || gap > maxGap) continue;
        if (end === 'lo' && vx >= hx0) continue;
        if (end === 'hi' && vx <= hx1) continue;
        let gx0 = end === 'lo' ? vx : hx1;
        let gx1 = end === 'lo' ? hx0 : vx;
        // Stop at first wall ink (e.g. facing return stub).
        if (end === 'hi') {
          const t = firstInkAlong(wall, gx0, y, gx1, y);
          if (t != null && t > 0.05) {
            gx1 = gx0 + (gx1 - gx0) * t;
          }
        } else {
          const t = firstInkAlong(wall, gx1, y, gx0, y);
          if (t != null && t > 0.05) {
            gx0 = gx1 + (gx0 - gx1) * t;
          }
        }
        if (Math.abs(gx1 - gx0) < minGap) continue;
        gaps.push({
          x0: Math.min(gx0, gx1),
          y0: y,
          x1: Math.max(gx0, gx1),
          y1: y,
          corner: true,
          left: end === 'lo' ? v : h,
          right: end === 'lo' ? h : v,
        });
      }
    }
  }

  // Vertical wall ends facing a horizontal wall.
  for (const v of vert) {
    const x = (v.x0 + v.x1) / 2;
    const vy0 = Math.min(v.y0, v.y1);
    const vy1 = Math.max(v.y0, v.y1);
    for (const end of ['lo', 'hi'] as const) {
      for (const h of horiz) {
        const hy = (h.y0 + h.y1) / 2;
        const hx0 = Math.min(h.x0, h.x1);
        const hx1 = Math.max(h.x0, h.x1);
        if (x < hx0 - lineTol || x > hx1 + lineTol) continue;
        const gap = end === 'lo' ? vy0 - hy : hy - vy1;
        if (gap < minGap || gap > maxGap) continue;
        if (end === 'lo' && hy >= vy0) continue;
        if (end === 'hi' && hy <= vy1) continue;
        let gy0 = end === 'lo' ? hy : vy1;
        let gy1 = end === 'lo' ? vy0 : hy;
        if (end === 'hi') {
          const t = firstInkAlong(wall, x, gy0, x, gy1);
          if (t != null && t > 0.05) {
            gy1 = gy0 + (gy1 - gy0) * t;
          }
        } else {
          const t = firstInkAlong(wall, x, gy1, x, gy0);
          if (t != null && t > 0.05) {
            gy0 = gy1 + (gy0 - gy1) * t;
          }
        }
        if (Math.abs(gy1 - gy0) < minGap) continue;
        gaps.push({
          x0: x,
          y0: Math.min(gy0, gy1),
          x1: x,
          y1: Math.max(gy0, gy1),
          corner: true,
          left: end === 'lo' ? h : v,
          right: end === 'lo' ? v : h,
        });
      }
    }
  }

  return gaps;
}

/** Fraction of centerline samples that land on wall-mask ON pixels. */
export function wallSupportScore(seg: PixelSegment, wall: BinaryMask): number {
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

/**
 * Keep segments that still sit on ink. If a transform lowered support below the
 * threshold, revert to the prior geometry instead of dropping the segment.
 */
function keepOrRevert(
  next: PixelSegment[],
  prev: PixelSegment[],
  wall: BinaryMask | undefined,
  minSupport = 0.8,
): PixelSegment[] {
  if (!wall) return next;
  const out: PixelSegment[] = [];
  for (let i = 0; i < next.length; i += 1) {
    const n = next[i]!;
    if (wallSupportScore(n, wall) >= minSupport) {
      out.push(n);
      continue;
    }
    const p = prev[i];
    if (p && wallSupportScore(p, wall) >= minSupport) {
      out.push(p);
    }
    // else drop — neither geometry is supported
  }
  return out;
}

function dropUnsupported(
  segments: PixelSegment[],
  wall: BinaryMask | undefined,
  minSupport = 0.8,
): PixelSegment[] {
  if (!wall) return segments;
  return segments.filter((s) => wallSupportScore(s, wall) >= minSupport);
}

function dropShortDanglingStubs(segments: PixelSegment[], minLen: number): PixelSegment[] {
  const degree = new Map<string, number>();
  const key = (x: number, y: number) => `${Math.round(x)},${Math.round(y)}`;
  for (const s of segments) {
    const k0 = key(s.x0, s.y0);
    const k1 = key(s.x1, s.y1);
    degree.set(k0, (degree.get(k0) ?? 0) + 1);
    degree.set(k1, (degree.get(k1) ?? 0) + 1);
  }
  return segments.filter((s) => {
    if (segLen(s) >= minLen) return true;
    const d0 = degree.get(key(s.x0, s.y0)) ?? 0;
    const d1 = degree.get(key(s.x1, s.y1)) ?? 0;
    return d0 >= 2 && d1 >= 2;
  });
}

export function buildWallGraph(
  segments: PixelSegment[],
  opts?: {
    snapPx?: number;
    imageSize?: { w: number; h: number };
    wall?: BinaryMask;
  },
): PixelGraph {
  const filtered = segments.filter((s) => {
    if (isHorizontal(s) || isVertical(s)) return true;
    return (s.confidence ?? 1) >= 0.45;
  });
  const thicknesses = filtered.map((s) => s.thickness ?? 0).filter((t) => t > 0);
  const medThick = median(thicknesses);
  const snapPx = opts?.snapPx ?? Math.max(2, Math.round(medThick / 2));

  const xs = filtered.filter(isVertical).map((s) => (s.x0 + s.x1) / 2);
  const ys = filtered.filter(isHorizontal).map((s) => (s.y0 + s.y1) / 2);
  const xClusters = clusterValues(xs, snapPx);
  const yClusters = clusterValues(ys, snapPx);

  // Axis-only snap — endpoints stay put.
  let snapped = filtered.map((s) => snapSegmentBounded(s, xClusters, yClusters));
  snapped = keepOrRevert(snapped, filtered, opts?.wall, 0.8);

  const beforeExtend = snapped;
  snapped = extendTowardPerpendicular(snapped, snapPx);
  snapped = keepOrRevert(snapped, beforeExtend, opts?.wall, 0.8);

  const junctions = collectJunctions(snapped, snapPx);
  const split: PixelSegment[] = [];
  for (const s of snapped) split.push(...splitAtJunctions(s, junctions, snapPx));

  let merged = mergeCollinearOnLine(split, snapPx);
  merged = dropUnsupported(merged, opts?.wall, 0.8);
  merged = merged.filter((s) => segLen(s) >= 2);
  merged = dropShortDanglingStubs(merged, Math.max(3, medThick));

  const horiz = merged.filter(isHorizontal);
  const vert = merged.filter(isVertical);
  const diags = merged.filter((s) => !isHorizontal(s) && !isVertical(s));

  const minWallLen = Math.max(3, medThick);
  const minGap = Math.max(4, medThick * 0.75);
  // Neighbour recomputation after cuts is the main guard against invented walls;
  // keep a generous cap so exterior windows on large plans still candidate.
  const maxGap = Math.max(medThick * 48, 320);

  const collinearGaps = [
    ...detectGapsOnAxis(horiz, 'h', minGap, maxGap, minWallLen, snapPx, opts?.wall, vert),
    ...detectGapsOnAxis(vert, 'v', minGap, maxGap, minWallLen, snapPx, opts?.wall, horiz),
  ];
  const cornerGaps = detectCornerGaps(horiz, vert, minGap, maxGap, opts?.wall);

  const filteredCorners: typeof cornerGaps = [];
  for (const c of cornerGaps) {
    const cLen = Math.hypot(c.x1 - c.x0, c.y1 - c.y0);
    if (cLen < minGap) continue;
    const cMidX = (c.x0 + c.x1) / 2;
    const cMidY = (c.y0 + c.y1) / 2;
    const overlapsCollinear = collinearGaps.some((g) => {
      const gMidX = (g.x0 + g.x1) / 2;
      const gMidY = (g.y0 + g.y1) / 2;
      return Math.hypot(cMidX - gMidX, cMidY - gMidY) < Math.max(cLen, 8) * 0.5;
    });
    if (overlapsCollinear) continue;
    const overlapsCorner = filteredCorners.some((g) => {
      const gMidX = (g.x0 + g.x1) / 2;
      const gMidY = (g.y0 + g.y1) / 2;
      return Math.hypot(cMidX - gMidX, cMidY - gMidY) < Math.max(cLen, 8) * 0.4;
    });
    if (overlapsCorner) continue;
    filteredCorners.push(c);
  }

  const rawGaps = [...collinearGaps, ...filteredCorners];

  const gaps: PixelGap[] = rawGaps.map((g, i) => {
    const { left, right, ...rest } = g;
    return {
      ...rest,
      id: `g-${i + 1}`,
      ...(left ? { segA: left } : {}),
      ...(right ? { segB: right } : {}),
    };
  });

  return {
    segments: [...horiz, ...vert, ...diags],
    gaps,
    mode: 'solid',
  };
}
