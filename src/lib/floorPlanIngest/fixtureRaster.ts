import { FLOOR_PLAN_VERSION, type FloorPlan } from '../floorPlanGeometry';
import { getWallSegment } from '../floorPlanGeometry';
import { ROOM } from '../../units';
import type { GrayImage } from './types';

function setGray(data: Uint8Array, w: number, x: number, y: number, v: number) {
  if (x < 0 || y < 0) return;
  data[y * w + x] = v;
}

function strokeLine(
  data: Uint8Array,
  w: number,
  h: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  thickness: number,
  val: number,
) {
  const steps = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0), 1);
  const r = Math.floor(thickness / 2);
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    const x = Math.round(x0 + (x1 - x0) * t);
    const y = Math.round(y0 + (y1 - y0) * t);
    for (let dy = -r; dy <= r; dy += 1) {
      for (let dx = -r; dx <= r; dx += 1) {
        const nx = x + dx;
        const ny = y + dy;
        if (nx >= 0 && ny >= 0 && nx < w && ny < h) setGray(data, w, nx, ny, val);
      }
    }
  }
}

function fillRect(
  data: Uint8Array,
  w: number,
  h: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  val: number,
) {
  for (let y = y0; y <= y1; y += 1) {
    for (let x = x0; x <= x1; x += 1) {
      if (x >= 0 && y >= 0 && x < w && y < h) setGray(data, w, x, y, val);
    }
  }
}

export type FixtureWallStyle = 'solid' | 'hatched' | 'grey';

export function rasterizePlanStyle(
  plan: FloorPlan,
  style: 'solid' | 'hollow' | 'hatched' | 'grey',
  pxPerIn: number,
): { gray: GrayImage; rgba: Uint8ClampedArray } {
  const pad = 8;
  let maxX = pad;
  let maxY = pad;
  for (const v of plan.vertices) {
    maxX = Math.max(maxX, Math.round(v.x * pxPerIn) + pad);
    maxY = Math.max(maxY, Math.round(v.z * pxPerIn) + pad);
  }
  const width = maxX + pad;
  const height = maxY + pad;
  const grayData = new Uint8Array(width * height);
  grayData.fill(255);

  const thickness =
    style === 'hatched'
      ? Math.max(5, Math.round(pxPerIn * 0.65))
      : Math.max(3, Math.round(pxPerIn * 0.25));
  const ink = 20;

  for (const wall of plan.walls) {
    const seg = getWallSegment(plan, wall);
    if (!seg) continue;
    const x0 = Math.round(seg.start.x * pxPerIn);
    const y0 = Math.round(seg.start.z * pxPerIn);
    const x1 = Math.round(seg.end.x * pxPerIn);
    const y1 = Math.round(seg.end.z * pxPerIn);
    if (style === 'hollow' || style === 'hatched') {
      const off = Math.max(3, Math.ceil(thickness * (style === 'hatched' ? 0.55 : 0.6)));
      const lineTh = style === 'hatched' ? Math.max(3, Math.round(thickness * 0.35)) : 2;
      const dx = x1 - x0;
      const dy = y1 - y0;
      const len = Math.hypot(dx, dy) || 1;
      const nx = (-dy / len) * off;
      const ny = (dx / len) * off;
      strokeLine(grayData, width, height, x0 + nx, y0 + ny, x1 + nx, y1 + ny, lineTh, ink);
      strokeLine(grayData, width, height, x0 - nx, y0 - ny, x1 - nx, y1 - ny, lineTh, ink);
    } else if (style === 'solid') {
      strokeLine(grayData, width, height, x0, y0, x1, y1, thickness, ink);
    } else {
      strokeLine(grayData, width, height, x0, y0, x1, y1, thickness, 120);
    }
  }

  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < grayData.length; i += 1) {
    const g = grayData[i]!;
    const o = i * 4;
    rgba[o] = g;
    rgba[o + 1] = g;
    rgba[o + 2] = g;
    rgba[o + 3] = 255;
  }

  return { gray: { width, height, data: grayData }, rgba };
}

function strokeQuarterArc(
  data: Uint8Array,
  w: number,
  h: number,
  cx: number,
  cy: number,
  radius: number,
  startAngle: number,
  endAngle: number,
  thickness: number,
  val: number,
) {
  const steps = Math.max(12, Math.ceil(Math.abs(endAngle - startAngle) * radius));
  let px = cx + Math.cos(startAngle) * radius;
  let py = cy + Math.sin(startAngle) * radius;
  for (let i = 1; i <= steps; i += 1) {
    const t = startAngle + ((endAngle - startAngle) * i) / steps;
    const x = cx + Math.cos(t) * radius;
    const y = cy + Math.sin(t) * radius;
    strokeLine(data, w, h, px, py, x, y, thickness, val);
    px = x;
    py = y;
  }
}

