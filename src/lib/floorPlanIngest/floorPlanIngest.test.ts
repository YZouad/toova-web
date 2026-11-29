import { describe, expect, it } from 'vitest';
import {
  floorFaceLoops,
  getWallSegment,
  hasEnclosedFootprint,
  isClosedLoop,
  normalizePlanOrigin,
  openEndpointVertexIds,
  planBounds,
  type FloorPlan,
} from '../floorPlanGeometry';
import {
  syntheticArcFromWallFaceRgba,
  syntheticClosetReturnsRgba,
  syntheticCornerBetweenWindowsRgba,
  syntheticEmptyCornerGapRgba,
  syntheticFarCollinearBridgeRgba,
  syntheticGapCrossedByWallRgba,
  syntheticHollowWindowRgba,
  syntheticLabelBesideOpeningRgba,
  syntheticLShapeRgba,
  syntheticMultiRoomRgba,
  syntheticNotchedWallRgba,
  syntheticParallelCounterFrameRgba,
  syntheticPierBetweenOpeningsRgba,
  syntheticRectangleGray,
  syntheticTwoWallWeightsRgba,
  type FixtureWallStyle,
  type SyntheticMultiRoomSpec,
} from './fixtureRaster';
import { pixelGraphToFloorPlan } from './toFloorPlan';
import { ingestFloorPlanFromGray, ingestFloorPlanFromRgba, prepareIngestRgba } from './ingest';
import { classifyGaps } from './openings';
import { consensusScale, estimateScaleFromLength } from './scale';
import { countOn, otsuThreshold, thresholdGray, rgbaToGray } from './raster';
import { extractWallMask } from './wallMask';
import { vectorizeWalls } from './vectorize';
import { buildWallGraph, wallSupportScore } from './wallGraph';
import { MIN_SHORT_SIDE_PX } from './decode';

describe('floorPlanIngest raster', () => {
  it('Otsu thresholds a dark rectangle ring', () => {
    const gray = syntheticRectangleGray(120, 100, 6, false);
    const mask = thresholdGray(gray);
    const on = countOn(mask);
    expect(on).toBeGreaterThan(100);
    const hist = new Uint32Array(256);
    for (let i = 0; i < gray.data.length; i += 1) hist[gray.data[i]!]! += 1;
    const t = otsuThreshold(hist);
    expect(t).toBeGreaterThanOrEqual(0);
    expect(t).toBeLessThanOrEqual(255);
    const explicit = thresholdGray(gray, 128);
    expect(countOn(explicit)).toBeGreaterThan(50);
  });
});

describe('vectorizeWalls', () => {
  it('finds four sides of a hollow rectangle', () => {
    const gray = syntheticRectangleGray(200, 150, 4, true);
    const { wall } = extractWallMask(gray);
    const segments = vectorizeWalls(wall);
    const horiz = segments.filter((s) => Math.abs(s.y0 - s.y1) < 2);
    const vert = segments.filter((s) => Math.abs(s.x0 - s.x1) < 2);
    expect(horiz.length).toBeGreaterThanOrEqual(2);
    expect(vert.length).toBeGreaterThanOrEqual(2);
    expect(segments.length).toBeGreaterThanOrEqual(4);
  });

  it('does not emit parallel duplicate walls for a thick solid rectangle', () => {
    const gray = syntheticRectangleGray(200, 150, 10, false);
    const { wall } = extractWallMask(gray);
    const segments = vectorizeWalls(wall);
    const horiz = segments.filter((s) => Math.abs(s.y0 - s.y1) < 2);
    // At most one top and one bottom (plus maybe short stubs filtered).
    const byY = new Map<number, number>();
    for (const s of horiz) {
      const y = Math.round((s.y0 + s.y1) / 2);
      byY.set(y, (byY.get(y) ?? 0) + 1);
    }
    // No two long horizontals within 8px of each other.
    const ys = [...byY.keys()].sort((a, b) => a - b);
    for (let i = 1; i < ys.length; i += 1) {
      expect(ys[i]! - ys[i - 1]!).toBeGreaterThan(8);
    }
  });
});

