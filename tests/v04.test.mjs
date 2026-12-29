import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import { execFile } from 'node:child_process';
import { writeFileSync, unlinkSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import {
  CELL,
  GRAIN,
  MOST,
  ZOOM,
  AROUND,
  LEAST,
  kept,
  calculateTokens,
  toNative,
  around,
  pressedView,
  closerView,
} from '../src/crops.mjs';
import {
  IMG_PREP_EXE,
  prepareScreenshot,
  prepareKeptScreenshot,
  prepareCrop,
  diffScreenshots,
  getImageSize,
  closeImgPrep,
} from '../src/img-prep.mjs';
import { waitForScreenSettle } from '../src/settle.mjs';
import {
  redactSecrets,
  buildEndpointUrl,
  loadLlmConfig,
} from '../src/llm-config.mjs';
import {
  ACT_TOOL,
  STEP_KINDS,
  DEEPSEEK_RESPONSES_TOOLS,
  buildResponsesTools,
  buildResponsesPayload,
  stringEnd,
  valueEnd,
  soFar,
  fields,
  steps,
  SseActionReader,
  parseSseStream,
  streamDeepSeekResponses,
} from '../src/deepseek-responses.mjs';
import {
  asSentParts,
  asKeptParts,
  ConversationHistory,
} from '../src/conversation.mjs';
import { runDesktopTask } from '../src/worker-agent.mjs';
import { toolsByName } from '../src/tools.mjs';

const execFileAsync = promisify(execFile);

test.after(() => {
  closeImgPrep();
});

// ---------------------------------------------------------------------------
// Pure-Node PNG & JPEG helpers (zero dependencies)
// ---------------------------------------------------------------------------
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

function makePngBase64(width, height, fillFn) {
  const rowSize = 1 + width * 3;
  const raw = Buffer.alloc(rowSize * height);
  for (let y = 0; y < height; y += 1) {
    const rowOff = y * rowSize;
    raw[rowOff] = 0; // filter None
    for (let x = 0; x < width; x += 1) {
      const [r, g, b] = fillFn(x, y);
      const pxOff = rowOff + 1 + x * 3;
      raw[pxOff] = r;
      raw[pxOff + 1] = g;
      raw[pxOff + 2] = b;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const idat = zlib.deflateSync(raw, { level: 1 });
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]).toString('base64');
}

function getJpegDimensions(base64) {
  const buf = Buffer.from(base64, 'base64');
  assert.equal(buf[0], 0xff);
  assert.equal(buf[1], 0xd8);
  let i = 2;
  while (i < buf.length - 9) {
    if (buf[i] !== 0xff) {
      i += 1;
      continue;
    }
    const marker = buf[i + 1];
    if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2;
      continue;
    }
    const segLen = buf.readUInt16BE(i + 2);
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      return {
        height: buf.readUInt16BE(i + 5),
        width: buf.readUInt16BE(i + 7),
      };
    }
    i += 2 + segLen;
  }
  throw new Error('JPEG SOF marker not found');
}

