import {
  faceLoopKey,
  floorFaceLoops,
  type FloorPlan,
} from '../floorPlanGeometry';
import type { BinaryMask, PixelGap, PixelGraph, PixelRoom } from './types';

function idx(w: number, x: number, y: number): number {
  return y * w + x;
}

const BRIDGEABLE = new Set(['door', 'window', 'opening']);

function bridgeableGaps(gaps: PixelGap[]): PixelGap[] {
  return gaps.filter((g) => !g.openPlan && g.kindHint != null && BRIDGEABLE.has(g.kindHint));
}

function drawLine(mask: BinaryMask, x0: number, y0: number, x1: number, y1: number, half = 1): void {
  const steps = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0), 1);
  const { width: w, height: h, data } = mask;
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    const x = Math.round(x0 + (x1 - x0) * t);
    const y = Math.round(y0 + (y1 - y0) * t);
    for (let dy = -half; dy <= half; dy += 1) {
      for (let dx = -half; dx <= half; dx += 1) {
        const nx = x + dx;
        const ny = y + dy;
        if (nx >= 0 && ny >= 0 && nx < w && ny < h) data[idx(w, nx, ny)] = 1;
      }
    }
  }
}

function buildBridgedMask(
  wall: BinaryMask,
  graph: PixelGraph,
  gaps: PixelGap[],
  dilate = 1,
): BinaryMask {
  const data = new Uint8Array(wall.data);
  const mask: BinaryMask = { width: wall.width, height: wall.height, data };
  for (const s of graph.segments) {
    drawLine(mask, s.x0, s.y0, s.x1, s.y1, 0);
  }
  for (const g of bridgeableGaps(gaps)) {
    drawLine(mask, g.x0, g.y0, g.x1, g.y1, dilate);
  }
  return mask;
}

interface RasterRegion {
  area: number;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

function touchesBorder(region: RasterRegion, w: number, h: number, margin = 4): number {
  let sides = 0;
  if (region.minX <= margin) sides += 1;
  if (region.maxX >= w - margin) sides += 1;
  if (region.minY <= margin) sides += 1;
  if (region.maxY >= h - margin) sides += 1;
  return sides;
}

function rasterInteriorCount(mask: BinaryMask, minArea: number): number {
  const { width: w, height: h, data } = mask;
  const visited = new Uint8Array(w * h);
  let count = 0;

  const flood = (sx: number, sy: number): RasterRegion => {
    const stack: [number, number][] = [[sx, sy]];
    let area = 0;
    let minX = sx;
    let maxX = sx;
    let minY = sy;
    let maxY = sy;
    visited[sy * w + sx] = 1;
    while (stack.length) {
      const [x, y] = stack.pop()!;
      area += 1;
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y);
      for (const [dx, dy] of [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
      ]) {
        const nx = x + dx;
        const ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
        const ni = ny * w + nx;
        if (visited[ni] || data[ni]) continue;
        visited[ni] = 1;
        stack.push([nx, ny]);
      }
    }
    return { area, minX, minY, maxX, maxY };
  };

  for (let y = 0; y < h; y += 2) {
    for (let x = 0; x < w; x += 2) {
      const i = y * w + x;
      if (visited[i] || data[i]) continue;
      const r = flood(x, y);
      if (r.area < minArea) continue;
      if (touchesBorder(r, w, h) >= 3) continue;
      count += 1;
    }
  }
  return count;
}

function buildGapBridgedMask(wall: BinaryMask, gaps: PixelGap[], dilate = 1): BinaryMask {
  const data = new Uint8Array(wall.data);
  const mask: BinaryMask = { width: wall.width, height: wall.height, data };
  for (const g of bridgeableGaps(gaps)) {
    drawLine(mask, g.x0, g.y0, g.x1, g.y1, dilate);
  }
  return mask;
}

function countRasterRooms(wall: BinaryMask, gaps: PixelGap[]): number {
  const totalPx = wall.width * wall.height;
  const minRoomArea = Math.max(400, Math.round(totalPx * 0.004));
  let bridged = buildGapBridgedMask(wall, gaps, 1);
  let count = rasterInteriorCount(bridged, minRoomArea);
  if (count === 0) {
    bridged = buildGapBridgedMask(wall, gaps, 2);
    count = rasterInteriorCount(bridged, minRoomArea);
  }
  return count;
}

/**
 * Compare plan topology faces to a raster flood-fill cross-check.
 */
export function crossCheckRooms(
  plan: FloorPlan,
  wall: BinaryMask,
  gaps: PixelGap[],
  _inchesPerPixel: number,
): { uncertainRoomIds: string[]; rasterRoomCount: number } {
  const faces = floorFaceLoops(plan);
  const faceKeys = faces.map((f) => faceLoopKey(f));
  const rasterRoomCount = countRasterRooms(wall, gaps);

  const disagree = Math.abs(faces.length - rasterRoomCount) > 1;
  const uncertainRoomIds = disagree ? faceKeys : [];

  return { uncertainRoomIds, rasterRoomCount };
}

function regionsToRooms(regions: RasterRegion[]): PixelRoom[] {
  return regions.map((r, i) => {
    const poly = [
      { x: r.minX, y: r.minY },
      { x: r.maxX, y: r.minY },
      { x: r.maxX, y: r.maxY },
      { x: r.minX, y: r.maxY },
      { x: r.minX, y: r.minY },
    ];
    return { id: `room-${i + 1}`, polygon: poly };
  });
}

function rasterRegionsFull(mask: BinaryMask, minArea: number): RasterRegion[] {
  const { width: w, height: h, data } = mask;
  const visited = new Uint8Array(w * h);
  const regions: RasterRegion[] = [];

  const flood = (sx: number, sy: number): RasterRegion => {
    const stack: [number, number][] = [[sx, sy]];
    let area = 0;
    let minX = sx;
    let maxX = sx;
    let minY = sy;
    let maxY = sy;
    visited[sy * w + sx] = 1;
    while (stack.length) {
      const [x, y] = stack.pop()!;
      area += 1;
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y);
      for (const [dx, dy] of [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
      ]) {
        const nx = x + dx;
        const ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
        const ni = ny * w + nx;
        if (visited[ni] || data[ni]) continue;
        visited[ni] = 1;
        stack.push([nx, ny]);
      }
    }
    return { area, minX, minY, maxX, maxY };
  };

  for (let y = 0; y < h; y += 2) {
    for (let x = 0; x < w; x += 2) {
      const i = y * w + x;
      if (visited[i] || data[i]) continue;
      const r = flood(x, y);
      if (r.area >= minArea && touchesBorder(r, w, h) < 3) regions.push(r);
    }
  }
  return regions;
}

/**
 * @deprecated Raster flood-fill for debug overlays only; room counts come from `floorFaceLoops(plan)`.
 */
export function extractRooms(
  graph: PixelGraph,
  wall: BinaryMask,
  gaps: PixelGap[],
): { rooms: PixelRoom[]; uncertainRoomIds: string[] } {
  const totalPx = wall.width * wall.height;
  const minRoomArea = Math.max(400, Math.round(totalPx * 0.004));
  let bridged = buildBridgedMask(wall, graph, gaps, 1);
  let regions = rasterRegionsFull(bridged, minRoomArea);
  if (regions.length === 0) {
    bridged = buildBridgedMask(wall, graph, gaps, 2);
    regions = rasterRegionsFull(bridged, minRoomArea);
  }
  return { rooms: regionsToRooms(regions), uncertainRoomIds: [] };
}