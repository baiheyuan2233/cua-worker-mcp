/*
 * conversation.mjs — DeepSeek /responses 多轮前缀稳定对话历史、ephemeral (once) 局部视图剥离、
 * 长期笔记 (take_note)、水位批处理旧截图清理与跨模型 re-anchor。
 */

export const ONCE = 'once';

function clonePart(part) {
  if (!part || typeof part !== 'object') {
    return { type: 'input_text', text: String(part ?? '') };
  }
  return structuredClone(part);
}

/**
 * 构造发送给 API 的 content parts：剥离内部 `once` 标记，并确保所有 `input_image` 携带 `detail: "original"`。
 */
export function asSentParts(parts) {
  const list = Array.isArray(parts) ? parts : [parts];
  const out = [];
  for (const raw of list) {
    if (raw === null || raw === undefined) continue;
    const part = clonePart(raw);
    if (Object.prototype.hasOwnProperty.call(part, ONCE)) {
      delete part[ONCE];
    }
    if (part.type === 'input_image' && !part.detail) {
      part.detail = 'original';
    }
    out.push(part);
  }
  return out;
}

/**
 * 构造保留在历史轮次中的 content parts：过滤掉所有 `once: true` 的临时高清裁剪图/提示。
 */
export function asKeptParts(parts) {
  const list = Array.isArray(parts) ? parts : [parts];
  const out = [];
  for (const raw of list) {
    if (raw === null || raw === undefined) continue;
    if (typeof raw === 'object' && raw[ONCE]) continue;
    const part = clonePart(raw);
    if (Object.prototype.hasOwnProperty.call(part, ONCE)) {
      delete part[ONCE];
    }
    if (part.type === 'input_image' && !part.detail) {
      part.detail = 'original';
    }
    out.push(part);
  }
  return out;
}

function cloneTurn(turn) {
  const userContent = Array.isArray(turn?.userMessage?.content)
    ? turn.userMessage.content.map(clonePart)
    : [];
  const assistantOutput = Array.isArray(turn?.assistantOutput)
    ? turn.assistantOutput.map((item) => structuredClone(item))
    : [];
  const toolOutputs = Array.isArray(turn?.toolOutputs)
    ? turn.toolOutputs.map((out) => ({
      type: 'function_call_output',
      call_id: String(out?.call_id || ''),
      output: String(out?.output ?? ''),
    }))
    : [];
  return {
    userMessage: { role: 'user', content: userContent },
    assistantOutput,
    toolOutputs,
  };
}

function summarizeDroppedTurns(droppedTurns, notes = [], completedItems = [], previousSummary = '') {
  const lines = [];
  if (previousSummary) {
    lines.push(previousSummary);
  } else {
    lines.push('[Compacted earlier conversation history]');
  }

  for (let i = 0; i < droppedTurns.length; i += 1) {
    const t = droppedTurns[i];
    const callNames = t.assistantOutput
      .filter((item) => item?.type === 'function_call')
      .map((item) => item.name)
      .filter(Boolean);
    const outTexts = t.toolOutputs
      .map((o) => String(o.output || '').replace(/\s+/g, ' ').trim().slice(0, 140))
      .filter(Boolean);
    const summaryLine = `- Earlier turn: calls=[${callNames.join(', ') || 'none'}] -> ${outTexts.join(' | ') || 'ok'}`;
    lines.push(summaryLine);
  }

  if (Array.isArray(completedItems) && completedItems.length > 0) {
    lines.push(`[Preserved completed items (${completedItems.length})]: ${completedItems.slice(-40).join(', ')}`);
  }
  if (Array.isArray(notes) && notes.length > 0) {
    lines.push(`[Preserved take_note entries]: ${notes.map((n) => `[step ${n.step}] ${n.text}`).join(' ; ')}`);
  }

  // Keep compacted history bounded while preserving tail lines (notes & completed items)
  const joined = lines.join('\n');
  if (joined.length <= 4500) return joined;
  const head = lines[0];
  const tail = [];
  let len = head.length;
  for (let i = lines.length - 1; i >= 1; i -= 1) {
    if (len + lines[i].length + 1 > 4400) break;
    tail.unshift(lines[i]);
    len += lines[i].length + 1;
  }
  return [head, '... (older turns condensed)', ...tail].join('\n');
}

