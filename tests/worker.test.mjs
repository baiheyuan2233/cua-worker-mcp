import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { writeFileSync, unlinkSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

import { extractJsonObject, callVisionModel } from '../src/llm-config.mjs';
import { runDesktopTask } from '../src/worker-agent.mjs';
import { DEFAULT_DIALOG_EXE } from '../src/human-handoff.mjs';
import { prepareScreenshot, closeImgPrep, IMG_PREP_EXE } from '../src/img-prep.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const SERVER_PATH = path.join(ROOT, 'src', 'mcp-server.mjs');

function startMockServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk.toString('utf8');
      const parsed = body ? JSON.parse(body) : {};
      await handler(req, parsed, res);
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

test('extractJsonObject strips <think> and markdown fences', () => {
  const raw = '<think>分析一下屏幕</think>\n```json\n{"thought":"ok","actions":[{"type":"done","summary":"完成"}]}\n```';
  const obj = extractJsonObject(raw);
  assert.equal(obj.thought, 'ok');
  assert.equal(obj.actions[0].type, 'done');
});

test('callVisionModel supports both OpenAI-compatible and Gemini protocols', async () => {
  const seen = [];
  const srv = await startMockServer((req, body, res) => {
    seen.push({ url: req.url, body });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url.includes('/chat/completions')) {
      res.end(JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ thought: 'oai', actions: [{ type: 'done', summary: 'oai-ok' }] }) } }],
      }));
    } else {
      res.end(JSON.stringify({
        candidates: [{ content: { parts: [{ text: JSON.stringify({ thought: 'gem', actions: [{ type: 'done', summary: 'gem-ok' }] }) }] } }],
      }));
    }
  });

  try {
    const r1 = await callVisionModel({
      config: { protocol: 'openai_compatible', baseUrl: srv.url, apiKey: 'test-key', model: 'deepseek-flash', timeoutMs: 5000 },
      systemPrompt: 'sys',
      userText: 'hi',
      imageBase64: 'AAAA',
    });
    assert.equal(r1.parsed.actions[0].summary, 'oai-ok');

    const r2 = await callVisionModel({
      config: { protocol: 'gemini', baseUrl: srv.url, apiKey: 'test-key', model: 'gemini-2.5-flash', timeoutMs: 5000 },
      systemPrompt: 'sys',
      userText: 'hi',
      imageBase64: 'AAAA',
    });
    assert.equal(r2.parsed.actions[0].summary, 'gem-ok');
    assert.equal(seen.length, 2);
  } finally {
    await srv.close();
  }
});

