/**
 * Classify wall gaps from ink evidence only:
 *   - door: quarter-arc on the linework layer (fitted hinge/radius)
 *   - window: in-band lines along the gap (any length) on exterior
 *   - interior in-band lines (closet / W/D sliders): door, uncertain
 *   - no ink, door-sized: doorless opening, uncertain
 *   - no ink, larger: open-plan void (not bridged)
 * Exterior is decided by border flood on a rasterised bridged wall graph.
 */

import type { BinaryMask, PixelGap, PixelSegment } from './types';

function idx(w: number, x: number, y: number): number {
  return y * w + x;
}

function gapLength(g: PixelGap): number {
  return Math.hypot(g.x1 - g.x0, g.y1 - g.y0);
}

function gapIsHorizontal(g: PixelGap): boolean {
  return Math.abs(g.y0 - g.y1) < 2;
}

function thinAt(thin: BinaryMask, x: number, y: number, rad = 0): boolean {
  const xi = Math.round(x);
  const yi = Math.round(y);
  if (rad <= 0) {
    if (xi < 0 || yi < 0 || xi >= thin.width || yi >= thin.height) return false;
    return thin.data[idx(thin.width, xi, yi)] === 1;
  }
  for (let dy = -rad; dy <= rad; dy += 1) {
    for (let dx = -rad; dx <= rad; dx += 1) {
      const x2 = xi + dx;
      const y2 = yi + dy;
      if (x2 < 0 || y2 < 0 || x2 >= thin.width || y2 >= thin.height) continue;
      if (thin.data[idx(thin.width, x2, y2)]) return true;
    }
  }
  return false;
}

function thinDensityInRect(
  thin: BinaryMask,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): number {
  const { width: w, height: h, data } = thin;
  const xmin = Math.max(0, Math.floor(Math.min(x0, x1)));
  const xmax = Math.min(w - 1, Math.ceil(Math.max(x0, x1)));
  const ymin = Math.max(0, Math.floor(Math.min(y0, y1)));
  const ymax = Math.min(h - 1, Math.ceil(Math.max(y0, y1)));
  let on = 0;
  let total = 0;
  for (let y = ymin; y <= ymax; y += 1) {
    for (let x = xmin; x <= xmax; x += 1) {
      total += 1;
      if (data[idx(w, x, y)]) on += 1;
    }
  }
  return total > 0 ? on / total : 0;
}

/**
 * Drop glyph-sized linework components (labels like "HALLWAY") that create
 * false arc hits. Components whose max bbox dimension is under `maxGlyph` are removed.
 */
export function stripGlyphLinework(thin: BinaryMask, maxGlyph = 24): BinaryMask {
  const { width: w, height: h, data } = thin;
  const out = data.slice();
  const seen = new Uint8Array(w * h);
  for (let s = 0; s < w * h; s += 1) {
    if (!out[s] || seen[s]) continue;
    const pixels = [s];
    seen[s] = 1;
    let x0 = w;
    let x1 = 0;
    let y0 = h;
    let y1 = 0;
    for (let k = 0; k < pixels.length; k += 1) {
      const i = pixels[k]!;
      const x = i % w;
      const y = (i / w) | 0;
      x0 = Math.min(x0, x);
      x1 = Math.max(x1, x);
      y0 = Math.min(y0, y);
      y1 = Math.max(y1, y);
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          const xx = x + dx;
          const yy = y + dy;
          if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
          const j = yy * w + xx;
          if (out[j] && !seen[j]) {
            seen[j] = 1;
            pixels.push(j);
          }
        }
      }
    }
    if (Math.max(x1 - x0, y1 - y0) < maxGlyph) {
      for (const i of pixels) out[i] = 0;
    }
  }
  return { width: w, height: h, data: out };
}

/**
 * Sample a quarter-circle. `alongSign` is +1 when the closed leaf points toward
 * +axis from the hinge; `swing` picks the perpendicular half-plane.
 */
