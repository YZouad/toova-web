/**
 * Eval harness — measures the delivered plan (what the editor receives).
 * Usage: npx tsx scripts/floorplan-ingest-eval-run.ts [--stage=walls|full]
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';
import jpeg from 'jpeg-js';
import { rgbaToGray } from '../src/lib/floorPlanIngest/raster';
import { extractWallMask } from '../src/lib/floorPlanIngest/wallMask';
import { vectorizeWalls } from '../src/lib/floorPlanIngest/vectorize';
import { buildWallGraph, wallSupportScore } from '../src/lib/floorPlanIngest/wallGraph';
import { classifyGaps } from '../src/lib/floorPlanIngest/openings';
import { prepareIngestRgba, ingestFloorPlanFromRgba } from '../src/lib/floorPlanIngest/ingest';
import {
  drawGapsOverlay,
  drawRoomFillsOverlay,
  drawSegmentsOverlay,
  grayToRgba,
  maskToRgba,
  strokeSegment,
} from '../src/lib/floorPlanIngest/debugOverlay';
import {
  floorFaceLoops,
  getWallSegment,
  openEndpointVertexIds,
} from '../src/lib/floorPlanGeometry';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const FIXTURES = path.join(ROOT, 'fixtures', 'floorplans');
const OUT = path.join(ROOT, 'fixtures', 'floorplans-out');

const stage =
  process.argv.find((a) => a.startsWith('--stage='))?.slice('--stage='.length) ?? 'full';

function decodeImage(filePath: string): {
  width: number;
  height: number;
  rgba: Uint8ClampedArray;
} {
  const buf = fs.readFileSync(filePath);
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    const decoded = jpeg.decode(buf, { useTArray: true });
    return {
      width: decoded.width,
      height: decoded.height,
      rgba: new Uint8ClampedArray(decoded.data),
    };
  }
  const png = PNG.sync.read(buf);
  return {
    width: png.width,
    height: png.height,
    rgba: new Uint8ClampedArray(png.data.buffer, png.data.byteOffset, png.data.byteLength),
  };
}

function writePng(
  filePath: string,
  width: number,
  height: number,
  rgba: Uint8ClampedArray,
) {
  const png = new PNG({ width, height });
  png.data = Buffer.from(rgba.buffer, rgba.byteOffset, rgba.byteLength);
  fs.writeFileSync(filePath, PNG.sync.write(png));
}

type ExpectedWall = {
  id: string;
  axis: 'h' | 'v';
  x?: number;
  y?: number;
  x0?: number;
  x1?: number;
  y0?: number;
  y1?: number;
};

type ExpectedOpening = {
  id: string;
  kind: 'door' | 'window' | 'slider' | 'opening';
  axis: 'h' | 'v';
  x?: number;
  y?: number;
  x0?: number;
  x1?: number;
  y0?: number;
  y1?: number;
};

type ExpectedRoom = { id: string; cx: number; cy: number };

type Expected = {
  rooms?: number | ExpectedRoom[];
  doors?: number;
  windows?: number;
  sliders?: number;
  label?: string;
  notes?: string;
  nativeSize?: { w: number; h: number };
  walls?: ExpectedWall[];
  openings?: ExpectedOpening[];
  requireExactRooms?: boolean;
  requireZeroDangling?: boolean;
  /** Fail when invented wall length / total wall length exceeds this (0..1). */
  maxInventedWallFrac?: number;
};

function meanSupport(
  segments: { x0: number; y0: number; x1: number; y1: number; thickness?: number }[],
  wall: { width: number; height: number; data: Uint8Array },
): number {
  if (!segments.length) return 0;
  let sum = 0;
  for (const s of segments) sum += wallSupportScore(s, wall);
  return sum / segments.length;
}

function scaleExpected(
  exp: ExpectedWall | ExpectedOpening,
  sx: number,
  sy: number,
): ExpectedWall | ExpectedOpening {
  const out = { ...exp };
  if (out.x != null) out.x *= sx;
  if (out.y != null) out.y *= sy;
  if (out.x0 != null) out.x0 *= sx;
  if (out.x1 != null) out.x1 *= sx;
  if (out.y0 != null) out.y0 *= sy;
  if (out.y1 != null) out.y1 *= sy;
  return out;
}

