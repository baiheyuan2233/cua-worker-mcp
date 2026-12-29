/*
 * win-focus.mjs — 常驻 Win32 精确子窗口置顶与硬件 SendInput 兜底客户端（~1ms/次，零 npm 依赖）。
 *
 * 彻底解决 dsh-cua-windows.exe 的两大痛点：
 *  1. activate({ appHandle }) 只能激活应用主窗、无法置顶指定子窗口 windowId（如 QQ「群文件」、微信弹窗、浏览器第二窗口）；
 *  2. 应用附带 64x64 浮动小窗/通知条抢焦点时，dsh-cua-windows 的 useSystemInput 持续拒单 FOREGROUND_REQUIRED。
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const WIN_FOCUS_EXE = path.resolve(__dirname, '..', 'bin', 'win-focus.exe');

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

function isNumericHwnd(windowId) {
  return /^\d+$/.test(String(windowId || '').trim());
}

function ensureWorker() {
  if (child && child.exitCode === null && !child.killed) return true;
  if (!existsSync(WIN_FOCUS_EXE)) return false;

  if (!exitHookInstalled) {
    exitHookInstalled = true;
    process.once('exit', () => { closeWinFocus(); });
  }

  child = spawn(WIN_FOCUS_EXE, [], {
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
    else rej(new Error(line.startsWith('ERR|') ? line.slice(4) : 'win-focus error'));
  });
  child.once('exit', () => {
    if (pendingReject) {
      const rej = pendingReject;
      pendingResolve = null;
      pendingReject = null;
      rej(new Error('win-focus exited'));
    }
    child = null;
    rl = null;
  });
  return true;
}

function sendCmd(cmd) {
  const run = async () => {
    if (!ensureWorker()) throw new Error('win-focus.exe unavailable');
    setIdleUnref(false);
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingResolve = null;
        pendingReject = null;
        setIdleUnref(true);
        reject(new Error('win-focus timeout'));
      }, 4000);
      pendingResolve = (val) => { clearTimeout(timer); resolve(val); };
      pendingReject = (err) => { clearTimeout(timer); reject(err); };
      child.stdin.write(`${cmd}\n`);
    });
  };
  const next = tail.then(run, run);
  tail = next.catch(() => {});
  return next;
}

/** 强制把精确 HWND（windowId）恢复并置顶到 Win32 前台。 */
export async function focusWindowHwnd(windowId) {
  if (!isNumericHwnd(windowId)) return { ok: false, fgMatch: false };
  try {
    const out = await sendCmd(`FOCUS|${String(windowId).trim()}`);
    const parts = out.split('|');
    return {
      ok: true,
      fgMatch: parts[0] === '1',
      bounds: {
        x: Number(parts[1]) || 0,
        y: Number(parts[2]) || 0,
        width: Number(parts[3]) || 0,
        height: Number(parts[4]) || 0,
      },
    };
  } catch {
    return { ok: false, fgMatch: false };
  }
}

/** 直接对精确 HWND 的窗口内像素坐标发送 Win32 硬件点击（免疫 FOREGROUND_REQUIRED）。 */
export async function nativeClickHwnd(windowId, winX, winY, { mouseButton = 'left', clickCount = 1 } = {}) {
  if (!isNumericHwnd(windowId)) throw new Error('invalid numeric windowId');
  const btn = ['left', 'right', 'middle'].includes(mouseButton) ? mouseButton : 'left';
  const clicks = clickCount === 2 ? 2 : 1;
  const out = await sendCmd(`CLICK|${String(windowId).trim()}|${Math.round(winX)}|${Math.round(winY)}|${btn}|${clicks}`);
  const [sx, sy] = out.split('|').map(Number);
  return { ok: true, screenX: sx, screenY: sy };
}

/** 直接对精确 HWND 发送 Win32 硬件滚轮滚动。 */
export async function nativeScrollHwnd(windowId, winX, winY, deltaLinesY) {
  if (!isNumericHwnd(windowId)) throw new Error('invalid numeric windowId');
  const out = await sendCmd(`SCROLL|${String(windowId).trim()}|${Math.round(winX)}|${Math.round(winY)}|${Math.trunc(deltaLinesY)}`);
  const [sx, sy] = out.split('|').map(Number);
  return { ok: true, screenX: sx, screenY: sy };
}

/** 直接对精确 HWND 发送 Win32 硬件拖拽。 */
export async function nativeDragHwnd(windowId, fromX, fromY, toX, toY, steps = 16) {
  if (!isNumericHwnd(windowId)) throw new Error('invalid numeric windowId');
  const out = await sendCmd(
    `DRAG|${String(windowId).trim()}|${Math.round(fromX)}|${Math.round(fromY)}|${Math.round(toX)}|${Math.round(toY)}|${Math.trunc(steps)}`,
  );
  const [sx, sy] = out.split('|').map(Number);
  return { ok: true, screenX: sx, screenY: sy };
}

export function closeWinFocus() {
  if (child && child.exitCode === null) {
    try { child.stdin.write('QUIT\n'); child.stdin.end(); } catch { /* ignore */ }
    try { child.kill(); } catch { /* ignore */ }
  }
  child = null;
  rl = null;
}