export interface SyntheticMultiRoomSpec {
  /** Footprint width (inches). */
  widthIn: number;
  /** Footprint depth (inches). */
  depthIn: number;
  /** Pixels per inch. */
  pxPerIn: number;
  /** Interior partition Z from north (inches). */
  partitionZIn: number;
  doorCenterXIn: number;
  doorWidthIn: number;
  windowCenterZIn: number;
  windowWidthIn: number;
}

export const DEFAULT_MULTI_ROOM_SPEC: SyntheticMultiRoomSpec = {
  widthIn: 20 * 12,
  depthIn: 14 * 12,
  pxPerIn: 2,
  partitionZIn: 8 * 12,
  doorCenterXIn: 5 * 12,
  doorWidthIn: 32,
  windowCenterZIn: 6 * 12,
  windowWidthIn: 36,
};

export interface ExpectedWallIn {
  x0: number;
  z0: number;
  x1: number;
  z1: number;
}

/** Expected axis-aligned wall centerlines in world inches (matching DEFAULT_MULTI_ROOM_SPEC). */
export function expectedMultiRoomWalls(spec: SyntheticMultiRoomSpec = DEFAULT_MULTI_ROOM_SPEC): ExpectedWallIn[] {
  const { widthIn, depthIn, partitionZIn, doorCenterXIn, doorWidthIn, windowCenterZIn, windowWidthIn } =
    spec;
  const doorX0 = doorCenterXIn - doorWidthIn / 2;
  const doorX1 = doorCenterXIn + doorWidthIn / 2;
  const winZ0 = windowCenterZIn - windowWidthIn / 2;
  const winZ1 = windowCenterZIn + windowWidthIn / 2;
  return [
    { x0: 0, z0: 0, x1: widthIn, z1: 0 },
    { x0: 0, z0: depthIn, x1: widthIn, z1: depthIn },
    { x0: 0, z0: 0, x1: 0, z1: winZ0 },
    { x0: 0, z0: winZ1, x1: 0, z1: depthIn },
    { x0: widthIn, z0: 0, x1: widthIn, z1: depthIn },
    { x0: 0, z0: partitionZIn, x1: doorX0, z1: partitionZIn },
    { x0: doorX1, z0: partitionZIn, x1: widthIn, z1: partitionZIn },
  ];
}

/** Canonical two-room plan matching {@link DEFAULT_MULTI_ROOM_SPEC}. */
export function buildSyntheticMultiRoomPlan(spec: SyntheticMultiRoomSpec = DEFAULT_MULTI_ROOM_SPEC): FloorPlan {
  const doorX0 = spec.doorCenterXIn - spec.doorWidthIn / 2;
  const doorX1 = spec.doorCenterXIn + spec.doorWidthIn / 2;
  const winZ0 = spec.windowCenterZIn - spec.windowWidthIn / 2;
  const winZ1 = spec.windowCenterZIn + spec.windowWidthIn / 2;
  const W = spec.widthIn;
  const D = spec.depthIn;
  const P = spec.partitionZIn;
  return {
    version: FLOOR_PLAN_VERSION,
    height: ROOM.height,
    vertices: [
      { id: 'v-nw', x: 0, z: 0 },
      { id: 'v-ne', x: W, z: 0 },
      { id: 'v-se', x: W, z: D },
      { id: 'v-sw', x: 0, z: D },
      { id: 'v-w0', x: 0, z: winZ0 },
      { id: 'v-w1', x: 0, z: winZ1 },
      { id: 'v-pe', x: W, z: P },
      { id: 'v-pl', x: 0, z: P },
      { id: 'v-pd0', x: doorX0, z: P },
      { id: 'v-pd1', x: doorX1, z: P },
    ],
    walls: [
      { id: 'w-n', startId: 'v-nw', endId: 'v-ne' },
      { id: 'w-e0', startId: 'v-ne', endId: 'v-pe' },
      { id: 'w-e1', startId: 'v-pe', endId: 'v-se' },
      { id: 'w-s', startId: 'v-se', endId: 'v-sw' },
      { id: 'w-w0', startId: 'v-nw', endId: 'v-w0' },
      { id: 'w-w1', startId: 'v-w1', endId: 'v-sw' },
      { id: 'w-p0', startId: 'v-pl', endId: 'v-pd0' },
      { id: 'w-p1', startId: 'v-pd1', endId: 'v-pe' },
    ],
    openings: [],
    zones: [],
  };
}