function matchWall(
  gt: ExpectedWall,
  segs: { x0: number; y0: number; x1: number; y1: number }[],
  tol: number,
): boolean {
  if (gt.axis === 'h') {
    const y = gt.y ?? 0;
    const x0 = gt.x0 ?? 0;
    const x1 = gt.x1 ?? 0;
    const span = x1 - x0;
    return segs.some((s) => {
      if (Math.abs(s.y0 - s.y1) >= 2) return false;
      if (Math.abs((s.y0 + s.y1) / 2 - y) > tol) return false;
      const lo = Math.min(s.x0, s.x1);
      const hi = Math.max(s.x0, s.x1);
      const overlap = Math.min(hi, x1) - Math.max(lo, x0);
      return overlap >= span * 0.5;
    });
  }
  const x = gt.x ?? 0;
  const y0 = gt.y0 ?? 0;
  const y1 = gt.y1 ?? 0;
  const span = y1 - y0;
  return segs.some((s) => {
    if (Math.abs(s.x0 - s.x1) >= 2) return false;
    if (Math.abs((s.x0 + s.x1) / 2 - x) > tol) return false;
    const lo = Math.min(s.y0, s.y1);
    const hi = Math.max(s.y0, s.y1);
    const overlap = Math.min(hi, y1) - Math.max(lo, y0);
    return overlap >= span * 0.5;
  });
}

/** Match GT openings against delivered plan openings (pixel space). */
function matchDeliveredOpening(
  gt: ExpectedOpening,
  openings: {
    x0: number;
    y0: number;
    x1: number;
    y1: number;
    kind: string;
    doorless?: boolean;
  }[],
  tol: number,
): { hit: boolean; kind?: string } {
  const midX =
    gt.axis === 'h' ? ((gt.x0 ?? 0) + (gt.x1 ?? 0)) / 2 : (gt.x ?? 0);
  const midY =
    gt.axis === 'v' ? ((gt.y0 ?? 0) + (gt.y1 ?? 0)) / 2 : (gt.y ?? 0);
  let best: { d: number; kind?: string } | null = null;
  for (const o of openings) {
    const ox = (o.x0 + o.x1) / 2;
    const oy = (o.y0 + o.y1) / 2;
    const d = Math.hypot(ox - midX, oy - midY);
    const len = Math.hypot(o.x1 - o.x0, o.y1 - o.y0);
    if (d > Math.max(tol * 2, len * 0.5)) continue;
    const kind =
      o.kind === 'window' ? 'window' : o.doorless ? 'opening' : 'door';
    if (!best || d < best.d) best = { d, kind };
  }
  return best ? { hit: true, kind: best.kind } : { hit: false };
}

function inventedWallLengthPx(
  plan: import('../src/lib/floorPlanGeometry').FloorPlan,
  wall: { width: number; height: number; data: Uint8Array },
  ipp: number,
  ox: number,
  oz: number,
  thickness: number,
): { invented: number; total: number } {
  let invented = 0;
  let total = 0;
  const band = Math.max(4, Math.ceil(thickness));
  for (const w of plan.walls) {
    const seg = getWallSegment(plan, w);
    if (!seg) continue;
    const x0 = (seg.start.x - ox) / ipp;
    const y0 = (seg.start.z - oz) / ipp;
    const x1 = (seg.end.x - ox) / ipp;
    const y1 = (seg.end.z - oz) / ipp;
    const len = Math.hypot(x1 - x0, y1 - y0);
    if (len < 1) continue;
    total += len;
    const horiz = Math.abs(y0 - y1) < 2;
    let best = 0;
    for (let d = -band; d <= band; d += 1) {
      const sh = horiz
        ? { x0, y0: y0 + d, x1, y1: y1 + d }
        : { x0: x0 + d, y0, x1: x1 + d, y1 };
      best = Math.max(best, wallSupportScore(sh, wall));
    }
    const opIn = plan.openings
      .filter((o) => o.wallId === w.id)
      .reduce((a, o) => a + o.width, 0);
    const openFrac = opIn / (len * ipp);
    invented += Math.max(0, 1 - best - openFrac) * len;
  }
  return { invented, total };
}