function quarterArcScore(
  thin: BinaryMask,
  hx: number,
  hy: number,
  swing: 'left' | 'right',
  horiz: boolean,
  radius: number,
  alongSign: 1 | -1,
): number {
  if (radius < 4) return 0;
  const steps = Math.max(12, Math.ceil((Math.PI / 2) * radius));
  const perpSign = swing === 'left' ? -1 : 1;
  let hits = 0;
  for (let i = 0; i <= steps; i += 1) {
    const t = (i / steps) * (Math.PI / 2);
    const along = Math.cos(t) * radius * alongSign;
    const perp = Math.sin(t) * radius * perpSign;
    const x = horiz ? hx + along : hx + perp;
    const y = horiz ? hy + perp : hy + along;
    if (thinAt(thin, x, y, 1)) hits += 1;
  }
  return hits / (steps + 1);
}

interface DoorArcResult {
  score: number;
  leaf: number;
  hingeEnd: 'a' | 'b';
  swingSide: 'left' | 'right';
}

/**
 * Search hinge within one wall-thickness of the jamb and radius 0.8–1.2× gap
 * (arcs are drawn from the wall face, not the centerline).
 */
function detectDoorArc(
  thin: BinaryMask,
  g: PixelGap,
  wallThickness = 8,
): DoorArcResult | null {
  const horiz = gapIsHorizontal(g);
  const span = gapLength(g);
  if (span < 12) return null;

  // Coarse hinge offsets: 0 and ±½ / ±1 wall thickness (arcs drawn from wall face).
  const half = Math.max(2, Math.round(wallThickness / 2));
  const offsets = [0, -half, half, -wallThickness, wallThickness].filter(
    (v, i, a) => a.indexOf(v) === i,
  );
  const radii = [span * 0.8, span * 0.9, span, span * 1.1, span * 1.2];

  let best: DoorArcResult = { score: 0, leaf: 0, hingeEnd: 'a', swingSide: 'left' };
  for (const hingeEnd of ['a', 'b'] as const) {
    const bx = hingeEnd === 'a' ? g.x0 : g.x1;
    const by = hingeEnd === 'a' ? g.y0 : g.y1;
    const alongSign: 1 | -1 = hingeEnd === 'a' ? 1 : -1;
    for (const swing of ['left', 'right'] as const) {
      for (const oa of offsets) {
        for (const op of offsets) {
          // oa along the wall, op perpendicular (into the room / out of wall face).
          const hx = horiz ? bx + oa : bx + op;
          const hy = horiz ? by + op : by + oa;
          for (const r of radii) {
            const score = quarterArcScore(thin, hx, hy, swing, horiz, r, alongSign);
            if (score > best.score) {
              best = {
                score,
                leaf: 0,
                hingeEnd,
                swingSide: swing,
              };
            }
          }
        }
      }
    }
  }
  // Threshold between weakest real door (~0.78) and strongest non-door (~0.57)
  // measured on the grey plan after glyph stripping. Mid-band → uncertain door.
  if (best.score >= 0.65) return best;
  return null;
}

function bandHalfWidth(g: PixelGap, wallThickness: number): number {
  const fromSeg = Math.max(
    g.segA?.thickness ?? 0,
    g.segB?.thickness ?? 0,
  );
  return Math.max(4, Math.ceil((fromSeg || wallThickness) / 2) + 1);
}

/**
 * Thin parallel marks inside the wall band along most of the gap.
 * Samples across the adjacent segments' own thickness (including the axis)
 * so hollow-rectangle windows with face lines 7–8 px out still score.
 */
