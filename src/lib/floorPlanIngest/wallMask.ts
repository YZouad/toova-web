import {
  close,
  countOn,
  histogram,
  invertMask,
  localThicknessMap,
  maskAndNot,
  thresholdGray,
} from './raster';
import type { BinaryMask, GrayImage } from './types';

function idx(w: number, x: number, y: number): number {
  return y * w + x;
}

export function estimateStrokeThickness(mask: BinaryMask): number {
  const thickMap = localThicknessMap(mask);
  const { width: w, height: h, data } = mask;
  const samples: number[] = [];
  const maxStroke = Math.max(8, Math.min(40, Math.round(Math.min(w, h) * 0.08)));

  const noteRun = (run: number, thicknessSamples: number[]) => {
    if (run < 4) return;
    for (const t of thicknessSamples) {
      if (t >= 2 && t <= maxStroke) samples.push(t);
    }
  };

  for (let y = 0; y < h; y += 1) {
    let x0 = -1;
    const runThick: number[] = [];
    for (let x = 0; x <= w; x += 1) {
      const on = x < w && data[idx(w, x, y)]!;
      if (on) {
        if (x0 < 0) x0 = x;
        runThick.push(thickMap[idx(w, x, y)]!);
      } else if (x0 >= 0) {
        noteRun(x - x0, runThick);
        x0 = -1;
        runThick.length = 0;
      }
    }
  }

  for (let x = 0; x < w; x += 1) {
    let y0 = -1;
    const runThick: number[] = [];
    for (let y = 0; y <= h; y += 1) {
      const on = y < h && data[idx(w, x, y)]!;
      if (on) {
        if (y0 < 0) y0 = y;
        runThick.push(thickMap[idx(w, x, y)]!);
      } else if (y0 >= 0) {
        noteRun(y - y0, runThick);
        y0 = -1;
        runThick.length = 0;
      }
    }
  }

  if (samples.length === 0) {
    for (let i = 0; i < data.length; i += 1) {
      if (data[i]) {
        const t = thickMap[i]!;
        if (t >= 2 && t <= maxStroke) samples.push(t);
      }
    }
  }
  if (samples.length === 0) return 4;

  samples.sort((a, b) => a - b);
  const mid = samples[Math.floor(samples.length / 2)] ?? 4;
  return Math.min(40, Math.max(2, Math.round(mid)));
}

function borderOffFraction(mask: BinaryMask): number {
  const { width: w, height: h, data } = mask;
  let border = 0;
  let borderOff = 0;
  for (let x = 0; x < w; x += 1) {
    border += 2;
    if (!data[idx(w, x, 0)]) borderOff += 1;
    if (!data[idx(w, x, h - 1)]) borderOff += 1;
  }
  for (let y = 1; y < h - 1; y += 1) {
    border += 2;
    if (!data[idx(w, 0, y)]) borderOff += 1;
    if (!data[idx(w, w - 1, y)]) borderOff += 1;
  }
  return border > 0 ? borderOff / border : 0.5;
}

function selectWallPixels(ink: BinaryMask, minThick: number): BinaryMask {
  const thickMap = localThicknessMap(ink);
  const data = new Uint8Array(ink.data.length);
  for (let i = 0; i < ink.data.length; i += 1) {
    data[i] = ink.data[i]! && thickMap[i]! >= minThick ? 1 : 0;
  }
  return { width: ink.width, height: ink.height, data };
}

interface ComponentInfo {
  pixels: number[];
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

function connectedComponents(mask: BinaryMask): ComponentInfo[] {
  const { width: w, height: h, data } = mask;
  const visited = new Uint8Array(data.length);
  const out: ComponentInfo[] = [];
  const stack: number[] = [];

  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const i = idx(w, x, y);
      if (!data[i] || visited[i]) continue;
      const comp: ComponentInfo = { pixels: [], minX: x, maxX: x, minY: y, maxY: y };
      stack.push(i);
      visited[i] = 1;
      while (stack.length) {
        const ci = stack.pop()!;
        comp.pixels.push(ci);
        const cx = ci % w;
        const cy = (ci / w) | 0;
        comp.minX = Math.min(comp.minX, cx);
        comp.maxX = Math.max(comp.maxX, cx);
        comp.minY = Math.min(comp.minY, cy);
        comp.maxY = Math.max(comp.maxY, cy);
        const nbs = [
          [cx - 1, cy],
          [cx + 1, cy],
          [cx, cy - 1],
          [cx, cy + 1],
        ];
        for (const [nx, ny] of nbs) {
          if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
          const ni = idx(w, nx, ny);
          if (!data[ni] || visited[ni]) continue;
          visited[ni] = 1;
          stack.push(ni);
        }
      }
      out.push(comp);
    }
  }
  return out;
}

