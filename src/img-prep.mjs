/*
 * img-prep.mjs — Persistent GDI+ image compression, kept(w, h) lossless resize,
 * crop + hollow ring overlay, pixel diff, and fast PNG IHDR size reader (zero npm deps).
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { kept } from './crops.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const IMG_PREP_EXE = path.resolve(__dirname, '..', 'bin', 'img-prep.exe');

let child = null;
let rl = null;
let tail = Promise.resolve();
let pendingResolve = null;
let pendingReject = null;
let exitHookInstalled = false;

function setIdleUnref(unref) {
  if (!child) return;
  const fn = unref ? 'unref' : 'ref';
  try { child[fn]?.(); } catch { /* ignore */ }
  try { child.stdin?.[fn]?.(); } catch { /* ignore */ }
  try { child.stdout?.[fn]?.(); } catch { /* ignore */ }
}

function ensureWorker() {
  if (child && child.exitCode === null && !child.killed) return true;
  if (!existsSync(IMG_PREP_EXE)) return false;

  if (!exitHookInstalled) {
    exitHookInstalled = true;
    process.once('exit', () => { closeImgPrep(); });
  }

  child = spawn(IMG_PREP_EXE, [], {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  setIdleUnref(true);
  rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const res = pendingResolve;
    const rej = pendingReject;
    pendingResolve = null;
    pendingReject = null;
    setIdleUnref(true);
    if (!res) return;
    if (line.startsWith('OK|')) res(line.slice(3));
    else rej(new Error(line.startsWith('ERR|') ? line.slice(4) : 'img-prep unknown error'));
  });
  child.once('exit', () => {
    if (pendingReject) {
      const rej = pendingReject;
      pendingResolve = null;
      pendingReject = null;
      rej(new Error('img-prep exited'));
    }
    child = null;
    rl = null;
  });
  return true;
}

function sendCommand(line, timeoutMs = 5000) {
  const run = async () => {
    if (!ensureWorker()) {
      throw new Error('img-prep.exe unavailable');
    }
    setIdleUnref(false);
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingResolve = null;
        pendingReject = null;
        setIdleUnref(true);
        reject(new Error('img-prep timeout'));
      }, timeoutMs);
      pendingResolve = (val) => { clearTimeout(timer); resolve(val); };
      pendingReject = (err) => { clearTimeout(timer); reject(err); };
      child.stdin.write(`${line}\n`);
    });
  };
  const next = tail.then(run, run);
  tail = next.catch(() => {});
  return next;
}

/**
 * Legacy v0.3 screenshot compression + optional 0-999 grid overlay.
 */
export function prepareScreenshot(base64Png, { maxWidth = 1280, quality = 78, grid = true } = {}) {
  if (!base64Png || !ensureWorker()) {
    return Promise.resolve({ data: base64Png, mimeType: 'image/png', gridded: false });
  }
  return sendCommand(`${maxWidth}|${quality}|${grid ? 1 : 0}|${base64Png}`).then(
    (outB64) => ({ data: outB64, mimeType: 'image/jpeg', gridded: grid }),
    () => ({ data: base64Png, mimeType: 'image/png', gridded: false }),
  );
}

/**
 * Fast PNG IHDR reader in Node (<0.1ms) with img-prep.exe INFO fallback for non-PNG inputs.
 *
 * @param {string} base64Image
 * @returns {Promise<{ width: number, height: number }>}
 */
export async function getImageSize(base64Image) {
  if (typeof base64Image !== 'string' || base64Image.length === 0) {
    throw new Error('Empty image base64');
  }
  const headStr = base64Image.length >= 48 ? base64Image.slice(0, 48) : base64Image;
  const buf = Buffer.from(headStr, 'base64');
  if (
    buf.length >= 24 &&
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a &&
    buf[12] === 0x49 && buf[13] === 0x48 && buf[14] === 0x44 && buf[15] === 0x52
  ) {
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    if (width > 0 && height > 0) {
      return { width, height };
    }
  }

  const info = await sendCommand(`INFO|${base64Image}`);
  const [wStr, hStr] = info.split('|');
  const width = Number(wStr);
  const height = Number(hStr);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new Error(`Invalid image dimensions from INFO: ${info}`);
  }
  return { width, height };
}

/**
 * Resize screenshot to exact DeepSeek lossless kept(rawW, rawH, zoom) JPEG without grid overlay.
 *
 * @param {string} base64Png
 * @param {{ quality?: number, zoom?: number }} [opts]
 * @returns {Promise<{ data: string, mimeType: string, rawWidth: number, rawHeight: number, sentWidth: number, sentHeight: number }>}
 */