export class ConversationHistory {
  constructor(init = {}) {
    this.turns = Array.isArray(init.turns) ? init.turns.map(cloneTurn) : [];
    this.notes = Array.isArray(init.notes)
      ? init.notes.map((n) => ({ step: Number(n?.step) || 0, text: String(n?.text || '') })).filter((n) => n.text)
      : [];
    this.lastInputTokens = Number.isFinite(Number(init.lastInputTokens)) ? Number(init.lastInputTokens) : 0;
    this.model = init.model ? String(init.model) : null;
    this.protocol = init.protocol ? String(init.protocol) : null;
    this.compactedSummary = init.compactedSummary ? String(init.compactedSummary) : '';
  }

  addNote(step, text) {
    const clean = String(text ?? '').trim();
    if (!clean) return false;
    const last = this.notes[this.notes.length - 1];
    if (last && last.text === clean && last.step === (Number(step) || 0)) {
      return false;
    }
    this.notes.push({ step: Number(step) || 0, text: clean });
    return true;
  }

  countImages() {
    let count = 0;
    for (const turn of this.turns) {
      const content = turn?.userMessage?.content;
      if (!Array.isArray(content)) continue;
      for (const part of content) {
        if (part?.type === 'input_image') count += 1;
      }
    }
    return count;
  }

  /**
   * 构造发送给 `/responses` 的完整 `input` 数组：
   * 前缀为已记录的完整轮次（`asKept`），末尾附加本轮 `currentUserParts`（经过 `asSent` 剥离 `once` 标记，但不修改原数组）。
   */
  buildInput({ currentUserParts = null } = {}) {
    const input = [];
    if (this.compactedSummary) {
      input.push({
        role: 'user',
        content: [{ type: 'input_text', text: this.compactedSummary }],
      });
    }
    for (const turn of this.turns) {
      input.push({
        role: 'user',
        content: asSentParts(turn.userMessage?.content || []),
      });
      for (const item of turn.assistantOutput) {
        input.push(structuredClone(item));
      }
      for (const out of turn.toolOutputs) {
        input.push({
          type: 'function_call_output',
          call_id: out.call_id,
          output: String(out.output ?? ''),
        });
      }
    }
    if (currentUserParts !== null && currentUserParts !== undefined) {
      const rawParts = Array.isArray(currentUserParts)
        ? currentUserParts
        : (Array.isArray(currentUserParts?.content) ? currentUserParts.content : [currentUserParts]);
      input.push({
        role: 'user',
        content: asSentParts(rawParts),
      });
    }
    return input;
  }

  /**
   * 仅在 `response.completed` 干净收尾后原子提交一轮对话：
   * - 剥离 `once: true` 局部图
   * - 原样保留 `assistantOutput`（含 `reasoning` 与 `function_call`）
   * - 强制校验 1-to-1 `function_call` -> `function_call_output` 配对
   */
  recordCompletedTurn({
    userParts,
    assistantOutput = [],
    toolOutputs = [],
    inputTokens,
    model,
    protocol,
  }) {
    const rawUserParts = Array.isArray(userParts)
      ? userParts
      : (Array.isArray(userParts?.content) ? userParts.content : [{ type: 'input_text', text: String(userParts ?? '') }]);
    const keptContent = asKeptParts(rawUserParts);
    if (keptContent.length === 0) {
      keptContent.push({ type: 'input_text', text: '[Turn input]' });
    }

    const outByCallId = new Map();
    for (const out of Array.isArray(toolOutputs) ? toolOutputs : []) {
      const callId = String(out?.call_id || out?.callId || '');
      if (!callId) continue;
      outByCallId.set(callId, String(out?.output ?? ''));
    }

    const cleanAssistant = [];
    const normalizedOutputs = [];
    for (const item of Array.isArray(assistantOutput) ? assistantOutput : []) {
      if (!item || typeof item !== 'object') continue;
      cleanAssistant.push(structuredClone(item));
      if (item.type === 'function_call' && item.call_id) {
        const callId = String(item.call_id);
        const output = outByCallId.has(callId) ? outByCallId.get(callId) : 'not carried out';
        normalizedOutputs.push({
          type: 'function_call_output',
          call_id: callId,
          output,
        });
      }
    }

    const turn = {
      userMessage: { role: 'user', content: keptContent },
      assistantOutput: cleanAssistant,
      toolOutputs: normalizedOutputs,
    };
    this.turns.push(turn);

    if (Number.isFinite(Number(inputTokens)) && Number(inputTokens) > 0) {
      this.lastInputTokens = Number(inputTokens);
    }
    if (model) this.model = String(model);
    if (protocol) this.protocol = String(protocol);

    return turn;
  }