/**
 * Compact components whose cross dimension ≈ wall thickness and that sit on
 * an elongated wall's axis are piers between openings — keep them even when
 * they fall in the gap BETWEEN collinear wall pieces on that axis.
 */
function componentLocalThickness(
  c: ComponentInfo,
  thickMap: Float32Array,
): number {
  let sum = 0;
  let n = 0;
  for (const p of c.pixels) {
    const t = thickMap[p]!;
    if (t > 0) {
      sum += t;
      n += 1;
    }
  }
  return n > 0 ? sum / n : 0;
}

function isAxisPier(
  c: ComponentInfo,
  elongated: ComponentInfo[],
  thickness: number,
  localThick?: number,
): boolean {
  const bw = c.maxX - c.minX + 1;
  const bh = c.maxY - c.minY + 1;
  const cross = Math.min(bw, bh);
  const along = Math.max(bw, bh);
  const t = localThick && localThick > 0 ? localThick : thickness;
  if (cross < t * 0.5 || cross > t * 2.5) return false;
  if (along < t * 0.75) return false;
  const cx = (c.minX + c.maxX) / 2;
  const cy = (c.minY + c.maxY) / 2;
  const axisTol = Math.max(t * 1.5, 6);

  // Collect elongated pieces that share a vertical axis with this component.
  const vertAxis: ComponentInfo[] = [];
  const horizAxis: ComponentInfo[] = [];
  for (const e of elongated) {
    const ew = e.maxX - e.minX + 1;
    const eh = e.maxY - e.minY + 1;
    if (eh >= ew * 1.5) {
      const ex = (e.minX + e.maxX) / 2;
      if (Math.abs(cx - ex) <= axisTol) vertAxis.push(e);
    }
    if (ew >= eh * 1.5) {
      const ey = (e.minY + e.maxY) / 2;
      if (Math.abs(cy - ey) <= axisTol) horizAxis.push(e);
    }
  }

  // Pier between two collinear vertical pieces, or adjacent to one.
  if (vertAxis.length >= 1) {
    if (vertAxis.length >= 2) {
      const minY = Math.min(...vertAxis.map((e) => e.minY));
      const maxY = Math.max(...vertAxis.map((e) => e.maxY));
      if (cy >= minY - along && cy <= maxY + along) return true;
    }
    for (const e of vertAxis) {
      // Adjacent to a piece end (within a few wall thicknesses).
      if (Math.abs(cy - e.maxY) <= t * 4 || Math.abs(cy - e.minY) <= t * 4) {
        return true;
      }
      if (cy >= e.minY - along && cy <= e.maxY + along) return true;
    }
  }
  if (horizAxis.length >= 1) {
    if (horizAxis.length >= 2) {
      const minX = Math.min(...horizAxis.map((e) => e.minX));
      const maxX = Math.max(...horizAxis.map((e) => e.maxX));
      if (cx >= minX - along && cx <= maxX + along) return true;
    }
    for (const e of horizAxis) {
      if (Math.abs(cx - e.maxX) <= t * 4 || Math.abs(cx - e.minX) <= t * 4) {
        return true;
      }
      if (cx >= e.minX - along && cx <= e.maxX + along) return true;
    }
  }
  return false;
}

function rejectCompactBlobs(
  wall: BinaryMask,
  thickness: number,
  strokes?: BinaryMask,
): BinaryMask {
  const { width: w, height: h } = wall;
  const totalPx = w * h;
  const maxLogoArea = Math.max(64, totalPx * 0.002);
  const thickMap = strokes ? localThicknessMap(strokes) : null;
  const comps = connectedComponents(wall);
  const elongatedComps: ComponentInfo[] = [];
  const elongated = new Set<number>();
  for (const c of comps) {
    const bw = c.maxX - c.minX + 1;
    const bh = c.maxY - c.minY + 1;
    const aspect = Math.max(bw, bh) / Math.max(1, Math.min(bw, bh));
    if (c.pixels.length >= 12 && aspect >= 2.5) {
      elongatedComps.push(c);
      for (const p of c.pixels) elongated.add(p);
    }
  }

  const drop = new Set<number>();
  for (const c of comps) {
    const bw = c.maxX - c.minX + 1;
    const bh = c.maxY - c.minY + 1;
    const aspect = Math.max(bw, bh) / Math.max(1, Math.min(bw, bh));
    const compact = aspect < 1.8 && c.pixels.length <= maxLogoArea;
    if (!compact) continue;
    const localT = thickMap ? componentLocalThickness(c, thickMap) : thickness;
    if (isAxisPier(c, elongatedComps, thickness, localT)) continue;
    let touchesElongated = false;
    for (const p of c.pixels) {
      const cx = p % w;
      const cy = (p / w) | 0;
      for (const [dx, dy] of [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
      ]) {
        const nx = cx + dx;
        const ny = cy + dy;
        if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
        const ni = idx(w, nx, ny);
        if (elongated.has(ni) && wall.data[ni]) touchesElongated = true;
      }
    }
    if (!touchesElongated) {
      for (const p of c.pixels) drop.add(p);
    }
  }

  const data = wall.data.slice();
  for (const p of drop) data[p] = 0;
  return { width: w, height: h, data };
}