export function syntheticMultiRoomRgba(
  style: FixtureWallStyle,
  specPartial?: Partial<SyntheticMultiRoomSpec>,
): {
  rgba: Uint8ClampedArray;
  gray: GrayImage;
  width: number;
  height: number;
  inchesPerPixel: number;
  spec: SyntheticMultiRoomSpec;
  plan: FloorPlan;
} {
  const spec: SyntheticMultiRoomSpec = { ...DEFAULT_MULTI_ROOM_SPEC, ...specPartial };
  const { pxPerIn } = spec;
  const inchesPerPixel = 1 / pxPerIn;
  const plan = buildSyntheticMultiRoomPlan(spec);
  const rasterStyle = style === 'hatched' ? 'hatched' : style;
  const { gray, rgba } = rasterizePlanStyle(plan, rasterStyle, pxPerIn);
  const { width, height, data } = gray;
  const pad = 8;
  const clutterInk = 210;

  const doorX0 = spec.doorCenterXIn - spec.doorWidthIn / 2;
  // Walls are stroked in plan inches×pxPerIn with no pad offset (see rasterizePlanStyle).
  const partY = spec.partitionZIn * pxPerIn;
  const arcR = spec.doorWidthIn * pxPerIn;
  const faintInk = 200;
  const hingeX = doorX0 * pxPerIn;
  const hingeY = partY;
  // Hinge at door start, closed leaf along +X, swing into -Y (north room).
  strokeQuarterArc(data, width, height, hingeX, hingeY, arcR, -Math.PI / 2, 0, 1, faintInk);

  // Faint double-line window marks on the west wall gap (both sides in-bounds).
  const winZ0 = (spec.windowCenterZIn - spec.windowWidthIn / 2) * pxPerIn;
  const winZ1 = (spec.windowCenterZIn + spec.windowWidthIn / 2) * pxPerIn;
  const winX = 0;
  strokeLine(data, width, height, winX + 1, winZ0, winX + 1, winZ1, 1, faintInk);
  strokeLine(data, width, height, winX + 3, winZ0, winX + 3, winZ1, 1, faintInk);

  const fx = 14 * 12 * pxPerIn;
  const fz = partY + 36 * pxPerIn;
  const tableW = 30 * pxPerIn;
  const tableD = 18 * pxPerIn;
  const drawClutter = (x0: number, y0: number, x1: number, y1: number) => {
    strokeLine(data, width, height, x0, y0, x1, y1, 1, clutterInk);
  };
  drawClutter(fx, fz, fx + tableW, fz);
  drawClutter(fx + tableW, fz, fx + tableW, fz + tableD);
  drawClutter(fx + tableW, fz + tableD, fx, fz + tableD);
  drawClutter(fx, fz + tableD, fx, fz);
  const chairX = fx + tableW + 10 * pxPerIn;
  const chairY = fz + 4 * pxPerIn;
  const chairS = 12 * pxPerIn;
  drawClutter(chairX, chairY, chairX + chairS, chairY);
  drawClutter(chairX + chairS, chairY, chairX + chairS, chairY + chairS);
  drawClutter(chairX, chairY + chairS * 0.55, chairX + chairS * 0.45, chairY);

  for (let i = 0; i < data.length; i += 1) {
    const g = data[i]!;
    const o = i * 4;
    rgba[o] = g;
    rgba[o + 1] = g;
    rgba[o + 2] = g;
    rgba[o + 3] = 255;
  }

  return {
    gray: { width, height, data },
    rgba,
    width,
    height,
    inchesPerPixel,
    spec,
    plan,
  };
}

/**
 * L-shaped two-room plan with faint-grey door arcs / window lines, one corner
 * door and one collinear door, plus one long exterior window.
 *
 * Footprint (inches): 16'×12' with a 6'×6' notch cut from the SE corner.
 * Partition at x=8' with a collinear door; north wall of the west room has a
 * corner door into the east room's south-facing opening; east exterior has a
 * long window.
 */
export interface SyntheticLShapeSpec {
  pxPerIn: number;
  /** Overall width / depth before notch. */
  widthIn: number;
  depthIn: number;
  /** Notch cut from SE. */
  notchWIn: number;
  notchDIn: number;
  /** Vertical partition X. */
  partitionXIn: number;
  collinearDoorCenterZIn: number;
  collinearDoorWidthIn: number;
  cornerDoorWidthIn: number;
  windowCenterZIn: number;
  windowWidthIn: number;
  /** Wall ink grey (dark). */
  wallInk: number;
  /** Faint linework grey for arcs / window marks. */
  faintInk: number;
}

