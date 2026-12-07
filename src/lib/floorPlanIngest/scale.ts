import { DOOR } from '../../units';
import type { ScaleConsensus, ScaleEstimate } from './types';

export function estimateScaleFromLength(
  lengthPx: number,
  lengthIn: number,
  source: string,
): ScaleEstimate {
  if (lengthPx <= 0 || lengthIn <= 0) {
    return { inchesPerPixel: 1, source, confidence: 0.2 };
  }
  return {
    inchesPerPixel: lengthIn / lengthPx,
    source,
    confidence: source === 'user' ? 1 : 0.75,
  };
}

const WALL_THICKNESS_IN = 5;

/**
 * Combine scale estimates. When none are provided, fall back to median arc-confirmed
 * door gap (32″) or wall thickness ≈ 5″.
 */
export function consensusScale(
  estimates: ScaleEstimate[],
  opts?: { doorGapMedianPx?: number; wallThicknessPx?: number },
): ScaleConsensus {
  const usable = estimates.filter((e) => e.inchesPerPixel > 0 && e.confidence > 0);
  if (usable.length === 0) {
    const doorPx = opts?.doorGapMedianPx;
    if (doorPx && doorPx > 0) {
      return {
        inchesPerPixel: DOOR.width / doorPx,
        estimates: [
          {
            inchesPerPixel: DOOR.width / doorPx,
            source: 'door_median',
            confidence: 0.55,
          },
        ],
        confirmed: false,
        provisional: true,
      };
    }
    const thickPx = opts?.wallThicknessPx;
    if (thickPx && thickPx > 0) {
      return {
        inchesPerPixel: WALL_THICKNESS_IN / thickPx,
        estimates: [
          {
            inchesPerPixel: WALL_THICKNESS_IN / thickPx,
            source: 'wall_thickness',
            confidence: 0.45,
          },
        ],
        confirmed: false,
        provisional: true,
      };
    }
    return {
      inchesPerPixel: 1,
      estimates: [],
      confirmed: false,
      provisional: true,
    };
  }

  const sorted = [...usable].sort((a, b) => b.confidence - a.confidence);
  const primary = sorted[0]!;
  let agree = 0;
  for (const e of sorted) {
    const ratio = e.inchesPerPixel / primary.inchesPerPixel;
    if (ratio > 0.95 && ratio < 1.05) agree += 1;
  }
  const user = usable.find((e) => e.source === 'user');
  if (user) {
    return {
      inchesPerPixel: user.inchesPerPixel,
      estimates: usable,
      confirmed: true,
      provisional: false,
    };
  }
  return {
    inchesPerPixel: primary.inchesPerPixel,
    estimates: usable,
    confirmed: agree >= 2,
    provisional: agree < 2,
  };
}