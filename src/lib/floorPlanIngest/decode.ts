/**
 * Shared image prep for browser import and Node eval harness.
 * Upscales tiny plans so stroke thickness is measurable; never downscales.
 */

export const MIN_SHORT_SIDE_PX = 800;

export function upscaleRgbaNearest(
  rgba: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
  minShortSide = MIN_SHORT_SIDE_PX,
): { rgba: Uint8ClampedArray; width: number; height: number; scale: number } {
  const short = Math.min(width, height);
  const scale = short > 0 && short < minShortSide ? minShortSide / short : 1;
  if (scale === 1) {
    return {
      rgba: rgba instanceof Uint8ClampedArray ? rgba : new Uint8ClampedArray(rgba),
      width,
      height,
      scale: 1,
    };
  }
  const outW = Math.max(1, Math.round(width * scale));
  const outH = Math.max(1, Math.round(height * scale));
  const out = new Uint8ClampedArray(outW * outH * 4);
  for (let y = 0; y < outH; y += 1) {
    const sy = Math.min(height - 1, Math.floor(y / scale));
    for (let x = 0; x < outW; x += 1) {
      const sx = Math.min(width - 1, Math.floor(x / scale));
      const si = (sy * width + sx) * 4;
      const di = (y * outW + x) * 4;
      out[di] = rgba[si]!;
      out[di + 1] = rgba[si + 1]!;
      out[di + 2] = rgba[si + 2]!;
      out[di + 3] = rgba[si + 3]!;
    }
  }
  return { rgba: out, width: outW, height: outH, scale };
}