describe('consensusScale', () => {
  it('confirms when two estimates agree', () => {
    const a = estimateScaleFromLength(32, 32, 'door');
    const b = estimateScaleFromLength(64, 64, 'wall');
    const c = consensusScale([a, b]);
    expect(c.confirmed).toBe(true);
    expect(c.inchesPerPixel).toBeCloseTo(1, 5);
  });

  it('uses median door as provisional scale', () => {
    const c = consensusScale([], { doorGapMedianPx: 16 });
    expect(c.provisional).toBe(true);
    expect(c.inchesPerPixel).toBeCloseTo(2, 5);
  });

  it('falls back to wall thickness as 5 inches', () => {
    const c = consensusScale([], { wallThicknessPx: 10 });
    expect(c.provisional).toBe(true);
    expect(c.inchesPerPixel).toBeCloseTo(0.5, 5);
  });
});

describe('ingestFloorPlanFromGray e2e', () => {
  it('builds a plan with four walls and enclosed footprint', () => {
    const gray = syntheticRectangleGray(200, 150, 8, false);
    const result = ingestFloorPlanFromGray(gray, { inchesPerPixel: 1 });
    expect(result.report.wallCount).toBeGreaterThanOrEqual(4);
    expect(isClosedLoop(result.plan)).toBe(true);
    expect(hasEnclosedFootprint(result.plan)).toBe(true);
    expect(result.underlay.inchesPerPixel).toBe(1);
    expect(result.report.mode).toBe('solid');
  });
});

function planWallSegmentsIn(plan: FloorPlan) {
  return plan.walls
    .map((w) => getWallSegment(plan, w))
    .filter((s): s is NonNullable<typeof s> => !!s)
    .map((s) => ({
      x0: s.start.x,
      z0: s.start.z,
      x1: s.end.x,
      z1: s.end.z,
    }));
}

function assertWallGeometryRough(plan: FloorPlan, spec: SyntheticMultiRoomSpec, tolIn = 6) {
  const b = planBounds(plan);
  expect(b.width).toBeGreaterThanOrEqual(spec.widthIn - tolIn);
  expect(b.depth).toBeGreaterThanOrEqual(spec.depthIn - tolIn);
  expect(Math.abs(b.minX)).toBeLessThanOrEqual(tolIn);
  expect(Math.abs(b.minZ)).toBeLessThanOrEqual(tolIn);

  const segs = planWallSegmentsIn(plan);
  const north = segs.find(
    (s) =>
      Math.abs(s.z0 - s.z1) < 1 &&
      Math.abs(s.z0) <= tolIn &&
      Math.abs(s.x1 - s.x0 - spec.widthIn) <= tolIn,
  );
  const south = segs.find(
    (s) =>
      Math.abs(s.z0 - s.z1) < 1 &&
      Math.abs(s.z0 - spec.depthIn) <= tolIn &&
      Math.abs(s.x1 - s.x0 - spec.widthIn) <= tolIn,
  );
  const west = segs.find((s) => Math.abs(s.x0 - s.x1) < 1 && Math.abs(s.x0) <= tolIn);
  const east = segs.find(
    (s) => Math.abs(s.x0 - s.x1) < 1 && Math.abs(s.x0 - spec.widthIn) <= tolIn,
  );
  // Strict: one continuous partition spanning nearly full width.
  const partition = segs.find(
    (s) =>
      Math.abs(s.z0 - s.z1) < 1 &&
      Math.abs(s.z0 - spec.partitionZIn) <= tolIn &&
      Math.abs(s.x1 - s.x0) >= spec.widthIn - tolIn * 3,
  );

  expect(north).toBeDefined();
  expect(south).toBeDefined();
  expect(west).toBeDefined();
  expect(east).toBeDefined();
  expect(partition).toBeDefined();
}

