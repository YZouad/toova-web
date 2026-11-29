import { DOOR, ROOM, WINDOW } from '../../units';
import {
  clampPlan,
  clampPlanHeight,
  emptyPlan,
  genId,
  getWallSegment,
  GRID_SNAP_IN,
  MIN_WALL_LENGTH,
  MIN_WINDOW_WIDTH,
  OPENING_END_CLEARANCE,
  planBounds,
  serializeFloorPlan,
  snapToGrid,
  type FloorPlan,
  type FloorPlanOpening,
  type FloorPlanVertex,
  type FloorPlanWall,
} from '../floorPlanGeometry';
import type { PixelGap, PixelGraph, PixelSegment } from './types';

const SNAP_IN = GRID_SNAP_IN;
const MAX_OPENING_WIDTH_IN = 96;
const BRIDGEABLE = new Set(['door', 'window', 'opening']);

function isHorizontal(s: PixelSegment): boolean {
  return Math.abs(s.y0 - s.y1) < 2;
}

function isVertical(s: PixelSegment): boolean {
  return Math.abs(s.x0 - s.x1) < 2;
}

function clusterCoord(values: number[], tol: number): number[] {
  const sorted = [...values].sort((a, b) => a - b);
  const centers: number[] = [];
  for (const v of sorted) {
    const hit = centers.find((c) => Math.abs(c - v) <= tol);
    if (hit !== undefined) {
      const i = centers.indexOf(hit);
      centers[i] = (hit + v) / 2;
    } else {
      centers.push(v);
    }
  }
  return centers;
}

function snapClusterPx(v: number, centers: number[], tol: number): number {
  let best = v;
  let dMin = tol;
  for (const c of centers) {
    const d = Math.abs(c - v);
    if (d < dMin) {
      dMin = d;
      best = c;
    }
  }
  return best;
}

function segmentLengthIn(s: PixelSegment, ipp: number): number {
  const dx = (s.x1 - s.x0) * ipp;
  const dz = (s.y1 - s.y0) * ipp;
  return Math.hypot(dx, dz);
}

function gapLengthPx(g: PixelGap): number {
  return Math.hypot(g.x1 - g.x0, g.y1 - g.y0);
}

function doorHinge(g: PixelGap): 'left' | 'right' {
  if (g.hingeEnd === 'b') return 'right';
  if (g.hingeEnd === 'a') return 'left';
  if (g.swingSide === 'right') return 'right';
  return g.hinge ?? 'left';
}

function segMatches(a: PixelSegment, b: PixelSegment, tol = 2): boolean {
  const fwd =
    Math.abs(a.x0 - b.x0) <= tol &&
    Math.abs(a.y0 - b.y0) <= tol &&
    Math.abs(a.x1 - b.x1) <= tol &&
    Math.abs(a.y1 - b.y1) <= tol;
  const rev =
    Math.abs(a.x0 - b.x1) <= tol &&
    Math.abs(a.y0 - b.y1) <= tol &&
    Math.abs(a.x1 - b.x0) <= tol &&
    Math.abs(a.y1 - b.y0) <= tol;
  return fwd || rev;
}

function mergeSegPair(a: PixelSegment, b: PixelSegment): PixelSegment | null {
  if (isHorizontal(a) && isHorizontal(b)) {
    const axis = (a.y0 + a.y1 + b.y0 + b.y1) / 4;
    return {
      x0: Math.min(a.x0, a.x1, b.x0, b.x1),
      x1: Math.max(a.x0, a.x1, b.x0, b.x1),
      y0: axis,
      y1: axis,
      thickness: Math.max(a.thickness ?? 0, b.thickness ?? 0) || undefined,
      confidence: Math.min(a.confidence ?? 1, b.confidence ?? 1),
    };
  }
  if (isVertical(a) && isVertical(b)) {
    const axis = (a.x0 + a.x1 + b.x0 + b.x1) / 4;
    return {
      x0: axis,
      x1: axis,
      y0: Math.min(a.y0, a.y1, b.y0, b.y1),
      y1: Math.max(a.y0, a.y1, b.y0, b.y1),
      thickness: Math.max(a.thickness ?? 0, b.thickness ?? 0) || undefined,
      confidence: Math.min(a.confidence ?? 1, b.confidence ?? 1),
    };
  }
  return null;
}

