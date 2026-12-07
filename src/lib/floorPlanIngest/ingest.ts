import { ROOM } from '../../units';
import { floorFaceLoops, hasEnclosedFootprint } from '../floorPlanGeometry';
import { MIN_SHORT_SIDE_PX, upscaleRgbaNearest } from './decode';
import { classifyGaps } from './openings';
import { rgbaToGray } from './raster';
import { crossCheckRooms } from './rooms';
import { consensusScale } from './scale';
import { pixelGraphToFloorPlan } from './toFloorPlan';
import type { FloorPlanIngestResult, GrayImage } from './types';
import { extractWallMask } from './wallMask';
import { buildWallGraph } from './wallGraph';
import { vectorizeWalls } from './vectorize';

function gapLengthsPx(gaps: { x0: number; y0: number; x1: number; y1: number }[]): number[] {
  return gaps.map((g) => Math.hypot(g.x1 - g.x0, g.y1 - g.y0));
}

function median(nums: number[]): number {
  if (!nums.length) return 0;
  const s = [...nums].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

export function prepareIngestRgba(
  rgba: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
  opts?: { minShortSide?: number },
): { rgba: Uint8ClampedArray; width: number; height: number; scale: number } {
  return upscaleRgbaNearest(rgba, width, height, opts?.minShortSide ?? MIN_SHORT_SIDE_PX);
}

export function ingestFloorPlanFromGray(
  gray: GrayImage,
  opts?: { inchesPerPixel?: number; inchesPerPixelScale?: number },
): FloorPlanIngestResult {
  const warnings: string[] = [];
  const { wall, thin, mode, thickness, hollowWindows } = extractWallMask(gray);
  const segments = vectorizeWalls(wall, thickness);
  if (segments.length === 0) {
    warnings.push('No wall segments detected.');
  }

  let graph = buildWallGraph(segments, {
    imageSize: { w: gray.width, h: gray.height },
    wall,
  });
  graph = { ...graph, mode };
  graph = {
    ...graph,
    gaps: classifyGaps(graph.gaps, thin, wall, {
      wallSegments: graph.segments,
      wallThickness: thickness ?? 8,
      hollowWindows,
    }),
  };

  // Scale from arc-confirmed doors only (not orientation guesses or in-band sliders).
  const arcConfirmedDoors = graph.gaps.filter(
    (g) => g.kindHint === 'door' && g.evidence === 'arc',
  );
  const doorGapMedianPx = median(gapLengthsPx(arcConfirmedDoors)) || undefined;

  const ippScale = opts?.inchesPerPixelScale ?? 1;
  const userIpp =
    opts?.inchesPerPixel != null && opts.inchesPerPixel > 0
      ? opts.inchesPerPixel / ippScale
      : undefined;

  let scale;
  if (userIpp != null) {
    scale = consensusScale([{ inchesPerPixel: userIpp, source: 'user', confidence: 1 }]);
  } else {
    scale = consensusScale([], {
      doorGapMedianPx: doorGapMedianPx && doorGapMedianPx > 0 ? doorGapMedianPx : undefined,
      wallThicknessPx: thickness && thickness > 0 ? thickness : undefined,
    });
  }

  const { plan, uncertainWallIds, uncertainOpeningIds, originShiftX, originShiftZ } =
    pixelGraphToFloorPlan(graph, scale.inchesPerPixel, {
      height: ROOM.height,
    });

  const enclosed = hasEnclosedFootprint(plan);
  const faces = enclosed ? floorFaceLoops(plan) : [];
  const faceCount = faces.length;
  const roomCount = faceCount;

  if (!enclosed) {
    warnings.push('No enclosed room found');
  }
  if (scale.provisional && userIpp == null) {
    if (doorGapMedianPx) {
      warnings.push('Scale is provisional (median door width ≈ 32″).');
    } else if (thickness) {
      warnings.push('Scale is provisional (wall thickness ≈ 5″).');
    }
  }

  const { uncertainRoomIds } = crossCheckRooms(plan, wall, graph.gaps, scale.inchesPerPixel);

  const doors = plan.openings.filter((o) => !o.doorless && o.kind !== 'window');
  const windows = plan.openings.filter((o) => o.kind === 'window');

  return {
    plan,
    underlay: {
      imageWidth: gray.width,
      imageHeight: gray.height,
      originX: -originShiftX,
      originZ: -originShiftZ,
      inchesPerPixel: scale.inchesPerPixel,
    },
    report: {
      mode,
      wallCount: plan.walls.length,
      openingCount: plan.openings.length,
      faceCount: enclosed ? faceCount : 0,
      roomCount: enclosed ? roomCount : 0,
      doorCount: doors.length,
      windowCount: windows.length,
      uncertainWallIds,
      uncertainOpeningIds,
      uncertainRoomIds,
      scale,
      warnings,
    },
  };
}

export function ingestFloorPlanFromRgba(
  rgba: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
  opts?: { inchesPerPixel?: number; minShortSide?: number },
): FloorPlanIngestResult {
  const minShortSide =
    opts?.minShortSide ??
    (opts?.inchesPerPixel != null && opts.inchesPerPixel > 0 ? 1 : MIN_SHORT_SIDE_PX);
  const prepared = prepareIngestRgba(rgba, width, height, { minShortSide });
  const { minShortSide: _omit, ...grayOpts } = opts ?? {};
  return ingestFloorPlanFromGray(rgbaToGray(prepared.rgba, prepared.width, prepared.height), {
    ...grayOpts,
    inchesPerPixelScale: prepared.scale,
  });
}