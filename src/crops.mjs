/*
 * crops.mjs — DeepSeek lossless resolution (kept), native coordinate mapping,
 * show_press (400x300 around last click), and look_closer (local HD crop).
 *
 * Ported from sayhand/src/crops.rs and sayhand/src/frame.rs.
 */

export const CELL = 42;
export const GRAIN = 14;
export const MOST = 1024;
export const ZOOM = 3.0;
export const AROUND = Object.freeze([400, 300]);
export const LEAST = Object.freeze([240, 180]);

/**
 * Compute the largest size (multiples of 14, <= 1024 vision tokens) that DeepSeek
 * receives without server-side downscaling, scaled by at most `zoom`.
 *
 * @param {number} w
 * @param {number} h
 * @param {number} [zoom=1.0]
 * @returns {{ width: number, height: number }}
 */
export function kept(w, h, zoom = 1.0) {
  const wf = Math.max(1, Number(w) || 1);
  const hf = Math.max(1, Number(h) || 1);
  const z = Number.isFinite(zoom) && zoom > 0 ? zoom : 1.0;

  let k = 0;
  for (let columns = 1; columns < Math.floor(MOST / 2); columns += 1) {
    const maxRows = Math.floor((MOST - 2) / (columns + 1));
    const fit = Math.min((columns * CELL) / wf, (maxRows * CELL) / hf);
    if (fit > k) k = fit;
  }
  k = Math.min(k, z);

  const side = (n) => Math.max(1, Math.floor((n * k) / GRAIN + 1e-6)) * GRAIN;
  return { width: side(wf), height: side(hf) };
}

/**
 * Compute DeepSeek vision token count for an image of size (w, h).
 *
 * @param {number} w
 * @param {number} h
 * @returns {number}
 */
export function calculateTokens(w, h) {
  const cells = (n) => Math.ceil(Math.floor(n / GRAIN) / 3);
  return cells(h) * (cells(w) + 1) + 2;
}

/**
 * Map a point (x, y) in `sent` image coordinates back to raw `native` window pixels.
 *
 * @param {number} x
 * @param {number} y
 * @param {{ width: number, height: number }} sent
 * @param {{ width: number, height: number }} native
 * @returns {{ x: number, y: number }}
 */
export function toNative(x, y, sent, native) {
  const mapAxis = (v, s, n) => {
    if (!Number.isFinite(n) || n <= 1) return 0;
    if (!Number.isFinite(s) || s <= 0) return 0;
    return Math.max(0, Math.min(n - 1, Math.trunc(((v + 0.5) * n) / s)));
  };
  return {
    x: mapAxis(x, sent.width, native.width),
    y: mapAxis(y, sent.height, native.height),
  };
}

/**
 * Compute a box of size (boxW, boxH) around (cx, cy), clamped inside [0, rawW] x [0, rawH].
 *
 * @param {number} cx
 * @param {number} cy
 * @param {number} boxW
 * @param {number} boxH
 * @param {number} rawW
 * @param {number} rawH
 * @returns {{ x0: number, y0: number, x1: number, y1: number, width: number, height: number }}
 */
export function around(cx, cy, boxW, boxH, rawW, rawH) {
  const clampAxis = (at, size, all) => {
    const maxAll = Math.max(1, Math.round(all));
    const span = Math.max(1, Math.min(Math.round(size), maxAll));
    const from = Math.max(0, Math.min(maxAll - span, Math.round(at - span / 2)));
    return [from, from + span, span];
  };
  const [x0, x1, width] = clampAxis(cx, boxW, rawW);
  const [y0, y1, height] = clampAxis(cy, boxH, rawH);
  return { x0, y0, x1, y1, width, height };
}

/**
 * Build a 400x300 enlarged view around the last pressed point in raw window coordinates,
 * with hollow red ring & crosshair center in `outSize` coordinates and affine mapping prompt.
 *
 * @param {{ width: number, height: number }} rawSize
 * @param {{ width: number, height: number }} sentSize
 * @param {{ x: number, y: number }} nativePoint
 */