/**
 * Extend an axis-aligned wall to meet its corner partner. Prefer the
 * perpendicular wall's axis when it is within a wall-thickness of the gap end
 * (firstInkAlong often stops at the near face); never jump to a far wall.
 */
function extendCornerToJunction(
  wallSeg: PixelSegment,
  gap: PixelGap,
  perp?: PixelSegment | null,
): PixelSegment | null {
  const thick = Math.max(wallSeg.thickness ?? 0, perp?.thickness ?? 0, 8);
  const reach = Math.max(thick * 2, 16);
  if (isHorizontal(wallSeg)) {
    const y = (wallSeg.y0 + wallSeg.y1) / 2;
    const gapX =
      Math.abs(gap.x0 - (wallSeg.x0 + wallSeg.x1) / 2) >
      Math.abs(gap.x1 - (wallSeg.x0 + wallSeg.x1) / 2)
        ? gap.x0
        : gap.x1;
    let xTarget = gapX;
    if (perp && isVertical(perp)) {
      const px = (perp.x0 + perp.x1) / 2;
      if (Math.abs(px - gapX) <= reach) xTarget = px;
    }
    return {
      ...wallSeg,
      x0: Math.min(wallSeg.x0, wallSeg.x1, xTarget),
      x1: Math.max(wallSeg.x0, wallSeg.x1, xTarget),
      y0: y,
      y1: y,
    };
  }
  if (isVertical(wallSeg)) {
    const x = (wallSeg.x0 + wallSeg.x1) / 2;
    const gapY =
      Math.abs(gap.y0 - (wallSeg.y0 + wallSeg.y1) / 2) >
      Math.abs(gap.y1 - (wallSeg.y0 + wallSeg.y1) / 2)
        ? gap.y0
        : gap.y1;
    let yTarget = gapY;
    if (perp && isHorizontal(perp)) {
      const py = (perp.y0 + perp.y1) / 2;
      if (Math.abs(py - gapY) <= reach) yTarget = py;
    }
    return {
      ...wallSeg,
      x0: x,
      x1: x,
      y0: Math.min(wallSeg.y0, wallSeg.y1, yTarget),
      y1: Math.max(wallSeg.y0, wallSeg.y1, yTarget),
    };
  }
  return null;
}

/**
 * Find current collinear neighbours that touch a gap's endpoints.
 * Re-resolves against the live segment list so earlier bridges that merged
 * away the original segA/segB still connect correctly.
 */
function findGapNeighbours(
  segs: PixelSegment[],
  g: PixelGap,
  tol = 4,
): { a: PixelSegment | null; b: PixelSegment | null } {
  const gapH = gapIsAxisHorizontal(g);
  const gx0 = Math.min(g.x0, g.x1);
  const gx1 = Math.max(g.x0, g.x1);
  const gy0 = Math.min(g.y0, g.y1);
  const gy1 = Math.max(g.y0, g.y1);
  let a: PixelSegment | null = null;
  let b: PixelSegment | null = null;
  for (const s of segs) {
    if (gapH) {
      if (!isHorizontal(s)) continue;
      if (Math.abs((s.y0 + s.y1) / 2 - (g.y0 + g.y1) / 2) > tol) continue;
      const lo = Math.min(s.x0, s.x1);
      const hi = Math.max(s.x0, s.x1);
      if (Math.abs(hi - gx0) <= tol) a = s;
      if (Math.abs(lo - gx1) <= tol) b = s;
    } else {
      if (!isVertical(s)) continue;
      if (Math.abs((s.x0 + s.x1) / 2 - (g.x0 + g.x1) / 2) > tol) continue;
      const lo = Math.min(s.y0, s.y1);
      const hi = Math.max(s.y0, s.y1);
      if (Math.abs(hi - gy0) <= tol) a = s;
      if (Math.abs(lo - gy1) <= tol) b = s;
    }
  }
  return { a, b };
}