function startSseServer(handler) {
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

function makeResponsesOutput(calls) {
  return calls.map((c, idx) => ({
    id: `fc_${idx + 1}`,
    type: 'function_call',
    call_id: c.callId || `call_${idx + 1}`,
    name: c.name,
    arguments: typeof c.arguments === 'string' ? c.arguments : JSON.stringify(c.arguments),
  }));
}

// ---------------------------------------------------------------------------
// 1. crops.mjs — kept(w, h), calculateTokens, toNative, pressedView, closerView
// ---------------------------------------------------------------------------
test('crops: kept(2560, 1440, 1.0) === 1722x966, multiples of 14, <=1024 tokens across aspect ratios', () => {
  assert.equal(CELL, 42);
  assert.equal(GRAIN, 14);
  assert.equal(MOST, 1024);
  assert.equal(ZOOM, 3.0);
  assert.deepEqual(AROUND, [400, 300]);
  assert.deepEqual(LEAST, [240, 180]);

  const qhd = kept(2560, 1440, 1.0);
  assert.deepEqual(qhd, { width: 1722, height: 966 });
  assert.equal(qhd.width % 14, 0);
  assert.equal(qhd.height % 14, 0);
  assert.ok(calculateTokens(qhd.width, qhd.height) <= 1024);

  const cases = [
    [1920, 1080, 1.0],
    [2560, 1440, 1.0],
    [3840, 2160, 1.0],
    [1280, 800, 1.0],
    [1024, 768, 1.0],
    [800, 600, 1.0],
    [3440, 1440, 1.0],
    [1080, 2400, 1.0],
    [1440, 2560, 1.0],
    [320, 240, 1.0],
    [400, 300, 3.0],
    [240, 180, 3.0],
  ];

  for (const [w, h, z] of cases) {
    const out = kept(w, h, z);
    assert.equal(out.width % 14, 0, `width ${out.width} for ${w}x${h} must be multiple of 14`);
    assert.equal(out.height % 14, 0, `height ${out.height} for ${w}x${h} must be multiple of 14`);
    const tokens = calculateTokens(out.width, out.height);
    assert.ok(tokens <= 1024, `tokens ${tokens} for ${w}x${h} -> ${out.width}x${out.height} exceeded 1024`);
    assert.ok(out.width <= Math.max(14, Math.floor(w * z)), `width ${out.width} exceeded zoom ${z} of ${w}`);
    assert.ok(out.height <= Math.max(14, Math.floor(h * z)), `height ${out.height} exceeded zoom ${z} of ${h}`);
  }
});

test('crops: toNative round-trip accuracy and boundary clamping', () => {
  const sent = kept(2560, 1440, 1.0);
  const native = { width: 2560, height: 1440 };

  assert.deepEqual(toNative(0, 0, sent, native), { x: 0, y: 0 });
  assert.deepEqual(toNative(sent.width - 1, sent.height - 1, sent, native), { x: 2559, y: 1439 });
  assert.deepEqual(toNative(-50, 99999, sent, native), { x: 0, y: 1439 });

  const mid = toNative(861, 483, sent, native);
  assert.ok(Math.abs(mid.x - 1280) <= 2, `mid.x=${mid.x}`);
  assert.ok(Math.abs(mid.y - 720) <= 2, `mid.y=${mid.y}`);
});

test('crops: around, pressedView (400x300, once: true), and closerView (LEAST 240x180, up to 3x zoom)', () => {
  const corner = around(30, 20, 400, 300, 2560, 1440);
  assert.deepEqual(corner, { x0: 0, y0: 0, x1: 400, y1: 300, width: 400, height: 300 });

  const sent = { width: 1722, height: 966 };
  const raw = { width: 2560, height: 1440 };

  const pv = pressedView(raw, sent, { x: 1280, y: 720 });
  assert.equal(pv.area.width, 400);
  assert.equal(pv.area.height, 300);
  assert.deepEqual(pv.outSize, kept(400, 300, 3.0));
  assert.equal(pv.once, true);
  assert.ok(pv.ring.x > 0 && pv.ring.x < pv.outSize.width);
  assert.ok(pv.ring.y > 0 && pv.ring.y < pv.outSize.height);
  assert.match(pv.text, /middle of the red ring/);
  assert.match(pv.text, /1722x966/);

  // Unordered tiny rectangle enforces LEAST = [240, 180] and zooms up to 3x
  const cv = closerView(raw, sent, [520, 410, 500, 390]);
  assert.equal(cv.area.width, 240);
  assert.equal(cv.area.height, 180);
  assert.deepEqual(cv.outSize, kept(240, 180, 3.0));
  assert.equal(cv.outSize.width, 714);
  assert.equal(cv.outSize.height, 532);
  assert.equal(cv.ring, null);
  assert.equal(cv.once, true);
  assert.match(cv.text, /always count on the whole screen \(1722x966\)/);
});

// ---------------------------------------------------------------------------
// 2. ImgPrep.cs / bin/img-prep.exe & img-prep.mjs
// ---------------------------------------------------------------------------
test('img-prep: RESIZE 2560x1440->1722x966, CROP 400x300 hollow red ring + 4-way crosshair pixel check, DIFF, INFO, legacy compat', async () => {
  assert.equal(existsSync(IMG_PREP_EXE), true, 'bin/img-prep.exe must exist');

  // 2560x1440 solid dark-slate PNG (fast deflate)
  const bigPng = makePngBase64(2560, 1440, () => [20, 24, 32]);
  const info = await getImageSize(bigPng);
  assert.deepEqual(info, { width: 2560, height: 1440 });

  const keptShot = await prepareKeptScreenshot(bigPng, { quality: 85, zoom: 1.0 });
  assert.equal(keptShot.mimeType, 'image/jpeg');
  assert.equal(keptShot.rawWidth, 2560);
  assert.equal(keptShot.rawHeight, 1440);
  assert.equal(keptShot.sentWidth, 1722);
  assert.equal(keptShot.sentHeight, 966);
  assert.deepEqual(getJpegDimensions(keptShot.data), { width: 1722, height: 966 });

  // CROP 400x300 with red hollow ring + 4-way crosshair at center on solid black 400x300 PNG
  const black400 = makePngBase64(400, 300, () => [0, 0, 0]);
  const pv = pressedView({ width: 400, height: 300 }, { width: 392, height: 294 }, { x: 200, y: 150 });
  const cropOut = await prepareCrop(black400, {
    area: pv.area,
    outSize: pv.outSize,
    quality: 92,
    ring: pv.ring,
  });
  assert.ok(cropOut);
  assert.equal(cropOut.mimeType, 'image/jpeg');
  assert.deepEqual(getJpegDimensions(cropOut.data), pv.outSize);

  // Verify actual pixel colors in the CROP JPEG using .NET System.Drawing
  const tmpJpg = path.join(os.tmpdir(), `cua-v04-ring-${Date.now()}.jpg`);
  writeFileSync(tmpJpg, Buffer.from(cropOut.data, 'base64'));
  try {
    const cx = Math.round(pv.ring.x);
    const cy = Math.round(pv.ring.y);
    const psScript = `
      Add-Type -AssemblyName System.Drawing
      $bmp = [System.Drawing.Bitmap]::new('${tmpJpg.replace(/'/g, "''")}')
      $pts = @(
        @(${cx}, ${cy}),
        @(${cx + 20}, ${cy}),
        @(${cx}, ${cy - 20}),
        @(${cx + 26}, ${cy}),
        @(${cx - 26}, ${cy}),
        @(${cx}, ${cy + 26}),
        @(${cx}, ${cy - 26}),
        @(${cx + 16}, ${cy - 16})
      )
      $out = foreach ($p in $pts) {
        $c = $bmp.GetPixel($p[0], $p[1])
        "$($c.R),$($c.G),$($c.B)"
      }
      $bmp.Dispose()
      $out -join ';'
    `;
    const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-Command', psScript]);
    const pixels = stdout.trim().split(';').map((s) => s.split(',').map(Number));
    const [center, ringRight, ringTop, crossPosX, crossNegX, crossPosY, crossNegY, outerHalo] = pixels;

    // Hollow center remains black
    assert.ok(center[0] < 35 && center[1] < 35 && center[2] < 35, `center should be dark, got ${center}`);
    // Ring R=20 pixels are red
    assert.ok(ringRight[0] > 180 && ringRight[1] < 55 && ringRight[2] < 55, `ringRight should be red, got ${ringRight}`);
    assert.ok(ringTop[0] > 180 && ringTop[1] < 55 && ringTop[2] < 55, `ringTop should be red, got ${ringTop}`);
    // 4-way crosshair ticks at R+6=26 are red
    for (const [label, px] of [['+X', crossPosX], ['-X', crossNegX], ['+Y', crossPosY], ['-Y', crossNegY]]) {
      assert.ok(px[0] > 180 && px[1] < 55 && px[2] < 55, `crosshair ${label} should be red, got ${px}`);
    }
    // Outer white halo around ring (off-axis at distance ~22.6px)
    assert.ok(outerHalo[0] > 185 && outerHalo[1] > 185 && outerHalo[2] > 185, `outerHalo should be white, got ${outerHalo}`);
  } finally {
    try { if (existsSync(tmpJpg)) unlinkSync(tmpJpg); } catch { /* ignore */ }
  }

  // DIFF checks
  const pngA = makePngBase64(200, 150, () => [10, 20, 30]);
  const pngB = makePngBase64(200, 150, (x, y) => ((x >= 40 && x < 80 && y >= 40 && y < 80) ? [220, 230, 240] : [10, 20, 30]));
  const diffSame = await diffScreenshots(pngA, pngA);
  assert.equal(diffSame.ratio, 0);
  assert.equal(diffSame.changedSamples, 0);

  const diffChanged = await diffScreenshots(pngA, pngB);
  assert.ok(diffChanged.ratio > 0.03 && diffChanged.ratio < 0.1, `unexpected diff ratio ${diffChanged.ratio}`);
  assert.ok(diffChanged.changedSamples > 0);

  const diffDimMismatch = await diffScreenshots(pngA, black400);
  assert.equal(diffDimMismatch.ratio, 1);

  // Legacy 4-field compatibility
  const legacy = await prepareScreenshot(pngA, { maxWidth: 160, quality: 75, grid: true });
  assert.equal(legacy.mimeType, 'image/jpeg');
  assert.equal(legacy.gridded, true);
  assert.deepEqual(getJpegDimensions(legacy.data), { width: 160, height: 120 });
});

// ---------------------------------------------------------------------------
// 3. llm-config.mjs — redactSecrets & buildEndpointUrl
// ---------------------------------------------------------------------------
test('llm-config: redactSecrets scrubs raw/URL-encoded secrets & tokens, buildEndpointUrl handles /v1 and root URLs', () => {
  const secret = 'sk-ds-test-secret-99887766';
  const msg = `GET https://example.com?key=${encodeURIComponent(secret)} failed: Authorization: Bearer ${secret} raw=${secret}`;
  const scrubbed = redactSecrets(msg, [secret]);
  assert.equal(scrubbed.includes(secret), false);
  assert.match(scrubbed, /\[REDACTED\]/);

  assert.equal(buildEndpointUrl('https://api.deepseek.com', 'deepseek_responses'), 'https://api.deepseek.com/responses');
  assert.equal(buildEndpointUrl('https://api.deepseek.com/v1/', 'deepseek_responses'), 'https://api.deepseek.com/v1/responses');
  assert.equal(buildEndpointUrl('https://api.deepseek.com/v1/responses', 'deepseek_responses'), 'https://api.deepseek.com/v1/responses');
  assert.equal(buildEndpointUrl('https://api.deepseek.com/v1', 'openai_compatible'), 'https://api.deepseek.com/v1/chat/completions');
  assert.equal(buildEndpointUrl('https://api.deepseek.com/v1/chat/completions', 'openai_compatible'), 'https://api.deepseek.com/v1/chat/completions');
  assert.equal(
    buildEndpointUrl('https://generativelanguage.googleapis.com/v1beta', 'gemini', { model: 'gemini-2.5-flash', apiKey: 'abc' }),
    'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=abc',
  );

  const cfg = loadLlmConfig({ protocol: 'responses', effort: 'none', escalateEffort: 'low' });
  assert.equal(cfg.protocol, 'deepseek_responses');
  assert.equal(cfg.effort, 'none');
  assert.equal(cfg.escalateEffort, 'low');
});

// ---------------------------------------------------------------------------
// 4. deepseek-responses.mjs — strict schema, payload rules, incremental SSE & misread
// ---------------------------------------------------------------------------
test('deepseek-responses: strict:true schema compliance and zero OpenAI-only payload fields', () => {
  const tools = buildResponsesTools();
  assert.equal(tools.length, 5);
  assert.equal(tools[0].name, ACT_TOOL);

  for (const tool of tools) {
    assert.equal(tool.strict, true, `${tool.name} must be strict: true`);
    assert.equal(tool.parameters.additionalProperties, false, `${tool.name} must set additionalProperties: false`);
    assert.deepEqual(
      tool.parameters.required.slice().sort(),
      Object.keys(tool.parameters.properties).sort(),
      `${tool.name} required must include all properties`,
    );
  }

  const stepVariants = tools[0].parameters.properties.steps.items.anyOf;
  assert.equal(stepVariants.length, STEP_KINDS.length);
  for (const variant of stepVariants) {
    assert.equal(variant.additionalProperties, false);
    assert.equal(Object.keys(variant.properties)[0], 'do');
    assert.deepEqual(
      variant.required.slice().sort(),
      Object.keys(variant.properties).sort(),
    );
  }

  const payload = buildResponsesPayload({
    config: { model: 'deepseek-flash', effort: 'none' },
    input: [
      {
        role: 'user',
        content: [
          { type: 'input_text', text: 'crop', once: true },
          { type: 'input_image', image_url: 'data:image/jpeg;base64,AAA', once: true },
        ],
      },
    ],
  });
  assert.equal(payload.stream, true);
  assert.deepEqual(payload.reasoning, { effort: 'none' });
  assert.equal(payload.tool_choice, 'required');
  for (const forbidden of ['store', 'service_tier', 'previous_response_id', 'parallel_tool_calls', 'configuration_update']) {
    assert.equal(Object.prototype.hasOwnProperty.call(payload, forbidden), false, `must omit ${forbidden}`);
  }
  assert.equal(payload.input[0].content[0].once, undefined);
  assert.equal(payload.input[0].content[1].detail, 'original');
});

test('deepseek-responses: incremental JSON parser & chunked SSE dispatches aim and step 1 BEFORE step 2 or response.completed', async () => {
  // Partial number safety: "x":12 without delimiter must NOT parse closed.x as 12
  assert.deepEqual(fields('{"do":"click","x":12').closed, { do: 'click' });
  assert.deepEqual(fields('{"do":"click","x":125,').closed, { do: 'click', x: 125 });
  assert.equal(stringEnd('"abc\\"def"', 0), 10);
  assert.equal(valueEnd('[1,2,3]', 0), 7);
  assert.deepEqual(soFar('"hel'), 'hel');
  assert.equal(steps('{"steps":[{"do":"click","x":10,"y":20},{"do":"paste"').length, 2);

  const encoder = new TextEncoder();
  const events = [];
  let controllerRef;

  const stream = new ReadableStream({
    start(controller) {
      controllerRef = controller;
    },
  });

  const parsePromise = parseSseStream(stream, {
    onEvent: (ev) => events.push({ ...ev, at: performance.now() }),
  });

  const sseLine = (obj) => `data: ${JSON.stringify(obj)}\n\n`;

  // Chunk 1: output_item.added + partial act args containing step 1 complete, step 2 incomplete, NO response.completed yet
  const chunk1 = [
    ': keepalive\r\n\r\n',
    'event: response.output_item.added\r\n',
    sseLine({
      type: 'response.output_item.added',
      item: { id: 'fc1', type: 'function_call', call_id: 'call_1', name: 'act', arguments: '' },
    }),
    sseLine({
      type: 'response.function_call_arguments.delta',
      item_id: 'fc1',
      delta: '{"steps":[{"do":"click","x":125,"y":34',
    }),
    sseLine({
      type: 'response.function_call_arguments.delta',
      item_id: 'fc1',
      delta: '0},{"do":"paste","text":"hel',
    }),
  ].join('');

  // Feed in tiny 7-byte slices to stress partial SSE line & partial JSON boundary handling
  for (let i = 0; i < chunk1.length; i += 7) {
    controllerRef.enqueue(encoder.encode(chunk1.slice(i, i + 7)));
  }
  await new Promise((r) => setTimeout(r, 25));

  // Verify aim and step 1 (click) ALREADY fired BEFORE step 2 or response.completed!
  const aimEv = events.find((e) => e.type === 'aim');
  const clickEv = events.find((e) => e.type === 'call' && e.name === 'click');
  assert.ok(aimEv, 'aim must dispatch before step 2 / response.completed');
  assert.deepEqual({ x: aimEv.x, y: aimEv.y }, { x: 125, y: 340 });
  assert.ok(clickEv, 'step 1 click must dispatch before step 2 / response.completed');
  assert.deepEqual(clickEv.args, { x: 125, y: 340 });
  assert.equal(events.some((e) => e.type === 'call' && e.name === 'paste'), false);

  // Chunk 2: complete step 2 + done + response.completed
  const fullArgs = '{"steps":[{"do":"click","x":125,"y":340},{"do":"paste","text":"hello"}]}';
  const chunk2 = [
    sseLine({
      type: 'response.function_call_arguments.delta',
      item_id: 'fc1',
      delta: 'lo"}]}',
    }),
    sseLine({
      type: 'response.function_call_arguments.done',
      item_id: 'fc1',
      arguments: fullArgs,
    }),
    sseLine({
      type: 'response.completed',
      response: {
        id: 'resp_1',
        status: 'completed',
        output: makeResponsesOutput([{ callId: 'call_1', name: 'act', arguments: fullArgs }]),
        usage: { input_tokens: 1200, output_tokens: 24, input_tokens_details: { cached_tokens: 800 } },
      },
    }),
    'data: [DONE]\n\n',
  ].join('');
  controllerRef.enqueue(encoder.encode(chunk2));
  controllerRef.close();

  const res = await parsePromise;
  const pasteEv = events.find((e) => e.type === 'call' && e.name === 'paste');
  assert.ok(pasteEv);
  assert.deepEqual(pasteEv.args, { text: 'hello' });
  assert.equal(res.usage.input_tokens_details.cached_tokens, 800);
  assert.equal(res.output.length, 1);
});

test('deepseek-responses: lenient misread recovery stops remaining actions, preserves aside take_note, and redacts HTTP errors', async () => {
  const reader = new SseActionReader({ lenient: true });
  const events = [];
  const emit = (e) => events.push(e);

  reader.feed({
    type: 'response.output_item.added',
    item: { id: 'fc1', type: 'function_call', call_id: 'c1', name: 'act', arguments: '' },
  }, emit);
  reader.feed({
    type: 'response.function_call_arguments.done',
    item_id: 'fc1',
    arguments: JSON.stringify({
      steps: [
        { do: 'click', x: 50, y: 60 },
        { do: 'bogus_step', foo: 1 },
        { do: 'click', x: 99, y: 99 },
        { do: 'take_note', text: 'kept note after misread' },
      ],
    }),
  }, emit);

  assert.equal(events[0].type, 'aim');
  assert.equal(events[1].type, 'call');
  assert.equal(events[1].name, 'click');
  assert.equal(events[2].type, 'misread');
  assert.equal(events[2].name, 'bogus_step');
  assert.equal(events[3].type, 'aside');
  assert.equal(events[3].name, 'take_note');
  assert.equal(events.some((e) => e.type === 'call' && e.args?.x === 99), false);

  const secret = 'sk-err-secret-777';
  await assert.rejects(
    () => streamDeepSeekResponses({
      config: { baseUrl: 'https://api.deepseek.com', apiKey: secret, model: 'deepseek-flash', timeoutMs: 5000 },
      input: [],
      fetchFn: async () => new Response(`bad request with key ${secret}`, { status: 400 }),
    }),
    (err) => {
      assert.equal(err.message.includes(secret), false);
      assert.match(err.message, /\[REDACTED\]/);
      return true;
    },
  );
});

// ---------------------------------------------------------------------------
// 5. conversation.mjs — parity, once pruning, watermark compaction, take_note & reanchor
// ---------------------------------------------------------------------------
test('conversation: reasoning+call+output parity, once stripping, watermark compaction at turn boundaries, take_note & reanchor', () => {
  const rawOnce = { type: 'input_image', image_url: 'data:image/jpeg;base64,CROP', once: true };
  const rawMain = { type: 'input_image', image_url: 'data:image/jpeg;base64,MAIN' };

  const sent = asSentParts([rawOnce, rawMain]);
  assert.equal(sent.length, 2);
  assert.equal(sent[0].once, undefined);
  assert.equal(sent[0].detail, 'original');
  assert.equal(sent[1].detail, 'original');

  const keptParts = asKeptParts([rawOnce, rawMain]);
  assert.equal(keptParts.length, 1);
  assert.equal(keptParts[0].image_url, 'data:image/jpeg;base64,MAIN');

  const conv = new ConversationHistory();
  conv.addNote(1, 'already processed page 1');

  // Record 5 normal turns (below pruneHighWater=6 and keepTokens=18000): prefix must NOT mutate!
  for (let i = 1; i <= 5; i += 1) {
    conv.recordCompletedTurn({
      userParts: [
        { type: 'input_text', text: `turn ${i}` },
        { type: 'input_image', image_url: `data:image/jpeg;base64,IMG_${i}` },
        ...(i === 2 ? [{ type: 'input_text', text: 'ephemeral hint', once: true }] : []),
      ],
      assistantOutput: [
        { id: `rs_${i}`, type: 'reasoning', summary: [{ type: 'summary_text', text: `think ${i}` }] },
        { id: `fc_${i}`, type: 'function_call', call_id: `call_${i}`, name: 'act', arguments: '{}' },
      ],
      toolOutputs: [{ call_id: `call_${i}`, output: `ok_${i}` }],
      inputTokens: 2000 * i,
      model: 'deepseek-flash',
      protocol: 'deepseek_responses',
    });
  }

  // Below threshold: no pruning triggered -> prompt cache prefix stays 100% stable
  assert.equal(conv.pruneOldScreenshots({ keepTokens: 18000, pruneHighWater: 6, keepRecentImages: 1 }).triggered, false);
  assert.equal(conv.countImages(), 5);

  // Add turn 6 -> hits pruneHighWater=6 and high tokens -> triggers watermark batch pruning
  conv.recordCompletedTurn({
    userParts: [
      { type: 'input_text', text: 'turn 6' },
      { type: 'input_image', image_url: 'data:image/jpeg;base64,IMG_6' },
    ],
    assistantOutput: [
      { id: 'fc_6', type: 'function_call', call_id: 'call_6', name: 'act', arguments: '{}' },
    ],
    toolOutputs: [], // missing output should auto-fill 'not carried out' for strict 1-to-1 parity
    inputTokens: 26000,
    model: 'deepseek-flash',
    protocol: 'deepseek_responses',
  });
  assert.equal(conv.turns[5].toolOutputs[0].output, 'not carried out');

  const pruneRes = conv.pruneOldScreenshots({
    keepTokens: 18000,
    pruneHighWater: 6,
    keepRecentImages: 1,
    completedItems: ['docA.pdf', 'docB.pdf'],
  });
  assert.equal(pruneRes.triggered, true);
  assert.equal(pruneRes.prunedImages, 5);
  assert.equal(conv.countImages(), 1);
  // Turn-boundary compaction preserves recent 4 whole turn groups + compactedSummary with notes & completedItems
  assert.equal(conv.turns.length, 4);
  assert.match(conv.compactedSummary, /already processed page 1/);
  assert.match(conv.compactedSummary, /docA\.pdf/);

  // Verify every surviving turn maintains function_call <-> function_call_output parity
  for (const t of conv.turns) {
    const fcs = t.assistantOutput.filter((x) => x.type === 'function_call').map((x) => x.call_id);
    const outs = t.toolOutputs.map((x) => x.call_id);
    assert.deepEqual(outs, fcs);
  }

  // Round-trip serialization + reanchor on model change
  const restored = ConversationHistory.fromJSON(conv.toJSON());
  assert.equal(restored.notes.length, 1);
  assert.equal(restored.reanchor({ model: 'deepseek-chat', protocol: 'deepseek_responses', completedItems: ['docA.pdf'] }), true);
  assert.equal(restored.turns.length, 0);
  assert.equal(restored.notes.length, 1);
  assert.match(restored.compactedSummary, /already processed page 1/);
});

// ---------------------------------------------------------------------------
// 6. settle.mjs — waitForScreenSettle
// ---------------------------------------------------------------------------
test('settle: static early exit at firstChangeMs, patientFirstChangeMs, quietMs after change, maxSettleMs cap & abort', async () => {
  // 1. Static screen exits near firstChangeMs and returns latest frame
  let polls1 = 0;
  const staticRes = await waitForScreenSettle({
    baselineFrame: 'frame-0',
    firstChangeMs: 90,
    quietMs: 60,
    maxSettleMs: 500,
    pollIntervalMs: 30,
    captureFrame: async () => {
      polls1 += 1;
      return `frame-static-${polls1}`;
    },
    diffFrames: async () => 0,
  });
  assert.equal(staticRes.settled, true);
  assert.equal(staticRes.changed, false);
  assert.equal(staticRes.firstChangeMs, null);
  assert.equal(staticRes.frame, `frame-static-${polls1}`);
  assert.ok(staticRes.elapsedMs >= 70 && staticRes.elapsedMs < 350);

  // 2. Patient mode uses longer firstChangeMs
  const patientRes = await waitForScreenSettle({
    baselineFrame: 'frame-0',
    patient: true,
    patientFirstChangeMs: undefined,
    firstChangeMs: 140,
    quietMs: 40,
    maxSettleMs: 500,
    pollIntervalMs: 35,
    captureFrame: async () => 'frame-same',
    diffFrames: async () => 0,
  });
  assert.equal(patientRes.settled, true);
  assert.equal(patientRes.changed, false);
  assert.ok(patientRes.elapsedMs >= 120);

  // 3. Transient change settles after quietMs and returns the settled frame
  let poll3 = 0;
  const quietRes = await waitForScreenSettle({
    baselineFrame: 'frame-0',
    firstChangeMs: 250,
    quietMs: 80,
    maxSettleMs: 800,
    pollIntervalMs: 25,
    captureFrame: async () => {
      poll3 += 1;
      return poll3 <= 2 ? `frame-anim-${poll3}` : 'frame-settled';
    },
    diffFrames: async (a, b) => (a === b ? 0 : 0.25),
  });
  assert.equal(quietRes.settled, true);
  assert.equal(quietRes.changed, true);
  assert.ok(quietRes.firstChangeMs !== null && quietRes.firstChangeMs >= 0);
  assert.equal(quietRes.frame, 'frame-settled');

  // 4. Continuously changing screen hits maxSettleMs cap with settled=false
  let poll4 = 0;
  const capRes = await waitForScreenSettle({
    baselineFrame: 'frame-0',
    firstChangeMs: 120,
    quietMs: 90,
    maxSettleMs: 180,
    pollIntervalMs: 30,
    captureFrame: async () => `frame-moving-${++poll4}`,
    diffFrames: async () => 0.4,
  });
  assert.equal(capRes.settled, false);
  assert.equal(capRes.changed, true);
  assert.ok(capRes.elapsedMs >= 160);

  // 5. AbortSignal stops cleanly
  const ac = new AbortController();
  setTimeout(() => ac.abort(new Error('cancelled')), 40);
  const abortedRes = await waitForScreenSettle({
    baselineFrame: 'frame-0',
    firstChangeMs: 500,
    quietMs: 200,
    maxSettleMs: 1000,
    pollIntervalMs: 30,
    captureFrame: async () => 'frame-same',
    diffFrames: async () => 0,
    signal: ac.signal,
  });
  assert.equal(abortedRes.aborted, true);
  assert.equal(abortedRes.settled, false);
});

// ---------------------------------------------------------------------------
// 7. M3 worker-agent.mjs integration — effort escalation, show_press, look_closer,
//    take_note + sessionId resume/reanchor, concurrent SSE streaming & secret redaction
// ---------------------------------------------------------------------------
test('worker-agent v0.4: effort none->low escalation, show_press once crop, look_closer without streak bump, reset on progress', async () => {
  const staticPng = makePngBase64(1280, 720, () => [25, 30, 40]);
  const changedPng = makePngBase64(1280, 720, (x, y) => ((x < 400 && y < 300) ? [220, 220, 220] : [25, 30, 40]));
  let screenChanged = false;
  const clickCalls = [];

  const fakeClient = {
    config: { maxClipboardBytes: 1024 * 1024 },
    async request(method, params) {
      if (method === 'getCapabilities') return { sessionLocked: false };
      if (method === 'listApps') return [{ id: 'app-1', name: 'DemoApp', isRunning: true }];
      if (method === 'getApp') return { appHandle: 'h1' };
      if (method === 'listWindows') return [{ windowId: 'w1', title: 'Demo Window', isOnScreen: true, bounds: { width: 1280, height: 720 } }];
      if (method === 'getState') {
        return {
          snapshotId: 'snap-1',
          windowId: 'w1',
          windows: [{ windowId: 'w1', title: 'Demo Window', isOnScreen: true, bounds: { width: 1280, height: 720 } }],
          tree: 'Window "Demo Window"',
        };
      }
      if (method === 'screenshot') {
        return {
          windowId: 'w1',
          pixelWidth: 1280,
          pixelHeight: 720,
          mimeType: 'image/png',
          data: screenChanged ? changedPng : staticPng,
        };
      }
      if (method === 'click') {
        clickCalls.push(params);
        if (clickCalls.length >= 2) {
          screenChanged = true;
        }
        return { ok: true };
      }
      return { ok: true };
    },
  };

  const effortsSeen = [];
  const inputsSeen = [];
  let turn = 0;

  const fakeResponsesFn = async ({ effort, input, onEvent }) => {
    turn += 1;
    effortsSeen.push(effort);
    inputsSeen.push(input);

    const lastUser = input[input.length - 1];
    const lastText = (lastUser?.content || [])
      .filter((p) => p.type === 'input_text')
      .map((p) => p.text)
      .join('\n');

    if (turn === 1) {
      assert.equal(effort, 'none');
      const args = { steps: [{ do: 'click', x: 300, y: 200 }] };
      onEvent?.({ type: 'aim', x: 300, y: 200, callId: 'c1', stepIndex: 0 });
      onEvent?.({ type: 'call', name: 'click', args: { x: 300, y: 200 }, callId: 'c1', stepIndex: 0 });
      return {
        output: makeResponsesOutput([{ callId: 'c1', name: 'act', arguments: args }]),
        usage: { input_tokens: 1200, output_tokens: 20, input_tokens_details: { cached_tokens: 0 } },
        incomplete: false,
        failed: false,
      };
    }

    if (turn === 2) {
      // Unmoved click -> effort escalated to 'low' AND show_press 400x300 red-ring once crop attached
      assert.equal(effort, 'low');
      assert.match(lastText, /middle of the red ring/i);
      const imageCount = (lastUser?.content || []).filter((p) => p.type === 'input_image').length;
      assert.equal(imageCount, 2, 'Turn 2 must attach show_press image + whole screenshot');

      const args = { x: 280, y: 180, to_x: 330, to_y: 230 };
      onEvent?.({ type: 'call', name: 'look_closer', args, callId: 'c2', stepIndex: 0 });
      return {
        output: makeResponsesOutput([{ callId: 'c2', name: 'look_closer', arguments: args }]),
        usage: { input_tokens: 1800, output_tokens: 18, input_tokens_details: { cached_tokens: 900 } },
        incomplete: false,
        failed: false,
      };
    }

    if (turn === 3) {
      // look_closer keeps effort at 'low', attaches zoomed once crop, and strips Turn 2 show_press once crop
      assert.equal(effort, 'low');
      assert.match(lastText, /part of the screen you wanted to see, enlarged/i);
      const allTurn1Turn2Text = input
        .slice(0, -1)
        .filter((item) => item.role === 'user')
        .flatMap((item) => item.content || [])
        .map((p) => p.text || '')
        .join('\n');
      assert.equal(/middle of the red ring/i.test(allTurn1Turn2Text), false, 'once show_press must be stripped from earlier turns');

      const args = { steps: [{ do: 'click', x: 305, y: 205 }] };
      onEvent?.({ type: 'aim', x: 305, y: 205, callId: 'c3', stepIndex: 0 });
      onEvent?.({ type: 'call', name: 'click', args: { x: 305, y: 205 }, callId: 'c3', stepIndex: 0 });
      return {
        output: makeResponsesOutput([{ callId: 'c3', name: 'act', arguments: args }]),
        usage: { input_tokens: 2100, output_tokens: 20, input_tokens_details: { cached_tokens: 1100 } },
        incomplete: false,
        failed: false,
      };
    }

    // Turn 4: Turn 3 changed the screen -> effort must reset back to 'none'!
    assert.equal(effort, 'none');
    const doneArgs = { summary: 'clicked target cleanly', completed_items: ['target'], failed_items: null, notes: null };
    onEvent?.({ type: 'call', name: 'done', args: doneArgs, callId: 'c4', stepIndex: 0 });
    return {
      output: makeResponsesOutput([{ callId: 'c4', name: 'done', arguments: doneArgs }]),
      usage: { input_tokens: 2300, output_tokens: 16, input_tokens_details: { cached_tokens: 1300 } },
      incomplete: false,
      failed: false,
    };
  };

  const prevKey = process.env.CUA_API_KEY;
  const prevProto = process.env.CUA_API_PROTOCOL;
  process.env.CUA_API_KEY = 'dummy-v04-test-key';
  process.env.CUA_API_PROTOCOL = 'deepseek_responses';
  try {
    const res = await runDesktopTask(
      { goal: 'click target icon', targetApp: 'DemoApp', maxSteps: 8 },
      {
        client: fakeClient,
        responsesFn: fakeResponsesFn,
      },
    );
    assert.equal(res.status, 'completed');
    assert.deepEqual(effortsSeen, ['none', 'low', 'low', 'none']);
    assert.equal(clickCalls.length, 2);
    // All clicks in deepseek_responses mode use native window-pixels mapped via toNative and MUST NOT send `relative`
    assert.equal(Object.prototype.hasOwnProperty.call(clickCalls[0], 'relative'), false);
    assert.equal(res.handoffs, 0, 'look_closer must not push unchangedStreak into ask_human');
  } finally {
    if (prevKey === undefined) delete process.env.CUA_API_KEY; else process.env.CUA_API_KEY = prevKey;
    if (prevProto === undefined) delete process.env.CUA_API_PROTOCOL; else process.env.CUA_API_PROTOCOL = prevProto;
  }
});

test('worker-agent v0.4: concurrent SSE streaming execution, take_note sessionId resume & reanchor, and secret redaction', async () => {
  const pngA = makePngBase64(1280, 720, () => [30, 35, 45]);
  const pngB = makePngBase64(1280, 720, (x) => (x < 640 ? [200, 100, 50] : [30, 35, 45]));
  let clicked = false;
  let clickExecutedAt = 0;
  let sseCompletedSentAt = 0;
  let serverTurn = 0;
  const secretKey = 'sk-secret-do-not-leak-98765';

  const srv = await startSseServer(async (req, body, res) => {
    serverTurn += 1;
    if (serverTurn === 4) {
      // Simulate upstream error echoing the secret to test redactSecrets
      res.writeHead(401, { 'Content-Type': 'text/plain' });
      res.end(`Unauthorized for Bearer ${secretKey}`);
      return;
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });

    const sendEv = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);

    if (serverTurn === 1) {
      // Stream step 1 (click) + take_note, pause 120ms BEFORE sending step 2 + response.completed
      sendEv({
        type: 'response.output_item.added',
        item: { id: 'fc1', type: 'function_call', call_id: 'call_s1', name: 'act', arguments: '' },
      });
      sendEv({
        type: 'response.function_call_arguments.delta',
        item_id: 'fc1',
        delta: '{"steps":[{"do":"click","x":200,"y":150},{"do":"take_note","text":"batch-1 clicked"},{"do":"pause",',
      });
      await new Promise((r) => setTimeout(r, 120));
      const fullArgs = JSON.stringify({
        steps: [
          { do: 'click', x: 200, y: 150 },
          { do: 'take_note', text: 'batch-1 clicked' },
          { do: 'pause', ms: 10 },
        ],
      });
      sendEv({ type: 'response.function_call_arguments.done', item_id: 'fc1', arguments: fullArgs });
      sseCompletedSentAt = performance.now();
      sendEv({
        type: 'response.completed',
        response: {
          id: 'resp_s1',
          status: 'completed',
          output: makeResponsesOutput([{ callId: 'call_s1', name: 'act', arguments: fullArgs }]),
          usage: { input_tokens: 1100, output_tokens: 22, input_tokens_details: { cached_tokens: 0 } },
        },
      });
      res.end('data: [DONE]\n\n');
      return;
    }

    // Verify take_note survived checkpoint/resume (and model-change reanchor on turn 3)
    const serializedInput = JSON.stringify(body.input || []);
    assert.match(serializedInput, /batch-1 clicked/);

    if (serverTurn === 2) {
      assert.equal(body.model, 'deepseek-flash');
      const doneArgs = JSON.stringify({ summary: 'turn2 done', completed_items: ['item1'], failed_items: null, notes: null });
      sendEv({
        type: 'response.output_item.added',
        item: { id: 'fc2', type: 'function_call', call_id: 'call_s2', name: 'done', arguments: doneArgs },
      });
      sendEv({ type: 'response.function_call_arguments.done', item_id: 'fc2', arguments: doneArgs });
      sendEv({
        type: 'response.completed',
        response: {
          id: 'resp_s2',
          status: 'completed',
          output: makeResponsesOutput([{ callId: 'call_s2', name: 'done', arguments: doneArgs }]),
          usage: { input_tokens: 1300, output_tokens: 14 },
        },
      });
      res.end('data: [DONE]\n\n');
      return;
    }

    if (serverTurn === 3) {
      assert.equal(body.model, 'deepseek-chat');
      // After reanchor on model change, previous model's raw function_call should be compacted away
      const hasOldCall = (body.input || []).some((it) => it.type === 'function_call');
      assert.equal(hasOldCall, false, 'reanchor must clear incompatible raw turns while preserving notes');
      const doneArgs = JSON.stringify({ summary: 'reanchored done', completed_items: ['item2'], failed_items: null, notes: null });
      sendEv({
        type: 'response.output_item.added',
        item: { id: 'fc3', type: 'function_call', call_id: 'call_s3', name: 'done', arguments: doneArgs },
      });
      sendEv({ type: 'response.function_call_arguments.done', item_id: 'fc3', arguments: doneArgs });
      sendEv({
        type: 'response.completed',
        response: {
          id: 'resp_s3',
          status: 'completed',
          output: makeResponsesOutput([{ callId: 'call_s3', name: 'done', arguments: doneArgs }]),
          usage: { input_tokens: 900, output_tokens: 12 },
        },
      });
      res.end('data: [DONE]\n\n');
    }
  });

  const fakeClient = {
    config: { maxClipboardBytes: 1024 * 1024 },
    async request(method) {
      if (method === 'getCapabilities') return { sessionLocked: false };
      if (method === 'listApps') return [{ id: 'app-sse', name: 'SseApp', isRunning: true }];
      if (method === 'getApp') return { appHandle: 'h-sse' };
      if (method === 'listWindows') return [{ windowId: 'w-sse', title: 'SSE Window', isOnScreen: true, bounds: { width: 1280, height: 720 } }];
      if (method === 'getState') {
        return {
          snapshotId: 'snap-sse',
          windowId: 'w-sse',
          windows: [{ windowId: 'w-sse', title: 'SSE Window', isOnScreen: true, bounds: { width: 1280, height: 720 } }],
          tree: 'Window "SSE Window"',
        };
      }
      if (method === 'screenshot') {
        return { windowId: 'w-sse', pixelWidth: 1280, pixelHeight: 720, mimeType: 'image/png', data: clicked ? pngB : pngA };
      }
      if (method === 'click') {
        clicked = true;
        clickExecutedAt = performance.now();
        return { ok: true };
      }
      return { ok: true };
    },
  };

  const prevKey = process.env.CUA_API_KEY;
  const prevUrl = process.env.CUA_API_BASE_URL;
  const prevProto = process.env.CUA_API_PROTOCOL;
  const prevModel = process.env.CUA_MODEL;
  process.env.CUA_API_KEY = secretKey;
  process.env.CUA_API_BASE_URL = srv.url;
  process.env.CUA_API_PROTOCOL = 'deepseek_responses';
  process.env.CUA_MODEL = 'deepseek-flash';

  try {
    // 1. maxSteps=1 -> executes SSE step 1 BEFORE response.completed, returns checkpoint with sessionId
    const r1 = await runDesktopTask(
      { goal: 'test sse streaming', targetApp: 'SseApp', maxSteps: 1 },
      { client: fakeClient },
    );
    assert.equal(r1.status, 'checkpoint');
    assert.ok(r1.sessionId);
    assert.ok(clickExecutedAt > 0 && sseCompletedSentAt > 0);
    assert.ok(clickExecutedAt < sseCompletedSentAt, 'step 1 click must execute BEFORE response.completed arrives');

    // 2. Resume with same model -> preserves take_note & completes
    const r2 = await runDesktopTask(
      { sessionId: r1.sessionId, maxSteps: 2 },
      { client: fakeClient },
    );
    assert.equal(r2.status, 'completed');

    // 3. New checkpoint + resume with DIFFERENT model -> reanchor preserves take_note & clears raw turns
    serverTurn = 0;
    clicked = false;
    const r3a = await runDesktopTask(
      { goal: 'test reanchor', targetApp: 'SseApp', maxSteps: 1, model: 'deepseek-flash' },
      { client: fakeClient },
    );
    assert.equal(r3a.status, 'checkpoint');
    serverTurn = 2; // next call hits serverTurn === 3
    const r3b = await runDesktopTask(
      { sessionId: r3a.sessionId, maxSteps: 2, model: 'deepseek-chat' },
      { client: fakeClient },
    );
    assert.equal(r3b.status, 'completed');

    // 4. Upstream 401 echoing secret -> redacted in thrown error
    serverTurn = 3; // next call hits serverTurn === 4
    await assert.rejects(
      () => runDesktopTask(
        { goal: 'test redaction', targetApp: 'SseApp', maxSteps: 1 },
        { client: fakeClient },
      ),
      (err) => {
        assert.equal(err.message.includes(secretKey), false, 'API key must never appear in thrown errors');
        assert.match(err.message, /\[REDACTED\]/);
        return true;
      },
    );
  } finally {
    await srv.close();
    if (prevKey === undefined) delete process.env.CUA_API_KEY; else process.env.CUA_API_KEY = prevKey;
    if (prevUrl === undefined) delete process.env.CUA_API_BASE_URL; else process.env.CUA_API_BASE_URL = prevUrl;
    if (prevProto === undefined) delete process.env.CUA_API_PROTOCOL; else process.env.CUA_API_PROTOCOL = prevProto;
    if (prevModel === undefined) delete process.env.CUA_MODEL; else process.env.CUA_MODEL = prevModel;
  }
});

