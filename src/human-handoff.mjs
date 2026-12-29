/*
 * human-handoff.mjs — 原生 Windows 置顶协助弹窗与阻塞保活控制器。
 *
 * 核心能力：
 *  1. 启动原生 WinForms 置顶对话框 bin/handoff-dialog.exe（零控制台闪屏、原生 Windows 外观）。
 *  2. 阻塞等待期间，每 5 秒调用 sendProgress() 发送 MCP progress 心跳，避免宿主 Agent 超时结束对话。
 *  3. 支持两种恢复方式：
 *     - 用户在弹窗点击「继续执行」或输入后按 Enter（零聊天消息直接续跑）；
 *     - 可选 autoResume：当用户在弹窗勾选「页面变化后自动继续」且 checkResume() 连续探测到页面变化+稳定后，
 *       自动通过 signalFile 关闭弹窗并原地续跑。
 *  4. 支持 AbortSignal（当 MCP 客户端发送 notifications/cancelled 时自动关闭弹窗并优雅退出）。
 *  5. 支持测试注入（CUA_HANDOFF_MOCK_JSON 环境变量或自定义 runner）。
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_DIALOG_EXE = path.resolve(
  process.env.CUA_HANDOFF_EXE || path.join(__dirname, '..', 'bin', 'handoff-dialog.exe'),
);

function safeUnlink(filePath) {
  try {
    if (filePath && existsSync(filePath)) unlinkSync(filePath);
  } catch { /* ignore */ }
}

/**
 * 挂起当前工具调用，弹出原生 Windows 协助窗口，等待用户操作或输入后继续。
 *
 * @param {object} options
 * @param {'action'|'input'} [options.mode='action']
 * @param {string} [options.title]
 * @param {string} options.reason
 * @param {string} [options.context]
 * @param {string} [options.placeholder]
 * @param {string} [options.defaultValue]
 * @param {boolean} [options.autoResume=false]
 * @param {number} [options.timeoutSec=1200]
 * @param {function(): Promise<boolean>} [options.checkAutoResume] 返回 true 表示目标页面障碍已清除
 * @param {function(number, number|undefined, string): void} [options.sendProgress]
 * @param {AbortSignal} [options.signal]
 * @returns {Promise<{status:string, input:string, via:string, waitedMs:number}>}
 */