function inBandWindowScore(
  thin: BinaryMask,
  wall: BinaryMask,
  g: PixelGap,
  wallThickness = 8,
): number {
  const horiz = gapIsHorizontal(g);
  const steps = Math.max(6, Math.floor(gapLength(g)));
  const half = bandHalfWidth(g, wallThickness);
  let paired = 0;
  let wallHits = 0;
  let total = 0;
  let alongWithThin = 0;
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    const cx = g.x0 + (g.x1 - g.x0) * t;
    const cy = g.y0 + (g.y1 - g.y0) * t;
    let sideNeg = false;
    let sidePos = false;
    let axisHit = false;
    for (let d = 0; d <= half; d += 1) {
      const xN = Math.round(horiz ? cx : cx - d);
      const yN = Math.round(horiz ? cy - d : cy);
      const xP = Math.round(horiz ? cx : cx + d);
      const yP = Math.round(horiz ? cy + d : cy);
      if (xN >= 0 && yN >= 0 && xN < thin.width && yN < thin.height) {
        total += 1;
        if (thin.data[idx(thin.width, xN, yN)]) {
          if (d === 0) axisHit = true;
          else sideNeg = true;
        }
        if (wall.data[idx(wall.width, xN, yN)]) wallHits += 1;
      }
      if (d === 0) continue;
      if (xP >= 0 && yP >= 0 && xP < thin.width && yP < thin.height) {
        total += 1;
        if (thin.data[idx(thin.width, xP, yP)]) sidePos = true;
        if (wall.data[idx(wall.width, xP, yP)]) wallHits += 1;
      }
    }
    if (sideNeg || sidePos || axisHit) alongWithThin += 1;
    if ((sideNeg && sidePos) || (axisHit && (sideNeg || sidePos))) paired += 1;
  }
  if (total === 0) return 0;
  const wallFrac = wallHits / total;
  const alongFrac = alongWithThin / (steps + 1);
  const pairFrac = paired / (steps + 1);
  // After hollow-window fill the band is solid wall — still accept strong face pairs.
  if (wallFrac >= 0.55 && pairFrac < 0.35) return 0;
  if (pairFrac >= 0.35 && alongFrac >= 0.5) {
    return Math.min(0.95, 0.4 + pairFrac);
  }
  if (alongFrac >= 0.65 && pairFrac < 0.35) {
    return Math.min(0.85, 0.3 + alongFrac * 0.5);
  }
  return 0;
}

/** Fraction of the gap span that has in-band linework (for long-gap bridging). */
function inBandCoverage(thin: BinaryMask, g: PixelGap, wallThickness = 8): number {
  const horiz = gapIsHorizontal(g);
  const steps = Math.max(6, Math.floor(gapLength(g)));
  const half = bandHalfWidth(g, wallThickness);
  let along = 0;
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    const cx = g.x0 + (g.x1 - g.x0) * t;
    const cy = g.y0 + (g.y1 - g.y0) * t;
    let hit = false;
    for (let d = -half; d <= half; d += 1) {
      const x = Math.round(horiz ? cx : cx + d);
      const y = Math.round(horiz ? cy + d : cy);
      if (thinAt(thin, x, y)) {
        hit = true;
        break;
      }
    }
    if (hit) along += 1;
  }
  return along / (steps + 1);
}

/**
 * Rasterise wall segments (+ optional bridges) into a binary mask for exterior flood.
 * Prefer this over the pixel wall mask so thin holes in traced walls do not leak.
 */
export function rasterizeWallGraph(
  segments: PixelSegment[],
  width: number,
  height: number,
  thickness = 4,
  bridges?: PixelGap[],
): BinaryMask {
  const data = new Uint8Array(width * height);
  const stroke = (
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    segThick?: number,
  ) => {
    const half = Math.max(1, Math.floor((segThick && segThick > 0 ? segThick : thickness) / 2));
    const steps = Math.max(2, Math.floor(Math.hypot(x1 - x0, y1 - y0)));
    for (let i = 0; i <= steps; i += 1) {
      const t = i / steps;
      const cx = Math.round(x0 + (x1 - x0) * t);
      const cy = Math.round(y0 + (y1 - y0) * t);
      for (let dy = -half; dy <= half; dy += 1) {
        for (let dx = -half; dx <= half; dx += 1) {
          const x = cx + dx;
          const y = cy + dy;
          if (x >= 0 && y >= 0 && x < width && y < height) data[y * width + x] = 1;
        }
      }
    }
  };
  for (const s of segments) stroke(s.x0, s.y0, s.x1, s.y1, s.thickness);
  if (bridges) {
    for (const g of bridges) {
      if (g.openPlan || !g.kindHint || g.kindHint === 'unknown') continue;
      const t = Math.max(g.segA?.thickness ?? 0, g.segB?.thickness ?? 0) || thickness;
      stroke(g.x0, g.y0, g.x1, g.y1, t);
    }
  }
  return { width, height, data };
}

