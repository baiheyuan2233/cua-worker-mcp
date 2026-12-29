/*
 * tools.mjs — MCP 工具表 + 把 MCP 参数翻译成 dsh-cua-windows 原生 JSONL 请求。
 *
 * 这里故意不依赖 zod / MCP SDK：每个工具就是 { name, description, inputSchema, run(args, ctx) }。
 * 想加工具：在 tools 数组里加一个对象；返回普通 JSON 即可（截图由 formatToolResult 特殊处理）。
 * 想改某个操作的参数/默认值：改对应 run() 里拼出来的 params。
 *
 * 术语：
 *   appHandle  — cua_get_app 返回的临时句柄（一个连接一套，连接关闭后失效）
 *   windowId   — cua_list_windows 返回的原生窗口 id
 *   snapshotId — cua_get_state 返回的一次无障碍快照 id；elementId + snapshotId 才能 invoke/click/performAction
 */
import { existsSync, readFileSync } from 'node:fs';
import { CuaError } from './cua-client.mjs';
import { runDesktopTask } from './worker-agent.mjs';
import { waitForHuman, DEFAULT_DIALOG_EXE } from './human-handoff.mjs';
import { loadLlmConfig, redactSecrets } from './llm-config.mjs';
import { IMG_PREP_EXE } from './img-prep.mjs';
import { WIN_FOCUS_EXE } from './win-focus.mjs';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

const MODIFIERS = ['ctrl', 'alt', 'shift', 'win', 'control', 'command', 'option', 'fn'];
const MOUSE_BUTTONS = ['left', 'right', 'middle'];

const prop = {
  appHandle: { type: 'string', description: '应用句柄，从 cua_get_app（或 cua_list_apps 的 id 作为 cua_get_app 的 selector）获得。只对当前 MCP 会话连接有效。' },
  windowId: { type: 'string', description: '窗口 id，从 cua_list_windows 或 cua_get_state 的 windows 取得。' },
  snapshotId: { type: 'string', description: '最近一次 cua_get_state 返回的 snapshotId。' },
  elementId: { type: 'string', description: '无障碍树中某个节点的 elementId；只能配合其所属的 snapshotId 使用。' },
  mouseButton: { type: 'string', enum: MOUSE_BUTTONS, description: '鼠标键，默认 left。' },
  modifiers: { type: 'array', items: { type: 'string', enum: MODIFIERS }, description: '修饰键；Windows 支持 ctrl/alt/shift/win（control 是 ctrl 别名）。后台修饰键组合可能不稳定。' },
  useSystemInput: { type: 'boolean', description: 'true 时用系统级 SendInput（会抢真实焦点）；省略/false 用后台窗口消息（不移动用户鼠标，但不支持 UWP 等部分应用）。' },
  clickCount: { type: 'integer', enum: [1, 2], description: '单击或双击，默认 1。' },
  holdMs: { type: 'integer', minimum: 0, description: '按下与释放之间的毫秒数；普通点击可省略。' },
  relative: { type: 'boolean', description: 'false/省略：坐标为像素；true：坐标为 0–999 的窗口相对千分比。' },
};

function objectSchema(properties, required = []) {
  return { type: 'object', properties, required, additionalProperties: false };
}

const snapshotProps = {
  appHandle: prop.appHandle, windowId: prop.windowId, snapshotId: prop.snapshotId, elementId: prop.elementId,
};
const snapshotRequired = ['appHandle', 'snapshotId', 'elementId'];

function requireString(args, key) {
  const value = args && args[key];
  if (typeof value !== 'string' || value.length === 0) throw new CuaError('INVALID_ARGUMENT', `${key} 必须是非空字符串`);
  return value;
}
function requireNumber(args, key) {
  const value = args && args[key];
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new CuaError('INVALID_ARGUMENT', `${key} 必须是有限数字`);
  return value;
}
function requireInteger(args, key) {
  const value = requireNumber(args, key);
  if (!Number.isInteger(value)) throw new CuaError('INVALID_ARGUMENT', `${key} 必须是整数`);
  return value;
}
function optionalString(args, key) {
  if (args[key] === undefined) return undefined;
  return requireString(args, key);
}
function has(args, key) { return Object.prototype.hasOwnProperty.call(args, key); }