export const DEFAULT_L_SHAPE_SPEC: SyntheticLShapeSpec = {
  // Short side ≥ 800 so the browser upscale path is a no-op.
  pxPerIn: 6,
  widthIn: 16 * 12,
  depthIn: 12 * 12,
  notchWIn: 6 * 12,
  notchDIn: 6 * 12,
  partitionXIn: 8 * 12,
  collinearDoorCenterZIn: 5 * 12,
  collinearDoorWidthIn: 32,
  cornerDoorWidthIn: 32,
  windowCenterZIn: 4 * 12,
  windowWidthIn: 48,
  wallInk: 30,
  faintInk: 200,
};

export function syntheticLShapeRgba(
  specPartial?: Partial<SyntheticLShapeSpec>,
): {
  rgba: Uint8ClampedArray;
  gray: GrayImage;
  width: number;
  height: number;
  inchesPerPixel: number;
  spec: SyntheticLShapeSpec;
} {
  const spec: SyntheticLShapeSpec = { ...DEFAULT_L_SHAPE_SPEC, ...specPartial };
  const { pxPerIn, wallInk, faintInk } = spec;
  const pad = 12;
  const W = Math.round(spec.widthIn * pxPerIn) + pad * 2;
  const H = Math.round(spec.depthIn * pxPerIn) + pad * 2;
  const data = new Uint8Array(W * H);
  data.fill(255);
  const t = Math.max(3, Math.round(pxPerIn * 0.3));

  const X = (xin: number) => pad + xin * pxPerIn;
  const Z = (zin: number) => pad + zin * pxPerIn;

  const outerW = spec.widthIn;
  const outerD = spec.depthIn;
  const notchX0 = outerW - spec.notchWIn;
  const notchZ0 = outerD - spec.notchDIn;
  const partX = spec.partitionXIn;

  const doorZ0 = spec.collinearDoorCenterZIn - spec.collinearDoorWidthIn / 2;
  const doorZ1 = spec.collinearDoorCenterZIn + spec.collinearDoorWidthIn / 2;
  const winZ0 = spec.windowCenterZIn - spec.windowWidthIn / 2;
  const winZ1 = spec.windowCenterZIn + spec.windowWidthIn / 2;
  // Corner door: west-room south wall stops short of the partition.
  const southEndX = partX - spec.cornerDoorWidthIn;

  // Outer L walls (solid dark), leaving door/window gaps undrawn.
  strokeLine(data, W, H, X(0), Z(0), X(outerW), Z(0), t, wallInk); // north
  strokeLine(data, W, H, X(0), Z(0), X(0), Z(outerD), t, wallInk); // west
  // South of west wing — corner-door gap before the partition, then continue to notch.
  strokeLine(data, W, H, X(0), Z(outerD), X(southEndX), Z(outerD), t, wallInk);
  strokeLine(data, W, H, X(partX), Z(outerD), X(notchX0), Z(outerD), t, wallInk);
  strokeLine(data, W, H, X(notchX0), Z(outerD), X(notchX0), Z(notchZ0), t, wallInk); // notch west
  strokeLine(data, W, H, X(notchX0), Z(notchZ0), X(outerW), Z(notchZ0), t, wallInk); // notch north
  // East wall with window gap.
  strokeLine(data, W, H, X(outerW), Z(0), X(outerW), Z(winZ0), t, wallInk);
  strokeLine(data, W, H, X(outerW), Z(winZ1), X(outerW), Z(notchZ0), t, wallInk);

  // Partition (vertical) full height of west wing, with collinear door gap.
  strokeLine(data, W, H, X(partX), Z(0), X(partX), Z(doorZ0), t, wallInk);
  strokeLine(data, W, H, X(partX), Z(doorZ1), X(partX), Z(outerD), t, wallInk);

  // Double-line window marks (faint).
  strokeLine(
    data,
    W,
    H,
    X(outerW) - t * 0.6,
    Z(winZ0),
    X(outerW) - t * 0.6,
    Z(winZ1),
    1,
    faintInk,
  );
  strokeLine(
    data,
    W,
    H,
    X(outerW) + t * 0.6,
    Z(winZ0),
    X(outerW) + t * 0.6,
    Z(winZ1),
    1,
    faintInk,
  );

  // Collinear door arc (faint) swinging into west room.
  // Radius = gap width in px; hinge at north end of door, swing west (-X).
  const hingeX = X(partX);
  const hingeZ = Z(doorZ0);
  const arcR = spec.collinearDoorWidthIn * pxPerIn;
  strokeQuarterArc(data, W, H, hingeX, hingeZ, arcR, Math.PI, Math.PI / 2, 1, faintInk);

  // Corner door arc: hinge at partition×south, swing west into west room.
  const cHingeX = X(partX);
  const cHingeZ = Z(outerD);
  const cArcR = spec.cornerDoorWidthIn * pxPerIn;
  strokeQuarterArc(data, W, H, cHingeX, cHingeZ, cArcR, Math.PI, (3 * Math.PI) / 2, 1, faintInk);

  const rgba = new Uint8ClampedArray(W * H * 4);
  for (let i = 0; i < data.length; i += 1) {
    const g = data[i]!;
    const o = i * 4;
    rgba[o] = g;
    rgba[o + 1] = g;
    rgba[o + 2] = g;
    rgba[o + 3] = 255;
  }

  return {
    gray: { width: W, height: H, data },
    rgba,
    width: W,
    height: H,
    inchesPerPixel: 1 / pxPerIn,
    spec,
  };
}