// ---------------------------------------------------------------------------
// 8. Regression tests: 1-char SSE trailing nullable fields & native IPC schema (no `relative`)
// ---------------------------------------------------------------------------
test('regression: 1-char chunked SSE preserves trailing nullable fields in click_batch, switch_app, and ask_human', async () => {
  const encoder = new TextEncoder();
  const events = [];

  const actArgs = JSON.stringify({
    steps: [
      { do: 'click_batch', points: [[100, 200], [150, 250]], interval_ms: 250 },
      { do: 'switch_app', app_query: 'Chrome', window_title: 'Downloads' },
    ],
  });
  const askArgs = JSON.stringify({
    mode: 'input',
    title: 'Login',
    reason: 'Enter 2FA code',
    placeholder: '6-digit code',
    auto_resume: true,
  });

  const ssePayload = [
    `data: ${JSON.stringify({ type: 'response.output_item.added', item: { id: 'fc1', type: 'function_call', call_id: 'c_act', name: 'act', arguments: '' } })}\n\n`,
    `data: ${JSON.stringify({ type: 'response.function_call_arguments.delta', item_id: 'fc1', delta: actArgs })}\n\n`,
    `data: ${JSON.stringify({ type: 'response.function_call_arguments.done', item_id: 'fc1', arguments: actArgs })}\n\n`,
    `data: ${JSON.stringify({ type: 'response.output_item.added', item: { id: 'fc2', type: 'function_call', call_id: 'c_ask', name: 'ask_human', arguments: '' } })}\n\n`,
    `data: ${JSON.stringify({ type: 'response.function_call_arguments.delta', item_id: 'fc2', delta: askArgs })}\n\n`,
    `data: ${JSON.stringify({ type: 'response.function_call_arguments.done', item_id: 'fc2', arguments: askArgs })}\n\n`,
    `data: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_reg', status: 'completed', output: makeResponsesOutput([{ callId: 'c_act', name: 'act', arguments: actArgs }, { callId: 'c_ask', name: 'ask_human', arguments: askArgs }]) } })}\n\n`,
    'data: [DONE]\n\n',
  ].join('');

  const stream = new ReadableStream({
    start(controller) {
      for (let i = 0; i < ssePayload.length; i += 1) {
        controller.enqueue(encoder.encode(ssePayload[i]));
      }
      controller.close();
    },
  });

  await parseSseStream(stream, { onEvent: (ev) => events.push(ev) });

  const batchEv = events.find((e) => e.type === 'call' && e.name === 'click_batch');
  assert.ok(batchEv, 'click_batch event must fire');
  assert.equal(batchEv.args.interval_ms, 250);

  const switchEv = events.find((e) => e.type === 'call' && e.name === 'switch_app');
  assert.ok(switchEv, 'switch_app event must fire');
  assert.equal(switchEv.args.window_title, 'Downloads');

  const askEv = events.find((e) => e.type === 'call' && e.name === 'ask_human');
  assert.ok(askEv, 'ask_human event must fire');
  assert.equal(askEv.args.placeholder, '6-digit code');
  assert.equal(askEv.args.auto_resume, true);
});

