#!/usr/bin/env node
/*
 * benchmark-v04.mjs — Real DeepSeek /responses latency, TTFA streaming lead, and cached_tokens benchmark
 * comparing v0.4 `effort: "none"` incremental streaming, Turn 2 prefix caching, `effort: "low"` escalation,
 * and v0.3 `/v1/chat/completions` baseline using a synthetic 2560x1440 UI frame (non-destructive, no desktop disruption).
 *
 * Usage: node scripts/benchmark-v04.mjs
 */
import zlib from 'node:zlib';
import {
  loadLlmConfig,
  redactSecrets,
  callVisionModel,
} from '../src/llm-config.mjs';
import {
  prepareScreenshot,
  prepareKeptScreenshot,
  closeImgPrep,
} from '../src/img-prep.mjs';
import {
  buildDeepSeekInstructions,
  buildResponsesTools,
  streamDeepSeekResponses,
} from '../src/deepseek-responses.mjs';
import { ConversationHistory } from '../src/conversation.mjs';

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function makeSyntheticDesktopPng(width = 2560, height = 1440, activeHighlight = false) {
  const rowSize = 1 + width * 3;
  const raw = Buffer.alloc(rowSize * height);
  for (let y = 0; y < height; y += 1) {
    const rowOff = y * rowSize;
    raw[rowOff] = 0;
    const isTopBar = y < 96;
    const isBtnRow = y >= 680 && y < 760;
    const isSecondaryRow = y >= 820 && y < 900;
    for (let x = 0; x < width; x += 1) {
      let r = 28;
      let g = 33;
      let b = 44;
      if (isTopBar) {
        r = 45; g = 52; b = 68;
      } else if (isBtnRow && x >= 1140 && x < 1420) {
        // Primary blue action button in center
        r = activeHighlight ? 46 : 37;
        g = activeHighlight ? 184 : 99;
        b = activeHighlight ? 114 : 235;
      } else if (isSecondaryRow && x >= 1140 && x < 1420) {
        // Secondary neutral button
        r = 85; g = 92; b = 108;
      }
      const pxOff = rowOff + 1 + x * 3;
      raw[pxOff] = r;
      raw[pxOff + 1] = g;
      raw[pxOff + 2] = b;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const idat = zlib.deflateSync(raw, { level: 1 });
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]).toString('base64');
}

function extractCachedTokens(usage) {
  if (!usage || typeof usage !== 'object') return 0;
  return Number(
    usage.input_tokens_details?.cached_tokens
    ?? usage.prompt_tokens_details?.cached_tokens
    ?? usage.prompt_cache_hit_tokens
    ?? 0,
  ) || 0;
}

function extractInputTokens(usage) {
  if (!usage || typeof usage !== 'object') return 0;
  return Number(usage.input_tokens ?? usage.prompt_tokens ?? 0) || 0;
}

function extractOutputTokens(usage) {
  if (!usage || typeof usage !== 'object') return 0;
  return Number(usage.output_tokens ?? usage.completion_tokens ?? 0) || 0;
}