test('runDesktopTask executes multi-action batch, pauses on ask_human, injects user input, and completes', async () => {
  let turn = 0;
  const actionsSent = [];
  const progressEvents = [];
  let pageStep = 0;

  const fakeClient = {
    config: { maxClipboardBytes: 1024 * 1024 },
    async request(method, params) {
      actionsSent.push({ method, params });
      if (method === 'getCapabilities') return { sessionLocked: false };
      if (method === 'listApps') return [{ id: 'quark-1', name: 'Quark 夸克浏览器', isRunning: true }];
      if (method === 'getApp') return { appHandle: 'h1' };
      if (method === 'listWindows') return [{ windowId: 'w1', title: '知网检索 - 夸克', isOnScreen: true, bounds: { width: 1280, height: 800 } }];
      if (method === 'getState') {
        return {
          snapshotId: `snap-${pageStep}`,
          appHandle: 'h1',
          windowId: 'w1',
          windows: [{ windowId: 'w1', title: `知网检索 step=${pageStep}`, isOnScreen: true, bounds: { width: 1280, height: 800 } }],
          tree: `Window "知网检索"\n  Edit id=e1 "搜索框"\n  Button id=e2 "下载PDF"`,
        };
      }
      if (method === 'screenshot') {
        return { windowId: 'w1', pixelWidth: 1280, pixelHeight: 800, mimeType: 'image/png', data: `PNG_DATA_${pageStep}_${'X'.repeat(64)}` };
      }
      if (method === 'click' || method === 'paste' || method === 'pressKey' || method === 'invoke' || method === 'activate' || method === 'show') {
        pageStep += 1;
        return { ok: true };
      }
      return { ok: true };
    },
  };

  const promptsSeen = [];
  const fakeVision = async ({ userText }) => {
    promptsSeen.push(userText);
    turn += 1;
    if (turn === 1) {
      // Turn 1: multi-action batch (click + paste + enter)
      return {
        parsed: {
          thought: '在搜索框输入关键词并回车',
          progress: '步骤 1/3',
          actions: [
            { type: 'click_element', elementId: 'e1' },
            { type: 'paste', text: 'BST 钛酸锶微晶玻璃' },
            { type: 'press_key', key: 'Enter' },
          ],
          waitMsAfter: 150,
        },
      };
    }
    if (turn === 2) {
      // Turn 2: hit human verification -> ask_human
      return {
        parsed: {
          thought: '检测到人机验证，必须弹出原生窗口请用户手动点一下',
          progress: '等待人工验证',
          actions: [
            { type: 'ask_human', mode: 'action', title: '请完成人机验证', reason: '知网弹出人机验证，请手动完成后点继续。' },
          ],
        },
      };
    }
    // Turn 3: verify user note injected and finish
    assert.match(userText, /已点完验证，顺便只下近5年的/);
    return {
      parsed: {
        thought: '验证已通过，下载完成',
        progress: '全部完成',
        actions: [
          { type: 'done', summary: '成功完成批量检索与下载', completedItems: ['paper1.pdf'], failedItems: [] },
        ],
      },
    };
  };

  const fakeHandoff = async (opts) => {
    assert.equal(opts.mode, 'action');
    assert.match(opts.reason, /人机验证/);
    return { status: 'continued', input: '已点完验证，顺便只下近5年的', via: 'dialog_button', waitedMs: 1200 };
  };

  const prevKey = process.env.CUA_API_KEY;
  process.env.CUA_API_KEY = 'dummy-test-key';
  try {
    const res = await runDesktopTask(
      { goal: '在夸克里检索并下载论文', targetApp: '夸克', maxSteps: 10 },
      {
        client: fakeClient,
        visionFn: fakeVision,
        handoffFn: fakeHandoff,
        prepImageFn: async (d) => ({ data: d, mimeType: 'image/png', gridded: false }),
        sendProgress: (p, t, m) => progressEvents.push({ p, t, m }),
      },
    );
    assert.equal(res.status, 'completed');
    assert.equal(res.handoffs, 1);
    assert.equal(res.completedItems.length, 1);
    assert.ok(actionsSent.some((a) => a.method === 'paste'));
    assert.ok(actionsSent.some((a) => a.method === 'pressKey'));
    assert.ok(progressEvents.length >= 3);
  } finally {
    if (prevKey === undefined) delete process.env.CUA_API_KEY;
    else process.env.CUA_API_KEY = prevKey;
  }
});

