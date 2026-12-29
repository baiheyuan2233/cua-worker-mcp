/*
 * llm-config.mjs — 云端多模态 API 配置读取、密钥脱敏、端点规范化与模型调用（零依赖，使用 Node 24 原生 fetch）。
 *
 * 配置优先级：
 *  1. 调用参数覆盖（model / fallbackModel / protocol / effort 等）
 *  2. 环境变量（CUA_API_KEY / CUA_API_BASE_URL / CUA_MODEL / CUA_FALLBACK_MODEL / CUA_API_PROTOCOL / CUA_EFFORT / CUA_ESCALATE_EFFORT / CUA_KEEP_TOKENS 等）
 *  3. 本项目目录下的 config.json
 *  4. 自动复用本机已配置好的 Skydive settings.json（免重复填 Key）
 *
 * 支持协议：
 *  - deepseek_responses（DeepSeek 原生 /responses 流式协议，v0.4 默认首选）
 *  - openai_compatible（OpenAI / DeepSeek / OpenRouter / 硅基流动 /chat/completions 回退协议）
 *  - gemini（Google Gemini generateContent 回退协议）
 */
import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const LOCAL_CONFIG_PATH = path.resolve(__dirname, '..', 'config.json');
export const SKYDIVE_SETTINGS_PATH = path.join(
  os.homedir(),
  '.gemini',
  'antigravity',
  'plugin_data',
  'skydive',
  'settings.json',
);

export const DEFAULT_SETTLE_CONFIG = Object.freeze({
  quietMs: 150,
  firstChangeMs: 350,
  patientFirstChangeMs: 1500,
  maxSettleMs: 1500,
  patientMaxSettleMs: 2500,
  pollIntervalMs: 75,
});