/**
 * Bridge openings: merge neighbours touching the gap ends (re-resolved against
 * the live list), else add a short bridge. Corner gaps extend to the junction.
 */
function bridgeGapsIntoSegments(
  segments: PixelSegment[],
  gaps: PixelGap[],
): { segments: PixelSegment[]; bridged: PixelGap[] } {
  const bridged = gaps.filter(
    (g) => !g.openPlan && g.kindHint != null && BRIDGEABLE.has(g.kindHint),
  );
  let segs = [...segments];

  for (const g of bridged) {
    // Already-continuous wall (e.g. hollow window filled into the mask): skip.
    const gapH = gapIsAxisHorizontal(g);
    const alreadyCovered = segs.some((s) => {
      if (gapH) {
        if (!isHorizontal(s)) return false;
        if (Math.abs((s.y0 + s.y1) / 2 - (g.y0 + g.y1) / 2) > 4) return false;
        const lo = Math.min(s.x0, s.x1);
        const hi = Math.max(s.x0, s.x1);
        return lo <= Math.min(g.x0, g.x1) + 2 && hi >= Math.max(g.x0, g.x1) - 2;
      }
      if (!isVertical(s)) return false;
      if (Math.abs((s.x0 + s.x1) / 2 - (g.x0 + g.x1) / 2) > 4) return false;
      const lo = Math.min(s.y0, s.y1);
      const hi = Math.max(s.y0, s.y1);
      return lo <= Math.min(g.y0, g.y1) + 2 && hi >= Math.max(g.y0, g.y1) - 2;
    });
    if (alreadyCovered) continue;

    // Live collinear neighbours for merges. Corner gaps also need the stored
    // perpendicular neighbour (findGapNeighbours only sees collinear walls).
    const resolved = findGapNeighbours(segs, g);
    const a = resolved.a;
    const b = resolved.b;
    if (g.corner) {
      const candidates = [a, b, g.segA, g.segB].filter((s): s is NonNullable<typeof s> => !!s);
      const wallSeg =
        candidates.find((s) => (gapH ? isHorizontal(s) : isVertical(s))) ?? candidates[0];
      const perp =
        candidates.find((s) => (gapH ? isVertical(s) : isHorizontal(s))) ?? null;
      if (wallSeg) {
        const extended = extendCornerToJunction(wallSeg, g, perp);
        const iw = segs.findIndex((s) => segMatches(s, wallSeg));
        if (extended && iw >= 0) segs[iw] = extended;
        if (perp) {
          const perpExt = extendCornerToJunction(perp, g, wallSeg);
          const ip = segs.findIndex((s) => segMatches(s, perp));
          if (perpExt && ip >= 0) segs[ip] = perpExt;
        }
        if (!(extended && iw >= 0)) {
          segs.push({ x0: g.x0, y0: g.y0, x1: g.x1, y1: g.y1 });
        }
      } else {
        segs.push({ x0: g.x0, y0: g.y0, x1: g.x1, y1: g.y1 });
      }
      continue;
    }
    if (a && b) {
      const merged = mergeSegPair(a, b);
      const ia = segs.findIndex((s) => segMatches(s, a));
      const ib = segs.findIndex((s) => segMatches(s, b));
      if (merged && ia >= 0 && ib >= 0 && ia !== ib) {
        // Guard: merged span must not greatly exceed a+gap+b (invented walls).
        const gapLen = Math.hypot(g.x1 - g.x0, g.y1 - g.y0);
        const aLen = Math.hypot(a.x1 - a.x0, a.y1 - a.y0);
        const bLen = Math.hypot(b.x1 - b.x0, b.y1 - b.y0);
        const mLen = Math.hypot(merged.x1 - merged.x0, merged.y1 - merged.y0);
        if (mLen <= aLen + bLen + gapLen + 4) {
          segs = segs.filter((_, i) => i !== ia && i !== ib);
          segs.push(merged);
        } else {
          segs.push({ x0: g.x0, y0: g.y0, x1: g.x1, y1: g.y1 });
        }
      } else {
        segs.push({ x0: g.x0, y0: g.y0, x1: g.x1, y1: g.y1 });
      }
    } else {
      segs.push({ x0: g.x0, y0: g.y0, x1: g.x1, y1: g.y1 });
    }
  }

  return { segments: segs, bridged };
}