function snapshotParams(args) {
  const params = { appHandle: requireString(args, 'appHandle') };
  if (args.windowId !== undefined) params.windowId = optionalString(args, 'windowId');
  params.snapshotId = requireString(args, 'snapshotId');
  params.elementId = requireString(args, 'elementId');
  return params;
}
function windowParams(args) {
  return { appHandle: requireString(args, 'appHandle'), windowId: requireString(args, 'windowId') };
}
function inputOption(args) {
  if (args.useSystemInput === undefined) return {};
  if (typeof args.useSystemInput !== 'boolean') throw new CuaError('INVALID_ARGUMENT', 'useSystemInput 必须是布尔值');
  return { useSystemInput: args.useSystemInput };
}
function modifierOption(args) {
  if (args.modifiers === undefined) return {};
  if (!Array.isArray(args.modifiers) || args.modifiers.some((m) => typeof m !== 'string')) {
    throw new CuaError('INVALID_ARGUMENT', 'modifiers 必须是字符串数组');
  }
  return { modifiers: args.modifiers };
}
function pointerOption(args) {
  const params = {};
  if (args.mouseButton !== undefined) {
    if (!MOUSE_BUTTONS.includes(args.mouseButton)) throw new CuaError('INVALID_ARGUMENT', 'mouseButton 只能是 left/right/middle');
    params.mouseButton = args.mouseButton;
  }
  Object.assign(params, modifierOption(args));
  return params;
}
async function resolveWindowPixelSize(client, appHandle, windowId) {
  try {
    const wins = await client.request('listWindows', { appHandle });
    if (Array.isArray(wins)) {
      const win = wins.find((w) => w.windowId === windowId);
      if (win?.bounds?.width > 0 && win?.bounds?.height > 0) {
        return { width: win.bounds.width, height: win.bounds.height };
      }
    }
  } catch { /* fall through */ }
  const shot = await client.request('screenshot', { appHandle, windowId }, { timeoutMs: client.config.screenshotTimeoutMs });
  if (shot?.pixelWidth > 0 && shot?.pixelHeight > 0) {
    return { width: shot.pixelWidth, height: shot.pixelHeight };
  }
  throw new CuaError('INVALID_WINDOW_BOUNDS', `无法获取窗口 ${windowId} 的像素尺寸用于 relative 坐标换算`);
}

function scaleRelativeCoord(value, span) {
  return Math.max(0, Math.min(span - 1, Math.round((value * span) / 1000)));
}

async function coordinateParams(args, client) {
  const params = { appHandle: requireString(args, 'appHandle'), windowId: requireString(args, 'windowId') };
  if (args.snapshotId !== undefined) params.snapshotId = optionalString(args, 'snapshotId');
  params.x = requireNumber(args, 'x');
  params.y = requireNumber(args, 'y');
  if (args.relative !== undefined) {
    if (typeof args.relative !== 'boolean') throw new CuaError('INVALID_ARGUMENT', 'relative 必须是布尔值');
    if (args.relative === true) {
      const size = await resolveWindowPixelSize(client, params.appHandle, params.windowId);
      params.x = scaleRelativeCoord(params.x, size.width);
      params.y = scaleRelativeCoord(params.y, size.height);
    }
  }
  return params;
}
function stripIcons(value) {
  if (Array.isArray(value)) return value.map(stripIcons);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (key === 'applicationIcon' && typeof item === 'string' && item.startsWith('data:')) continue;
      out[key] = stripIcons(item);
    }
    return out;
  }
  return value;
}

/** 输出给 MCP：所有非截图工具返回 JSON 文本。 */
function jsonContent(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 1);
  return { content: [{ type: 'text', text }], isError: false };
}
function errorContent(error) {
  const raw = error && error.message ? error.message : String(error);
  let secrets = [process.env.CUA_API_KEY];
  try {
    const llm = loadLlmConfig();
    if (llm?.apiKey) secrets.push(llm.apiKey);
  } catch { /* ignore */ }
  return { content: [{ type: 'text', text: redactSecrets(raw, secrets) }], isError: true };
}