export function pressedView(rawSize, sentSize, nativePoint) {
  const rawW = Math.max(1, Math.round(rawSize.width));
  const rawH = Math.max(1, Math.round(rawSize.height));
  const sentW = Math.max(1, Math.round(sentSize.width));
  const sentH = Math.max(1, Math.round(sentSize.height));

  const area = around(nativePoint.x, nativePoint.y, AROUND[0], AROUND[1], rawW, rawH);
  const outSize = kept(area.width, area.height, ZOOM);

  const ringX = ((nativePoint.x + 0.5 - area.x0) * outSize.width) / area.width;
  const ringY = ((nativePoint.y + 0.5 - area.y0) * outSize.height) / area.height;

  const kx = sentW / rawW;
  const ky = sentH / rawH;
  const sx = Math.round(nativePoint.x * kx);
  const sy = Math.round(nativePoint.y * ky);
  const sx0 = Math.round(area.x0 * kx);
  const sy0 = Math.round(area.y0 * ky);
  const sx1 = Math.round(area.x1 * kx);
  const sy1 = Math.round(area.y1 * ky);
  const ax = ((area.width * kx) / outSize.width).toFixed(3);
  const ay = ((area.height * ky) / outSize.height).toFixed(3);

  const text =
    `The place of your last press, enlarged, as it looks now. ` +
    `The middle of the red ring is the very point you pressed, (${sx}, ${sy}). ` +
    `It shows (${sx0}, ${sy0}) to (${sx1}, ${sy1}) of the whole screen below: ` +
    `the point (u, v) on it is (${sx0} + ${ax} u, ${sy0} + ${ay} v) there. ` +
    `x and y in your answer always count on the whole screen (${sentW}x${sentH}). ` +
    `${outSize.width}x${outSize.height} pixels:`;

  return {
    area,
    outSize,
    ring: { x: ringX, y: ringY },
    sentPoint: { x: sx, y: sy },
    affine: { sx0, sy0, sx1, sy1, ax: Number(ax), ay: Number(ay) },
    text,
    once: true,
  };
}

/**
 * Build an enlarged view for a `look_closer` rectangle [x0, y0, x1, y1] in `sentSize` coordinates.
 * Normalizes unordered coordinates and enforces minimum raw crop dimensions `LEAST = [240, 180]`.
 *
 * @param {{ width: number, height: number }} rawSize
 * @param {{ width: number, height: number }} sentSize
 * @param {[number, number, number, number] | { x0?: number, y0?: number, x1?: number, y1?: number, x?: number, y?: number, to_x?: number, to_y?: number }} rect
 */
export function closerView(rawSize, sentSize, rect) {
  const rawW = Math.max(1, Math.round(rawSize.width));
  const rawH = Math.max(1, Math.round(rawSize.height));
  const sentW = Math.max(1, Math.round(sentSize.width));
  const sentH = Math.max(1, Math.round(sentSize.height));

  let c0, c1, c2, c3;
  if (Array.isArray(rect)) {
    [c0, c1, c2, c3] = rect.map((v) => Number(v) || 0);
  } else if (rect && typeof rect === 'object') {
    c0 = Number(rect.x0 ?? rect.x ?? 0) || 0;
    c1 = Number(rect.y0 ?? rect.y ?? 0) || 0;
    c2 = Number(rect.x1 ?? rect.to_x ?? c0) || 0;
    c3 = Number(rect.y1 ?? rect.to_y ?? c1) || 0;
  } else {
    c0 = c1 = c2 = c3 = 0;
  }

  const minX = Math.min(c0, c2);
  const maxX = Math.max(c0, c2);
  const minY = Math.min(c1, c3);
  const maxY = Math.max(c1, c3);

  const kx = sentW / rawW;
  const ky = sentH / rawH;

  const rx0 = Math.max(0, Math.min(rawW, minX / kx));
  const rx1 = Math.max(0, Math.min(rawW, maxX / kx));
  const ry0 = Math.max(0, Math.min(rawH, minY / ky));
  const ry1 = Math.max(0, Math.min(rawH, maxY / ky));

  const boxW = Math.max(rx1 - rx0, LEAST[0]);
  const boxH = Math.max(ry1 - ry0, LEAST[1]);
  const area = around((rx0 + rx1) / 2, (ry0 + ry1) / 2, boxW, boxH, rawW, rawH);
  const outSize = kept(area.width, area.height, ZOOM);

  const sx0 = Math.round(area.x0 * kx);
  const sy0 = Math.round(area.y0 * ky);
  const sx1 = Math.round(area.x1 * kx);
  const sy1 = Math.round(area.y1 * ky);
  const ax = ((area.width * kx) / outSize.width).toFixed(3);
  const ay = ((area.height * ky) / outSize.height).toFixed(3);

  const text =
    `The part of the screen you wanted to see, enlarged. ` +
    `It shows (${sx0}, ${sy0}) to (${sx1}, ${sy1}) of the whole screen below: ` +
    `the point (u, v) on it is (${sx0} + ${ax} u, ${sy0} + ${ay} v) there. ` +
    `x and y in your answer always count on the whole screen (${sentW}x${sentH}). ` +
    `${outSize.width}x${outSize.height} pixels:`;

  return {
    area,
    outSize,
    ring: null,
    affine: { sx0, sy0, sx1, sy1, ax: Number(ax), ay: Number(ay) },
    text,
    once: true,
  };
}