function countParallelDuplicates(plan: FloorPlan, tolIn = 8): number {
  const segs = planWallSegmentsIn(plan);
  let dupes = 0;
  for (let i = 0; i < segs.length; i += 1) {
    for (let j = i + 1; j < segs.length; j += 1) {
      const a = segs[i]!;
      const b = segs[j]!;
      const aH = Math.abs(a.z0 - a.z1) < 1;
      const bH = Math.abs(b.z0 - b.z1) < 1;
      if (aH && bH) {
        if (Math.abs(a.z0 - b.z0) > 0.5 && Math.abs(a.z0 - b.z0) <= tolIn) {
          const aLo = Math.min(a.x0, a.x1);
          const aHi = Math.max(a.x0, a.x1);
          const bLo = Math.min(b.x0, b.x1);
          const bHi = Math.max(b.x0, b.x1);
          const overlap = Math.min(aHi, bHi) - Math.max(aLo, bLo);
          if (overlap > Math.min(aHi - aLo, bHi - bLo) * 0.5) dupes += 1;
        }
      }
      const aV = Math.abs(a.x0 - a.x1) < 1;
      const bV = Math.abs(b.x0 - b.x1) < 1;
      if (aV && bV) {
        if (Math.abs(a.x0 - b.x0) > 0.5 && Math.abs(a.x0 - b.x0) <= tolIn) {
          const aLo = Math.min(a.z0, a.z1);
          const aHi = Math.max(a.z0, a.z1);
          const bLo = Math.min(b.z0, b.z1);
          const bHi = Math.max(b.z0, b.z1);
          const overlap = Math.min(aHi, bHi) - Math.max(aLo, bLo);
          if (overlap > Math.min(aHi - aLo, bHi - bLo) * 0.5) dupes += 1;
        }
      }
    }
  }
  return dupes;
}

describe('ingestFloorPlanFromRgba multi-room synthetic', () => {
  const styles: FixtureWallStyle[] = ['solid', 'hatched', 'grey'];

  for (const style of styles) {
    it(`ingests ${style} multi-room plan with doors, windows, and wall geometry`, () => {
      const { rgba, width, height, inchesPerPixel, spec } = syntheticMultiRoomRgba(style);
      const result = ingestFloorPlanFromRgba(rgba, width, height, { inchesPerPixel });
      const plan = normalizePlanOrigin(result.plan);

      const doors = plan.openings.filter((o) => o.kind === 'door' && !o.doorless);
      const windows = plan.openings.filter((o) => o.kind === 'window');

      expect(result.report.roomCount).toBe(2);
      expect(result.report.faceCount).toBe(2);
      expect(hasEnclosedFootprint(plan)).toBe(true);
      expect(doors.length).toBe(1);
      expect(windows.length).toBe(1);
      assertWallGeometryRough(plan, spec, style === 'hatched' ? 12 : 6);
      expect(openEndpointVertexIds(plan).length).toBe(0);
      expect(countParallelDuplicates(plan, 8)).toBe(0);
      expect(Math.abs(result.underlay.originX)).toBeLessThanOrEqual(6);
      expect(Math.abs(result.underlay.originZ)).toBeLessThanOrEqual(6);
    });
  }
});