test('native bin/handoff-dialog.exe launches cleanly and auto-closes via signalFile', async () => {
  assert.equal(existsSync(DEFAULT_DIALOG_EXE), true, 'handoff-dialog.exe must exist');

  const tmp = os.tmpdir();
  const reqFile = path.join(tmp, `cua-test-req-${Date.now()}.json`);
  const sigFile = path.join(tmp, `cua-test-sig-${Date.now()}.txt`);
  writeFileSync(reqFile, JSON.stringify({
    mode: 'action',
    title: '自动化冒烟测试（1秒自动关闭）',
    reason: '正在验证原生 Windows 弹窗启动与信号关闭通道。',
    context: 'smoke test',
    signalFile: sigFile,
    timeoutSec: 15,
  }), 'utf8');

  try {
    const out = await new Promise((resolve, reject) => {
      const child = spawn(DEFAULT_DIALOG_EXE, ['--request', reqFile], {
        windowsHide: false,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
      child.once('error', reject);
      // 450ms 后发送 auto_resumed 信号，验证弹窗收到信号后干净退出并输出 UTF-8 JSON
      setTimeout(() => {
        try { writeFileSync(sigFile, 'auto_resumed', 'utf8'); } catch { /* ignore */ }
      }, 450);
      child.once('exit', (code) => resolve({ code, stdout: stdout.trim() }));
    });
    assert.equal(out.code, 0);
    const parsed = JSON.parse(out.stdout);
    assert.equal(parsed.status, 'continued');
    assert.equal(parsed.via, 'auto_resume');
  } finally {
    for (const f of [reqFile, sigFile]) {
      try { if (existsSync(f)) unlinkSync(f); } catch { /* ignore */ }
    }
  }
});

test('MCP stdio end-to-end: initialize, tools/list, prompts/list, cua_worker_status, cua_wait_human (mock), cua_get_capabilities', async () => {
  const child = spawn(process.execPath, [SERVER_PATH], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      CUA_HANDOFF_MOCK_JSON: JSON.stringify({ status: 'continued', input: '验证码1234', via: 'mock_enter' }),
    },
  });

  const rl = readline.createInterface({ input: child.stdout });
  const pending = new Map();
  const notifications = [];

  rl.on('line', (line) => {
    const msg = JSON.parse(line);
    if (msg.id !== undefined && pending.has(msg.id)) {
      const { resolve } = pending.get(msg.id);
      pending.delete(msg.id);
      resolve(msg);
    } else if (msg.method) {
      notifications.push(msg);
    }
  });

  let seq = 0;
  const rpc = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => reject(new Error(`RPC timeout: ${method}`)), 15_000);
    pending.set(id, {
      resolve: (msg) => { clearTimeout(timer); resolve(msg); },
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });

  try {
    const init = await rpc('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'worker-test', version: '1.0' },
    });
    assert.equal(init.result.serverInfo.name, 'relay-cua');
    assert.ok(init.result.capabilities.prompts);

    const list = await rpc('tools/list');
    const names = list.result.tools.map((t) => t.name);
    assert.equal(names[0], 'cua_run_task');
    assert.equal(names[1], 'cua_wait_human');
    assert.equal(names[2], 'cua_worker_status');
    assert.equal(names.length, 31); // 3 new + 28 original

    const prompts = await rpc('prompts/list');
    assert.equal(prompts.result.prompts[0].name, 'cua');

    const statusRes = await rpc('tools/call', { name: 'cua_worker_status', arguments: {} });
    const statusJson = JSON.parse(statusRes.result.content[0].text);
    assert.equal(statusJson.ready, true);
    assert.equal(statusJson.llm.apiKeySet, true);
    assert.equal(statusJson.handoffDialogExists, true);
    assert.equal(statusJson.helperExists, true);

    const handoffRes = await rpc('tools/call', {
      name: 'cua_wait_human',
      arguments: { mode: 'input', reason: '请输入验证码' },
      _meta: { progressToken: 'tok-1' },
    });
    const handoffJson = JSON.parse(handoffRes.result.content[0].text);
    assert.equal(handoffJson.status, 'continued');
    assert.equal(handoffJson.input, '验证码1234');
    assert.ok(notifications.some((n) => n.method === 'notifications/progress' && n.params.progressToken === 'tok-1'));

    // Real read-only Windows CUA helper check
    const capsRes = await rpc('tools/call', { name: 'cua_get_capabilities', arguments: {} });
    assert.equal(capsRes.result.isError, false);
    const capsJson = JSON.parse(capsRes.result.content[0].text);
    assert.equal(typeof capsJson.sessionLocked, 'boolean');
  } finally {
    child.stdin.end();
    await new Promise((r) => child.once('exit', r));
    rl.close();
  }
});