function main() {
  if (!fs.existsSync(FIXTURES)) {
    console.log(`[eval] No fixtures at ${FIXTURES}; skipping.`);
    return;
  }
  const files = fs
    .readdirSync(FIXTURES)
    .filter((f) => /\.(png|jpe?g|webp)$/i.test(f))
    .sort();
  if (files.length === 0) {
    console.log('[eval] No image fixtures; skipping.');
    return;
  }
  fs.mkdirSync(OUT, { recursive: true });

  let expected: Record<string, Expected> = {};
  const expectedPath = path.join(FIXTURES, 'expected.json');
  if (fs.existsSync(expectedPath)) {
    expected = JSON.parse(fs.readFileSync(expectedPath, 'utf8')) as Record<string, Expected>;
  }

  console.log(`[eval] stage=${stage}  fixtures=${files.length}`);
  let failed = false;

  for (const file of files) {
    const stem = path.parse(file).name;
    const full = path.join(FIXTURES, file);
    const raw = decodeImage(full);
    // Same path as browser import.
    const img = prepareIngestRgba(raw.rgba, raw.width, raw.height);
    const gray = rgbaToGray(img.rgba, img.width, img.height);
    const exp = expected[file] ?? {};

    console.log(
      `\n=== ${file} (${raw.width}x${raw.height}${img.scale !== 1 ? ` → ${img.width}x${img.height}` : ''}) ===`,
    );
    if (exp.label) console.log(`  ${exp.label}`);

    const { wall, thin, mode, thickness } = extractWallMask(gray);
    const wallOn = wall.data.reduce((a, b) => a + (b ? 1 : 0), 0);
    console.log(
      `  mask: mode=${mode} thickness≈${thickness ?? '?'} wallPx=${wallOn} (${((100 * wallOn) / (img.width * img.height)).toFixed(2)}%)`,
    );

    writePng(
      path.join(OUT, `${stem}-01-wall-mask.png`),
      wall.width,
      wall.height,
      maskToRgba(wall).data,
    );

    const segments = vectorizeWalls(wall, thickness);
    const horiz = segments.filter((s) => Math.abs(s.y0 - s.y1) < 2).length;
    const vert = segments.filter((s) => Math.abs(s.x0 - s.x1) < 2).length;
    console.log(
      `  vectorize: segments=${segments.length} (H=${horiz} V=${vert} other=${segments.length - horiz - vert}) support=${(meanSupport(segments, wall) * 100).toFixed(0)}%`,
    );

    writePng(
      path.join(OUT, `${stem}-02-centerlines.png`),
      img.width,
      img.height,
      drawSegmentsOverlay(grayToRgba(gray), segments, [20, 100, 220]).data,
    );

    const graph = buildWallGraph(segments, {
      imageSize: { w: img.width, h: img.height },
      wall,
    });
    console.log(
      `  graph: segments=${graph.segments.length} gaps=${graph.gaps.length} support=${(meanSupport(graph.segments, wall) * 100).toFixed(0)}%`,
    );
    writePng(
      path.join(OUT, `${stem}-03-graph.png`),
      img.width,
      img.height,
      drawSegmentsOverlay(grayToRgba(gray), graph.segments, [180, 40, 40]).data,
    );

    if (stage === 'walls') {
      console.log(`  (walls stage only — skipping openings/rooms)`);
      continue;
    }

    const gaps = classifyGaps(graph.gaps, thin, wall, {
      wallSegments: graph.segments,
      wallThickness: thickness ?? 8,
    });
    const doorsG = gaps.filter((g) => g.kindHint === 'door').length;
    const windowsG = gaps.filter((g) => g.kindHint === 'window').length;
    const openingsG = gaps.filter((g) => g.kindHint === 'opening').length;
    const openPlan = gaps.filter((g) => g.openPlan).length;
    console.log(
      `  openings(gaps): door=${doorsG} window=${windowsG} opening=${openingsG} openPlan=${openPlan}`,
    );
    writePng(
      path.join(OUT, `${stem}-04-openings.png`),
      img.width,
      img.height,
      drawGapsOverlay(
        drawSegmentsOverlay(grayToRgba(gray), graph.segments, [100, 100, 100]),
        gaps,
      ).data,
    );

    const result = ingestFloorPlanFromRgba(raw.rgba, raw.width, raw.height);
    const plan = result.plan;
    const faces = floorFaceLoops(plan);
    const dangling = openEndpointVertexIds(plan).length;
    const doors = plan.openings.filter((o) => o.kind === 'door' && !o.doorless).length;
    const windows = plan.openings.filter((o) => o.kind === 'window').length;
    const doorless = plan.openings.filter((o) => o.doorless).length;

    console.log(
      `  DELIVERED: walls=${plan.walls.length} verts=${plan.vertices.length} danglingEnds=${dangling}`,
    );
    console.log(
      `  DELIVERED: enclosedFaces=${faces.length} rooms(report)=${result.report.roomCount} doors=${doors} windows=${windows} doorless=${doorless}`,
    );
    console.log(
      `  DELIVERED: ipp=${result.report.scale.inchesPerPixel.toFixed(3)} underlayOrigin=(${result.underlay.originX.toFixed(1)}, ${result.underlay.originZ.toFixed(1)}) provisional=${result.report.scale.provisional}`,
    );
    console.log(
      `  warnings: ${result.report.warnings.join(' | ') || 'none'}`,
    );
    const expectedRoomCount = Array.isArray(exp.rooms) ? exp.rooms.length : exp.rooms;
    if (expectedRoomCount != null || exp.doors != null) {
      console.log(
        `  expected rooms=${expectedRoomCount ?? '?'} doors=${exp.doors ?? '?'} windows=${exp.windows ?? '?'} sliders=${exp.sliders ?? '?'}`,
      );
    }

    // Per-item ground-truth matching (native coords → ingest scale).
    if (exp.walls?.length || exp.openings?.length) {
      const sx = img.width / (exp.nativeSize?.w ?? raw.width);
      const sy = img.height / (exp.nativeSize?.h ?? raw.height);
      const tol = Math.max(10, (thickness ?? 8) * 1.5);
      const gtWalls = (exp.walls ?? []).map((w) => scaleExpected(w, sx, sy) as ExpectedWall);
      const gtOpens = (exp.openings ?? []).map((o) => scaleExpected(o, sx, sy) as ExpectedOpening);

      const matchedWalls: string[] = [];
      const missedWalls: string[] = [];
      for (const w of gtWalls) {
        if (matchWall(w, graph.segments, tol)) matchedWalls.push(w.id);
        else missedWalls.push(w.id);
      }
      console.log(
        `  walls GT: matched=${matchedWalls.length}/${gtWalls.length}` +
          (missedWalls.length ? ` missed=[${missedWalls.join(',')}]` : ''),
      );

      if (missedWalls.length) {
        for (const id of missedWalls) console.log(`    MISS wall ${id}`);
      }

      const unsupported = segments.filter((s) => wallSupportScore(s, wall) < 0.8);
      console.log(`  vectorize unsupported=${unsupported.length}`);
    }

    // Final plan overlaid with editor underlay transform.
    const ipp = result.underlay.inchesPerPixel;
    const ox = result.underlay.originX;
    const oz = result.underlay.originZ;

    // Match openings against delivered plan openings (not classified gaps).
    if (exp.openings?.length) {
      const sx = img.width / (exp.nativeSize?.w ?? raw.width);
      const sy = img.height / (exp.nativeSize?.h ?? raw.height);
      const tol = Math.max(10, (thickness ?? 8) * 1.5);
      const gtOpens = (exp.openings ?? []).map((o) => scaleExpected(o, sx, sy) as ExpectedOpening);
      const deliveredOpens = plan.openings
        .map((o) => {
          const wall = plan.walls.find((w) => w.id === o.wallId);
          if (!wall) return null;
          const seg = getWallSegment(plan, wall);
          if (!seg) return null;
          const along0 = o.offset / ipp;
          const along1 = (o.offset + o.width) / ipp;
          const tx = seg.tangent[0];
          const tz = seg.tangent[1];
          const sx0 = (seg.start.x - ox) / ipp + tx * along0;
          const sy0 = (seg.start.z - oz) / ipp + tz * along0;
          const sx1 = (seg.start.x - ox) / ipp + tx * along1;
          const sy1 = (seg.start.z - oz) / ipp + tz * along1;
          return {
            x0: sx0,
            y0: sy0,
            x1: sx1,
            y1: sy1,
            kind: o.kind,
            doorless: o.doorless,
          };
        })
        .filter((x): x is NonNullable<typeof x> => !!x);

      const matchedOpen: string[] = [];
      const missedOpen: string[] = [];
      const kindMismatch: string[] = [];
      for (const o of gtOpens) {
        const m = matchDeliveredOpening(o, deliveredOpens, tol);
        if (!m.hit) {
          missedOpen.push(o.id);
          continue;
        }
        matchedOpen.push(o.id);
        if (o.kind === 'slider') {
          if (m.kind !== 'door' && m.kind !== 'window') kindMismatch.push(`${o.id}→${m.kind ?? 'none'}`);
        } else if (o.kind === 'opening') {
          if (m.kind !== 'opening' && m.kind !== 'door') kindMismatch.push(`${o.id}→${m.kind ?? 'none'}`);
        } else if (o.kind === 'door' && m.kind !== 'door') {
          kindMismatch.push(`${o.id}→${m.kind ?? 'none'}`);
        } else if (o.kind === 'window' && m.kind !== 'window') {
          kindMismatch.push(`${o.id}→${m.kind ?? 'none'}`);
        }
      }
      console.log(
        `  openings GT (delivered): matched=${matchedOpen.length}/${gtOpens.length}` +
          (missedOpen.length ? ` missed=[${missedOpen.join(',')}]` : '') +
          (kindMismatch.length ? ` kindMismatch=[${kindMismatch.join(',')}]` : ''),
      );
      if (missedOpen.length || kindMismatch.length) {
        for (const id of missedOpen) console.log(`    MISS opening ${id}`);
        for (const km of kindMismatch) console.log(`    WRONG KIND ${km}`);
      }
    }

    {
      const inv = inventedWallLengthPx(plan, wall, ipp, ox, oz, thickness ?? 8);
      const frac = inv.total > 0 ? inv.invented / inv.total : 0;
      console.log(
        `  invented walls: ${inv.invented.toFixed(0)}/${inv.total.toFixed(0)} px (${(100 * frac).toFixed(1)}%)`,
      );
      if (exp.maxInventedWallFrac != null && frac > exp.maxInventedWallFrac) {
        console.log(
          `  FAIL: invented wall frac=${(100 * frac).toFixed(1)}% > max ${(100 * exp.maxInventedWallFrac).toFixed(0)}%`,
        );
        failed = true;
      }
    }

    if (Array.isArray(exp.rooms) && exp.rooms.length) {
      const sx = img.width / (exp.nativeSize?.w ?? raw.width);
      const sy = img.height / (exp.nativeSize?.h ?? raw.height);
      const tol = Math.max(10, (thickness ?? 8) * 1.5);
      const matchedRooms: string[] = [];
      const missedRooms: string[] = [];
      for (const room of exp.rooms) {
        const cx = room.cx * sx;
        const cy = room.cy * sy;
        const hit = faces.some((face) => {
          let minX = Infinity;
          let maxX = -Infinity;
          let minY = Infinity;
          let maxY = -Infinity;
          for (const v of face) {
            const px = (v.x - ox) / ipp;
            const py = (v.z - oz) / ipp;
            minX = Math.min(minX, px);
            maxX = Math.max(maxX, px);
            minY = Math.min(minY, py);
            maxY = Math.max(maxY, py);
          }
          return cx >= minX - tol && cx <= maxX + tol && cy >= minY - tol && cy <= maxY + tol;
        });
        if (hit) matchedRooms.push(room.id);
        else missedRooms.push(room.id);
      }
      console.log(
        `  rooms GT: matched=${matchedRooms.length}/${exp.rooms.length}` +
          (missedRooms.length ? ` missed=[${missedRooms.join(',')}]` : ''),
      );
      for (const id of missedRooms) console.log(`    MISS room ${id}`);
    }

    if (exp.requireExactRooms && expectedRoomCount != null && faces.length !== expectedRoomCount) {
      console.log(
        `  FAIL: enclosedFaces=${faces.length} expected=${expectedRoomCount}`,
      );
      failed = true;
    }
    if (exp.requireZeroDangling && dangling !== 0) {
      console.log(`  FAIL: danglingEnds=${dangling} expected=0`);
      failed = true;
    }
    const overlay = grayToRgba(gray);
    for (const w of plan.walls) {
      const seg = getWallSegment(plan, w);
      if (!seg) continue;
      strokeSegment(
        overlay,
        {
          x0: (seg.start.x - ox) / ipp,
          y0: (seg.start.z - oz) / ipp,
          x1: (seg.end.x - ox) / ipp,
          y1: (seg.end.z - oz) / ipp,
        },
        [220, 40, 40],
        2,
      );
    }
    writePng(path.join(OUT, `${stem}-06-delivered-plan.png`), img.width, img.height, overlay.data);

    writePng(
      path.join(OUT, `${stem}-05-rooms.png`),
      img.width,
      img.height,
      drawRoomFillsOverlay(overlay, faces.map((face) => ({
        polygon: face.map((v) => ({
          x: (v.x - ox) / ipp,
          y: (v.z - oz) / ipp,
        })),
      }))).data,
    );
  }

  console.log(`\n[eval] overlays written to ${OUT}`);
  if (failed) {
    console.error('[eval] FAILED room/dangling/invented-wall checks');
    process.exitCode = 1;
  }
}

main();