async function runBenchmark() {
  const baseConfig = loadLlmConfig();
  if (!baseConfig.apiKey) {
    throw new Error('No API key configured (checked CUA_API_KEY, config.json, Skydive settings).');
  }
  const secrets = [baseConfig.apiKey, process.env.CUA_API_KEY];
  const sanitize = (v) => redactSecrets(v, secrets);

  const rawPng1 = makeSyntheticDesktopPng(2560, 1440, false);
  const rawPng2 = makeSyntheticDesktopPng(2560, 1440, true);

  const tPrep0 = performance.now();
  const kept1 = await prepareKeptScreenshot(rawPng1, { quality: baseConfig.jpegQuality, zoom: 1.0 });
  const keptPrepMs = Math.round(performance.now() - tPrep0);
  const kept2 = await prepareKeptScreenshot(rawPng2, { quality: baseConfig.jpegQuality, zoom: 1.0 });
  const legacyShot = await prepareScreenshot(rawPng1, { maxWidth: 1280, quality: 78, grid: true });

  const results = {
    recordedAt: new Date().toISOString(),
    model: baseConfig.model,
    baseUrl: baseConfig.baseUrl,
    keptDimensions: `${kept1.rawWidth}x${kept1.rawHeight} -> ${kept1.sentWidth}x${kept1.sentHeight}`,
    keptPrepMs,
    cases: {},
  };

  // -------------------------------------------------------------------------
  // 1. v0.3 /v1/chat/completions baseline
  // -------------------------------------------------------------------------
  try {
    const oaiConfig = {
      ...baseConfig,
      protocol: 'openai_compatible',
      baseUrl: baseConfig.baseUrl.endsWith('/v1')
        ? baseConfig.baseUrl
        : `${baseConfig.baseUrl.replace(/\/+$/, '')}/v1`,
    };
    const t0 = performance.now();
    const res = await callVisionModel({
      config: oaiConfig,
      systemPrompt: 'Output a single JSON object: {"thought":"...","actions":[{"type":"click_xy","x":500,"y":500,"relative":true}]}',
      userText: 'Click the bright blue rectangular button near the center of this synthetic window.',
      imageBase64: legacyShot.data,
      mimeType: legacyShot.mimeType,
    });
    const totalMs = Math.round(performance.now() - t0);
    results.cases.chatCompletionsBaseline = {
      ok: true,
      endpoint: `${oaiConfig.baseUrl}/chat/completions`,
      totalMs,
      inputTokens: extractInputTokens(res.usage),
      outputTokens: extractOutputTokens(res.usage),
      cachedTokens: extractCachedTokens(res.usage),
      actionCount: Array.isArray(res.parsed?.actions) ? res.parsed.actions.length : 0,
    };
  } catch (err) {
    results.cases.chatCompletionsBaseline = { ok: false, error: sanitize(err) };
  }

  // -------------------------------------------------------------------------
  // 2. v0.4 DeepSeek /responses effort: "none" streaming incremental (Turn 1)
  // -------------------------------------------------------------------------
  const responsesConfig = {
    ...baseConfig,
    protocol: 'deepseek_responses',
  };
  const instructions = buildDeepSeekInstructions();
  const tools = buildResponsesTools();
  const conv = new ConversationHistory();

  const turn1Parts = [
    {
      type: 'input_text',
      text: `Goal: Click the blue rectangular button in the center of the window.\nCurrent screen (${kept1.sentWidth}x${kept1.sentHeight} pixels):`,
    },
    {
      type: 'input_image',
      image_url: `data:${kept1.mimeType};base64,${kept1.data}`,
      detail: 'original',
    },
  ];

  let turn1Res = null;
  try {
    const t0 = performance.now();
    let ttfaMs = null;
    const events = [];
    turn1Res = await streamDeepSeekResponses({
      config: responsesConfig,
      effort: 'none',
      instructions,
      tools,
      input: conv.buildInput({ currentUserParts: turn1Parts }),
      onEvent: (ev) => {
        events.push(ev.type);
        if (ttfaMs === null && (ev.type === 'aim' || ev.type === 'call')) {
          ttfaMs = Math.round(performance.now() - t0);
        }
      },
    });
    const totalMs = Math.round(performance.now() - t0);
    const inputTokens = extractInputTokens(turn1Res.usage);
    const cachedTokens = extractCachedTokens(turn1Res.usage);
    results.cases.responsesEffortNoneTurn1 = {
      ok: !turn1Res.failed && !turn1Res.incomplete,
      effort: 'none',
      ttfaMs: ttfaMs ?? totalMs,
      totalMs,
      streamingLeadMs: Math.max(0, totalMs - (ttfaMs ?? totalMs)),
      inputTokens,
      outputTokens: extractOutputTokens(turn1Res.usage),
      cachedTokens,
      dispatchedEvents: events,
    };

    if (Array.isArray(turn1Res.output) && turn1Res.output.length > 0) {
      const toolOutputs = turn1Res.output
        .filter((it) => it.type === 'function_call' && it.call_id)
        .map((it) => ({ call_id: it.call_id, output: 'clicked blue button; button turned green' }));
      conv.recordCompletedTurn({
        userParts: turn1Parts,
        assistantOutput: turn1Res.output,
        toolOutputs,
        inputTokens,
        model: responsesConfig.model,
        protocol: 'deepseek_responses',
      });
    }
  } catch (err) {
    results.cases.responsesEffortNoneTurn1 = { ok: false, error: sanitize(err) };
  }

  // -------------------------------------------------------------------------
  // 3. v0.4 DeepSeek /responses effort: "none" Turn 2 (Prefix Cache Check)
  // -------------------------------------------------------------------------
  if (conv.turns.length > 0) {
    const turn2Parts = [
      {
        type: 'input_text',
        text: `The button is now green. Call done to finish.\nCurrent screen (${kept2.sentWidth}x${kept2.sentHeight} pixels):`,
      },
      {
        type: 'input_image',
        image_url: `data:${kept2.mimeType};base64,${kept2.data}`,
        detail: 'original',
      },
    ];
    try {
      const t0 = performance.now();
      let ttfaMs = null;
      const turn2Res = await streamDeepSeekResponses({
        config: responsesConfig,
        effort: 'none',
        instructions,
        tools,
        input: conv.buildInput({ currentUserParts: turn2Parts }),
        onEvent: (ev) => {
          if (ttfaMs === null && (ev.type === 'aim' || ev.type === 'call')) {
            ttfaMs = Math.round(performance.now() - t0);
          }
        },
      });
      const totalMs = Math.round(performance.now() - t0);
      const inputTokens = extractInputTokens(turn2Res.usage);
      const cachedTokens = extractCachedTokens(turn2Res.usage);
      results.cases.responsesEffortNoneTurn2Cache = {
        ok: !turn2Res.failed && !turn2Res.incomplete,
        effort: 'none',
        ttfaMs: ttfaMs ?? totalMs,
        totalMs,
        streamingLeadMs: Math.max(0, totalMs - (ttfaMs ?? totalMs)),
        inputTokens,
        outputTokens: extractOutputTokens(turn2Res.usage),
        cachedTokens,
        cacheHitRatio: inputTokens > 0 ? Number((cachedTokens / inputTokens).toFixed(3)) : 0,
      };
    } catch (err) {
      results.cases.responsesEffortNoneTurn2Cache = { ok: false, error: sanitize(err) };
    }
  }

  // -------------------------------------------------------------------------
  // 4. v0.4 DeepSeek /responses effort: "low" escalation probe
  // -------------------------------------------------------------------------
  try {
    const t0 = performance.now();
    let ttfaMs = null;
    const events = [];
    const escRes = await streamDeepSeekResponses({
      config: responsesConfig,
      effort: 'low',
      instructions,
      tools,
      input: [{ role: 'user', content: turn1Parts }],
      onEvent: (ev) => {
        events.push(ev.type);
        if (ttfaMs === null && (ev.type === 'aim' || ev.type === 'call')) {
          ttfaMs = Math.round(performance.now() - t0);
        }
      },
    });
    const totalMs = Math.round(performance.now() - t0);
    results.cases.responsesEffortLowEscalation = {
      ok: !escRes.failed && !escRes.incomplete,
      effort: 'low',
      ttfaMs: ttfaMs ?? totalMs,
      totalMs,
      streamingLeadMs: Math.max(0, totalMs - (ttfaMs ?? totalMs)),
      inputTokens: extractInputTokens(escRes.usage),
      outputTokens: extractOutputTokens(escRes.usage),
      cachedTokens: extractCachedTokens(escRes.usage),
      reasoningTokens: Number(escRes.usage?.output_tokens_details?.reasoning_tokens ?? 0) || 0,
      dispatchedEvents: events,
    };
  } catch (err) {
    results.cases.responsesEffortLowEscalation = { ok: false, error: sanitize(err) };
  }

  console.log(sanitize(JSON.stringify(results, null, 2)));
}

try {
  await runBenchmark();
} catch (err) {
  const cfg = loadLlmConfig();
  console.error('benchmark-v04 failed:', redactSecrets(err, [cfg.apiKey, process.env.CUA_API_KEY]));
  process.exitCode = 1;
} finally {
  closeImgPrep();
}