/**
 * Round-4 regression fixtures — each isolates one root cause from the grey plan.
 * Coordinates are in pixels; walls are solid dark ink unless noted.
 */

function blankCanvas(w: number, h: number, paper = 255): {
  data: Uint8Array;
  rgba: Uint8ClampedArray;
  width: number;
  height: number;
} {
  const data = new Uint8Array(w * h);
  data.fill(paper);
  const rgba = new Uint8ClampedArray(w * h * 4);
  return { data, rgba, width: w, height: h };
}

function syncRgba(data: Uint8Array, rgba: Uint8ClampedArray) {
  for (let i = 0; i < data.length; i += 1) {
    const g = data[i]!;
    const o = i * 4;
    rgba[o] = g;
    rgba[o + 1] = g;
    rgba[o + 2] = g;
    rgba[o + 3] = 255;
  }
}

/** Horizontal wall whose first row has a 7 px notch (bedroom1/bath1 break). */
export function syntheticNotchedWallRgba(): {
  rgba: Uint8ClampedArray;
  width: number;
  height: number;
} {
  const { data, rgba, width, height } = blankCanvas(200, 80);
  // Solid band y=30..38, x=20..180, but y=30 has a 7 px notch at x=90..96.
  for (let y = 30; y <= 38; y += 1) {
    for (let x = 20; x <= 180; x += 1) {
      if (y === 30 && x >= 90 && x <= 96) continue;
      data[y * width + x] = 20;
    }
  }
  // Side walls so the band is a partition, not a lone island.
  for (let y = 10; y <= 60; y += 1) {
    for (let t = 0; t < 6; t += 1) {
      data[y * width + (20 + t)] = 20;
      data[y * width + (175 + t)] = 20;
    }
  }
  syncRgba(data, rgba);
  return { rgba, width, height };
}

/**
 * Closet with two short returns and a slider gap, beside a long perpendicular
 * wall that used to snap the right return off its ink.
 */
export function syntheticClosetReturnsRgba(): {
  rgba: Uint8ClampedArray;
  width: number;
  height: number;
} {
  const { data, rgba, width, height } = blankCanvas(320, 200);
  const ink = 20;
  const t = 8;
  // Outer room box.
  fillRect(data, width, height, 20, 20, 280, 20 + t, ink);
  fillRect(data, width, height, 20, 160, 280, 160 + t, ink);
  fillRect(data, width, height, 20, 20, 20 + t, 160 + t, ink);
  fillRect(data, width, height, 272, 20, 280, 160 + t, ink);
  // Closet returns at y=80..88: left x=100..120, right x=200..220.
  fillRect(data, width, height, 100, 80, 120, 88, ink);
  fillRect(data, width, height, 200, 80, 220, 88, ink);
  // Left/right closet sides.
  fillRect(data, width, height, 100, 20, 100 + t, 88, ink);
  fillRect(data, width, height, 212, 20, 220, 88, ink);
  // Faint slider lines between returns.
  strokeLine(data, width, height, 122, 82, 198, 82, 1, 200);
  strokeLine(data, width, height, 122, 86, 198, 86, 1, 200);
  // Long vertical living-room wall just left of the right return (snap trap).
  fillRect(data, width, height, 230, 20, 238, 160, ink);
  syncRgba(data, rgba);
  return { rgba, width, height };
}

/**
 * Collinear wall line crossed by a perpendicular wall: slider on one side,
 * door arc on the other — must become two separate gap candidates.
 */
