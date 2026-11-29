export type {
  BinaryMask,
  FloorPlanIngestResult,
  GrayImage,
  IngestReport,
  PixelGap,
  PixelGraph,
  PixelRoom,
  PixelSegment,
  ScaleConsensus,
  ScaleEstimate,
} from './types';

export {
  cloneMask,
  close,
  countOn,
  dilate,
  erode,
  histogram,
  invertMask,
  open,
  otsuThreshold,
  rgbaToGray,
  thresholdGray,
} from './raster';

export { MIN_SHORT_SIDE_PX, upscaleRgbaNearest } from './decode';
export { estimateStrokeThickness, extractWallMask } from './wallMask';
export { vectorizeWalls } from './vectorize';
export { buildWallGraph } from './wallGraph';
export { classifyGaps } from './openings';
export { crossCheckRooms, extractRooms } from './rooms';
export { consensusScale, estimateScaleFromLength } from './scale';
export { pixelGraphToFloorPlan } from './toFloorPlan';
export {
  ingestFloorPlanFromGray,
  ingestFloorPlanFromRgba,
  prepareIngestRgba,
} from './ingest';