/**
 * Exterior = gaps whose midpoint's empty-space component touches the image border
 * when walls are treated as barriers (flood from border into empty pixels).
 */
export function exteriorByBorderFlood(gaps: PixelGap[], wall: BinaryMask): Set<string> {
  const { width: w, height: h, data } = wall;
  const exteriorEmpty = new Uint8Array(w * h);
  const stack: number[] = [];
  const push = (x: number, y: number) => {
    if (x < 0 || y < 0 || x >= w || y >= h) return;
    const i = y * w + x;
    if (data[i] || exteriorEmpty[i]) return;
    exteriorEmpty[i] = 1;
    stack.push(i);
  };
  for (let x = 0; x < w; x += 1) {
    push(x, 0);
    push(x, h - 1);
  }
  for (let y = 0; y < h; y += 1) {
    push(0, y);
    push(w - 1, y);
  }
  while (stack.length) {
    const i = stack.pop()!;
    const x = i % w;
    const y = (i / w) | 0;
    push(x + 1, y);
    push(x - 1, y);
    push(x, y + 1);
    push(x, y - 1);
  }

  const exterior = new Set<string>();
  for (const g of gaps) {
    const cx = Math.round((g.x0 + g.x1) / 2);
    const cy = Math.round((g.y0 + g.y1) / 2);
    const horiz = Math.abs(g.y0 - g.y1) < 2;
    const offsets = [6, 10, 14];
    let sideA = 0;
    let sideB = 0;
    for (const d of offsets) {
      const ax = horiz ? cx : cx - d;
      const ay = horiz ? cy - d : cy;
      const bx = horiz ? cx : cx + d;
      const by = horiz ? cy + d : cy;
      if (ax < 0 || ay < 0 || ax >= w || ay >= h || exteriorEmpty[ay * w + ax]) sideA += 1;
      if (bx < 0 || by < 0 || bx >= w || by >= h || exteriorEmpty[by * w + bx]) sideB += 1;
    }
    if (sideA >= 2 || sideB >= 2) exterior.add(g.id);
  }
  return exterior;
}