describe('round-4 root-cause synthetics', () => {
  it('merges a notched first-row wall into one continuous segment', () => {
    const { rgba, width, height } = syntheticNotchedWallRgba();
    const gray = rgbaToGray(rgba, width, height);
    const { wall, thickness } = extractWallMask(gray);
    const segs = vectorizeWalls(wall, thickness);
    const horiz = segs.filter((s) => Math.abs(s.y0 - s.y1) < 1);
    const long = horiz.filter((s) => Math.abs(s.x1 - s.x0) >= 140);
    expect(long.length).toBeGreaterThanOrEqual(1);
    // Must not leave a 7 px unclassified break in the middle.
    const broken = horiz.filter(
      (s) => Math.abs(s.x1 - s.x0) < 80 && Math.abs((s.y0 + s.y1) / 2 - 34) < 6,
    );
    expect(broken.length).toBe(0);
  });

  it('keeps both closet returns next to a snap-trap perpendicular wall', () => {
    const { rgba, width, height } = syntheticClosetReturnsRgba();
    const gray = rgbaToGray(rgba, width, height);
    const { wall, thin, thickness } = extractWallMask(gray);
    const segs = vectorizeWalls(wall, thickness);
    const graph = buildWallGraph(segs, { wall, imageSize: { w: width, h: height } });
    const returns = graph.segments.filter(
      (s) =>
        Math.abs(s.y0 - s.y1) < 2 &&
        Math.abs((s.y0 + s.y1) / 2 - 84) < 8 &&
        Math.abs(s.x1 - s.x0) >= 12 &&
        Math.abs(s.x1 - s.x0) <= 40,
    );
    expect(returns.length).toBeGreaterThanOrEqual(2);
    const gaps = classifyGaps(graph.gaps, thin, wall, {
      wallSegments: graph.segments,
      wallThickness: thickness ?? 8,
    });
    const slider = gaps.find(
      (g) =>
        Math.abs(g.y0 - g.y1) < 2 &&
        Math.abs((g.y0 + g.y1) / 2 - 84) < 10 &&
        Math.abs(g.x1 - g.x0) > 40,
    );
    expect(slider?.kindHint).toBeTruthy();
  });

  it('splits a gap candidate at a perpendicular wall into slider + door', () => {
    const { rgba, width, height } = syntheticGapCrossedByWallRgba();
    const gray = rgbaToGray(rgba, width, height);
    const { wall, thin, thickness } = extractWallMask(gray);
    const segs = vectorizeWalls(wall, thickness);
    const graph = buildWallGraph(segs, { wall, imageSize: { w: width, h: height } });
    const gaps = classifyGaps(graph.gaps, thin, wall, {
      wallSegments: graph.segments,
      wallThickness: thickness ?? 8,
    });
    const onLine = gaps.filter(
      (g) => Math.abs(g.y0 - g.y1) < 2 && Math.abs((g.y0 + g.y1) / 2 - 94) < 10,
    );
    expect(onLine.length).toBeGreaterThanOrEqual(2);
    // No single candidate spanning both gaps across the pier.
    const spanning = onLine.find((g) => Math.abs(g.x1 - g.x0) > 140);
    expect(spanning).toBeUndefined();
  });

  it('keeps the pier between a window and a door on the exterior wall', () => {
    const { rgba, width, height } = syntheticPierBetweenOpeningsRgba();
    const gray = rgbaToGray(rgba, width, height);
    const { wall, thickness } = extractWallMask(gray);
    // Pier at x≈165, y=120..150 must survive the mask filters.
    let pierPx = 0;
    for (let y = 120; y <= 150; y += 1) {
      for (let x = 160; x <= 170; x += 1) {
        if (wall.data[y * width + x]) pierPx += 1;
      }
    }
    expect(pierPx).toBeGreaterThan(20);
    const segs = vectorizeWalls(wall, thickness);
    const right = segs.filter(
      (s) => Math.abs(s.x0 - s.x1) < 2 && Math.abs((s.x0 + s.x1) / 2 - 165) < 8,
    );
    expect(right.some((s) => Math.min(s.y0, s.y1) <= 130 && Math.max(s.y0, s.y1) >= 140)).toBe(
      true,
    );
  });

  it('detects a door arc drawn from the wall face on a thick wall', () => {
    const { rgba, width, height } = syntheticArcFromWallFaceRgba();
    const gray = rgbaToGray(rgba, width, height);
    const { wall, thin, thickness } = extractWallMask(gray);
    const segs = vectorizeWalls(wall, thickness);
    const graph = buildWallGraph(segs, { wall, imageSize: { w: width, h: height } });
    const gaps = classifyGaps(graph.gaps, thin, wall, {
      wallSegments: graph.segments,
      wallThickness: thickness ?? 12,
    });
    const door = gaps.find(
      (g) =>
        g.kindHint === 'door' &&
        g.evidence === 'arc' &&
        Math.abs(g.y0 - g.y1) < 2 &&
        Math.abs(g.x1 - g.x0) >= 40,
    );
    expect(door).toBeDefined();
  });

  it('does not classify a doorless opening as a swing door from label glyphs', () => {
    const { rgba, width, height } = syntheticLabelBesideOpeningRgba();
    const gray = rgbaToGray(rgba, width, height);
    const { wall, thin, thickness } = extractWallMask(gray);
    const segs = vectorizeWalls(wall, thickness);
    const graph = buildWallGraph(segs, { wall, imageSize: { w: width, h: height } });
    const gaps = classifyGaps(graph.gaps, thin, wall, {
      wallSegments: graph.segments,
      wallThickness: thickness ?? 8,
    });
    const gap = gaps.find(
      (g) =>
        Math.abs(g.x0 - g.x1) < 2 &&
        Math.abs((g.x0 + g.x1) / 2 - 104) < 10 &&
        Math.abs(g.y1 - g.y0) > 40,
    );
    expect(gap).toBeDefined();
    expect(gap!.evidence).not.toBe('arc');
    expect(gap!.kindHint === 'opening' || gap!.kindHint === undefined).toBe(true);
  });
});