/** Keep the dominant wall CC and any other CCs that are large/elongated or axis piers. */
function keepLargestWallComponents(
  wall: BinaryMask,
  thickness: number,
  strokes?: BinaryMask,
): BinaryMask {
  const comps = connectedComponents(wall);
  if (comps.length <= 1) return wall;
  comps.sort((a, b) => b.pixels.length - a.pixels.length);
  const largest = comps[0]!.pixels.length;
  const minKeep = Math.max(40, largest * 0.08);
  const thickMap = strokes ? localThicknessMap(strokes) : null;
  const elongatedComps = comps.filter((c) => {
    const bw = c.maxX - c.minX + 1;
    const bh = c.maxY - c.minY + 1;
    const aspect = Math.max(bw, bh) / Math.max(1, Math.min(bw, bh));
    return c.pixels.length >= 12 && aspect >= 2.5;
  });
  const keep = new Set<number>();
  for (const c of comps) {
    const bw = c.maxX - c.minX + 1;
    const bh = c.maxY - c.minY + 1;
    const aspect = Math.max(bw, bh) / Math.max(1, Math.min(bw, bh));
    const localT = thickMap ? componentLocalThickness(c, thickMap) : thickness;
    if (
      c.pixels.length >= minKeep ||
      (aspect >= 4 && c.pixels.length >= 24) ||
      isAxisPier(c, elongatedComps, thickness, localT)
    ) {
      for (const p of c.pixels) keep.add(p);
    }
  }
  const data = new Uint8Array(wall.data.length);
  for (const p of keep) data[p] = 1;
  return { width: wall.width, height: wall.height, data };
}

/**
 * Between collinear thick wall runs: if both wall faces continue as thin lines
 * across ≥85% of the break and the inside is mostly paper, fill as wall and
 * record a hollow-rectangle window span.
 */