export function syntheticGapCrossedByWallRgba(): {
  rgba: Uint8ClampedArray;
  width: number;
  height: number;
} {
  const { data, rgba, width, height } = blankCanvas(400, 200);
  const ink = 20;
  const t = 8;
  // Horizontal wall with two gaps: [40..100] wall, gap 100..180 (slider),
  // wall pier at x=180..200 (perp junction), gap 200..280 (door), wall 280..360.
  fillRect(data, width, height, 40, 90, 100, 90 + t, ink);
  fillRect(data, width, height, 180, 90, 200, 90 + t, ink);
  fillRect(data, width, height, 280, 90, 360, 90 + t, ink);
  // Perpendicular wall down from the pier.
  fillRect(data, width, height, 186, 90, 194, 170, ink);
  // Side walls.
  fillRect(data, width, height, 40, 20, 48, 170, ink);
  fillRect(data, width, height, 352, 20, 360, 170, ink);
  fillRect(data, width, height, 40, 20, 360, 28, ink);
  fillRect(data, width, height, 40, 162, 360, 170, ink);
  // Slider double lines in first gap.
  strokeLine(data, width, height, 105, 92, 175, 92, 1, 200);
  strokeLine(data, width, height, 105, 96, 175, 96, 1, 200);
  // Door arc in second gap (hinge at x=200).
  strokeQuarterArc(data, width, height, 200, 94, 80, -Math.PI / 2, 0, 1, 200);
  syncRgba(data, rgba);
  return { rgba, width, height };
}

/** Pier between a window and a door on a vertical exterior wall. */
export function syntheticPierBetweenOpeningsRgba(): {
  rgba: Uint8ClampedArray;
  width: number;
  height: number;
} {
  const { data, rgba, width, height } = blankCanvas(200, 320);
  const ink = 20;
  const t = 10;
  // Box; right wall has window gap y=40..120, pier y=120..150, door gap y=150..230.
  fillRect(data, width, height, 20, 20, 170, 20 + t, ink);
  fillRect(data, width, height, 20, 280, 170, 280 + t, ink);
  fillRect(data, width, height, 20, 20, 20 + t, 280 + t, ink);
  // Right wall pieces + pier.
  fillRect(data, width, height, 160, 20, 170, 40, ink);
  fillRect(data, width, height, 160, 120, 170, 150, ink); // pier
  fillRect(data, width, height, 160, 230, 170, 290, ink);
  // Window double lines.
  strokeLine(data, width, height, 162, 45, 162, 115, 1, 200);
  strokeLine(data, width, height, 168, 45, 168, 115, 1, 200);
  // Door arc from wall face (offset left of centerline).
  strokeQuarterArc(data, width, height, 160, 150, 80, Math.PI, Math.PI / 2, 1, 200);
  syncRgba(data, rgba);
  return { rgba, width, height };
}

/** Door arc drawn from the wall face on a thick wall (not the centerline). */
export function syntheticArcFromWallFaceRgba(): {
  rgba: Uint8ClampedArray;
  width: number;
  height: number;
} {
  const { data, rgba, width, height } = blankCanvas(240, 200);
  const ink = 20;
  const t = 12;
  fillRect(data, width, height, 20, 20, 200, 20 + t, ink);
  fillRect(data, width, height, 20, 150, 200, 150 + t, ink);
  fillRect(data, width, height, 20, 20, 20 + t, 162, ink);
  fillRect(data, width, height, 188, 20, 200, 162, ink);
  // Partition with door gap x=80..144 at y=80.
  fillRect(data, width, height, 20, 80, 80, 80 + t, ink);
  fillRect(data, width, height, 144, 80, 200, 80 + t, ink);
  // Arc hinged at wall face (y=80), radius = gap width.
  strokeQuarterArc(data, width, height, 80, 80, 64, -Math.PI / 2, 0, 1, 200);
  syncRgba(data, rgba);
  return { rgba, width, height };
}

/** Doorless opening beside label-sized glyph blobs that look like weak arcs. */
export function syntheticLabelBesideOpeningRgba(): {
  rgba: Uint8ClampedArray;
  width: number;
  height: number;
} {
  const { data, rgba, width, height } = blankCanvas(240, 200);
  const ink = 20;
  const t = 8;
  fillRect(data, width, height, 20, 20, 200, 20 + t, ink);
  fillRect(data, width, height, 20, 150, 200, 150 + t, ink);
  fillRect(data, width, height, 20, 20, 20 + t, 158, ink);
  fillRect(data, width, height, 192, 20, 200, 158, ink);
  // Vertical walls with doorless gap y=60..120 at x=100.
  fillRect(data, width, height, 100, 20, 100 + t, 60, ink);
  fillRect(data, width, height, 100, 120, 100 + t, 158, ink);
  // Glyph-sized blobs beside the gap (fake "HALL" strokes).
  for (const [x0, y0] of [
    [50, 70],
    [55, 85],
    [48, 100],
    [60, 110],
  ] as const) {
    fillRect(data, width, height, x0, y0, x0 + 10, y0 + 12, 40);
  }
  syncRgba(data, rgba);
  return { rgba, width, height };
}

/**
 * Thick exterior wall with a hollow-rectangle window whose glass line is 1 px
 * on the axis (thick-black plan art). Face lines sit at the wall faces.
 */