describe('round-5 root-cause synthetics', () => {
  it('fills a hollow-rectangle window so the wall is continuous with a window opening', () => {
    const { rgba, width, height } = syntheticHollowWindowRgba();
    const result = ingestFloorPlanFromRgba(rgba, width, height, { inchesPerPixel: 1 });
    const plan = normalizePlanOrigin(result.plan);
    const windows = plan.openings.filter((o) => o.kind === 'window');
    expect(windows.length).toBeGreaterThanOrEqual(1);
    // Top wall (z≈0 after origin normalize) must span across the window.
    const segs = planWallSegmentsIn(plan);
    const top = segs.filter(
      (s) => Math.abs(s.z0 - s.z1) < 2 && Math.abs(s.z0) < 10,
    );
    const span = top.reduce((a, s) => a + Math.abs(s.x1 - s.x0), 0);
    expect(span).toBeGreaterThanOrEqual(250);
  });

  it('keeps the exterior corner block between two hollow windows', () => {
    const { rgba, width, height } = syntheticCornerBetweenWindowsRgba();
    const gray = rgbaToGray(rgba, width, height);
    const { wall } = extractWallMask(gray);
    let cornerPx = 0;
    for (let y = 140; y <= 200; y += 1) {
      for (let x = 226; x <= 240; x += 1) {
        if (wall.data[y * width + x]) cornerPx += 1;
      }
    }
    expect(cornerPx).toBeGreaterThan(100);
    const result = ingestFloorPlanFromRgba(rgba, width, height, { inchesPerPixel: 1 });
    expect(openEndpointVertexIds(result.plan).length).toBe(0);
  });

  it('does not bridge a door gap past a junction into a far collinear wall', () => {
    const { rgba, width, height } = syntheticFarCollinearBridgeRgba();
    const gray = rgbaToGray(rgba, width, height);
    const { wall, thin, thickness } = extractWallMask(gray);
    const segs = vectorizeWalls(wall, thickness);
    const graph = buildWallGraph(segs, { wall, imageSize: { w: width, h: height } });
    const gaps = classifyGaps(graph.gaps, thin, wall, {
      wallSegments: graph.segments,
      wallThickness: thickness ?? 8,
    });
    const { plan } = pixelGraphToFloorPlan({ ...graph, gaps }, 1, {});
    const segsOut = planWallSegmentsIn(plan);
    // No horizontal wall spanning from the left piece through empty space past x=250.
    const invented = segsOut.filter(
      (s) =>
        Math.abs(s.z0 - s.z1) < 2 &&
        Math.abs(s.z0 - 104) < 12 &&
        Math.min(s.x0, s.x1) < 120 &&
        Math.max(s.x0, s.x1) > 250,
    );
    expect(invented.length).toBe(0);
  });

  it('does not invent a wall across an empty corner gap', () => {
    const { rgba, width, height } = syntheticEmptyCornerGapRgba();
    const result = ingestFloorPlanFromRgba(rgba, width, height, { inchesPerPixel: 1 });
    const segs = planWallSegmentsIn(result.plan);
    const across = segs.filter(
      (s) =>
        Math.abs(s.z0 - s.z1) < 2 &&
        Math.abs(s.z0 - 104) < 12 &&
        Math.min(s.x0, s.x1) < 130 &&
        Math.max(s.x0, s.x1) > 250,
    );
    expect(across.length).toBe(0);
  });

  it('traces both thin partitions and thick exterior walls', () => {
    const { rgba, width, height } = syntheticTwoWallWeightsRgba();
    const gray = rgbaToGray(rgba, width, height);
    const { wall, thickness } = extractWallMask(gray);
    const segs = vectorizeWalls(wall, thickness);
    const partition = segs.filter(
      (s) =>
        Math.abs(s.y0 - s.y1) < 2 &&
        Math.abs((s.y0 + s.y1) / 2 - 102) < 8 &&
        Math.abs(s.x1 - s.x0) >= 40,
    );
    expect(partition.length).toBeGreaterThanOrEqual(2);
    const exterior = segs.filter(
      (s) =>
        Math.abs(s.y0 - s.y1) < 2 &&
        Math.abs((s.y0 + s.y1) / 2 - 27) < 10 &&
        (s.thickness ?? 0) >= 10,
    );
    expect(exterior.length).toBeGreaterThanOrEqual(1);
  });

  it('absorbs a parallel counter frame into the adjacent thicker wall', () => {
    const { rgba, width, height } = syntheticParallelCounterFrameRgba();
    const result = ingestFloorPlanFromRgba(rgba, width, height, { inchesPerPixel: 1 });
    expect(countParallelDuplicates(result.plan, 16)).toBe(0);
    // Counter must not create its own enclosed face under the partition.
    expect(floorFaceLoops(result.plan).length).toBe(2);
  });
});

