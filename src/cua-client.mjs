#!/usr/bin/env node
/*
 * cua-client.mjs — 一个不依赖 DSH 的 Computer Use 原生 helper 客户端。
 *
 * 和 `dsh-cua-windows` 的关系：
 *   这里直接启动 DSH 自带的 dsh-cua-windows.exe（随包放在 ../bin），用 JSONL 和它对话。
 *   没有依赖 @deepseek-ai/* npm 包，也没有 Electron / DSH 服务；只依赖 Node.js 18+ 与 Windows。
 *
 * 协议（从安装的 DSH 0.3.0-rc.5 的 dsh-cua / dsh-cua-windows 实现整理）：
 *   1. 启动 helper：
 *        dsh-cua-windows.exe --serve --instance-id <随机32位hex>
 *          --runtime-key <helper exe 的 sha256> --connect-timeout-ms <ms> --grace-ms <ms>
 *          --host-pid <当前 node 进程 pid>
 *   2. helper 在 stdout 打一行 {"type":"ready",...,"endpoint":"\\\\.\\pipe\\..."}。
 *   3. 用 Node net 连接这个 Windows 命名管道，发送 hello（见 helloFrame）。
 *   4. 管道里再收到一行 ready 后，就能发送：
 *        {"id":"...","method":"getCapabilities","params":{}}
 *      收到：
 *        {"id":"...","result":{...}} 或 {"id":"...","error":{"code":"...","message":"..."}}
 *   5. 关闭时向管道发 {"type":"close"}，helper 回 {"type":"closed"}。
 *
 * 想改行为，主要看 DEFAULT_CONFIG、request() 和 mcp-server.mjs / tools.mjs。
 */
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** 默认 helper 路径；可用 CUA_HELPER_PATH 环境变量或构造参数覆盖。 */
export const DEFAULT_HELPER_PATH = path.resolve(
  process.env.CUA_HELPER_PATH || path.join(__dirname, '..', 'bin', 'dsh-cua-windows', 'dsh-cua-windows.exe'),
);

/** helper 接受的运行参数（对应 DSH 的 windows / CUA defaults，可自行调大超时）。 */
export const DEFAULT_CONFIG = Object.freeze({
  maxRequestBytes: 4 * 1024 * 1024,
  maxResponseBytes: 64 * 1024 * 1024,
  connectTimeoutMs: 15_000,
  screenshotTimeoutMs: 60_000,
  axTimeoutMs: 60_000,
  timeoutMs: 60_000,
  graceMs: 15_000,
  textEventIntervalMs: 0,
  pollIntervalMs: 25,
  maxClickHoldMs: 5_000,
  maxDiffNotifications: 10_000,
});

export class CuaError extends Error {
  constructor(code, message) {
    super(`${code}: ${message}`);
    this.name = 'CuaError';
    this.code = code;
  }
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function withTimeout(promise, ms, makeError) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(makeError()), ms);
    Promise.resolve(promise).then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}

/**
 * 一个 CuaClient 对应 helper 的一条连接，以及这条连接自己的 appHandle / snapshotId。
 * 调用是串行的：同一时刻只向 helper 发一个请求（helper 本身也不接受并发 request）。
 */
export class CuaClient {
  constructor(options = {}) {
    this.helperPath = options.helperPath || DEFAULT_HELPER_PATH;
    this.config = { ...DEFAULT_CONFIG, ...(options.config || {}) };
    this.debug = Boolean(options.debug ?? process.env.CUA_DEBUG);
    this._generation = 0;
    this._connected = false;
    this._closing = false;
    this._child = null;
    this._socket = null;
    this._socketLines = null;
    this._stdoutLines = null;
    this._accept = null;
    this._pending = new Map();
    this._seq = 0;
    this._stderr = '';
    this._closedSeen = false;
    this._closedWaiters = [];
    this._serialTail = Promise.resolve();
    this._startPromise = null;
    this._ready = null;
  }

  _debug(...args) {
    if (this.debug) process.stderr.write(`[cua-client] ${args.map(String).join(' ')}\n`);
  }

  /** 启动（或确认已启动）helper 与管道连接。多次调用安全。 */
  async start() {
    if (this._connected && this._socket && !this._socket.destroyed) return this._ready;
    if (this._startPromise) return this._startPromise;
    this._startPromise = this._start().finally(() => { this._startPromise = null; });
    return this._startPromise;
  }