function gapIsAxisHorizontal(g: PixelGap): boolean {
  return Math.abs(g.y0 - g.y1) < 2;
}

/** Insert vertices at T-junctions so interior partitions split faces. */
function splitAtJunctions(segments: PixelSegment[], tol = 2): PixelSegment[] {
  const horiz = segments.filter(isHorizontal);
  const vert = segments.filter(isVertical);
  const other = segments.filter((s) => !isHorizontal(s) && !isVertical(s));
  const out: PixelSegment[] = [];

  for (const v of vert) {
    const yLo = Math.min(v.y0, v.y1);
    const yHi = Math.max(v.y0, v.y1);
    const cuts = new Set<number>([yLo, yHi]);
    const x = (v.x0 + v.x1) / 2;
    for (const h of horiz) {
      const y = (h.y0 + h.y1) / 2;
      const xLo = Math.min(h.x0, h.x1);
      const xHi = Math.max(h.x0, h.x1);
      if (y > yLo + tol && y < yHi - tol && x >= xLo - tol && x <= xHi + tol) cuts.add(y);
    }
    const ys = [...cuts].sort((a, b) => a - b);
    for (let i = 0; i < ys.length - 1; i += 1) {
      if (ys[i + 1]! - ys[i]! < tol) continue;
      out.push({ ...v, y0: ys[i]!, y1: ys[i + 1]! });
    }
  }

  for (const h of horiz) {
    const xLo = Math.min(h.x0, h.x1);
    const xHi = Math.max(h.x0, h.x1);
    const cuts = new Set<number>([xLo, xHi]);
    const y = (h.y0 + h.y1) / 2;
    for (const v of vert) {
      const x = (v.x0 + v.x1) / 2;
      const yLo = Math.min(v.y0, v.y1);
      const yHi = Math.max(v.y0, v.y1);
      if (x > xLo + tol && x < xHi - tol && y >= yLo - tol && y <= yHi + tol) cuts.add(x);
    }
    const xs = [...cuts].sort((a, b) => a - b);
    for (let i = 0; i < xs.length - 1; i += 1) {
      if (xs[i + 1]! - xs[i]! < tol) continue;
      out.push({ ...h, x0: xs[i]!, x1: xs[i + 1]! });
    }
  }

  return [...out, ...other];
}

function snapSegmentEndpointsIn(
  s: PixelSegment,
  ipp: number,
  vertXClusters: number[],
  horizZClusters: number[],
): { ax: number; az: number; bx: number; bz: number } {
  let ax = s.x0 * ipp;
  let az = s.y0 * ipp;
  let bx = s.x1 * ipp;
  let bz = s.y1 * ipp;
  if (isVertical(s)) {
    const x = snapClusterPx(((s.x0 + s.x1) / 2) * ipp, vertXClusters, SNAP_IN);
    ax = x;
    bx = x;
    az = snapToGrid(az, SNAP_IN);
    bz = snapToGrid(bz, SNAP_IN);
  } else if (isHorizontal(s)) {
    const z = snapClusterPx(((s.y0 + s.y1) / 2) * ipp, horizZClusters, SNAP_IN);
    az = z;
    bz = z;
    ax = snapToGrid(ax, SNAP_IN);
    bx = snapToGrid(bx, SNAP_IN);
  } else {
    ax = snapToGrid(ax, SNAP_IN);
    az = snapToGrid(az, SNAP_IN);
    bx = snapToGrid(bx, SNAP_IN);
    bz = snapToGrid(bz, SNAP_IN);
  }
  return { ax, az, bx, bz };
}