function fillHollowWindows(
  wall: BinaryMask,
  strokes: BinaryMask,
): { wall: BinaryMask; spans: import('./types').HollowWindowSpan[] } {
  const { width: w, height: h } = wall;
  const data = wall.data.slice();
  const spans: import('./types').HollowWindowSpan[] = [];
  const thickMap = localThicknessMap(strokes);

  const runsOnLine = (along: number, horiz: boolean): { lo: number; hi: number; thick: number }[] => {
    const n = horiz ? w : h;
    const out: { lo: number; hi: number; thick: number }[] = [];
    let s = -1;
    let thickSum = 0;
    let thickN = 0;
    for (let i = 0; i <= n; i += 1) {
      const on =
        i < n &&
        (horiz ? data[along * w + i]! : data[i * w + along]!);
      if (on && s < 0) {
        s = i;
        thickSum = 0;
        thickN = 0;
      }
      if (on && s >= 0) {
        const px = horiz ? along * w + i : i * w + along;
        const t = thickMap[px]!;
        if (t > 0) {
          thickSum += t;
          thickN += 1;
        }
      }
      if (!on && s >= 0) {
        if (i - s >= 4) {
          out.push({ lo: s, hi: i - 1, thick: thickN > 0 ? thickSum / thickN : 6 });
        }
        s = -1;
      }
    }
    return out;
  };

  const faceCoverage = (
    lo: number,
    hi: number,
    faceA: number,
    faceB: number,
    horiz: boolean,
  ): number => {
    const len = hi - lo + 1;
    if (len < 4) return 0;
    let hit = 0;
    for (let i = lo; i <= hi; i += 1) {
      let a = false;
      let b = false;
      for (const d of [-1, 0, 1]) {
        if (horiz) {
          const ya = faceA + d;
          const yb = faceB + d;
          if (ya >= 0 && ya < h && strokes.data[ya * w + i]) a = true;
          if (yb >= 0 && yb < h && strokes.data[yb * w + i]) b = true;
        } else {
          const xa = faceA + d;
          const xb = faceB + d;
          if (xa >= 0 && xa < w && strokes.data[i * w + xa]) a = true;
          if (xb >= 0 && xb < w && strokes.data[i * w + xb]) b = true;
        }
      }
      if (a && b) hit += 1;
    }
    return hit / len;
  };

  const paperInside = (
    lo: number,
    hi: number,
    faceA: number,
    faceB: number,
    horiz: boolean,
  ): number => {
    let paper = 0;
    let total = 0;
    const a0 = Math.min(faceA, faceB) + 1;
    const a1 = Math.max(faceA, faceB) - 1;
    if (a1 < a0) return 1;
    for (let i = lo; i <= hi; i += 1) {
      for (let a = a0; a <= a1; a += 1) {
        total += 1;
        const on = horiz ? strokes.data[a * w + i]! : strokes.data[i * w + a]!;
        if (!on) paper += 1;
      }
    }
    return total > 0 ? paper / total : 1;
  };

  const considerAxis = (axisCoord: number, horiz: boolean) => {
    const runs = runsOnLine(axisCoord, horiz);
    for (let i = 0; i < runs.length - 1; i += 1) {
      const a = runs[i]!;
      const b = runs[i + 1]!;
      const gapLo = a.hi + 1;
      const gapHi = b.lo - 1;
      const gapLen = gapHi - gapLo + 1;
      if (gapLen < 8 || gapLen > 200) continue;
      const thick = Math.round((a.thick + b.thick) / 2);
      if (thick < 4) continue;
      if (Math.abs(a.thick - b.thick) > Math.max(4, thick * 0.5)) continue;
      // Faces of the wall band around this axis line.
      const half = Math.max(2, Math.round(thick / 2));
      const faceA = axisCoord - half;
      const faceB = axisCoord + half - (thick % 2 === 0 ? 1 : 0);
      // Refine faces from neighbouring solid runs.
      let fa = faceA;
      let fb = faceB;
      if (horiz) {
        // Find actual extent of wall ink on the left run near the gap.
        let minY = axisCoord;
        let maxY = axisCoord;
        for (let x = Math.max(0, a.hi - 3); x <= a.hi; x += 1) {
          for (let y = Math.max(0, axisCoord - half - 2); y <= Math.min(h - 1, axisCoord + half + 2); y += 1) {
            if (data[y * w + x]) {
              minY = Math.min(minY, y);
              maxY = Math.max(maxY, y);
            }
          }
        }
        fa = minY;
        fb = maxY;
      } else {
        let minX = axisCoord;
        let maxX = axisCoord;
        for (let y = Math.max(0, a.hi - 3); y <= a.hi; y += 1) {
          for (let x = Math.max(0, axisCoord - half - 2); x <= Math.min(w - 1, axisCoord + half + 2); x += 1) {
            if (data[y * w + x]) {
              minX = Math.min(minX, x);
              maxX = Math.max(maxX, x);
            }
          }
        }
        fa = minX;
        fb = maxX;
      }
      if (Math.abs(fb - fa) < 3) continue;
      const cov = faceCoverage(gapLo, gapHi, fa, fb, horiz);
      if (cov < 0.85) continue;
      const paper = paperInside(gapLo, gapHi, fa, fb, horiz);
      if (paper < 0.55) continue;
      // Fill the hollow rectangle as wall.
      for (let i = gapLo; i <= gapHi; i += 1) {
        for (let a2 = Math.min(fa, fb); a2 <= Math.max(fa, fb); a2 += 1) {
          if (horiz) {
            if (a2 >= 0 && a2 < h) data[a2 * w + i] = 1;
          } else if (a2 >= 0 && a2 < w) {
            data[i * w + a2] = 1;
          }
        }
      }
      if (horiz) {
        spans.push({
          x0: gapLo,
          y0: (fa + fb) / 2,
          x1: gapHi,
          y1: (fa + fb) / 2,
          thickness: Math.abs(fb - fa) + 1,
        });
      } else {
        spans.push({
          x0: (fa + fb) / 2,
          y0: gapLo,
          x1: (fa + fb) / 2,
          y1: gapHi,
          thickness: Math.abs(fb - fa) + 1,
        });
      }
    }
  };

  // Scan rows/cols that already have significant wall mass.
  const rowMass = new Float64Array(h);
  const colMass = new Float64Array(w);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      if (!data[y * w + x]) continue;
      rowMass[y]! += 1;
      colMass[x]! += 1;
    }
  }
  const minMass = 20;
  for (let y = 0; y < h; y += 1) {
    if (rowMass[y]! >= minMass) considerAxis(y, true);
  }
  for (let x = 0; x < w; x += 1) {
    if (colMass[x]! >= minMass) considerAxis(x, false);
  }

  // Deduplicate near-identical spans (adjacent axis rows of the same window).
  const deduped: import('./types').HollowWindowSpan[] = [];
  for (const s of spans) {
    const horiz = Math.abs(s.y0 - s.y1) < 2;
    const dup = deduped.some((o) => {
      const oh = Math.abs(o.y0 - o.y1) < 2;
      if (horiz !== oh) return false;
      if (horiz) {
        return Math.abs(o.y0 - s.y0) <= 4 && Math.abs(o.x0 - s.x0) <= 4 && Math.abs(o.x1 - s.x1) <= 4;
      }
      return Math.abs(o.x0 - s.x0) <= 4 && Math.abs(o.y0 - s.y0) <= 4 && Math.abs(o.y1 - s.y1) <= 4;
    });
    if (!dup) deduped.push(s);
  }

  return { wall: { width: w, height: h, data }, spans: deduped };
}

