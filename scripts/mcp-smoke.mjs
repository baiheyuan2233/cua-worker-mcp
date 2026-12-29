#!/usr/bin/env node
/*
 * 只读 MCP 冒烟测试：启动真正的 stdio server，走完 initialize → tools/list → tools/call。
 * 默认只测 getCapabilities/listApps。设 SMOKE_FULL=1 可继续对第一个可读窗口做 getState + screenshot；
 * 设 SMOKE_APP="Chrome.UserData.Profile5" 可指定 selector（默认优先找 chrome）。
 */
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import readline from 'node:readline';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.resolve(__dirname, '..', 'src', 'mcp-server.mjs');
const child = spawn(process.execPath, [serverPath], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
let stderr = '';
child.stderr.on('data', (d) => { stderr += d.toString(); });
const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
const waiters = new Map();
let nextId = 0;
rl.on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { throw new Error('server wrote non-JSON to stdout: ' + line.slice(0, 300)); }
  if (msg.id !== undefined && waiters.has(msg.id)) {
    const waiter = waiters.get(msg.id); waiters.delete(msg.id);
    if (msg.error) waiter.reject(new Error(JSON.stringify(msg.error))); else waiter.resolve(msg.result);
  }
});
child.once('exit', (code) => { for (const w of waiters.values()) w.reject(new Error('server exited ' + code + ': ' + stderr)); waiters.clear(); });

function rpc(method, params, timeoutMs = 30000) {
  const id = ++nextId;
  const result = new Promise((resolve, reject) => {
    const timer = setTimeout(() => { waiters.delete(id); reject(new Error('RPC timeout: ' + method)); }, timeoutMs);
    waiters.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); } });
  });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  return result;
}
function notify(method, params) { child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n'); }
function summarizeToolResult(result) {
  if (!result || !Array.isArray(result.content)) return result;
  return {
    isError: result.isError === true,
    content: result.content.map((c) => c.type === 'image'
      ? { type: 'image', mimeType: c.mimeType, base64Bytes: c.data ? c.data.length : 0 }
      : { type: c.type, text: String(c.text || '').slice(0, 900) }),
  };
}
async function call(name, args = {}) {
  const result = await rpc('tools/call', { name, arguments: args }, 70000);
  if (result.isError) throw new Error(`tool ${name} failed: ${result.content.map((c) => c.text).join(' ')}`);
  return result;
}

try {
  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'mcp-smoke', version: '0.1.0' } });
  console.log('initialize:', JSON.stringify({ protocolVersion: init.protocolVersion, serverInfo: init.serverInfo, capabilities: init.capabilities }));
  notify('notifications/initialized', {});
  const ping = await rpc('ping', {});
  console.log('ping:', JSON.stringify(ping));
  const list = await rpc('tools/list', {});
  console.log('tools count:', list.tools.length);
  console.log('tool names:', list.tools.map((t) => t.name).join(', '));
  const caps = await call('cua_get_capabilities');
  console.log('capabilities:', caps.content[0].text);
  const appsRes = await call('cua_list_apps');
  const apps = JSON.parse(appsRes.content[0].text);
  console.log('apps:', apps.length, apps.slice(0, 6).map((a) => `${a.name} (${a.id})`).join(' | '));

  if (process.env.SMOKE_FULL === '1') {
    const target = apps.find((a) => a.id === process.env.SMOKE_APP)
      || apps.find((a) => /chrome/i.test(a.id) && a.isRunning)
      || apps.find((a) => a.isRunning);
    if (!target) throw new Error('no app found for full smoke');
    console.log('SMOKE target:', target.id);
    const app = JSON.parse((await call('cua_get_app', { selector: target.id })).content[0].text);
    console.log('get_app:', JSON.stringify({ appHandle: app.appHandle, name: app.name, running: app.running }));
    const wins = JSON.parse((await call('cua_list_windows', { appHandle: app.appHandle })).content[0].text);
    console.log('windows:', wins.length, wins.map((w) => `${w.windowId}:${w.title}`).join(' | ').slice(0, 500));
    if (wins.length) {
      const win = wins.find((w) => w.isOnScreen) || wins[0];
      const stateRes = await call('cua_get_state', { appHandle: app.appHandle, windowId: win.windowId, maxElements: 60, maxDepth: 12 });
      const stateText = stateRes.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
      console.log('get_state first lines:\n' + stateText.split('\n').slice(0, 12).join('\n'));
      const shot = await call('cua_screenshot', { appHandle: app.appHandle, windowId: win.windowId });
      console.log('screenshot content types:', shot.content.map((c) => c.type).join(','));
      const image = shot.content.find((c) => c.type === 'image');
      if (image) {
        const buf = Buffer.from(image.data, 'base64');
        console.log('screenshot:', image.mimeType, 'base64 chars', image.data.length, 'png signature', buf.subarray(0, 8).toString('hex'));
      }
      console.log('screenshot text:', shot.content[0].text.replace(/\n/g, ' | '));
    }
  }
  console.log('MCP SMOKE OK');
} catch (error) {
  console.error('MCP SMOKE FAILED:', error.message);
  console.error('server stderr:', stderr.slice(0, 3000));
  process.exitCode = 1;
} finally {
  child.stdin.end();
  await new Promise((resolve) => { const timer = setTimeout(() => { try { child.kill(); } catch {} resolve(); }, 4000); child.once('exit', () => { clearTimeout(timer); resolve(); }); });
}