function gapSpanIn(g: PixelGap, ipp: number): {
  horiz: boolean;
  fixedZ?: number;
  fixedX?: number;
  lo: number;
  hi: number;
} | null {
  const dx = Math.abs(g.x1 - g.x0);
    const dy = Math.abs(g.y1 - g.y0);
    if (dx >= dy) {
      return {
        horiz: true,
        fixedZ: ((g.y0 + g.y1) / 2) * ipp,
        lo: Math.min(g.x0, g.x1) * ipp,
        hi: Math.max(g.x0, g.x1) * ipp,
      };
    }
    return {
      horiz: false,
      fixedX: ((g.x0 + g.x1) / 2) * ipp,
      lo: Math.min(g.y0, g.y1) * ipp,
      hi: Math.max(g.y0, g.y1) * ipp,
    };
}

function wallCoversGap(
  plan: FloorPlan,
  wall: FloorPlanWall,
  span: NonNullable<ReturnType<typeof gapSpanIn>>,
  tol = SNAP_IN,
): { offset: number; width: number } | null {
  const seg = getWallSegment(plan, wall);
  if (!seg) return null;

  if (span.horiz) {
    if (Math.abs(seg.start.z - seg.end.z) > tol) return null;
    const wallZ = (seg.start.z + seg.end.z) / 2;
    if (span.fixedZ != null && Math.abs(wallZ - span.fixedZ) > tol) return null;
    const wallLo = Math.min(seg.start.x, seg.end.x);
    const wallHi = Math.max(seg.start.x, seg.end.x);
    if (span.lo < wallLo - tol || span.hi > wallHi + tol) return null;
    const alongLo =
      (span.lo - seg.start.x) * seg.tangent[0] + (wallZ - seg.start.z) * seg.tangent[1];
    return { offset: Math.max(0, alongLo), width: span.hi - span.lo };
  }

  if (Math.abs(seg.start.x - seg.end.x) > tol) return null;
  const wallX = (seg.start.x + seg.end.x) / 2;
  if (span.fixedX != null && Math.abs(wallX - span.fixedX) > tol) return null;
  const wallLo = Math.min(seg.start.z, seg.end.z);
  const wallHi = Math.max(seg.start.z, seg.end.z);
  if (span.lo < wallLo - tol || span.hi > wallHi + tol) return null;
  const alongLo =
    (wallX - seg.start.x) * seg.tangent[0] + (span.lo - seg.start.z) * seg.tangent[1];
  return { offset: Math.max(0, alongLo), width: span.hi - span.lo };
}

function placeOpeningOnWall(
  plan: FloorPlan,
  g: PixelGap,
  ipp: number,
): { plan: FloorPlan; openingId: string } | null {
  const span = gapSpanIn(g, ipp);
  if (!span) return null;

  let best: { wall: FloorPlanWall; offset: number; width: number; cover: number } | null = null;
  for (const wall of plan.walls) {
    const hit = wallCoversGap(plan, wall, span);
    if (!hit) continue;
    const cover = hit.width;
    if (!best || cover > best.cover) {
      best = { wall, offset: hit.offset, width: hit.width, cover };
    }
  }
  if (!best) return null;

  const hint = g.kindHint ?? 'opening';
  const conf = g.confidence ?? 0.5;
  const widthIn = Math.min(
    MAX_OPENING_WIDTH_IN,
    Math.max(hint === 'window' ? MIN_WINDOW_WIDTH : 12, snapToGrid(best.width, SNAP_IN)),
  );
  const seg = getWallSegment(plan, best.wall);
  if (!seg) return null;
  const maxW = Math.max(MIN_WINDOW_WIDTH, seg.length - 2 * OPENING_END_CLEARANCE);
  const w = Math.min(widthIn, maxW);
  const maxOffset = Math.max(0, seg.length - w - OPENING_END_CLEARANCE);
  const offset = Math.min(Math.max(best.offset, OPENING_END_CLEARANCE), maxOffset);

  const kind = hint === 'window' ? 'window' : 'door';
  const opening: FloorPlanOpening = {
    id: genId('o'),
    wallId: best.wall.id,
    kind,
    offset,
    width: w,
    height: kind === 'door' ? DOOR.height : WINDOW.height,
    ...(kind === 'window'
      ? { sill: WINDOW.sill }
      : {
          hinge: doorHinge(g),
          ...(hint === 'opening' ? { doorless: true as const } : {}),
        }),
  };

  if (hint === 'window' && w < MIN_WINDOW_WIDTH) return null;

  return {
    plan: clampPlan({ ...plan, openings: [...plan.openings, opening] }),
    openingId: opening.id,
  };
}