test('regression: worker-agent and tools.mjs never send `relative` on pointer IPC and convert relative:true via listWindows', async () => {
  const png = makePngBase64(1200, 800, () => [40, 50, 60]);
  const recordedPointerCalls = [];

  const fakeClient = {
    config: { maxClipboardBytes: 1024 * 1024 },
    async request(method, params) {
      if (['click', 'mouseMove', 'scroll', 'drag'].includes(method)) {
        recordedPointerCalls.push({ method, params: structuredClone(params) });
        return { dispatched: true };
      }
      if (method === 'getCapabilities') return { sessionLocked: false };
      if (method === 'listApps') return [{ id: 'app-ipc', name: 'IpcApp', isRunning: true }];
      if (method === 'getApp') return { appHandle: 'h-ipc' };
      if (method === 'listWindows') {
        return [{ windowId: 'w-ipc', title: 'IPC Window', isOnScreen: true, bounds: { x: 0, y: 0, width: 1200, height: 800 } }];
      }
      if (method === 'getState') {
        return {
          snapshotId: 'snap-ipc',
          windowId: 'w-ipc',
          windows: [{ windowId: 'w-ipc', title: 'IPC Window', isOnScreen: true, bounds: { x: 0, y: 0, width: 1200, height: 800 } }],
          tree: 'Window "IPC Window"',
        };
      }
      if (method === 'screenshot') {
        return { windowId: 'w-ipc', pixelWidth: 1200, pixelHeight: 800, mimeType: 'image/png', data: png };
      }
      return { ok: true };
    },
  };

  // 1. Test worker-agent.mjs v0.4 pointer steps: click, move, scroll, drag
  let turn = 0;
  const prevKey = process.env.CUA_API_KEY;
  const prevProto = process.env.CUA_API_PROTOCOL;
  process.env.CUA_API_KEY = 'dummy-ipc-test-key';
  process.env.CUA_API_PROTOCOL = 'deepseek_responses';
  try {
    const res = await runDesktopTask(
      { goal: 'test pointer IPC compliance', targetApp: 'IpcApp', maxSteps: 3 },
      {
        client: fakeClient,
        responsesFn: async ({ onEvent }) => {
          turn += 1;
          if (turn === 1) {
            const stepsList = [
              { do: 'click', x: 300, y: 200 },
              { do: 'move', x: 400, y: 250 },
              { do: 'scroll', x: 500, y: 300, direction: 'down', notches: 3 },
              { do: 'drag', x: 100, y: 100, to_x: 300, to_y: 300 },
            ];
            stepsList.forEach((st, idx) => {
              const { do: name, ...rest } = st;
              onEvent?.({ type: 'call', name, args: rest, callId: 'c_ipc', stepIndex: idx });
            });
            return {
              output: makeResponsesOutput([{ callId: 'c_ipc', name: 'act', arguments: { steps: stepsList } }]),
              usage: { input_tokens: 1000, output_tokens: 20 },
              incomplete: false,
              failed: false,
            };
          }
          const doneArgs = { summary: 'ipc ok', completed_items: null, failed_items: null, notes: null };
          onEvent?.({ type: 'call', name: 'done', args: doneArgs, callId: 'c_done', stepIndex: 0 });
          return {
            output: makeResponsesOutput([{ callId: 'c_done', name: 'done', arguments: doneArgs }]),
            usage: { input_tokens: 1100, output_tokens: 10 },
            incomplete: false,
            failed: false,
          };
        },
      },
    );
    assert.equal(res.status, 'completed');
    assert.equal(recordedPointerCalls.length, 4);
    for (const call of recordedPointerCalls) {
      assert.equal(
        Object.prototype.hasOwnProperty.call(call.params, 'relative'),
        false,
        `worker-agent ${call.method} must NOT include 'relative'`,
      );
    }

    // 2. Test tools.mjs cua_click / cua_mouse_move / cua_scroll / cua_drag with relative: true
    recordedPointerCalls.length = 0;
    await toolsByName.get('cua_click').run(
      { appHandle: 'h-ipc', windowId: 'w-ipc', x: 500, y: 250, relative: true },
      { client: fakeClient },
    );
    await toolsByName.get('cua_mouse_move').run(
      { appHandle: 'h-ipc', windowId: 'w-ipc', x: 500, y: 250, relative: true },
      { client: fakeClient },
    );
    await toolsByName.get('cua_scroll').run(
      { appHandle: 'h-ipc', windowId: 'w-ipc', x: 500, y: 250, relative: true, deltaLinesX: 0, deltaLinesY: -3 },
      { client: fakeClient },
    );
    await toolsByName.get('cua_drag').run(
      { appHandle: 'h-ipc', windowId: 'w-ipc', fromX: 250, fromY: 250, toX: 750, toY: 500, relative: true },
      { client: fakeClient },
    );

    assert.equal(recordedPointerCalls.length, 4);
    for (const call of recordedPointerCalls) {
      assert.equal(
        Object.prototype.hasOwnProperty.call(call.params, 'relative'),
        false,
        `tools.mjs ${call.method} must NOT include 'relative'`,
      );
    }
    const clickCall = recordedPointerCalls[0].params;
    assert.ok(Math.abs(clickCall.x - 600) <= 2, `expected ~600px, got ${clickCall.x}`);
    assert.ok(Math.abs(clickCall.y - 200) <= 2, `expected ~200px, got ${clickCall.y}`);

    const dragCall = recordedPointerCalls[3].params;
    assert.ok(Math.abs(dragCall.fromX - 300) <= 2, `expected fromX ~300px, got ${dragCall.fromX}`);
    assert.ok(Math.abs(dragCall.toX - 900) <= 2, `expected toX ~900px, got ${dragCall.toX}`);
  } finally {
    if (prevKey === undefined) delete process.env.CUA_API_KEY; else process.env.CUA_API_KEY = prevKey;
    if (prevProto === undefined) delete process.env.CUA_API_PROTOCOL; else process.env.CUA_API_PROTOCOL = prevProto;
  }
});