export const tools = [
  {
    name: 'cua_run_task',
    description: '【推荐主力】把多步或批量桌面/浏览器重复任务（检索、批量点击、翻页下载等）委托给内置极速视觉子 Agent 闭环执行，支持夸克/Chrome/QQ/本地桌面弹窗。v0.4 默认采用 DeepSeek 原生 /responses 流式增量执行、kept(w,h) 无损分辨率定位、show_press/look_closer 局部高清纠偏与画面停稳检测（保留 openai_compatible/gemini 回退与 click_batch/子窗口锁定/失焦重试）；遇登录/人机验证/歧义自动弹原生 Windows 窗挂起续跑。单次调用默认 115 秒软预算，超大任务若返回 status:"checkpoint" 和 sessionId，直接传同一个 sessionId 再调一次即可无缝续跑，永不触发 3 分钟超时。',
    inputSchema: objectSchema({
      goal: { type: 'string', description: '清晰的任务目标（首次调用必填；续跑时可省或补充新指示）。' },
      sessionId: { type: 'string', description: '可选：传入上次返回 status:"checkpoint" 时的 sessionId，原地保留上下文与已完成清单无缝续跑。' },
      targetApp: { type: 'string', description: '目标应用名（可选），如 "夸克"、"Chrome"、"QQ"、"微信"；省略时自动寻找。' },
      windowTitle: { type: 'string', description: '可选：目标子窗口标题关键词，如 "群文件"、"知网"、"另存为"；强烈建议在应用有多个窗口时指定。' },
      items: { type: 'array', items: { type: 'string' }, description: '可选：批量任务条目清单（如待下载论文标题/DOI/检索词列表）。' },
      saveDir: { type: 'string', description: '可选：目标保存目录提示。' },
      context: { type: 'string', description: '可选：补充背景信息或操作注意事项。' },
      maxSteps: { type: 'integer', minimum: 1, maximum: 80, description: '本批最大执行步数，默认 25（每步可合批连点一整屏）。' },
      maxWallMs: { type: 'integer', minimum: 15000, maximum: 150000, description: '单次调用软时间预算毫秒数，默认 115000（115 秒，安全避开 3 分钟宿主超时）。' },
      autoResume: { type: 'boolean', description: '卡壳弹窗是否默认勾选「页面变化后自动继续」，默认 false。' },
      useSystemInput: { type: 'boolean', description: '是否允许真实键鼠前台操作（默认 true，成功率与速度最高）。' },
      model: { type: 'string', description: '可选：覆盖默认视觉主模型名。' },
      fallbackModel: { type: 'string', description: '可选：覆盖卡顿升级的兜底模型名。' },
    }, []),
    async run(args, ctx) {
      return runDesktopTask(args, {
        client: ctx.client,
        sendProgress: ctx.sendProgress,
        signal: ctx.signal,
      });
    },
  },
  {
    name: 'cua_wait_human',
    description: '【卡壳人工接管弹窗】不结束当前对话，直接弹出 Windows 原生置顶对话框提醒用户处理障碍（如人机验证、登录、扫码、2FA）或输入缺失信息。用户在浏览器操作完点「继续执行」，或在弹窗输入框输入完回车，本工具立即返回结果，Agent 无需用户发任何聊天消息即可原地继续干活。',
    inputSchema: objectSchema({
      reason: { type: 'string', description: '向用户说明卡在哪里、需要做什么（清晰简洁的中文）。' },
      mode: { type: 'string', enum: ['action', 'input'], description: 'action=用户在浏览器/软件里操作完点继续；input=弹窗直接聚焦输入框让用户输入文字回车提交。默认 action。' },
      title: { type: 'string', description: '弹窗标题，默认「CUA 桌面任务需要你协助」。' },
      context: { type: 'string', description: '可选：当前任务进度或目标窗口提示。' },
      placeholder: { type: 'string', description: '可选：输入框上方提示文案。' },
      defaultValue: { type: 'string', description: '可选：输入框默认值。' },
      timeoutSec: { type: 'integer', minimum: 10, maximum: 7200, description: '最长等待秒数，默认 1200（20 分钟）。' },
    }, ['reason']),
    async run(args, ctx) {
      return waitForHuman({
        mode: args.mode === 'input' ? 'input' : 'action',
        title: args.title,
        reason: requireString(args, 'reason'),
        context: args.context,
        placeholder: args.placeholder,
        defaultValue: args.defaultValue,
        timeoutSec: args.timeoutSec,
        sendProgress: ctx.sendProgress,
        signal: ctx.signal,
      });
    },
  },
  {
    name: 'cua_worker_status',
    description: '只读：检查 CUA Worker MCP 的就绪状态（版本、云端 API 协议/模型/effort/配置来源、原生弹窗 exe 是否就绪、CUA helper 路径）。不暴露 API Key 明文。',
    inputSchema: objectSchema({}),
    async run(_args, { client }) {
      const llm = loadLlmConfig();
      return {
        version: pkg.version,
        ready: Boolean(llm.apiKey) && existsSync(DEFAULT_DIALOG_EXE) && existsSync(client.helperPath),
        llm: {
          protocol: llm.protocol,
          baseUrl: llm.baseUrl,
          model: llm.model,
          fallbackModel: llm.fallbackModel,
          effort: llm.effort,
          escalateEffort: llm.escalateEffort,
          apiKeySet: Boolean(llm.apiKey),
          configSource: llm.source,
        },
        handoffDialogExe: DEFAULT_DIALOG_EXE,
        handoffDialogExists: existsSync(DEFAULT_DIALOG_EXE),
        imgPrepExe: IMG_PREP_EXE,
        imgPrepExists: existsSync(IMG_PREP_EXE),
        winFocusExe: WIN_FOCUS_EXE,
        winFocusExists: existsSync(WIN_FOCUS_EXE),
        helperPath: client.helperPath,
        helperExists: existsSync(client.helperPath),
      };
    },
  },
  {
    name: 'cua_get_capabilities',
    description: '只读：查询桌面会话的能力/权限状态（sessionLocked、auxiliary permissions 等）。操作前先看 sessionLocked 是否为 true。',
    inputSchema: objectSchema({}),
    async run(_args, { client }) { return client.request('getCapabilities', {}); },
  },
  {
    name: 'cua_list_apps',
    description: '只读：列出当前桌面会话里可操作的可见顶层应用（id、name、isRunning 等）。返回的 id 传给 cua_get_app 的 selector。',
    inputSchema: objectSchema({}),
    async run(_args, { client }) { return stripIcons(await client.request('listApps', {})); },
  },
  {
    name: 'cua_find_apps',
    description: '只读：在系统已安装应用（开始菜单/StartApps）里按名称搜索。query 省略或 null 时尽量列出全部（受 maxAppMatches 限制）。',
    inputSchema: objectSchema({
      query: { type: ['string', 'null'], description: '搜索词；省略或 null 表示不过滤。' },
      maxAppMatches: { type: 'integer', minimum: 1, maximum: 1000, description: '最多返回条数，默认 20。' },
    }),
    async run(args, { client }) {
      const query = args.query === undefined ? null : args.query;
      if (query !== null && typeof query !== 'string') throw new CuaError('INVALID_ARGUMENT', 'query 必须是字符串或 null');
      const maxAppMatches = args.maxAppMatches === undefined ? 20 : requireInteger(args, 'maxAppMatches');
      return stripIcons(await client.request('findApps', { query, maxAppMatches }));
    },
  },
  {
    name: 'cua_get_app',
    description: '按 selector 选择一个应用并返回 appHandle（后续所有操作都要用）。selector 是 cua_list_apps 返回的 id，或绝对 .exe 路径。注意：对未运行的应用调用它可能会启动该应用。',
    inputSchema: objectSchema({ selector: { type: 'string', description: 'cua_list_apps 的 id，或 .exe 绝对路径。' } }, ['selector']),
    async run(args, { client }) {
      return stripIcons(await client.request('getApp', { selector: requireString(args, 'selector') }));
    },
  },
  {
    name: 'cua_list_windows',
    description: '只读：列出某个 appHandle 的窗口（windowId、标题、bounds、isOnScreen 等）。坐标类操作需要其中的 windowId。',
    inputSchema: objectSchema({ appHandle: prop.appHandle }, ['appHandle']),
    async run(args, { client }) { return client.request('listWindows', { appHandle: requireString(args, 'appHandle') }); },
  },
  {
    name: 'cua_get_state',
    description: '只读：读取一个窗口的无障碍树，返回 snapshotId/tree/windows/truncated。elementId 只对这一次 snapshotId 有效；任何操作后都要重新读。可传 windowId 缩小范围；maxElements 默认 2000、maxDepth 默认 25。',
    inputSchema: objectSchema({
      appHandle: prop.appHandle, windowId: prop.windowId,
      includeMenus: { type: 'boolean', description: '是否展开菜单内容。' },
      details: { type: 'boolean', description: '是否包含标识符、全局 bounds 和完整 action 名称。' },
      showDiff: { type: 'boolean', description: 'true 时只显示相对上一次可比较树的差异。' },
      maxElements: { type: 'integer', minimum: 1, maximum: 10000, description: '最多访问节点数。' },
      maxDepth: { type: 'integer', minimum: 1, maximum: 100, description: '最大遍历深度。' },
    }, ['appHandle']),
    async run(args, { client, config }) {
      const params = { appHandle: requireString(args, 'appHandle') };
      if (args.windowId !== undefined) params.windowId = optionalString(args, 'windowId');
      for (const key of ['includeMenus', 'details', 'showDiff']) {
        if (args[key] !== undefined) {
          if (typeof args[key] !== 'boolean') throw new CuaError('INVALID_ARGUMENT', `${key} 必须是布尔值`);
          params[key] = args[key];
        }
      }
      params.maxElements = args.maxElements === undefined ? (config.maxElements ?? 2000) : requireInteger(args, 'maxElements');
      params.maxDepth = args.maxDepth === undefined ? (config.maxDepth ?? 25) : requireInteger(args, 'maxDepth');
      return client.request('getState', params);
    },
  },
  {
    name: 'cua_screenshot',
    description: '只读：截取指定窗口并返回图片（MCP image）。返回文本里有 pixelWidth/pixelHeight/bounds/coordinateSpace。后续 click/scroll/drag 若用像素坐标，坐标以这张最新截图为基准；窗口被移动/改大小后要重截。',
    inputSchema: objectSchema({ appHandle: prop.appHandle, windowId: prop.windowId }, ['appHandle', 'windowId']),
    async run(args, { client }) { return client.request('screenshot', windowParams(args), { timeoutMs: client.config.screenshotTimeoutMs }); },
  },
  {
    name: 'cua_invoke',
    description: '对无障碍元素调用其默认动作（如 Invoke.Invoke）。需要最新的 appHandle+windowId+snapshotId+elementId。优先用于按钮/链接；不是所有元素都有默认动作。',
    inputSchema: objectSchema(snapshotProps, snapshotRequired),
    async run(args, { client }) { return client.request('invoke', snapshotParams(args)); },
  },
  {
    name: 'cua_list_actions',
    description: '只读：列出某个无障碍元素支持的原生 patterns/actions（如 Invoke.Invoke、Value.SetValue、ScrollItem.Scroll），再配合 cua_perform_action。',
    inputSchema: objectSchema(snapshotProps, snapshotRequired),
    async run(args, { client }) { return client.request('listActions', snapshotParams(args)); },
  },
  {
    name: 'cua_get_action_schema',
    description: '只读：读取某个 UIA Pattern.Action 需要的 argument JSON Schema（如 Transform.Resize、Value.SetValue）。',
    inputSchema: objectSchema({ action: { type: 'string', description: 'Pattern.Action 名称，大小写敏感。' } }, ['action']),
    async run(args, { client }) { return client.request('getActionSchema', { action: requireString(args, 'action') }); },
  },
  {
    name: 'cua_perform_action',
    description: '对元素执行指定的 UIA Pattern.Action（cua_list_actions 返回的 action 名称），argument 按 cua_get_action_schema 的 schema 给。',
    inputSchema: objectSchema({
      ...snapshotProps,
      action: { type: 'string', description: 'Pattern.Action，如 Invoke.Invoke、Window.SetWindowVisualState。' },
      argument: { description: '动作参数；无参数可省略。' },
    }, [...snapshotRequired, 'action']),
    async run(args, { client }) {
      const params = { ...snapshotParams(args), action: requireString(args, 'action') };
      if (has(args, 'argument')) params.argument = args.argument;
      return client.request('performAction', params);
    },
  },
  {
    name: 'cua_click',
    description: '点击。两种目标（二选一）：(A) snapshotId+elementId 点元素（windowId 可省）；(B) windowId+x+y [+relative:true 为 0–999 千分比] 点窗口坐标（可选 snapshotId）。默认后台 PostMessage；UWP/WinUI/WPF 等后台无效时再试 useSystemInput:true。',
    inputSchema: objectSchema({
      ...snapshotProps,
      x: { type: 'number', minimum: 0, description: '窗口坐标 x（像素或相对千分比，看 relative）。' },
      y: { type: 'number', minimum: 0, description: '窗口坐标 y。' },
      relative: prop.relative,
      mouseButton: prop.mouseButton, clickCount: prop.clickCount, holdMs: prop.holdMs, modifiers: prop.modifiers, useSystemInput: prop.useSystemInput,
    }, ['appHandle']),
    async run(args, { client }) {
      const useXY = args.x !== undefined || args.y !== undefined;
      const useElement = args.elementId !== undefined || args.snapshotId !== undefined;
      let params;
      if (useXY) {
        if (args.elementId !== undefined) throw new CuaError('INVALID_ARGUMENT', '坐标点击不接受 elementId；请二选一：elementId+snapshotId 或 x/y');
        params = await coordinateParams(args, client);
      } else if (useElement) {
        params = snapshotParams(args);
      } else {
        throw new CuaError('INVALID_ARGUMENT', 'cua_click 需要 snapshotId+elementId，或 windowId+x+y');
      }
      Object.assign(params, pointerOption(args), inputOption(args));
      if (args.clickCount !== undefined) {
        if (![1, 2].includes(args.clickCount)) throw new CuaError('INVALID_ARGUMENT', 'clickCount 只能是 1 或 2');
        params.clickCount = args.clickCount;
      }
      if (args.holdMs !== undefined) params.holdMs = requireInteger(args, 'holdMs');
      return client.request('click', params);
    },
  },
  {
    name: 'cua_mouse_move',
    description: '只移动鼠标到元素或窗口坐标（不点击）。目标：snapshotId+elementId，或 windowId+x/y（relative:true 用千分比）。后台模式不移动真实系统指针；需要真实悬停时加 useSystemInput:true。',
    inputSchema: objectSchema({
      ...snapshotProps, x: { type: 'number', minimum: 0 }, y: { type: 'number', minimum: 0 }, relative: prop.relative, useSystemInput: prop.useSystemInput,
    }, ['appHandle']),
    async run(args, { client }) {
      const useXY = args.x !== undefined || args.y !== undefined;
      const useElement = args.elementId !== undefined || args.snapshotId !== undefined;
      let params;
      if (useXY) {
        if (args.elementId !== undefined) throw new CuaError('INVALID_ARGUMENT', '坐标 mouse_move 不接受 elementId');
        params = await coordinateParams(args, client);
      } else if (useElement) {
        params = snapshotParams(args);
      } else {
        throw new CuaError('INVALID_ARGUMENT', 'cua_mouse_move 需要 snapshotId+elementId，或 windowId+x+y');
      }
      Object.assign(params, inputOption(args));
      return client.request('mouseMove', params);
    },
  },
  {
    name: 'cua_scroll',
    description: '在窗口坐标处滚动。x/y 为像素（或 relative:true 的千分比）；deltaLinesX/Y 为 -10..10 的整数行，正数向上/左，负数向下/右。需要 windowId。',
    inputSchema: objectSchema({
      appHandle: prop.appHandle, windowId: prop.windowId, snapshotId: prop.snapshotId,
      x: { type: 'number', minimum: 0 }, y: { type: 'number', minimum: 0 }, relative: prop.relative,
      deltaLinesX: { type: 'integer', minimum: -10, maximum: 10 }, deltaLinesY: { type: 'integer', minimum: -10, maximum: 10 },
    }, ['appHandle', 'windowId', 'x', 'y', 'deltaLinesX', 'deltaLinesY']),
    async run(args, { client }) {
      const params = await coordinateParams(args, client);
      params.deltaLinesX = requireInteger(args, 'deltaLinesX');
      params.deltaLinesY = requireInteger(args, 'deltaLinesY');
      if (params.deltaLinesX < -10 || params.deltaLinesX > 10 || params.deltaLinesY < -10 || params.deltaLinesY > 10) {
        throw new CuaError('INVALID_ARGUMENT', 'deltaLinesX/Y 必须在 -10..10 之间');
      }
      return client.request('scroll', params);
    },
  },
  {
    name: 'cua_drag',
    description: '从 (fromX,fromY) 拖到 (toX,toY)，窗口坐标；relative:true 时为 0–999 千分比。可指定鼠标键、修饰键、durationMs（默认 400，1..5000）和 steps（默认 20，1..240）。',
    inputSchema: objectSchema({
      appHandle: prop.appHandle, windowId: prop.windowId, snapshotId: prop.snapshotId,
      fromX: { type: 'number', minimum: 0 }, fromY: { type: 'number', minimum: 0 }, toX: { type: 'number', minimum: 0 }, toY: { type: 'number', minimum: 0 },
      relative: prop.relative, mouseButton: prop.mouseButton, modifiers: prop.modifiers, useSystemInput: prop.useSystemInput,
      durationMs: { type: 'integer', minimum: 1, maximum: 5000 }, steps: { type: 'integer', minimum: 1, maximum: 240 },
    }, ['appHandle', 'windowId', 'fromX', 'fromY', 'toX', 'toY']),
    async run(args, { client }) {
      const params = { appHandle: requireString(args, 'appHandle'), windowId: requireString(args, 'windowId') };
      if (args.snapshotId !== undefined) params.snapshotId = optionalString(args, 'snapshotId');
      if (args.relative !== undefined && typeof args.relative !== 'boolean') {
        throw new CuaError('INVALID_ARGUMENT', 'relative 必须是布尔值');
      }
      for (const key of ['fromX', 'fromY', 'toX', 'toY']) params[key] = requireNumber(args, key);
      if (args.relative === true) {
        const size = await resolveWindowPixelSize(client, params.appHandle, params.windowId);
        params.fromX = scaleRelativeCoord(params.fromX, size.width);
        params.fromY = scaleRelativeCoord(params.fromY, size.height);
        params.toX = scaleRelativeCoord(params.toX, size.width);
        params.toY = scaleRelativeCoord(params.toY, size.height);
      }
      params.durationMs = args.durationMs === undefined ? 400 : requireInteger(args, 'durationMs');
      params.steps = args.steps === undefined ? 20 : requireInteger(args, 'steps');
      if (params.durationMs < 1 || params.durationMs > 5000) throw new CuaError('INVALID_ARGUMENT', 'durationMs 必须在 1..5000 之间');
      if (params.steps < 1 || params.steps > 240) throw new CuaError('INVALID_ARGUMENT', 'steps 必须在 1..240 之间');
      Object.assign(params, pointerOption(args), inputOption(args));
      return client.request('drag', params);
    },
  },
  {
    name: 'cua_set_value',
    description: '通过 UIA Value.SetValue 把元素值设为 value（常用于输入框/编辑框）。若元素不支持或应用验证严格，改用 click 聚焦后 typeText/pressKey。value 可为任意 JSON 值。',
    inputSchema: objectSchema({ ...snapshotProps, value: { description: '要写入的 JSON 值（通常为字符串）。' } }, [...snapshotRequired, 'value']),
    async run(args, { client }) {
      if (!has(args, 'value')) throw new CuaError('INVALID_ARGUMENT', '缺少 value');
      return client.request('setValue', { ...snapshotParams(args), value: args.value });
    },
  },
  {
    name: 'cua_select_text',
    description: '在可编辑/可选文本元素中按字面文本选择一段；可选 prefix/suffix 辅助消除歧义，selectionType 可指定 text/cursor_before/cursor_after。',
    inputSchema: objectSchema({
      ...snapshotProps,
      text: { type: 'string', description: '要选择的字面文本（非空）。' },
      prefix: { type: 'string', description: '紧邻前面的文本，用于区分重复出现。' },
      suffix: { type: 'string', description: '紧邻后面的文本。' },
      selectionType: { type: 'string', enum: ['text', 'cursor_before', 'cursor_after'], description: '默认 text。' },
    }, [...snapshotRequired, 'text']),
    async run(args, { client }) {
      const params = { ...snapshotParams(args), text: requireString(args, 'text') };
      for (const key of ['prefix', 'suffix', 'selectionType']) if (args[key] !== undefined) params[key] = requireString(args, key);
      return client.request('selectText', params);
    },
  },
  {
    name: 'cua_type_text',
    description: '向当前已聚焦的可编辑控件逐字符输入字面文本（会发送文本输入事件，不表示点击前的聚焦）。中文/emoji 可能受目标程序限制；更可靠的是先 click 控件再 typeText。',
    inputSchema: objectSchema({ appHandle: prop.appHandle, windowId: prop.windowId, text: { type: 'string', description: '要输入的文本，可为空字符串。' } }, ['appHandle', 'text']),
    async run(args, { client }) {
      if (typeof args.text !== 'string') throw new CuaError('INVALID_ARGUMENT', 'text 必须是字符串');
      const params = { appHandle: requireString(args, 'appHandle'), text: args.text };
      if (args.windowId !== undefined) params.windowId = optionalString(args, 'windowId');
      return client.request('typeText', params);
    },
  },
  {
    name: 'cua_paste',
    description: '把 text（或 format:html）写入系统剪贴板，再向目标窗口发送 Ctrl+V。会覆盖剪贴板；比 typeText 更适合长文本/中文。',
    inputSchema: objectSchema({
      appHandle: prop.appHandle, windowId: prop.windowId,
      text: { type: 'string', description: '要写入剪贴板并粘贴的内容。' },
      format: { type: 'string', enum: ['text', 'html'], description: '默认 text。' },
    }, ['appHandle', 'text']),
    async run(args, { client }) {
      if (typeof args.text !== 'string') throw new CuaError('INVALID_ARGUMENT', 'text 必须是字符串');
      const params = {
        appHandle: requireString(args, 'appHandle'), text: args.text,
        maxClipboardBytes: client.config.maxClipboardBytes ?? 32 * 1024 * 1024,
        pasteReadTimeoutMs: client.config.pasteTimeoutMs ?? 60_000,
        maxElements: client.config.maxElements ?? 2000,
        maxDepth: client.config.maxDepth ?? 25,
      };
      if (args.windowId !== undefined) params.windowId = optionalString(args, 'windowId');
      if (args.format !== undefined) {
        if (!['text', 'html'].includes(args.format)) throw new CuaError('INVALID_ARGUMENT', 'format 只能是 text 或 html');
        params.format = args.format;
      }
      return client.request('paste', params);
    },
  },
  {
    name: 'cua_press_key',
    description: '按一个键（可带修饰键），如 key:"Enter"、key:"a" modifiers:["ctrl"]、key:"Tab" modifiers:["shift"]。默认后台 PostMessage；复杂组合或应用不响应时加 useSystemInput:true（会使用真实系统键盘并暂时抢焦点）。',
    inputSchema: objectSchema({
      appHandle: prop.appHandle, windowId: prop.windowId,
      key: { type: 'string', description: '平台键名，如 Enter、Tab、Escape、Backspace、F5、a、1 等。' },
      modifiers: prop.modifiers, useSystemInput: prop.useSystemInput,
    }, ['appHandle', 'key']),
    async run(args, { client }) {
      const params = { appHandle: requireString(args, 'appHandle'), key: requireString(args, 'key') };
      if (args.windowId !== undefined) params.windowId = optionalString(args, 'windowId');
      Object.assign(params, modifierOption(args), inputOption(args));
      return client.request('pressKey', params);
    },
  },
  {
    name: 'cua_send_key_event',
    description: '发送一次按下(down)或释放(up)的按键事件。显式 down 会保持按住，必须之后用同一目标发 up；仅在需要长按/按住拖拽时用，普通按键请用 cua_press_key。',
    inputSchema: objectSchema({
      appHandle: prop.appHandle, windowId: prop.windowId, key: { type: 'string', description: '键名，如 Shift、a。' },
      direction: { type: 'string', enum: ['down', 'up'] }, useSystemInput: prop.useSystemInput,
    }, ['appHandle', 'key', 'direction']),
    async run(args, { client }) {
      if (!['down', 'up'].includes(args.direction)) throw new CuaError('INVALID_ARGUMENT', 'direction 只能是 down 或 up');
      const params = { appHandle: requireString(args, 'appHandle'), key: requireString(args, 'key'), direction: args.direction };
      if (args.windowId !== undefined) params.windowId = optionalString(args, 'windowId');
      Object.assign(params, inputOption(args));
      return client.request('sendKeyEvent', params);
    },
  },
  {
    name: 'cua_toggle_mouse',
    description: '按下(down)或释放(up)某个鼠标键（不移动指针）。显式 down 会保持按住，必须记得 release；普通点击请用 cua_click。windowId 必填。',
    inputSchema: objectSchema({
      appHandle: prop.appHandle, windowId: prop.windowId, mouseButton: prop.mouseButton,
      direction: { type: 'string', enum: ['down', 'up'] }, useSystemInput: prop.useSystemInput,
    }, ['appHandle', 'windowId', 'mouseButton', 'direction']),
    async run(args, { client }) {
      if (!MOUSE_BUTTONS.includes(args.mouseButton)) throw new CuaError('INVALID_ARGUMENT', 'mouseButton 只能是 left/right/middle');
      if (!['down', 'up'].includes(args.direction)) throw new CuaError('INVALID_ARGUMENT', 'direction 只能是 down 或 up');
      const params = { ...windowParams(args), mouseButton: args.mouseButton, direction: args.direction, ...inputOption(args) };
      return client.request('toggleMouse', params);
    },
  },
  {
    name: 'cua_get_held_inputs',
    description: '只读：查看当前连接是否还按着某些键/鼠标键（因 sendKeyEvent/toggleMouse down 而保持）。',
    inputSchema: objectSchema({}),
    async run(_args, { client }) { return client.request('getHeldInputs', {}); },
  },
  {
    name: 'cua_release_held_inputs',
    description: '释放当前连接保持的所有按键/鼠标键。出错、取消或关会话前如果用过显式 down，先调用它。',
    inputSchema: objectSchema({}),
    async run(_args, { client }) { return client.request('releaseHeldInputs', {}); },
  },
  {
    name: 'cua_activate',
    description: '把应用带到前台（可能抢焦点）。需要窗口在前台接收输入时使用；结果可能包含 windowId。',
    inputSchema: objectSchema({ appHandle: prop.appHandle }, ['appHandle']),
    async run(args, { client }) { return stripIcons(await client.request('activate', { appHandle: requireString(args, 'appHandle') })); },
  },
  {
    name: 'cua_show',
    description: '恢复/显示（可能最小化的）应用窗口；可选 windowId。通常不抢焦点，会改变桌面布局。',
    inputSchema: objectSchema({ appHandle: prop.appHandle, windowId: prop.windowId }, ['appHandle']),
    async run(args, { client }) {
      const params = { appHandle: requireString(args, 'appHandle') };
      if (args.windowId !== undefined) params.windowId = optionalString(args, 'windowId');
      return stripIcons(await client.request('show', params));
    },
  },
  {
    name: 'cua_launch_app',
    description: '启动（或激活单实例的）appHandle 对应应用；可能弹出新窗口并抢焦点。',
    inputSchema: objectSchema({ appHandle: prop.appHandle }, ['appHandle']),
    async run(args, { client }) { return stripIcons(await client.request('launchApp', { appHandle: requireString(args, 'appHandle') })); },
  },
  {
    name: 'cua_raw_request',
    description: '原生协议逃生舱：直接发任意 method + params 给 helper（正常请优先用上面的专用工具）。可用于实验 DSH 尚未封装的 native method；params 必须符合 helper 的 JSONL 协议。',
    inputSchema: objectSchema({
      method: { type: 'string', description: '原生方法名，如 getCapabilities / getHeldInputs / permissionStatus。' },
      params: { type: 'object', description: '原生 params 对象，默认 {}。', additionalProperties: true },
    }, ['method']),
    async run(args, { client }) {
      const method = requireString(args, 'method');
      const params = args.params === undefined ? {} : args.params;
      if (!params || typeof params !== 'object' || Array.isArray(params)) throw new CuaError('INVALID_ARGUMENT', 'params 必须是对象');
      return client.request(method, params);
    },
  },
];

