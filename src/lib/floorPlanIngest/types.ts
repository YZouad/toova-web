export interface GrayImage {
  width: number;
  height: number;
  /** 0..255 luminance, row-major. */
  data: Uint8Array;
}

export interface BinaryMask {
  width: number;
  height: number;
  /** 0 or 1 per pixel. */
  data: Uint8Array;
}

export interface PixelSegment {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  thickness?: number;
  confidence?: number;
}

/** Pre-detected hollow-rectangle window span (wall-face lines + paper inside). */
export interface HollowWindowSpan {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  /** Wall thickness of the surrounding solid wall. */
  thickness: number;
}

export type GapEvidence = 'arc' | 'inBand' | 'none';

export interface PixelGap {
  id: string;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  kindHint?: 'door' | 'window' | 'opening' | 'unknown';
  /** What ink evidence drove classification (arc-confirmed doors used for scale). */
  evidence?: GapEvidence;
  /** @deprecated Prefer hingeEnd + swingSide; kept for conversion. */
  hinge?: 'left' | 'right';
  /** Hinge at gap start (a) or end (b) along a→b. */
  hingeEnd?: 'a' | 'b';
  /** Door swing relative to directed gap a→b (left / right half-plane). */
  swingSide?: 'left' | 'right';
  /** Large open-plan void — not bridgeable. */
  openPlan?: boolean;
  /** Gap between a wall end and a facing perpendicular wall. */
  corner?: boolean;
  confidence?: number;
  /** Wall segment on the low side of the gap (for precise bridging). */
  segA?: PixelSegment;
  /** Wall segment on the high side of the gap. */
  segB?: PixelSegment;
}

export interface PixelGraph {
  segments: PixelSegment[];
  gaps: PixelGap[];
  /** Axis-aligned lines used (x=const or y=const). */
  mode: 'solid' | 'hollow';
}

export interface PixelRoom {
  id: string;
  polygon: { x: number; y: number }[];
  uncertain?: boolean;
}

export interface ScaleEstimate {
  inchesPerPixel: number;
  source: string;
  confidence: number;
}

export interface ScaleConsensus {
  inchesPerPixel: number;
  estimates: ScaleEstimate[];
  /** true when >=2 estimates agree within 5%, or user confirmed. */
  confirmed: boolean;
  provisional: boolean;
}

export interface IngestReport {
  mode: 'solid' | 'hollow';
  wallCount: number;
  openingCount: number;
  faceCount: number;
  roomCount: number;
  doorCount: number;
  windowCount: number;
  uncertainWallIds: string[];
  uncertainOpeningIds: string[];
  uncertainRoomIds: string[];
  scale: ScaleConsensus;
  warnings: string[];
}

export interface FloorPlanIngestResult {
  plan: import('../floorPlanGeometry').FloorPlan;
  underlay: {
    imageWidth: number;
    imageHeight: number;
    originX: number;
    originZ: number;
    inchesPerPixel: number;
  };
  report: IngestReport;
}