function median(nums: number[]): number {
  if (!nums.length) return 0;
  const s = [...nums].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

function gapInkNear(thin: BinaryMask, g: PixelGap): number {
  return thinDensityInRect(
    thin,
    Math.min(g.x0, g.x1) - 4,
    Math.min(g.y0, g.y1) - 4,
    Math.max(g.x0, g.x1) + 4,
    Math.max(g.y0, g.y1) + 4,
  );
}

export function classifyGaps(
  gaps: PixelGap[],
  thin: BinaryMask,
  wall: BinaryMask,
  opts?: {
    exteriorGaps?: Set<string>;
    wallSegments?: PixelSegment[];
    wallThickness?: number;
    /** Pre-filled hollow-rectangle windows from the wall mask. */
    hollowWindows?: import('./types').HollowWindowSpan[];
  },
): PixelGap[] {
  const cleanThin = stripGlyphLinework(thin);
  const wallTh = opts?.wallThickness ?? 8;
  const medianDoorGuess = 72; // px fallback for "longer than a door"

  // Inject pre-detected hollow windows as classified gaps when no gap covers them.
  // Snap the span onto a nearby wall segment axis so placement survives grid snap.
  const injected: PixelGap[] = [];
  let nextId = gaps.length + 1;
  for (const hw of opts?.hollowWindows ?? []) {
    const midX = (hw.x0 + hw.x1) / 2;
    const midY = (hw.y0 + hw.y1) / 2;
    const horiz = Math.abs(hw.y0 - hw.y1) < 2;
    const covered = gaps.some((g) => {
      const gx = (g.x0 + g.x1) / 2;
      const gy = (g.y0 + g.y1) / 2;
      return Math.hypot(gx - midX, gy - midY) < Math.max(8, gapLength(g) * 0.35);
    });
    if (covered) continue;
    let x0 = hw.x0;
    let y0 = hw.y0;
    let x1 = hw.x1;
    let y1 = hw.y1;
    const segs = opts?.wallSegments ?? [];
    let bestAxis: number | null = null;
    let bestD = Math.max(8, hw.thickness);
    for (const s of segs) {
      if (horiz) {
        if (Math.abs(s.y0 - s.y1) >= 2) continue;
        const y = (s.y0 + s.y1) / 2;
        const d = Math.abs(y - midY);
        const lo = Math.min(s.x0, s.x1);
        const hi = Math.max(s.x0, s.x1);
        if (d < bestD && lo <= midX && hi >= midX) {
          bestD = d;
          bestAxis = y;
        }
      } else {
        if (Math.abs(s.x0 - s.x1) >= 2) continue;
        const x = (s.x0 + s.x1) / 2;
        const d = Math.abs(x - midX);
        const lo = Math.min(s.y0, s.y1);
        const hi = Math.max(s.y0, s.y1);
        if (d < bestD && lo <= midY && hi >= midY) {
          bestD = d;
          bestAxis = x;
        }
      }
    }
    if (bestAxis != null) {
      if (horiz) {
        y0 = bestAxis;
        y1 = bestAxis;
      } else {
        x0 = bestAxis;
        x1 = bestAxis;
      }
    }
    injected.push({
      id: `g-hw-${nextId++}`,
      x0,
      y0,
      x1,
      y1,
      kindHint: 'window',
      evidence: 'inBand',
      confidence: 0.9,
    });
  }
  const allGaps = [...gaps, ...injected];

  // First pass: evidence only. In-band lines always win over arc.
  const provisional = allGaps.map((g) => {
    if (g.kindHint === 'window' && g.evidence === 'inBand' && g.id.startsWith('g-hw-')) {
      return { ...g, _inBandPending: true as const, _inBandCoverage: 1 };
    }
    const len = gapLength(g);
    const gapTh = Math.max(g.segA?.thickness ?? 0, g.segB?.thickness ?? 0, wallTh);
    const win = inBandWindowScore(cleanThin, wall, g, gapTh);
    const arc = detectDoorArc(cleanThin, g, gapTh);
    const coverage = inBandCoverage(cleanThin, g, gapTh);

    if (win >= 0.35) {
      return {
        ...g,
        kindHint: 'window' as const,
        evidence: 'inBand' as const,
        confidence: win,
        _inBandPending: true as const,
        _inBandCoverage: coverage,
      };
    }

    if (arc && len >= 12) {
      const uncertain = arc.score < 0.78;
      return {
        ...g,
        kindHint: 'door' as const,
        evidence: 'arc' as const,
        hingeEnd: arc.hingeEnd,
        swingSide: arc.swingSide,
        hinge:
          arc.hingeEnd === 'b' || arc.swingSide === 'right'
            ? ('right' as const)
            : ('left' as const),
        confidence: uncertain
          ? Math.min(0.55, 0.4 + arc.score * 0.2)
          : Math.min(0.95, 0.5 + arc.score * 0.5),
        _inBandCoverage: coverage,
      };
    }

    if (win >= 0.2) {
      return {
        ...g,
        kindHint: 'window' as const,
        evidence: 'inBand' as const,
        confidence: win,
        _inBandPending: true as const,
        _inBandCoverage: coverage,
      };
    }

    return { ...g, evidence: 'none' as const, _inBandCoverage: coverage };
  });

  // Bridgeable evidence openings for exterior flood.
  const forFlood = provisional.map((g) => {
    if ((g as { _inBandPending?: boolean })._inBandPending) {
      return { ...g, kindHint: 'opening' as const };
    }
    return g;
  });

  // Prefer rasterised wall graph so thin mask holes do not leak outdoors.
  let floodWall = wall;
  if (opts?.wallSegments?.length) {
    floodWall = rasterizeWallGraph(
      opts.wallSegments,
      wall.width,
      wall.height,
      wallTh,
      forFlood,
    );
  } else {
    // Fall back: close gaps on a copy of the pixel mask.
    const data = wall.data.slice();
    for (const g of forFlood) {
      if (g.openPlan || !g.kindHint || g.kindHint === 'unknown') continue;
      const steps = Math.max(2, Math.floor(gapLength(g)));
      for (let i = 0; i <= steps; i += 1) {
        const t = i / steps;
        const cx = Math.round(g.x0 + (g.x1 - g.x0) * t);
        const cy = Math.round(g.y0 + (g.y1 - g.y0) * t);
        for (let dy = -2; dy <= 2; dy += 1) {
          for (let dx = -2; dx <= 2; dx += 1) {
            const x = cx + dx;
            const y = cy + dy;
            if (x >= 0 && y >= 0 && x < wall.width && y < wall.height) {
              data[y * wall.width + x] = 1;
            }
          }
        }
      }
    }
    floodWall = { width: wall.width, height: wall.height, data };
  }

  const exterior = opts?.exteriorGaps ?? exteriorByBorderFlood(allGaps, floodWall);

  const doorLengths = provisional
    .filter((g) => g.kindHint === 'door' && g.evidence === 'arc')
    .map((g) => gapLength(g));
  const medianDoor = median(doorLengths) || medianDoorGuess;
  const maxDoorless = Math.max(medianDoor * 2.2, 48);
  const minDoorPx = Math.max(12, medianDoor * 0.45);

  return provisional.map((g) => {
    const len = gapLength(g);
    const pending = (g as { _inBandPending?: boolean })._inBandPending;
    const coverage =
      (g as { _inBandCoverage?: number })._inBandCoverage ?? 0;
    const {
      _inBandPending: _drop,
      _inBandCoverage: _drop2,
      ...base
    } = g as PixelGap & { _inBandPending?: boolean; _inBandCoverage?: number };
    const ext = exterior.has(g.id);

    if (pending) {
      // Long gaps (> door) only bridge when in-band lines cover ≥85% of the span.
      if (len > maxDoorless && coverage < 0.85) {
        return {
          ...base,
          kindHint: undefined,
          openPlan: true,
          evidence: 'none' as const,
          confidence: 0.35,
        };
      }
      if (ext) {
        return { ...base, kindHint: 'window' as const, evidence: 'inBand' as const };
      }
      return {
        ...base,
        kindHint: 'door' as const,
        evidence: 'inBand' as const,
        confidence: Math.min(0.55, (g.confidence ?? 0.5) * 0.85),
      };
    }

    if (g.kindHint === 'door' || g.kindHint === 'window') {
      // Same long-gap rule for any bridgeable kind without strong in-band.
      if (len > maxDoorless && coverage < 0.85 && g.evidence !== 'arc') {
        return {
          ...base,
          kindHint: undefined,
          openPlan: true,
          evidence: 'none' as const,
          confidence: 0.35,
        };
      }
      return base;
    }

    // Corner gaps across open floor need arc or in-band evidence to bridge.
    // No-evidence doorless openings are only for collinear wall ends.
    if (g.corner) {
      return {
        ...base,
        kindHint: undefined,
        evidence: 'none' as const,
        confidence: 0.3,
      };
    }

    // Use glyph-stripped linework; allow a little residual clutter near labels.
    const ink = gapInkNear(cleanThin, g);

    if (ink < 0.12 && len >= minDoorPx && len <= maxDoorless) {
      return {
        ...base,
        kindHint: 'opening' as const,
        evidence: 'none' as const,
        confidence: 0.45,
      };
    }

    if (ink < 0.12 && len > maxDoorless) {
      return {
        ...base,
        kindHint: undefined,
        openPlan: true,
        evidence: 'none' as const,
        confidence: 0.35,
      };
    }

    return {
      ...base,
      kindHint: undefined,
      evidence: 'none' as const,
      confidence: 0.3,
    };
  });
}