export function pixelGraphToFloorPlan(
  graph: PixelGraph,
  inchesPerPixel: number,
  opts?: { height?: number },
): {
  plan: FloorPlan;
  uncertainWallIds: string[];
  uncertainOpeningIds: string[];
  originShiftX: number;
  originShiftZ: number;
} {
  const ipp = inchesPerPixel;
  const { segments: bridgedSegs, bridged } = bridgeGapsIntoSegments(graph.segments, graph.gaps);
  // Only added geometry is bridges across classified openings — no bounding-box hacks.
  const segments = splitAtJunctions(bridgedSegs);

  const vertXVals = segments.filter(isVertical).map((s) => ((s.x0 + s.x1) / 2) * ipp);
  const horizZVals = segments.filter(isHorizontal).map((s) => ((s.y0 + s.y1) / 2) * ipp);
  const vertXClusters = clusterCoord(vertXVals, SNAP_IN * 0.51);
  const horizZClusters = clusterCoord(horizZVals, SNAP_IN * 0.51);

  const vertexMap = new Map<string, FloorPlanVertex>();
  const uncertainWallIds: string[] = [];

  const getOrCreateVertex = (x: number, z: number): FloorPlanVertex => {
    const key = `${x},${z}`;
    const existing = vertexMap.get(key);
    if (existing) return existing;
    const v: FloorPlanVertex = { id: genId('v'), x, z };
    vertexMap.set(key, v);
    return v;
  };

  const walls: FloorPlanWall[] = [];
  for (const s of segments) {
    const lenIn = segmentLengthIn(s, ipp);
    if (lenIn < MIN_WALL_LENGTH) continue;
    const { ax, az, bx, bz } = snapSegmentEndpointsIn(s, ipp, vertXClusters, horizZClusters);
    const v0 = getOrCreateVertex(ax, az);
    const v1 = getOrCreateVertex(bx, bz);
    if (v0.id === v1.id) continue;
    const id = genId('w');
    walls.push({ id, startId: v0.id, endId: v1.id });
    if ((s.confidence ?? 1) < 0.6 || (!isHorizontal(s) && !isVertical(s))) {
      uncertainWallIds.push(id);
    }
  }

  let plan = clampPlan({
    ...emptyPlan(),
    height: clampPlanHeight(opts?.height ?? ROOM.height),
    vertices: [...vertexMap.values()],
    walls,
    openings: [],
    zones: [],
  });

  const uncertainOpeningIds: string[] = [];

  for (const g of bridged) {
    const placed = placeOpeningOnWall(plan, g, ipp);
    if (!placed) continue;
    // Skip duplicate openings that land on the same wall span (hatched
    // double-outlines can produce two near-identical gap candidates).
    const newbie = placed.plan.openings[placed.plan.openings.length - 1]!;
    const dup = plan.openings.some((o) => {
      if (o.wallId !== newbie.wallId) return false;
      const a0 = o.offset;
      const a1 = o.offset + o.width;
      const b0 = newbie.offset;
      const b1 = newbie.offset + newbie.width;
      const overlap = Math.min(a1, b1) - Math.max(a0, b0);
      return overlap > Math.min(o.width, newbie.width) * 0.5;
    });
    if (dup) continue;
    plan = placed.plan;
    const conf = g.confidence ?? 0.5;
    if (conf < 0.6) uncertainOpeningIds.push(placed.openingId);
  }

  const boundsBefore = planBounds(plan);
  const originShiftX = boundsBefore.minX;
  const originShiftZ = boundsBefore.minZ;

  plan = serializeFloorPlan(plan);

  return {
    plan,
    uncertainWallIds,
    uncertainOpeningIds,
    originShiftX,
    originShiftZ,
  };
}