export async function waitForHuman(options = {}) {
  const startedAt = Date.now();
  const mode = options.mode === 'input' ? 'input' : 'action';
  const sendProgress = typeof options.sendProgress === 'function' ? options.sendProgress : null;
  const signal = options.signal || null;

  if (signal && signal.aborted) {
    return { status: 'cancelled', input: '', via: 'mcp_cancelled', waitedMs: 0 };
  }

  // 测试/自动化 Mock 入口
  if (process.env.CUA_HANDOFF_MOCK_JSON) {
    let mocked;
    try {
      mocked = JSON.parse(process.env.CUA_HANDOFF_MOCK_JSON);
    } catch {
      mocked = { status: 'continued', input: process.env.CUA_HANDOFF_MOCK_JSON, via: 'mock' };
    }
    if (sendProgress) sendProgress(1, undefined, `等待人工协助（mock）: ${options.reason || ''}`);
    return {
      status: mocked.status || 'continued',
      input: typeof mocked.input === 'string' ? mocked.input : '',
      via: mocked.via || 'mock',
      waitedMs: Date.now() - startedAt,
    };
  }

  if (!existsSync(DEFAULT_DIALOG_EXE)) {
    throw new Error(`找不到原生弹窗程序：${DEFAULT_DIALOG_EXE}`);
  }

  const tmpDir = path.join(os.tmpdir(), 'cua-worker-handoff');
  mkdirSync(tmpDir, { recursive: true });
  const token = randomBytes(8).toString('hex');
  const reqFile = path.join(tmpDir, `req-${token}.json`);
  const signalFile = path.join(tmpDir, `sig-${token}.txt`);
  const stateFile = path.join(tmpDir, `state-${token}.txt`);
  const resultFile = path.join(tmpDir, `res-${token}.json`);

  const hasAutoWatcher = mode === 'action' && typeof options.checkAutoResume === 'function';
  const payload = {
    mode,
    title: options.title || 'CUA 桌面任务需要你协助',
    reason: options.reason || '当前任务遇到需要人工处理的步骤，完成后点击「继续执行」。',
    context: options.context || '',
    placeholder: options.placeholder || '',
    defaultValue: options.defaultValue || '',
    autoResumeChecked: Boolean(options.autoResume && hasAutoWatcher),
    showAutoResumeToggle: hasAutoWatcher,
    signalFile,
    stateFile,
    resultFile,
    timeoutSec: Number.isFinite(options.timeoutSec) ? Math.max(0, Math.floor(options.timeoutSec)) : 1200,
  };
  writeFileSync(reqFile, JSON.stringify(payload), 'utf8');

  if (sendProgress) {
    sendProgress(0, undefined, `已弹出协助窗口等待人工处理：${payload.reason.slice(0, 80)}`);
  }

  return new Promise((resolve, reject) => {
    const child = spawn(DEFAULT_DIALOG_EXE, ['--request', reqFile], {
      windowsHide: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let settled = false;
    let heartbeatCount = 0;
    let stableHits = 0;
    let checkingAuto = false;

    const cleanup = () => {
      clearInterval(heartbeatTimer);
      clearInterval(autoResumeTimer);
      if (signal) signal.removeEventListener('abort', onAbort);
      safeUnlink(reqFile);
      safeUnlink(signalFile);
      safeUnlink(stateFile);
      safeUnlink(resultFile);
    };

    const onAbort = () => {
      try { writeFileSync(signalFile, 'cancelled', 'utf8'); } catch { /* ignore */ }
      setTimeout(() => {
        if (!settled) {
          try { child.kill(); } catch { /* ignore */ }
        }
      }, 1000);
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    // 每 5 秒发一次 MCP progress 心跳，确保宿主客户端不断开/不超时
    const heartbeatTimer = setInterval(() => {
      if (settled) return;
      heartbeatCount += 1;
      const secs = Math.floor((Date.now() - startedAt) / 1000);
      if (sendProgress) {
        sendProgress(heartbeatCount, undefined, `等待人工协助中（已等待 ${secs}s）…`);
      }
    }, 5000);

    // 可选：页面变化自动恢复轮询（要求用户已在弹窗勾选该项，且连续 2 次检测通过才自动继续，防误触发）
    const autoResumeTimer = setInterval(async () => {
      if (settled || !hasAutoWatcher || checkingAuto) return;
      // 刚弹窗的前 2.5 秒不触发自动继续，给用户反应时间
      if (Date.now() - startedAt < 2500) return;
      let enabled = payload.autoResumeChecked;
      try {
        if (existsSync(stateFile)) {
          enabled = readFileSync(stateFile, 'utf8').trim() === '1';
        }
      } catch { /* ignore */ }
      if (!enabled) {
        stableHits = 0;
        return;
      }
      checkingAuto = true;
      try {
        const ready = await options.checkAutoResume();
        if (ready) {
          stableHits += 1;
          if (stableHits >= 2) {
            writeFileSync(signalFile, 'auto_resumed', 'utf8');
          }
        } else {
          stableHits = 0;
        }
      } catch {
        stableHits = 0;
      } finally {
        checkingAuto = false;
      }
    }, 1500);

    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });

    child.once('error', (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    });

    child.once('exit', () => {
      if (settled) return;
      settled = true;
      let rawJson = '';
      try {
        if (existsSync(resultFile)) rawJson = readFileSync(resultFile, 'utf8').trim();
      } catch { /* ignore */ }
      cleanup();
      const line = rawJson || stdout.trim().split(/\r?\n/).filter(Boolean).pop() || '';
      if (!line) {
        resolve({
          status: signal && signal.aborted ? 'cancelled' : 'aborted',
          input: '',
          via: stderr.trim() ? `exit_error:${stderr.trim().slice(0, 120)}` : 'window_closed',
          waitedMs: Date.now() - startedAt,
        });
        return;
      }
      try {
        const parsed = JSON.parse(line);
        resolve({
          status: parsed.status || 'aborted',
          input: typeof parsed.input === 'string' ? parsed.input : '',
          via: parsed.via || 'dialog',
          waitedMs: Number.isFinite(parsed.waitedMs) ? parsed.waitedMs : (Date.now() - startedAt),
        });
      } catch {
        resolve({
          status: 'aborted',
          input: '',
          via: 'parse_error',
          waitedMs: Date.now() - startedAt,
        });
      }
    });
  });
}