  async _start() {
    this._closing = false;
    this._closedSeen = false;
    this._stderr = '';
    this._generation += 1;
    const gen = this._generation;
    this._ready = null;

    let runtimeKey;
    try {
      runtimeKey = createHash('sha256').update(readFileSync(this.helperPath)).digest('hex');
    } catch (error) {
      throw new CuaError('CUA_HELPER_MISSING', `读不到 helper：${this.helperPath}（${error.message}）`);
    }
    const instanceId = randomBytes(16).toString('hex');
    this._debug('spawning helper', this.helperPath, 'instanceId', instanceId);

    let child;
    try {
      child = spawn(this.helperPath, [
        '--serve',
        '--instance-id', instanceId,
        '--runtime-key', runtimeKey,
        '--connect-timeout-ms', String(this.config.connectTimeoutMs),
        '--grace-ms', String(this.config.graceMs),
        '--host-pid', String(process.pid),
      ], {
        cwd: path.dirname(this.helperPath),
        env: process.env,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      throw new CuaError('CUA_HELPER_SPAWN', error.message);
    }
    this._child = child;
    child.stderr.on('data', (chunk) => {
      this._stderr = (this._stderr + chunk.toString('utf8')).slice(-65_536);
      this._debug('helper stderr:', chunk.toString('utf8').trim());
    });
    child.once('error', (error) => {
      this._debug('helper spawn error:', error.message);
    });
    child.once('exit', (code, signal) => {
      this._debug('helper launcher exited:', code, signal);
      if (gen !== this._generation || this._closing) return;
      // helper 进程没了，本连接以及它发过的 appHandle 全部失效。
      this._invalidate(new CuaError('CUA_HELPER_EXITED', `helper 已退出（code=${code}, signal=${signal}）。${this._stderr.trim().slice(-1200)}`), gen);
    });

    const stdoutLines = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    this._stdoutLines = stdoutLines;

    let readyFrame;
    try {
      const firstLine = await new Promise((resolve, reject) => {
        let settled = false;
        const finish = (error, value) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          stdoutLines.off('line', onLine);
          child.off('exit', onExit);
          child.off('error', onError);
          if (error) reject(error); else resolve(value);
        };
        const timer = setTimeout(() => finish(new CuaError('CUA_HELPER_START_TIMEOUT',
          `helper ${this.config.connectTimeoutMs}ms 内没有就绪。stderr: ${this._stderr.trim().slice(-800)}`)), this.config.connectTimeoutMs);
        const onLine = (line) => finish(null, line);
        const onExit = (code, signal) => finish(new CuaError('CUA_HELPER_START_FAILED',
          `helper 启动即退出（code=${code}, signal=${signal}）。stderr: ${this._stderr.trim().slice(-1200)}`));
        const onError = (error) => finish(new CuaError('CUA_HELPER_SPAWN', error.message));
        stdoutLines.once('line', onLine);
        child.once('exit', onExit);
        child.once('error', onError);
      });
      readyFrame = JSON.parse(firstLine);
    } catch (error) {
      await this._killPartial(gen);
      throw error instanceof CuaError ? error : new CuaError('CUA_HELPER_START_FAILED', error.message);
    }
    // 就绪之后 helper 不应再往 stdout 写业务数据；保留日志便于排错。
    stdoutLines.on('line', (line) => this._debug('helper stdout:', line.slice(0, 800)));

    if (readyFrame.type !== 'ready' || readyFrame.protocol !== 1) {
      await this._killPartial(gen);
      throw new CuaError('CUA_PROTOCOL', `helper 首帧不是 ready/1：${JSON.stringify(readyFrame).slice(0, 300)}`);
    }
    if (readyFrame.runtimeKey !== runtimeKey || readyFrame.launcherId !== instanceId) {
      await this._killPartial(gen);
      throw new CuaError('CUA_PROTOCOL', 'helper 的 runtimeKey 或 launcherId 与启动参数不一致');
    }
    if (typeof readyFrame.endpoint !== 'string' || !readyFrame.endpoint) {
      await this._killPartial(gen);
      throw new CuaError('CUA_PROTOCOL', 'helper 没有返回命名管道 endpoint');
    }
    this._debug('helper ready, pid', readyFrame.pid, 'connecting', readyFrame.endpoint);

    const socket = net.createConnection(readyFrame.endpoint);
    this._socket = socket;
    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new CuaError('CUA_PIPE_TIMEOUT', '连接 helper 命名管道超时')), this.config.connectTimeoutMs);
        socket.once('connect', () => { clearTimeout(timer); resolve(); });
        socket.once('error', (error) => { clearTimeout(timer); reject(new CuaError('CUA_PIPE_CONNECT', error.message)); });
      });
    } catch (error) {
      await this._killPartial(gen);
      throw error;
    }

    const socketLines = readline.createInterface({ input: socket, crlfDelay: Infinity });
    this._socketLines = socketLines;
    socketLines.on('line', (line) => {
      if (gen === this._generation) this._handleLine(line);
    });
    socket.on('error', (error) => {
      if (gen !== this._generation || this._closing) return;
      this._invalidate(new CuaError('CUA_PIPE_ERROR', error.message), gen);
    });
    socket.on('close', () => {
      if (gen !== this._generation || this._closing) return;
      this._invalidate(new CuaError('CUA_PIPE_CLOSED', 'helper 管道已关闭；之前的 appHandle/snapshotId 请重新获取'), gen);
    });

    this._accept = {};
    const acceptedPromise = new Promise((resolve, reject) => {
      this._accept.resolve = resolve;
      this._accept.reject = reject;
    });

    // hello 的字段对应 DSH WindowsChannel 写入的 hello frame。
    const hello = {
      type: 'hello',
      protocol: 1,
      runtimeKey: readyFrame.runtimeKey,
      config: {
        maxRequestBytes: this.config.maxRequestBytes,
        maxResponseBytes: this.config.maxResponseBytes,
        axTimeoutMs: this.config.axTimeoutMs,
        textEventIntervalMs: this.config.textEventIntervalMs,
        screenshotTimeoutMs: this.config.screenshotTimeoutMs,
        timeoutMs: this.config.timeoutMs,
        graceMs: this.config.graceMs,
        pollIntervalMs: this.config.pollIntervalMs,
        maxClickHoldMs: this.config.maxClickHoldMs,
        maxDiffNotifications: this.config.maxDiffNotifications,
        recentActivityWindowMs: 'off',
        inputGap: {
          show: 'off',
          activate: { quietForMs: 1000, maxWaitMs: 4000, events: 'keyboard' },
          useSystemInput: { quietForMs: 500, maxWaitMs: 1000, events: 'all' },
        },
      },
    };
    try {
      socket.write(`${JSON.stringify(hello)}\n`);
      const accepted = await withTimeout(acceptedPromise, this.config.connectTimeoutMs,
        () => new CuaError('CUA_HELLO_TIMEOUT', 'helper 没有确认 hello'));
      if (accepted.type !== 'ready' || accepted.protocol !== 1
        || accepted.runtimeKey !== readyFrame.runtimeKey || accepted.instanceId !== readyFrame.instanceId) {
        throw new CuaError('CUA_PROTOCOL', 'hello 的确认帧与 helper 身份不一致');
      }
    } catch (error) {
      await this._killPartial(gen);
      throw error instanceof CuaError ? error : new CuaError('CUA_HELLO_FAILED', error.message);
    }

    if (gen !== this._generation) {
      // 连接过程中被取消/替换。
      try { socket.destroy(); } catch { /* ignore */ }
      throw new CuaError('CUA_CANCELLED', 'helper 启动过程被取消');
    }
    this._connected = true;
    this._ready = readyFrame;
    this._debug('connected; helper pid', readyFrame.pid);
    return readyFrame;
  }

  _handleLine(line) {
    let frame;
    try {
      frame = JSON.parse(line);
    } catch {
      this._debug('non-JSON line from helper:', line.slice(0, 200));
      return;
    }
    if (frame.type === 'ready' && this._accept) {
      const accept = this._accept;
      this._accept = null;
      accept.resolve(frame);
      return;
    }
    if (frame.type === 'closed') {
      this._closedSeen = true;
      for (const resolve of this._closedWaiters.splice(0)) resolve();
      return;
    }
    if (frame.type === 'diagnostic' || frame.type === 'prepare') {
      // 我们不发 prepare:true，也不依赖诊断帧；需要排错时可在 CUA_DEBUG=1 下看 helper stderr/日志。
      this._debug('helper frame:', frame.type, frame.stage || '', frame.errorCode || '');
      return;
    }
    if (typeof frame.id !== 'string') {
      this._debug('unknown frame:', JSON.stringify(frame).slice(0, 300));
      return;
    }
    const pending = this._pending.get(frame.id);
    if (!pending) {
      this._debug('late/unmatched reply for', frame.id, frame.error ? frame.error.code : 'result');
      return;
    }
    this._pending.delete(frame.id);
    if (frame.error) pending.reject(new CuaError(frame.error.code || 'CUA_NATIVE_ERROR', frame.error.message || 'native error'));
    else pending.resolve(frame.result);
  }

  /** 串行发一个 native 请求。method/params 是 helper 的 JSONL 协议，不是 MCP 的。 */
  request(method, params = {}, options = {}) {
    const task = async () => {
      await this.start();
      const timeoutMs = options.timeoutMs ?? (method === 'screenshot'
        ? Math.min(this.config.timeoutMs, this.config.screenshotTimeoutMs)
        : this.config.timeoutMs);
      return this._send(method, params, timeoutMs);
    };
    const run = this._serialTail.then(task, task);
    this._serialTail = run.catch(() => {});
    return run;
  }

  _send(method, params, timeoutMs) {
    if (!this._connected || !this._socket || this._socket.destroyed || this._closing) {
      return Promise.reject(new CuaError('CUA_NOT_CONNECTED', 'helper 未连接'));
    }
    const socket = this._socket;
    const id = `req-${++this._seq}-${randomBytes(4).toString('hex')}`;
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this._pending.delete(id);
        const error = new CuaError('CUA_TIMEOUT', `${method} 超过 ${timeoutMs}ms 未完成`);
        // 先告诉 helper 取消，然后让连接失效；下次调用 start() 会自动重连并要求重新取快照。
        try { socket.write(`${JSON.stringify({ type: 'cancel', id })}\n`); } catch { /* ignore */ }
        reject(error);
        this._invalidate(error, this._generation);
      }, timeoutMs);
      this._pending.set(id, {
        resolve: (value) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(error);
        },
      });
      socket.write(`${JSON.stringify({ id, method, params })}\n`, (error) => {
        if (!error) return;
        const pending = this._pending.get(id);
        if (pending) {
          this._pending.delete(id);
          pending.reject(new CuaError('CUA_IO', error.message));
        }
      });
    });
  }

  _invalidate(error, gen) {
    if (gen !== this._generation) return;
    this._connected = false;
    this._ready = null;
    if (this._accept) {
      const accept = this._accept;
      this._accept = null;
      accept.reject(error);
    }
    for (const [id, pending] of this._pending) {
      this._pending.delete(id);
      pending.reject(error);
    }
    const socket = this._socket;
    this._socket = null;
    try { socket?.destroy(); } catch { /* ignore */ }
    try { this._socketLines?.close(); } catch { /* ignore */ }
    const child = this._child;
    this._child = null;
    if (child && child.exitCode === null) {
      try { child.kill(); } catch { /* ignore */ }
    }
  }

  async _killPartial(gen) {
    if (gen !== this._generation) return;
    this._connected = false;
    if (this._accept) {
      this._accept.reject(new CuaError('CUA_CANCELLED', 'startup aborted'));
      this._accept = null;
    }
    try { this._socket?.destroy(); } catch { /* ignore */ }
    this._socket = null;
    try { this._socketLines?.close(); } catch { /* ignore */ }
    try { this._stdoutLines?.close(); } catch { /* ignore */ }
    const child = this._child;
    this._child = null;
    if (child && child.exitCode === null) {
      try { child.stdin.end(); } catch { /* ignore */ }
      await Promise.race([new Promise((resolve) => child.once('exit', resolve)), delay(500)]);
      if (child.exitCode === null) {
        try { child.kill(); } catch { /* ignore */ }
      }
    }
  }

  /** 优雅关闭连接；发送 close 并等 helper 回 closed，再结束子进程。 */
  async close() {
    if (this._closing) return;
    this._closing = true;
    const socket = this._socket;
    const child = this._child;
    const closedPromise = new Promise((resolve) => this._closedWaiters.push(resolve));
    if (socket && !socket.destroyed && this._connected) {
      try { socket.write('{"type":"close"}\n'); } catch { /* ignore */ }
      await Promise.race([closedPromise, delay(Math.min(this.config.graceMs, 3000))]);
      try { socket.end(); socket.destroy(); } catch { /* ignore */ }
    }
    try { this._socketLines?.close(); } catch { /* ignore */ }
    try { this._stdoutLines?.close(); } catch { /* ignore */ }
    if (child && child.exitCode === null) {
      try { child.stdin.end(); } catch { /* ignore */ }
      await Promise.race([new Promise((resolve) => child.once('exit', resolve)), delay(Math.min(this.config.graceMs, 2000))]);
      if (child.exitCode === null) {
        try { child.kill(); } catch { /* ignore */ }
      }
    }
    this._generation += 1;
    this._connected = false;
    this._ready = null;
    this._socket = null;
    this._socketLines = null;
    this._stdoutLines = null;
    this._child = null;
    this._closing = false;
  }
}
