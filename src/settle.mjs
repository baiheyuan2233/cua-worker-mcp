/*
 * settle.mjs — Post-action screen settle detection (first_change_ms + quiet_ms + max_settle_ms).
 *
 * Ported from sayhand/src/frame.rs (FrameStore::settle / Settle::patient).
 */
import { diffScreenshots } from './img-prep.mjs';

export const DEFAULT_SETTLE_CONFIG = Object.freeze({
  quietMs: 150,
  firstChangeMs: 350,
  patientFirstChangeMs: 1500,
  maxSettleMs: 1500,
  patientMaxSettleMs: 2500,
  pollIntervalMs: 75,
  changeThreshold: 0.0005,
  minChangedSamples: 25,
});

function sleepWithSignal(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    };
    const onAbort = () => done();
    const timer = setTimeout(done, ms);
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

async function evalDiffMetrics(diffFrames, frameA, frameB) {
  if (!frameA || !frameB) return { ratio: 1, changedSamples: Infinity };
  if (typeof diffFrames === 'function') {
    const res = await diffFrames(frameA, frameB);
    if (typeof res === 'number') return { ratio: res, changedSamples: 0 };
    if (res && typeof res.ratio === 'number') {
      return {
        ratio: res.ratio,
        changedSamples: Number.isFinite(res.changedSamples) ? res.changedSamples : 0,
      };
    }
    return { ratio: 0, changedSamples: 0 };
  }
  const dataA = typeof frameA === 'string' ? frameA : frameA.data;
  const dataB = typeof frameB === 'string' ? frameB : frameB.data;
  const res = await diffScreenshots(dataA, dataB);
  return {
    ratio: res.ratio,
    changedSamples: Number.isFinite(res.changedSamples) ? res.changedSamples : 0,
  };
}

function isFrameChanged(metrics, changeThreshold, minChangedSamples) {
  return metrics.ratio > changeThreshold || (minChangedSamples > 0 && metrics.changedSamples >= minChangedSamples);
}

/**
 * Poll `captureFrame()` until the screen reacts to an action and becomes quiet again,
 * or until `firstChangeMs` elapses without change, or `maxSettleMs` is reached.
 * Reuses and returns the latest captured `frame` so callers avoid a redundant screenshot IPC.
 *
 * @param {object} opts
 * @param {() => Promise<any>} opts.captureFrame
 * @param {(a: any, b: any) => Promise<number | { ratio: number }>} [opts.diffFrames]
 * @param {any} [opts.baselineFrame]
 * @param {number} [opts.quietMs=150]
 * @param {number} [opts.firstChangeMs=350]
 * @param {number} [opts.maxSettleMs=1500]
 * @param {number} [opts.pollIntervalMs=75]
 * @param {number} [opts.changeThreshold=0.0005]
 * @param {boolean} [opts.patient=false]
 * @param {AbortSignal | null} [opts.signal=null]
 * @returns {Promise<{ settled: boolean, changed: boolean, frame: any, elapsedMs: number, firstChangeMs: number | null, aborted?: boolean }>}
 */
export async function waitForScreenSettle(opts = {}) {
  const {
    captureFrame,
    diffFrames,
    baselineFrame = null,
    quietMs = DEFAULT_SETTLE_CONFIG.quietMs,
    pollIntervalMs = DEFAULT_SETTLE_CONFIG.pollIntervalMs,
    changeThreshold = DEFAULT_SETTLE_CONFIG.changeThreshold,
    minChangedSamples = DEFAULT_SETTLE_CONFIG.minChangedSamples,
    patient = false,
    signal = null,
  } = opts;

  const firstChangeMs =
    opts.firstChangeMs ?? (patient ? DEFAULT_SETTLE_CONFIG.patientFirstChangeMs : DEFAULT_SETTLE_CONFIG.firstChangeMs);
  const maxSettleMs =
    opts.maxSettleMs ?? (patient ? DEFAULT_SETTLE_CONFIG.patientMaxSettleMs : DEFAULT_SETTLE_CONFIG.maxSettleMs);

  const start = Date.now();

  if (signal?.aborted) {
    return {
      settled: false,
      changed: false,
      frame: baselineFrame,
      elapsedMs: 0,
      firstChangeMs: null,
      aborted: true,
    };
  }

  let base = baselineFrame;
  if (!base && typeof captureFrame === 'function') {
    base = await captureFrame();
    if (signal?.aborted) {
      return {
        settled: false,
        changed: false,
        frame: base ?? null,
        elapsedMs: Date.now() - start,
        firstChangeMs: null,
        aborted: true,
      };
    }
  }

  if (typeof captureFrame !== 'function') {
    return {
      settled: true,
      changed: false,
      frame: base ?? null,
      elapsedMs: Date.now() - start,
      firstChangeMs: null,
    };
  }

  let prevFrame = base;
  let latestFrame = base;
  let firstChangeAt = null;
  let lastChangeAt = null;
  let changed = false;

  while (true) {
    const now = Date.now();
    const deadline = changed
      ? Math.min(lastChangeAt + quietMs, start + maxSettleMs)
      : start + firstChangeMs;

    if (now >= deadline) {
      if (!changed) {
        return {
          settled: true,
          changed: false,
          frame: latestFrame,
          elapsedMs: now - start,
          firstChangeMs: null,
        };
      }
      const isQuiet = now >= lastChangeAt + quietMs;
      return {
        settled: isQuiet,
        changed: true,
        frame: latestFrame,
        elapsedMs: now - start,
        firstChangeMs: firstChangeAt - start,
      };
    }

    const waitMs = Math.min(pollIntervalMs, Math.max(1, deadline - now));
    await sleepWithSignal(waitMs, signal);

    if (signal?.aborted) {
      return {
        settled: false,
        changed,
        frame: latestFrame,
        elapsedMs: Date.now() - start,
        firstChangeMs: firstChangeAt !== null ? firstChangeAt - start : null,
        aborted: true,
      };
    }

    const nextFrame = await captureFrame();
    const captureTime = Date.now();

    if (signal?.aborted) {
      return {
        settled: false,
        changed,
        frame: nextFrame ?? latestFrame,
        elapsedMs: captureTime - start,
        firstChangeMs: firstChangeAt !== null ? firstChangeAt - start : null,
        aborted: true,
      };
    }

    if (nextFrame) {
      if (!changed) {
        const metrics = await evalDiffMetrics(diffFrames, base, nextFrame);
        if (isFrameChanged(metrics, changeThreshold, minChangedSamples)) {
          changed = true;
          firstChangeAt = captureTime;
          lastChangeAt = captureTime;
        }
      } else {
        const metrics = await evalDiffMetrics(diffFrames, prevFrame, nextFrame);
        if (isFrameChanged(metrics, changeThreshold, minChangedSamples)) {
          lastChangeAt = captureTime;
        }
      }
      prevFrame = nextFrame;
      latestFrame = nextFrame;
    }

    const afterNow = Date.now();
    if (!changed && afterNow >= start + firstChangeMs) {
      return {
        settled: true,
        changed: false,
        frame: latestFrame,
        elapsedMs: afterNow - start,
        firstChangeMs: null,
      };
    }
    if (changed) {
      if (afterNow >= lastChangeAt + quietMs) {
        return {
          settled: true,
          changed: true,
          frame: latestFrame,
          elapsedMs: afterNow - start,
          firstChangeMs: firstChangeAt - start,
        };
      }
      if (afterNow >= start + maxSettleMs) {
        return {
          settled: false,
          changed: true,
          frame: latestFrame,
          elapsedMs: afterNow - start,
          firstChangeMs: firstChangeAt - start,
        };
      }
    }
  }
}