export const toolsByName = new Map(tools.map((tool) => [tool.name, tool]));

/** 把工具返回的原始结果变成 MCP CallToolResult（content 数组，可含 image）。 */
export function formatToolResult(name, result) {
  if (name === 'cua_screenshot') {
    if (!result || typeof result.data !== 'string') return jsonContent(result);
    const meta = {
      mimeType: result.mimeType, windowId: result.windowId, pixelWidth: result.pixelWidth, pixelHeight: result.pixelHeight,
      bounds: result.bounds, coordinateSpace: result.coordinateSpace,
    };
    const header = `Screenshot ${result.windowId} ${result.pixelWidth}x${result.pixelHeight} · coordinateSpace=${result.coordinateSpace} · bounds=${JSON.stringify(result.bounds)}\n`
      + '点击/滚动/拖拽的像素坐标以这张图（同一窗口）为基准；窗口移动或改大小后重新截图。';
    const content = [{ type: 'text', text: header }, { type: 'image', data: result.data, mimeType: result.mimeType || 'image/png' }];
    return { content, isError: false };
  }
  if (name === 'cua_get_state' && result && typeof result.tree === 'string') {
    const lines = [
      `snapshotId: ${result.snapshotId}`,
      `appHandle: ${result.appHandle}`,
      `windowId: ${result.windowId ?? '(null)'}${result.focusedWindowId ? ` · focusedWindowId: ${result.focusedWindowId}` : ''}`,
      `truncated: ${result.truncated}${result.hasUnreadableElements !== undefined ? ` · hasUnreadableElements: ${result.hasUnreadableElements}` : ''}`,
    ];
    if (Array.isArray(result.windows)) {
      for (const win of result.windows) lines.push(`  window ${win.windowId}: ${win.title || '(no title)'} [${win.appName || ''}] ${JSON.stringify(win.bounds)} onScreen=${win.isOnScreen}`);
    }
    lines.push('', '--- accessibility tree (element ids only valid with this snapshotId) ---', result.tree);
    return { content: [{ type: 'text', text: lines.join('\n') }], isError: false };
  }
  return jsonContent(result);
}

export { errorContent };