export function syntheticHollowWindowRgba(): {
  rgba: Uint8ClampedArray;
  width: number;
  height: number;
} {
  const { data, rgba, width, height } = blankCanvas(320, 160);
  const ink = 20;
  const t = 14;
  // Outer box.
  fillRect(data, width, height, 20, 20, 300, 20 + t, ink);
  fillRect(data, width, height, 20, 120, 300, 120 + t, ink);
  fillRect(data, width, height, 20, 20, 20 + t, 134, ink);
  fillRect(data, width, height, 286, 20, 300, 134, ink);
  // Top wall has a hollow window x=100..180: clear the solid fill, draw faces + glass.
  fillRect(data, width, height, 100, 20, 180, 20 + t, 255);
  // Face lines at wall faces.
  strokeLine(data, width, height, 100, 20, 180, 20, 1, ink);
  strokeLine(data, width, height, 100, 20 + t - 1, 180, 20 + t - 1, 1, ink);
  // 1 px glass on the axis.
  const axis = 20 + Math.floor(t / 2);
  strokeLine(data, width, height, 100, axis, 180, axis, 1, ink);
  syncRgba(data, rgba);
  return { rgba, width, height };
}

/**
 * Exterior corner block isolated between two hollow windows (bottom-right
 * dining corner on the thick-black plan).
 */
export function syntheticCornerBetweenWindowsRgba(): {
  rgba: Uint8ClampedArray;
  width: number;
  height: number;
} {
  const { data, rgba, width, height } = blankCanvas(280, 280);
  const ink = 20;
  const t = 14;
  // Top and left walls solid.
  fillRect(data, width, height, 20, 20, 240, 20 + t, ink);
  fillRect(data, width, height, 20, 20, 20 + t, 240, ink);
  // Right wall: solid top, hollow window, corner block, hollow window, solid bot.
  fillRect(data, width, height, 226, 20, 240, 80, ink);
  // hollow window y=80..140
  strokeLine(data, width, height, 226, 80, 226, 140, 1, ink);
  strokeLine(data, width, height, 239, 80, 239, 140, 1, ink);
  strokeLine(data, width, height, 233, 80, 233, 140, 1, ink);
  // corner block y=140..200
  fillRect(data, width, height, 226, 140, 240, 200, ink);
  // hollow window y=200..240 on right, and x=160..226 on bottom
  strokeLine(data, width, height, 226, 200, 226, 240, 1, ink);
  strokeLine(data, width, height, 239, 200, 239, 240, 1, ink);
  strokeLine(data, width, height, 233, 200, 233, 240, 1, ink);
  // Bottom wall: solid left, hollow, corner.
  fillRect(data, width, height, 20, 226, 160, 240, ink);
  strokeLine(data, width, height, 160, 226, 226, 226, 1, ink);
  strokeLine(data, width, height, 160, 239, 226, 239, 1, ink);
  strokeLine(data, width, height, 160, 233, 226, 233, 1, ink);
  fillRect(data, width, height, 226, 226, 240, 240, ink);
  syncRgba(data, rgba);
  return { rgba, width, height };
}

/**
 * Door gap beside a junction where a far collinear wall exists — bridging must
 * not reach past the gap into the far wall.
 */
export function syntheticFarCollinearBridgeRgba(): {
  rgba: Uint8ClampedArray;
  width: number;
  height: number;
} {
  const { data, rgba, width, height } = blankCanvas(420, 220);
  const ink = 20;
  const t = 8;
  // Outer box.
  fillRect(data, width, height, 20, 20, 400, 20 + t, ink);
  fillRect(data, width, height, 20, 180, 400, 180 + t, ink);
  fillRect(data, width, height, 20, 20, 20 + t, 188, ink);
  fillRect(data, width, height, 392, 20, 400, 188, ink);
  // Horizontal partition at y=100: left piece x=20..100, door gap 100..160,
  // short pier 160..180, then empty until far wall 340..400.
  fillRect(data, width, height, 20, 100, 100, 100 + t, ink);
  fillRect(data, width, height, 160, 100, 180, 100 + t, ink);
  fillRect(data, width, height, 340, 100, 400, 100 + t, ink);
  // Vertical junction at the pier (makes a cut).
  fillRect(data, width, height, 166, 100, 174, 180, ink);
  // Door arc in the gap.
  strokeQuarterArc(data, width, height, 100, 100, 60, -Math.PI / 2, 0, 1, 200);
  syncRgba(data, rgba);
  return { rgba, width, height };
}

/**
 * Wall end facing a far perpendicular wall across empty floor — must not create
 * a wall (no evidence corner gap).
 */
