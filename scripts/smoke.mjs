#!/usr/bin/env node
/* 只读冒烟：直接使用 CuaClient（不经 MCP）确认 helper 能启动并列出应用。 */
import { CuaClient } from '../src/cua-client.mjs';

const client = new CuaClient({ debug: process.env.CUA_DEBUG === '1' });
try {
  const caps = await client.request('getCapabilities', {});
  const apps = await client.request('listApps', {});
  console.log(JSON.stringify({ ok: true, capabilities: caps, appCount: apps.length, apps: apps.slice(0, 8) }, null, 2));
} catch (error) {
  console.error('smoke failed:', error && error.message ? error.message : error);
  process.exitCode = 1;
} finally {
  await client.close();
}