describe('ingestFloorPlanFromRgba L-shape with faint linework', () => {
  it('finds exact rooms/doors/windows via the browser upscale path', () => {
    const { rgba, width, height } = syntheticLShapeRgba();
    // Same path as the browser: upscale to MIN_SHORT_SIDE_PX, no user ipp.
    const prepared = prepareIngestRgba(rgba, width, height, { minShortSide: MIN_SHORT_SIDE_PX });
    const gray = rgbaToGray(prepared.rgba, prepared.width, prepared.height);
    const { wall } = extractWallMask(gray);
    const segs = vectorizeWalls(wall);
    for (const s of segs) {
      expect(wallSupportScore(s, wall)).toBeGreaterThanOrEqual(0.8);
    }

    const result = ingestFloorPlanFromRgba(rgba, width, height);
    const plan = normalizePlanOrigin(result.plan);

    expect(hasEnclosedFootprint(plan)).toBe(true);
    expect(result.report.roomCount).toBe(2);
    expect(result.report.faceCount).toBe(2);

    const doors = plan.openings.filter((o) => o.kind === 'door' && !o.doorless);
    const windows = plan.openings.filter((o) => o.kind === 'window');
    const doorless = plan.openings.filter((o) => o.doorless);
    // 1 collinear door + 1 corner door; 1 exterior window.
    expect(doors.length).toBe(2);
    expect(windows.length).toBe(1);
    expect(doorless.length).toBe(0);
    expect(countParallelDuplicates(plan, 8)).toBe(0);
    expect(openEndpointVertexIds(plan).length).toBe(0);
  });
});