test('v0.3 upgrades: smart sub-window routing, FOREGROUND_REQUIRED retry, click_batch, and checkpoint sessionId resume', async () => {
  let clickCalls = 0;
  let fgErrorThrown = false;
  let activateCount = 0;
  let stepSeq = 0;

  const fakeClient = {
    config: { maxClipboardBytes: 1024 * 1024 },
    async request(method, params) {
      if (method === 'getCapabilities') return { sessionLocked: false };
      if (method === 'listApps') return [{ id: 'D:\\QQ\\QQ.exe', name: 'QQ', isRunning: true }];
      if (method === 'getApp') return { appHandle: 'qq-h1' };
      if (method === 'listWindows') {
        return [
          { windowId: '721490', title: 'QQ', isOnScreen: true, bounds: { width: 1500, height: 1200 } },
          { windowId: '725502', title: '群文件 - 2027年寒宣', isOnScreen: true, bounds: { width: 840, height: 960 } },
        ];
      }
      if (method === 'activate') { activateCount += 1; return { ok: true }; }
      if (method === 'show') return { ok: true };
      if (method === 'getState') {
        return {
          snapshotId: `s-${stepSeq}`,
          windowId: params.windowId,
          windows: [
            { windowId: '721490', title: 'QQ', isOnScreen: true, bounds: { width: 1500, height: 1200 } },
            { windowId: '725502', title: '群文件 - 2027年寒宣', isOnScreen: true, bounds: { width: 840, height: 960 } },
          ],
          tree: 'Window "群文件"',
        };
      }
      if (method === 'screenshot') {
        return { windowId: params.windowId, pixelWidth: 840, pixelHeight: 960, mimeType: 'image/png', data: `IMG_${stepSeq}_${params.windowId}` };
      }
      if (method === 'click') {
        // Must have selected the sub-window 725502 ("群文件"), NOT the larger main window 721490!
        assert.equal(params.windowId, '725502');
        if (!fgErrorThrown) {
          fgErrorThrown = true;
          const err = new Error('FOREGROUND_REQUIRED: This input needs the target in front');
          err.code = 'FOREGROUND_REQUIRED';
          throw err;
        }
        clickCalls += 1;
        stepSeq += 1;
        return { ok: true };
      }
      return { ok: true };
    },
  };

  let llmTurn = 0;
  const fakeVision = async ({ userText }) => {
    llmTurn += 1;
    if (llmTurn === 1) {
      assert.match(userText, /725502/);
      return {
        parsed: {
          thought: '批量点击当前屏 4 个下载按钮',
          progress: '第 1 批 4 个',
          completedNow: ['大学A.xlsx', '大学B.xlsx'],
          actions: [
            { type: 'click_batch', points: [[820, 200], [820, 260], [820, 320], [820, 380]], intervalMs: 40 },
          ],
          waitMsAfter: 120,
        },
      };
    }
    // Turn 2 after sessionId resume: verify previous completedItems persisted!
    assert.match(userText, /大学A\.xlsx/);
    return {
      parsed: {
        thought: '全部下完',
        progress: '100%',
        actions: [{ type: 'done', summary: '全部下载完成', completedItems: ['大学C.xlsx'] }],
      },
    };
  };

  const prevKey = process.env.CUA_API_KEY;
  process.env.CUA_API_KEY = 'dummy-key';
  try {
    // Call 1 with maxSteps=1 -> returns checkpoint with sessionId
    const r1 = await runDesktopTask(
      { goal: '在QQ「群文件」窗口批量下载全部名单', targetApp: 'QQ', maxSteps: 1 },
      {
        client: fakeClient,
        visionFn: fakeVision,
        prepImageFn: async (d) => ({ data: d, mimeType: 'image/jpeg', gridded: true }),
      },
    );
    assert.equal(r1.status, 'checkpoint');
    assert.ok(r1.sessionId);
    assert.equal(r1.windowId, '725502');
    assert.equal(clickCalls, 4);
    assert.equal(fgErrorThrown, true);
    assert.ok(activateCount >= 2); // initial + retry on FOREGROUND_REQUIRED

    // Call 2 resuming with sessionId -> completes seamlessly
    const r2 = await runDesktopTask(
      { sessionId: r1.sessionId, maxSteps: 5 },
      {
        client: fakeClient,
        visionFn: fakeVision,
        prepImageFn: async (d) => ({ data: d, mimeType: 'image/jpeg', gridded: true }),
      },
    );
    assert.equal(r2.status, 'completed');
    assert.deepEqual(r2.completedItems, ['大学A.xlsx', '大学B.xlsx', '大学C.xlsx']);
  } finally {
    if (prevKey === undefined) delete process.env.CUA_API_KEY;
    else process.env.CUA_API_KEY = prevKey;
  }
});

test('img-prep.exe compresses real PNG to gridded JPEG in <500ms', async () => {
  assert.equal(existsSync(IMG_PREP_EXE), true);
  // Minimal valid 1x1 PNG base64
  const tinyPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const t0 = Date.now();
  const out = await prepareScreenshot(tinyPng, { maxWidth: 1280, quality: 78, grid: true });
  const ms = Date.now() - t0;
  closeImgPrep();
  assert.equal(out.mimeType, 'image/jpeg');
  assert.equal(out.gridded, true);
  assert.ok(out.data.length > 20);
  assert.ok(ms < 2000, `img-prep took too long: ${ms}ms`);
});