export async function prepareKeptScreenshot(base64Png, { quality = 85, zoom = 1.0 } = {}) {
  if (!base64Png) {
    return { data: base64Png, mimeType: 'image/png', rawWidth: 0, rawHeight: 0, sentWidth: 0, sentHeight: 0 };
  }
  try {
    const { width: rawWidth, height: rawHeight } = await getImageSize(base64Png);
    const target = kept(rawWidth, rawHeight, zoom);
    if (!ensureWorker()) {
      return {
        data: base64Png,
        mimeType: 'image/png',
        rawWidth,
        rawHeight,
        sentWidth: rawWidth,
        sentHeight: rawHeight,
      };
    }
    const payload = await sendCommand(`RESIZE|${target.width}|${target.height}|${quality}|0|${base64Png}`);
    const parts = payload.split('|');
    if (parts.length !== 5) {
      throw new Error('Malformed RESIZE response');
    }
    return {
      data: parts[4],
      mimeType: 'image/jpeg',
      rawWidth: Number(parts[0]),
      rawHeight: Number(parts[1]),
      sentWidth: Number(parts[2]),
      sentHeight: Number(parts[3]),
    };
  } catch {
    return {
      data: base64Png,
      mimeType: 'image/png',
      rawWidth: 0,
      rawHeight: 0,
      sentWidth: 0,
      sentHeight: 0,
    };
  }
}

/**
 * Crop [area.x0, area.y0, area.width, area.height] from raw PNG, scale to outSize,
 * optionally draw hollow red ring + crosshair at ring.{x,y}, and encode JPEG.
 *
 * @param {string} base64Png
 * @param {{ area: { x0: number, y0: number, x1?: number, y1?: number, width?: number, height?: number }, outSize: { width: number, height: number }, quality?: number, ring?: { x: number, y: number } | null }} opts
 * @returns {Promise<{ data: string, mimeType: string, width: number, height: number } | null>}
 */
export async function prepareCrop(base64Png, { area, outSize, quality = 85, ring = null } = {}) {
  if (!base64Png || !area || !outSize || !ensureWorker()) {
    return null;
  }
  const cropX = Math.round(area.x0 ?? 0);
  const cropY = Math.round(area.y0 ?? 0);
  const cropW = Math.max(1, Math.round(area.width ?? ((area.x1 ?? cropX) - cropX)));
  const cropH = Math.max(1, Math.round(area.height ?? ((area.y1 ?? cropY) - cropY)));
  const dstW = Math.max(1, Math.round(outSize.width));
  const dstH = Math.max(1, Math.round(outSize.height));
  const ringX = ring && Number.isFinite(ring.x) ? ring.x.toFixed(2) : '-1';
  const ringY = ring && Number.isFinite(ring.y) ? ring.y.toFixed(2) : '-1';

  try {
    const outB64 = await sendCommand(
      `CROP|${cropX}|${cropY}|${cropW}|${cropH}|${dstW}|${dstH}|${quality}|${ringX}|${ringY}|${base64Png}`,
    );
    return {
      data: outB64,
      mimeType: 'image/jpeg',
      width: dstW,
      height: dstH,
    };
  } catch {
    return null;
  }
}

/**
 * Pixel-level difference ratio between two PNG images (falls back to string/byte equality if img-prep unavailable).
 *
 * @param {string} base64PngA
 * @param {string} base64PngB
 * @returns {Promise<{ ratio: number, changedSamples: number, totalSamples: number }>}
 */
export async function diffScreenshots(base64PngA, base64PngB) {
  if (!base64PngA || !base64PngB) {
    return { ratio: 1, changedSamples: 1, totalSamples: 1 };
  }
  if (base64PngA === base64PngB) {
    return { ratio: 0, changedSamples: 0, totalSamples: 1 };
  }
  if (!ensureWorker()) {
    return { ratio: 1, changedSamples: 1, totalSamples: 1 };
  }
  try {
    const payload = await sendCommand(`DIFF|${base64PngA}|${base64PngB}`);
    const [ratioStr, changedStr, totalStr] = payload.split('|');
    const ratio = Number(ratioStr);
    const changedSamples = Number(changedStr);
    const totalSamples = Number(totalStr);
    if (!Number.isFinite(ratio)) {
      throw new Error('Malformed DIFF ratio');
    }
    return {
      ratio,
      changedSamples: Number.isFinite(changedSamples) ? changedSamples : 0,
      totalSamples: Number.isFinite(totalSamples) ? totalSamples : 1,
    };
  } catch {
    return base64PngA === base64PngB
      ? { ratio: 0, changedSamples: 0, totalSamples: 1 }
      : { ratio: 1, changedSamples: 1, totalSamples: 1 };
  }
}

export function closeImgPrep() {
  if (pendingReject) {
    const rej = pendingReject;
    pendingResolve = null;
    pendingReject = null;
    rej(new Error('img-prep closed'));
  }
  if (child && child.exitCode === null) {
    try { child.stdin.write('QUIT\n'); child.stdin.end(); } catch { /* ignore */ }
    try { child.kill(); } catch { /* ignore */ }
  }
  child = null;
  rl = null;
}