function wallFromInk(ink: BinaryMask): {
  wall: BinaryMask;
  thickness: number;
  wallCount: number;
  inkCount: number;
  hollowSpans: import('./types').HollowWindowSpan[];
} {
  const inkCount = countOn(ink);
  const medianThickness = estimateStrokeThickness(ink);
  const minThick = Math.max(2, medianThickness * 0.55);
  let wall = selectWallPixels(ink, minThick);
  const filled = fillHollowWindows(wall, ink);
  wall = filled.wall;
  wall = rejectCompactBlobs(wall, medianThickness, ink);
  return {
    wall,
    thickness: medianThickness,
    wallCount: countOn(wall),
    inkCount,
    hollowSpans: filled.spans,
  };
}

export function extractWallMask(gray: GrayImage): {
  wall: BinaryMask;
  thin: BinaryMask;
  mode: 'solid' | 'hollow';
  thickness?: number;
  hollowWindows?: import('./types').HollowWindowSpan[];
} {
  let ink = thresholdGray(gray);
  let polarityInverted = false;
  if (borderOffFraction(ink) < 0.5) {
    ink = invertMask(ink);
    polarityInverted = true;
  }
  /** Dark wall strokes as ON — undo polarity flip used for background heuristics. */
  const strokes = polarityInverted ? invertMask(ink) : ink;

  const totalPx = strokes.width * strokes.height;
  let { wall, thickness, wallCount, inkCount, hollowSpans } = wallFromInk(strokes);
  let mode: 'solid' | 'hollow' = 'solid';

  // Thin strokes / hatching / double-line walls need fusion before thickness selection.
  const needsHollow =
    thickness <= 2 ||
    wallCount < totalPx * 0.005 ||
    wallCount < inkCount * 0.3;
  if (needsHollow) {
    mode = 'hollow';
    // Try increasing close radii until wall coverage is usable or we hit a cap.
    let best = { wall, thickness, wallCount, hollowSpans };
    for (const closeSize of [3, 5, 7, 9]) {
      const fused = close(strokes, closeSize);
      const hollowResult = wallFromInk(fused);
      if (hollowResult.wallCount > best.wallCount) {
        best = {
          wall: hollowResult.wall,
          thickness: hollowResult.thickness,
          wallCount: hollowResult.wallCount,
          hollowSpans: hollowResult.hollowSpans,
        };
      }
      // Enough structure to stop (≈1% of image or 2× prior solid pick).
      if (best.wallCount >= totalPx * 0.01 || best.wallCount >= wallCount * 2) break;
    }
    wall = best.wall;
    thickness = best.thickness;
    wallCount = best.wallCount;
    hollowSpans = best.hollowSpans;
  }

  // Keep the largest wall component(s) — drop scattered text/logo islands.
  wall = keepLargestWallComponents(wall, thickness ?? 6, strokes);

  // Re-add wall-thickness piers that sit on a kept wall's axis but were dropped
  // as compact blobs (e.g. the stub between a window and an entry door).
  wall = rescueAxisPiers(wall, strokes, thickness ?? 6);

  // Linework layer: pixels darker than paper by a margin, minus solid walls.
  // Captures faint door arcs, window lines, and sliders that Otsu misses.
  const thin = extractLinework(gray, wall);
  return { wall, thin, mode, thickness, hollowWindows: hollowSpans };
}