// ---------------------------------------------------------------------------
// 9. v0.4.1 Regression tests: stubborn FOREGROUND_REQUIRED native SendInput fallback,
//    OBSERVATION_REQUIRED auto-refresh retry, and small-icon settle detection
// ---------------------------------------------------------------------------
test('v0.4.1 regression: stubborn FOREGROUND_REQUIRED falls back to Win32 nativeClickHwnd and OBSERVATION_REQUIRED auto-recovers with 0 handoffs', async () => {
  const pngA = makePngBase64(840, 960, () => [35, 40, 50]);
  const pngB = makePngBase64(840, 960, (x, y) => ((x > 300 && x < 500 && y > 300 && y < 500) ? [220, 220, 220] : [35, 40, 50]));
  let nativeClicks = 0;
  let focusHwnds = [];
  let obsErrOnce = false;
  let screenshotCount = 0;
  let clicked = false;

  const fakeClient = {
    config: { maxClipboardBytes: 1024 * 1024 },
    async request(method, params) {
      if (method === 'getCapabilities') return { sessionLocked: false };
      if (method === 'listApps') return [{ id: 'D:\\QQ\\QQ.exe', name: 'QQ', isRunning: true }];
      if (method === 'getApp') return { appHandle: 'qq-h1' };
      if (method === 'listWindows') {
        return [
          { windowId: '721490', title: 'QQ', isOnScreen: true, bounds: { x: 0, y: 0, width: 1485, height: 1200 } },
          { windowId: '725502', title: '群文件', isOnScreen: true, bounds: { x: 860, y: 284, width: 840, height: 960 } },
          { windowId: '72548938', title: 'QQ', isOnScreen: true, bounds: { x: 10, y: 10, width: 64, height: 64 } },
        ];
      }
      if (method === 'getState') {
        return {
          snapshotId: 'snap-qq',
          windowId: params.windowId,
          windows: [{ windowId: '725502', title: '群文件', isOnScreen: true, bounds: { x: 860, y: 284, width: 840, height: 960 } }],
          tree: 'Window "群文件"',
        };
      }
      if (method === 'screenshot') {
        screenshotCount += 1;
        return { windowId: params.windowId, pixelWidth: 840, pixelHeight: 960, mimeType: 'image/png', data: clicked ? pngB : pngA };
      }
      if (method === 'click') {
        if (!obsErrOnce) {
          obsErrOnce = true;
          const e = new Error('OBSERVATION_REQUIRED: Read AX state or capture this window before using coordinates');
          e.code = 'OBSERVATION_REQUIRED';
          throw e;
        }
        // Simulate stubborn 64x64 floating widget stealing foreground -> dsh-cua-windows keeps throwing FOREGROUND_REQUIRED
        const e = new Error('FOREGROUND_REQUIRED: This input needs the target in front');
        e.code = 'FOREGROUND_REQUIRED';
        throw e;
      }
      return { ok: true };
    },
  };

  const mockWinFocus = {
    async focusWindowHwnd(hwnd) {
      focusHwnds.push(String(hwnd));
      return { ok: true, fgMatch: true };
    },
    async nativeClickHwnd(hwnd, x, y) {
      assert.equal(String(hwnd), '725502');
      assert.ok(x > 0 && y > 0);
      nativeClicks += 1;
      clicked = true;
      return { ok: true, screenX: 860 + x, screenY: 284 + y };
    },
    async nativeScrollHwnd() { return { ok: true }; },
    async nativeDragHwnd() { return { ok: true }; },
  };

  let turn = 0;
  const prevKey = process.env.CUA_API_KEY;
  const prevProto = process.env.CUA_API_PROTOCOL;
  process.env.CUA_API_KEY = 'dummy-v041-key';
  process.env.CUA_API_PROTOCOL = 'deepseek_responses';
  try {
    const res = await runDesktopTask(
      { goal: '在群文件窗口点击下载', targetApp: 'QQ', windowTitle: '群文件', maxSteps: 4 },
      {
        client: fakeClient,
        winFocusOps: mockWinFocus,
        responsesFn: async ({ onEvent }) => {
          turn += 1;
          if (turn === 1) {
            const actArgs = { steps: [{ do: 'click', x: 200, y: 300 }] };
            onEvent?.({ type: 'call', name: 'click', args: { x: 200, y: 300 }, callId: 'c1', stepIndex: 0 });
            return {
              output: makeResponsesOutput([{ callId: 'c1', name: 'act', arguments: actArgs }]),
              usage: { input_tokens: 900, output_tokens: 15 },
              incomplete: false,
              failed: false,
            };
          }
          const doneArgs = { summary: 'clicked via Win32 fallback', completed_items: ['file1.xlsx'], failed_items: null, notes: null };
          onEvent?.({ type: 'call', name: 'done', args: doneArgs, callId: 'c2', stepIndex: 0 });
          return {
            output: makeResponsesOutput([{ callId: 'c2', name: 'done', arguments: doneArgs }]),
            usage: { input_tokens: 950, output_tokens: 15 },
            incomplete: false,
            failed: false,
          };
        },
      },
    );
    assert.equal(res.status, 'completed');
    assert.equal(res.handoffs, 0);
    assert.equal(obsErrOnce, true);
    assert.equal(nativeClicks, 1);
    assert.ok(focusHwnds.includes('725502'));
    assert.ok(screenshotCount >= 2, 'OBSERVATION_REQUIRED must trigger an automatic screenshot refresh');
  } finally {
    if (prevKey === undefined) delete process.env.CUA_API_KEY; else process.env.CUA_API_KEY = prevKey;
    if (prevProto === undefined) delete process.env.CUA_API_PROTOCOL; else process.env.CUA_API_PROTOCOL = prevProto;
  }
});

test('v0.4.1 regression: settle detects small checkbox/icon change via changedSamples >= 25 even when ratio < 0.0005', async () => {
  let polls = 0;
  const res = await waitForScreenSettle({
    baselineFrame: 'f0',
    firstChangeMs: 250,
    quietMs: 60,
    maxSettleMs: 500,
    pollIntervalMs: 20,
    captureFrame: async () => {
      polls += 1;
      return polls === 1 ? 'f1-checkbox-checked' : 'f1-checkbox-checked';
    },
    diffFrames: async (a, b) => (a === b ? { ratio: 0, changedSamples: 0 } : { ratio: 0.00018, changedSamples: 36 }),
  });
  assert.equal(res.changed, true);
  assert.equal(res.settled, true);
});