  /**
   * 水位批处理清理旧截图（保护 Prompt Caching 前缀，不在普通轮次逐轮改写历史）：
   * 仅当 `lastInputTokens > keepTokens` OR 历史图片数 >= `pruneHighWater` 时触发。
   * - 将较早的 `input_image` 替换为 `{ type: "input_text", text: "[Earlier screenshot pruned]" }`，保留最近 `keepRecentImages` 张；
   * - 若清完旧图后估算 token 仍超过 `keepTokens`，按整轮边界将最旧的轮次压缩为摘要（保留最近 4 个完整轮次与全部 `notes`/`completedItems`）。
   */
  pruneOldScreenshots({
    keepTokens = 18_000,
    pruneHighWater = 6,
    keepRecentImages = 1,
    completedItems = [],
  } = {}) {
    const imageLocations = [];
    for (let tIdx = 0; tIdx < this.turns.length; tIdx += 1) {
      const content = this.turns[tIdx]?.userMessage?.content;
      if (!Array.isArray(content)) continue;
      for (let pIdx = 0; pIdx < content.length; pIdx += 1) {
        if (content[pIdx]?.type === 'input_image') {
          imageLocations.push({ tIdx, pIdx });
        }
      }
    }

    const overTokens = this.lastInputTokens > keepTokens;
    const overImages = imageLocations.length >= pruneHighWater;
    if (!overTokens && !overImages) {
      return { triggered: false, prunedImages: 0, compactedTurns: 0 };
    }

    let prunedImages = 0;
    const keepCount = Math.max(0, Math.trunc(Number(keepRecentImages ?? 1)));
    if (imageLocations.length > keepCount) {
      const toPrune = imageLocations.slice(0, imageLocations.length - keepCount);
      for (const { tIdx, pIdx } of toPrune) {
        this.turns[tIdx].userMessage.content[pIdx] = {
          type: 'input_text',
          text: '[Earlier screenshot pruned]',
        };
        prunedImages += 1;
      }
    }

    let compactedTurns = 0;
    const estimatedRemainingTokens = this.lastInputTokens - (prunedImages * 1050);
    if (overTokens && estimatedRemainingTokens > keepTokens && this.turns.length > 4) {
      const dropCount = this.turns.length - 4;
      const dropped = this.turns.splice(0, dropCount);
      compactedTurns = dropped.length;
      this.compactedSummary = summarizeDroppedTurns(
        dropped,
        this.notes,
        completedItems,
        this.compactedSummary,
      );
    }

    return { triggered: true, prunedImages, compactedTurns };
  }

  /**
   * 当 sessionId 续跑时切换了 model 或 protocol，重置不兼容的 provider 原生 `turns`（如 `reasoning` items），
   * 同时保留 `notes` 与已完成进度摘要。
   */
  reanchor({ model, protocol, completedItems = [] } = {}) {
    const modelChanged = Boolean(this.model && model && this.model !== model);
    const protocolChanged = Boolean(this.protocol && protocol && this.protocol !== protocol);
    if (!modelChanged && !protocolChanged) {
      if (model && !this.model) this.model = String(model);
      if (protocol && !this.protocol) this.protocol = String(protocol);
      return false;
    }

    if (this.turns.length > 0) {
      this.compactedSummary = summarizeDroppedTurns(
        this.turns,
        this.notes,
        completedItems,
        this.compactedSummary,
      );
    }
    this.turns = [];
    this.lastInputTokens = 0;
    if (model) this.model = String(model);
    if (protocol) this.protocol = String(protocol);
    return true;
  }

  toJSON() {
    return {
      version: 1,
      model: this.model,
      protocol: this.protocol,
      lastInputTokens: this.lastInputTokens,
      notes: this.notes.map((n) => ({ step: n.step, text: n.text })),
      compactedSummary: this.compactedSummary,
      turns: this.turns.map(cloneTurn),
    };
  }

  static fromJSON(data) {
    if (!data || typeof data !== 'object') {
      return new ConversationHistory();
    }
    return new ConversationHistory(data);
  }
}