export function syntheticEmptyCornerGapRgba(): {
  rgba: Uint8ClampedArray;
  width: number;
  height: number;
} {
  const { data, rgba, width, height } = blankCanvas(300, 240);
  const ink = 20;
  const t = 8;
  // L of walls: horizontal stub ending mid-room, vertical far wall.
  fillRect(data, width, height, 20, 20, 280, 20 + t, ink);
  fillRect(data, width, height, 20, 20, 20 + t, 200, ink);
  fillRect(data, width, height, 20, 192, 280, 200, ink);
  fillRect(data, width, height, 272, 20, 280, 200, ink);
  // Stub horizontal from left wall ending at x=120 (facing the right wall at x=272).
  fillRect(data, width, height, 20, 100, 120, 100 + t, ink);
  syncRgba(data, rgba);
  return { rgba, width, height };
}

/**
 * Two wall weights in one plan: 4 px interior partitions and 14 px exterior.
 */
export function syntheticTwoWallWeightsRgba(): {
  rgba: Uint8ClampedArray;
  width: number;
  height: number;
} {
  const { data, rgba, width, height } = blankCanvas(300, 220);
  const ink = 20;
  const te = 14;
  const ti = 4;
  fillRect(data, width, height, 20, 20, 280, 20 + te, ink);
  fillRect(data, width, height, 20, 180, 280, 180 + te, ink);
  fillRect(data, width, height, 20, 20, 20 + te, 194, ink);
  fillRect(data, width, height, 266, 20, 280, 194, ink);
  // Thin interior partition with a door gap.
  fillRect(data, width, height, 20, 100, 140, 100 + ti, ink);
  fillRect(data, width, height, 200, 100, 280, 100 + ti, ink);
  strokeQuarterArc(data, width, height, 140, 100, 60, -Math.PI / 2, 0, 1, 200);
  syncRgba(data, rgba);
  return { rgba, width, height };
}

/**
 * Black counter frame parallel to a wall, separated by a 3 px white line
 * (Bathroom 1 vanity on the thick-black plan).
 */
export function syntheticParallelCounterFrameRgba(): {
  rgba: Uint8ClampedArray;
  width: number;
  height: number;
} {
  const { data, rgba, width, height } = blankCanvas(280, 180);
  const ink = 20;
  const t = 12;
  fillRect(data, width, height, 20, 20, 260, 20 + t, ink);
  fillRect(data, width, height, 20, 140, 260, 140 + t, ink);
  fillRect(data, width, height, 20, 20, 20 + t, 152, ink);
  fillRect(data, width, height, 248, 20, 260, 152, ink);
  // Main partition.
  fillRect(data, width, height, 20, 80, 260, 80 + t, ink);
  // Counter frame 3 px below the partition's bottom face (face at y=92, gap 93..95, frame at 96..104).
  fillRect(data, width, height, 80, 96, 180, 104, ink);
  // Short returns.
  fillRect(data, width, height, 80, 92, 86, 104, ink);
  fillRect(data, width, height, 174, 92, 180, 104, ink);
  syncRgba(data, rgba);
  return { rgba, width, height };
}

/** Draw a axis-aligned rectangle wall outline for tests. */
export function syntheticRectangleGray(
  width: number,
  height: number,
  wallThickness: number,
  hollow: boolean,
): GrayImage {
  const data = new Uint8Array(width * height);
  data.fill(255);
  const ink = 15;
  const t = wallThickness;
  const innerL = t;
  const innerR = width - t - 1;
  const innerT = t;
  const innerB = height - t - 1;

  if (hollow) {
    fillRect(data, width, height, innerL, innerT, innerR, innerT + 1, ink);
    fillRect(data, width, height, innerL, innerB - 1, innerR, innerB, ink);
    fillRect(data, width, height, innerL, innerT, innerL + 1, innerB, ink);
    fillRect(data, width, height, innerR - 1, innerT, innerR, innerB, ink);
    fillRect(data, width, height, innerL + 2, innerT + 2, innerR - 2, innerT + 3, ink);
    fillRect(data, width, height, innerL + 2, innerB - 3, innerR - 2, innerB - 2, ink);
    fillRect(data, width, height, innerL + 2, innerT + 2, innerL + 3, innerB - 2, ink);
    fillRect(data, width, height, innerR - 3, innerT + 2, innerR - 2, innerB - 2, ink);
  } else {
    fillRect(data, width, height, 0, 0, width - 1, t, ink);
    fillRect(data, width, height, 0, height - t, width - 1, height - 1, ink);
    fillRect(data, width, height, 0, 0, t, height - 1, ink);
    fillRect(data, width, height, width - t, 0, width - 1, height - 1, ink);
  }

  return { width, height, data };
}