function readJsonSafe(filePath) {
  try {
    if (!filePath || !existsSync(filePath)) return null;
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function parseBoolEnv(value) {
  if (value === undefined || value === null || value === '') return undefined;
  const s = String(value).trim().toLowerCase();
  if (s === '1' || s === 'true' || s === 'yes' || s === 'on') return true;
  if (s === '0' || s === 'false' || s === 'no' || s === 'off') return false;
  return undefined;
}

function parseNum(value, fallback, { min = -Infinity, max = Infinity, integer = false } = {}) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  const clamped = Math.max(min, Math.min(max, n));
  return integer ? Math.trunc(clamped) : clamped;
}

function normalizeProtocol(raw, baseUrlHint = '') {
  const p = String(raw || '').trim().toLowerCase();
  if (!p) {
    if (!baseUrlHint || /deepseek/i.test(baseUrlHint)) return 'deepseek_responses';
    return 'openai_compatible';
  }
  if (p === 'responses' || p === 'deepseek_responses') return 'deepseek_responses';
  if (p === 'openai_compatible' || p === 'openai' || p === 'chat_completions') return 'openai_compatible';
  if (p === 'gemini') return 'gemini';
  return p;
}

/**
 * Scrub any configured API secrets from error messages, logs, or status strings.
 */
export function redactSecrets(str, secrets = []) {
  const text = str instanceof Error ? (str.message || String(str)) : String(str ?? '');
  if (!text) return '';
  const list = Array.isArray(secrets)
    ? secrets
    : (secrets instanceof Set ? Array.from(secrets) : [secrets]);

  const candidates = new Set();
  for (const item of list) {
    if (typeof item === 'string' && item.length >= 3) {
      candidates.add(item);
      try {
        const encoded = encodeURIComponent(item);
        if (encoded && encoded !== item) candidates.add(encoded);
      } catch { /* ignore */ }
    }
  }
  const envKey = process.env.CUA_API_KEY;
  if (typeof envKey === 'string' && envKey.length >= 3) {
    candidates.add(envKey);
  }

  let out = text;
  // Longest secrets first so partial prefix overlaps do not leave tails behind
  const sorted = Array.from(candidates).sort((a, b) => b.length - a.length);
  for (const secret of sorted) {
    if (out.includes(secret)) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  // Scrub Authorization Bearer tokens or ?key= query tokens if any leaked verbatim
  out = out.replace(/(Bearer\s+)[A-Za-z0-9._\-]{8,}/gi, '$1[REDACTED]');
  out = out.replace(/([?&]key=)[^&\s]+/gi, '$1[REDACTED]');
  return out;
}

/**
 * Canonical endpoint URL builder supporting both root URLs (https://api.deepseek.com)
 * and /v1 URLs (https://api.deepseek.com/v1).
 */
export function buildEndpointUrl(baseUrl, protocol = 'deepseek_responses', opts = {}) {
  const clean = String(baseUrl || '').trim().replace(/\/+$/, '');
  const proto = normalizeProtocol(protocol, clean);

  if (proto === 'gemini') {
    const model = opts.model ? encodeURIComponent(opts.model) : '';
    const keyQuery = opts.apiKey ? `?key=${encodeURIComponent(opts.apiKey)}` : '';
    if (model) {
      return `${clean}/models/${model}:generateContent${keyQuery}`;
    }
    return clean.endsWith('/models') ? clean : `${clean}/models`;
  }

  if (proto === 'deepseek_responses') {
    if (clean.endsWith('/responses')) return clean;
    return `${clean}/responses`;
  }

  // openai_compatible
  if (clean.endsWith('/chat/completions')) return clean;
  return `${clean}/chat/completions`;
}

export function loadLlmConfig(overrides = {}) {
  const local = readJsonSafe(LOCAL_CONFIG_PATH) || {};
  const skydive = readJsonSafe(SKYDIVE_SETTINGS_PATH) || {};

  const rawBaseUrl = overrides.baseUrl
    || process.env.CUA_API_BASE_URL
    || local.baseUrl
    || skydive.extBaseUrl
    || '';

  const rawProtocol = overrides.protocol
    || process.env.CUA_API_PROTOCOL
    || local.apiProtocol
    || skydive.apiProtocol
    || '';

  const protocol = normalizeProtocol(rawProtocol, rawBaseUrl);

  const baseUrl = (
    rawBaseUrl
    || (protocol === 'gemini'
      ? 'https://generativelanguage.googleapis.com/v1beta'
      : (protocol === 'deepseek_responses' ? 'https://api.deepseek.com' : 'https://api.deepseek.com/v1'))
  ).replace(/\/+$/, '');

  const apiKey = overrides.apiKey
    || process.env.CUA_API_KEY
    || local.apiKey
    || skydive.extApiKey
    || '';

  const model = overrides.model
    || process.env.CUA_MODEL
    || local.model
    || skydive.extModel
    || (protocol === 'gemini' ? 'gemini-2.5-flash' : 'deepseek-flash');

  const fallbackModel = overrides.fallbackModel
    || process.env.CUA_FALLBACK_MODEL
    || local.fallbackModel
    || skydive.extFallbackModel
    || model;

  const timeoutMs = parseNum(
    overrides.timeoutMs ?? process.env.CUA_LLM_TIMEOUT_MS ?? local.timeoutMs,
    60_000,
    { min: 1000, integer: true },
  );

  const effort = String(
    overrides.effort
    || process.env.CUA_EFFORT
    || local.effort
    || 'none',
  ).trim().toLowerCase();

  const escalateEffort = String(
    overrides.escalateEffort
    || process.env.CUA_ESCALATE_EFFORT
    || local.escalateEffort
    || 'low',
  ).trim().toLowerCase();

  const keepTokens = parseNum(
    overrides.keepTokens ?? process.env.CUA_KEEP_TOKENS ?? local.keepTokens,
    18_000,
    { min: 1000, integer: true },
  );

  const pruneHighWater = parseNum(
    overrides.pruneHighWater ?? process.env.CUA_PRUNE_HIGH_WATER ?? local.pruneHighWater,
    6,
    { min: 2, integer: true },
  );

  const keepRecentImages = parseNum(
    overrides.keepRecentImages ?? process.env.CUA_KEEP_RECENT_IMAGES ?? local.keepRecentImages,
    1,
    { min: 0, integer: true },
  );

  const showPress = overrides.showPress !== undefined
    ? Boolean(overrides.showPress)
    : (parseBoolEnv(process.env.CUA_SHOW_PRESS) ?? (local.showPress !== undefined ? Boolean(local.showPress) : true));

  const jpegQuality = parseNum(
    overrides.jpegQuality ?? process.env.CUA_JPEG_QUALITY ?? local.jpegQuality,
    85,
    { min: 1, max: 100, integer: true },
  );

  const localSettle = (local.settle && typeof local.settle === 'object') ? local.settle : {};
  const overrideSettle = (overrides.settle && typeof overrides.settle === 'object') ? overrides.settle : {};
  const settle = {
    quietMs: parseNum(
      overrideSettle.quietMs ?? process.env.CUA_SETTLE_QUIET_MS ?? localSettle.quietMs,
      DEFAULT_SETTLE_CONFIG.quietMs,
      { min: 0, max: 10_000, integer: true },
    ),
    firstChangeMs: parseNum(
      overrideSettle.firstChangeMs ?? process.env.CUA_SETTLE_FIRST_CHANGE_MS ?? localSettle.firstChangeMs,
      DEFAULT_SETTLE_CONFIG.firstChangeMs,
      { min: 50, max: 10_000, integer: true },
    ),
    patientFirstChangeMs: parseNum(
      overrideSettle.patientFirstChangeMs ?? process.env.CUA_SETTLE_PATIENT_FIRST_CHANGE_MS ?? localSettle.patientFirstChangeMs,
      DEFAULT_SETTLE_CONFIG.patientFirstChangeMs,
      { min: 100, max: 30_000, integer: true },
    ),
    maxSettleMs: parseNum(
      overrideSettle.maxSettleMs ?? process.env.CUA_SETTLE_MAX_MS ?? localSettle.maxSettleMs,
      DEFAULT_SETTLE_CONFIG.maxSettleMs,
      { min: 100, max: 30_000, integer: true },
    ),
    patientMaxSettleMs: parseNum(
      overrideSettle.patientMaxSettleMs ?? process.env.CUA_SETTLE_PATIENT_MAX_MS ?? localSettle.patientMaxSettleMs,
      DEFAULT_SETTLE_CONFIG.patientMaxSettleMs,
      { min: 200, max: 60_000, integer: true },
    ),
    pollIntervalMs: parseNum(
      overrideSettle.pollIntervalMs ?? process.env.CUA_SETTLE_POLL_MS ?? localSettle.pollIntervalMs,
      DEFAULT_SETTLE_CONFIG.pollIntervalMs,
      { min: 20, max: 1000, integer: true },
    ),
  };

  let source = 'default';
  if (process.env.CUA_API_KEY) source = 'env';
  else if (local.apiKey) source = LOCAL_CONFIG_PATH;
  else if (skydive.extApiKey) source = SKYDIVE_SETTINGS_PATH;

  return {
    protocol,
    baseUrl,
    apiKey,
    model,
    fallbackModel,
    timeoutMs,
    effort,
    escalateEffort,
    keepTokens,
    pruneHighWater,
    keepRecentImages,
    showPress,
    jpegQuality,
    settle,
    source,
  };
}

export const resolveLlmConfig = loadLlmConfig;

/** 从模型输出文本中健壮提取最外层 JSON 对象（自动剥离 <think> 与 markdown 代码块）。 */
export function extractJsonObject(rawText) {
  if (typeof rawText !== 'string') {
    throw new Error('模型返回内容为空');
  }
  const cleaned = rawText
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  try {
    return JSON.parse(cleaned);
  } catch { /* fall through */ }

  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start >= 0 && end > start) {
    const candidate = cleaned.slice(start, end + 1);
    try {
      return JSON.parse(candidate);
    } catch { /* fall through */ }
  }
  throw new Error(`无法解析模型返回的 JSON：${cleaned.slice(0, 300)}`);
}

/**
 * 调用云端多模态模型（openai_compatible / gemini 回退通道），传入 systemPrompt + textPrompt + 最新截图（base64）。
 */
export async function callVisionModel({
  config,
  model,
  systemPrompt,
  userText,
  imageBase64,
  mimeType = 'image/png',
  signal,
}) {
  if (!config || !config.apiKey) {
    throw new Error(
      `未配置云端 API Key。请在 ${LOCAL_CONFIG_PATH} 或环境变量 CUA_API_KEY 中设置 API Key。`,
    );
  }

  const secrets = [config.apiKey, process.env.CUA_API_KEY];
  const chosenModel = model || config.model;
  const timeoutMs = Number.isFinite(Number(config.timeoutMs)) ? Number(config.timeoutMs) : 60_000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`LLM 请求超过 ${timeoutMs}ms 超时`)), timeoutMs);
  const onParentAbort = () => controller.abort(new Error('MCP 请求已取消'));
  if (signal) {
    if (signal.aborted) {
      clearTimeout(timer);
      throw new Error('MCP 请求已取消');
    }
    signal.addEventListener('abort', onParentAbort, { once: true });
  }

  try {
    if (config.protocol === 'gemini') {
      const url = buildEndpointUrl(config.baseUrl, 'gemini', { model: chosenModel, apiKey: config.apiKey });
      const parts = [{ text: userText }];
      if (imageBase64) {
        parts.push({ inline_data: { mime_type: mimeType, data: imageBase64 } });
      }
      const body = {
        system_instruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: 'user', parts }],
        generationConfig: {
          temperature: 0.1,
          responseMimeType: 'application/json',
        },
      };
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const text = await res.text();
      if (!res.ok) {
        throw new Error(redactSecrets(`Gemini API HTTP ${res.status}: ${text.slice(0, 400)}`, secrets));
      }
      const data = JSON.parse(text);
      const rawContent = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('\n') || '';
      return {
        parsed: extractJsonObject(rawContent),
        rawText: rawContent,
        model: chosenModel,
        usage: data?.usageMetadata || null,
      };
    }

    // OpenAI-compatible protocol (DeepSeek / OpenAI / OpenRouter / etc.)
    const url = buildEndpointUrl(config.baseUrl, 'openai_compatible');
    const userContent = [{ type: 'text', text: userText }];
    if (imageBase64) {
      userContent.push({
        type: 'image_url',
        image_url: { url: `data:${mimeType};base64,${imageBase64}` },
      });
    }

    const doRequest = async (withJsonFormat) => {
      const body = {
        model: chosenModel,
        temperature: 0.1,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userContent },
        ],
      };
      if (withJsonFormat) {
        body.response_format = { type: 'json_object' };
      }
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${config.apiKey}`,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const text = await res.text();
      return { ok: res.ok, status: res.status, text };
    };

    let response = await doRequest(true);
    // 某些 OpenAI 兼容接口在多模态模式下不支持 response_format=json_object，自动降级重试一次
    if (!response.ok && (response.status === 400 || response.status === 422) && /response_format|json_object/i.test(response.text)) {
      response = await doRequest(false);
    }
    if (!response.ok) {
      throw new Error(redactSecrets(`OpenAI 兼容 API HTTP ${response.status}: ${response.text.slice(0, 400)}`, secrets));
    }
    const data = JSON.parse(response.text);
    const msgContent = data?.choices?.[0]?.message?.content;
    const rawContent = Array.isArray(msgContent)
      ? msgContent.map((part) => (typeof part === 'string' ? part : part?.text || '')).join('\n')
      : String(msgContent ?? '');

    return {
      parsed: extractJsonObject(rawContent),
      rawText: rawContent,
      model: chosenModel,
      usage: data?.usage || null,
    };
  } catch (err) {
    const safeMsg = redactSecrets(err?.message || String(err), secrets);
    if (safeMsg !== err?.message) {
      const wrapped = new Error(safeMsg);
      if (err?.name) wrapped.name = err.name;
      throw wrapped;
    }
    throw err;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onParentAbort);
  }
}
