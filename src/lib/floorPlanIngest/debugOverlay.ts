/**
 * Raster debug overlays for floorplan ingest eval (Node or browser).
 * Outputs RGBA buffers the eval script can encode as PNG.
 */

import type { BinaryMask, PixelGap, PixelSegment } from './types';

export interface RgbaImage {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

export function grayToRgba(gray: {
  width: number;
  height: number;
  data: Uint8Array;
}): RgbaImage {
  const { width, height, data } = gray;
  const out = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < data.length; i += 1) {
    const g = data[i]!;
    const o = i * 4;
    out[o] = g;
    out[o + 1] = g;
    out[o + 2] = g;
    out[o + 3] = 255;
  }
  return { width, height, data: out };
}

export function maskToRgba(
  mask: BinaryMask,
  color: [number, number, number] = [220, 40, 40],
  bg: [number, number, number] = [245, 245, 245],
): RgbaImage {
  const { width, height, data } = mask;
  const out = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < data.length; i += 1) {
    const on = data[i]!;
    const o = i * 4;
    out[o] = on ? color[0] : bg[0];
    out[o + 1] = on ? color[1] : bg[1];
    out[o + 2] = on ? color[2] : bg[2];
    out[o + 3] = 255;
  }
  return { width, height, data: out };
}

function setPixel(
  img: RgbaImage,
  x: number,
  y: number,
  r: number,
  g: number,
  b: number,
  a = 255,
) {
  if (x < 0 || y < 0 || x >= img.width || y >= img.height) return;
  const o = (y * img.width + x) * 4;
  img.data[o] = r;
  img.data[o + 1] = g;
  img.data[o + 2] = b;
  img.data[o + 3] = a;
}

function blendPixel(
  img: RgbaImage,
  x: number,
  y: number,
  r: number,
  g: number,
  b: number,
  alpha: number,
) {
  if (x < 0 || y < 0 || x >= img.width || y >= img.height) return;
  const o = (y * img.width + x) * 4;
  const inv = 1 - alpha;
  img.data[o] = Math.round(img.data[o]! * inv + r * alpha);
  img.data[o + 1] = Math.round(img.data[o + 1]! * inv + g * alpha);
  img.data[o + 2] = Math.round(img.data[o + 2]! * inv + b * alpha);
  img.data[o + 3] = 255;
}

export function strokeSegment(
  img: RgbaImage,
  s: PixelSegment,
  color: [number, number, number],
  width = 2,
) {
  const steps = Math.max(Math.abs(s.x1 - s.x0), Math.abs(s.y1 - s.y0), 1);
  const half = Math.max(1, Math.floor(width / 2));
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    const x = Math.round(s.x0 + (s.x1 - s.x0) * t);
    const y = Math.round(s.y0 + (s.y1 - s.y0) * t);
    for (let dy = -half; dy <= half; dy += 1) {
      for (let dx = -half; dx <= half; dx += 1) {
        setPixel(img, x + dx, y + dy, color[0], color[1], color[2]);
      }
    }
  }
}

export function drawSegmentsOverlay(
  base: RgbaImage,
  segments: PixelSegment[],
  color: [number, number, number] = [30, 120, 220],
): RgbaImage {
  const img: RgbaImage = {
    width: base.width,
    height: base.height,
    data: base.data.slice(),
  };
  for (const s of segments) strokeSegment(img, s, color, 2);
  return img;
}

export function drawGapsOverlay(
  base: RgbaImage,
  gaps: PixelGap[],
): RgbaImage {
  const img: RgbaImage = {
    width: base.width,
    height: base.height,
    data: base.data.slice(),
  };
  for (const g of gaps) {
    const kind = g.kindHint ?? 'opening';
    const color: [number, number, number] =
      kind === 'door'
        ? [40, 180, 80]
        : kind === 'window'
          ? [40, 140, 220]
          : kind === 'opening'
            ? [220, 160, 40]
            : [160, 160, 160];
    strokeSegment(
      img,
      { x0: g.x0, y0: g.y0, x1: g.x1, y1: g.y1 },
      color,
      3,
    );
  }
  return img;
}

export function drawRoomFillsOverlay(
  base: RgbaImage,
  rooms: { polygon: { x: number; y: number }[]; color?: [number, number, number] }[],
): RgbaImage {
  const img: RgbaImage = {
    width: base.width,
    height: base.height,
    data: base.data.slice(),
  };
  const palette: [number, number, number][] = [
    [230, 100, 100],
    [100, 180, 120],
    [100, 140, 230],
    [230, 180, 80],
    [180, 100, 200],
    [80, 200, 200],
    [200, 140, 100],
    [140, 200, 160],
  ];
  for (let i = 0; i < rooms.length; i += 1) {
    const room = rooms[i]!;
    const color = room.color ?? palette[i % palette.length]!;
    const xs = room.polygon.map((p) => p.x);
    const ys = room.polygon.map((p) => p.y);
    const minX = Math.floor(Math.min(...xs));
    const maxX = Math.ceil(Math.max(...xs));
    const minY = Math.floor(Math.min(...ys));
    const maxY = Math.ceil(Math.max(...ys));
    for (let y = minY; y <= maxY; y += 1) {
      for (let x = minX; x <= maxX; x += 1) {
        if (pointInPoly(x + 0.5, y + 0.5, room.polygon)) {
          blendPixel(img, x, y, color[0], color[1], color[2], 0.35);
        }
      }
    }
  }
  return img;
}

function pointInPoly(x: number, y: number, poly: { x: number; y: number }[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i]!.x;
    const yi = poly[i]!.y;
    const xj = poly[j]!.x;
    const yj = poly[j]!.y;
    const intersect =
      yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi + 1e-9) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

export function compositeUnderGray(
  gray: { width: number; height: number; data: Uint8Array },
  paint: (img: RgbaImage) => void,
): RgbaImage {
  const img = grayToRgba(gray);
  paint(img);
  return img;
}