/**
 * After blob/component filters, restore compact wall-thickness ink that sits on
 * a column/row that already has kept wall mass — piers between openings.
 * (Kept walls are often one giant CC, so CC-aspect tests miss these.)
 */
function rescueAxisPiers(wall: BinaryMask, strokes: BinaryMask, thickness: number): BinaryMask {
  const { width: w, height: h } = wall;
  const minThick = Math.max(2, thickness * 0.55);
  const thickMap = localThicknessMap(strokes);
  const candidate: BinaryMask = {
    width: w,
    height: h,
    data: new Uint8Array(w * h),
  };
  for (let i = 0; i < strokes.data.length; i += 1) {
    if (strokes.data[i] && !wall.data[i] && thickMap[i]! >= minThick) {
      candidate.data[i] = 1;
    }
  }

  // Columns / rows with enough kept wall pixels to count as a wall axis.
  const colMass = new Float64Array(w);
  const rowMass = new Float64Array(h);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      if (!wall.data[y * w + x]) continue;
      colMass[x]! += 1;
      rowMass[y]! += 1;
    }
  }
  const minAxisMass = Math.max(20, thickness * 4);

  const missing = connectedComponents(candidate);
  const data = wall.data.slice();
  for (const c of missing) {
    const bw = c.maxX - c.minX + 1;
    const bh = c.maxY - c.minY + 1;
    const cross = Math.min(bw, bh);
    const along = Math.max(bw, bh);
    const localT = componentLocalThickness(c, thickMap) || thickness;
    if (cross < localT * 0.5 || cross > localT * 2.5) continue;
    if (along < localT * 0.75) continue;
    if (c.pixels.length > localT * localT * 12) continue;
    const cx = Math.round((c.minX + c.maxX) / 2);
    const cy = Math.round((c.minY + c.maxY) / 2);
    const axisTol = Math.max(2, Math.round(localT));

    let onAxis = false;
    if (bh >= bw) {
      // Vertical pier — need a wall column nearby with mass.
      for (let x = Math.max(0, cx - axisTol); x <= Math.min(w - 1, cx + axisTol); x += 1) {
        if (colMass[x]! >= minAxisMass) {
          onAxis = true;
          break;
        }
      }
    }
    if (bw >= bh) {
      for (let y = Math.max(0, cy - axisTol); y <= Math.min(h - 1, cy + axisTol); y += 1) {
        if (rowMass[y]! >= minAxisMass) {
          onAxis = true;
          break;
        }
      }
    }
    if (!onAxis) continue;
    for (const p of c.pixels) data[p] = 1;
  }
  return { width: w, height: h, data };
}

/** Mode of the bright half of the histogram ≈ paper grey. */
function estimatePaperGrey(gray: GrayImage): number {
  const hist = histogram(gray);
  let brightTotal = 0;
  for (let g = 128; g < 256; g += 1) brightTotal += hist[g]!;
  if (brightTotal < 16) {
    // Fall back to overall mode.
    let best = 255;
    let bestN = 0;
    for (let g = 0; g < 256; g += 1) {
      if (hist[g]! > bestN) {
        bestN = hist[g]!;
        best = g;
      }
    }
    return best;
  }
  let best = 255;
  let bestN = 0;
  for (let g = 128; g < 256; g += 1) {
    if (hist[g]! > bestN) {
      bestN = hist[g]!;
      best = g;
    }
  }
  return best;
}

/**
 * Thin / linework mask: grey darker than paper by `margin` levels, excluding
 * already-selected wall pixels. Margin starts at 15 and is intended to pick up
 * door arcs (~186-239 on the grey plan) while ignoring furniture clutter on
 * near-white paper.
 */
function extractLinework(gray: GrayImage, wall: BinaryMask, margin = 15): BinaryMask {
  const paper = estimatePaperGrey(gray);
  const t = Math.max(0, paper - margin);
  const data = new Uint8Array(gray.data.length);
  for (let i = 0; i < gray.data.length; i += 1) {
    if (wall.data[i]) continue;
    data[i] = gray.data[i]! <= t ? 1 : 0;
  }
  return { width: gray.width, height: gray.height, data };
}