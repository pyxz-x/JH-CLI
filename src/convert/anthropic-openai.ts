/**
 * 聚盒 (juhe) — Anthropic Messages API ↔ OpenAI Chat Completions 双向转换。
 *
 * 只在「入口协议 ≠ 上游协议」时才会被调用。同协议一律走字节透传，
 * 因此这里可以为了正确性牺牲一点性能，不必考虑热路径开销。
 *
 * 两条不可动摇的约束：
 *  - 任何畸形输入都不得抛异常（上游什么样的垃圾都可能返回）。
 *  - 绝不产出 Anthropic 规范之外的块类型。特别注意：**不把
 *    reasoning_content 映射成 thinking 块** —— 真实的 thinking 块必须带
 *    signature 字段，缺签名会让 Anthropic SDK 的流式累加器构造出非法对象，
 *    宁可丢掉推理内容也不要把客户端弄崩。
 */

import { parseSse, sseBytes, streamFrom, type SseChunk } from '../sse.ts';
import type { Usage } from '../types.ts';
import { mergeUsage, usageFromAnthropic, usageFromOpenAI } from '../meter.ts';

type Rec = Record<string, unknown>;

/* ------------------------------------------------------------------ *
 * 小工具
 * ------------------------------------------------------------------ */

function isRec(v: unknown): v is Rec {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function asArr(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

function recs(v: unknown): Rec[] {
  return asArr(v).filter(isRec);
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined;
}

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

let seq = 0;

function toAnthropicId(raw: unknown, prefix = 'msg'): string {
  const s = str(raw) ?? '';
  if (s.startsWith(`${prefix}_`)) return s;
  const clean = s.replace(/[^A-Za-z0-9]/g, '').slice(0, 40);
  if (clean) return `${prefix}_${clean}`;
  seq += 1;
  return `${prefix}_juhe${Date.now().toString(36)}${seq.toString(36)}`;
}

function mapFinishReasonOpenAI(fr: unknown): string {
  switch (fr) {
    case 'stop':
      return 'end_turn';
    case 'length':
      return 'max_tokens';
    case 'tool_calls':
    case 'function_call':
      return 'tool_use';
    case 'content_filter':
      return 'end_turn';
    default:
      return 'end_turn';
  }
}

function mapFinishReasonAnthropic(fr: unknown): string {
  switch (fr) {
    case 'end_turn':
    case 'stop_sequence':
      return 'stop';
    case 'max_tokens':
      return 'length';
    case 'tool_use':
      return 'tool_calls';
    default:
      return 'stop';
  }
}

/** 把 Anthropic 的 tool_result.content 压成字符串。 */
function toolResultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const b of content) {
      if (typeof b === 'string') {
        parts.push(b);
        continue;
      }
      if (!isRec(b)) continue;
      if (b.type === 'text' && typeof b.text === 'string') parts.push(b.text);
      else if (b.type === 'image') parts.push('[image]');
      else if (typeof b.content === 'string') parts.push(b.content);
      else parts.push(JSON.stringify(b));
    }
    return parts.join('\n');
  }
  if (content === undefined || content === null) return '';
  return typeof content === 'object' ? JSON.stringify(content) : String(content);
}

/** 把 OpenAI 的 content 数组压成纯文本。 */
function openAIContentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => {
        if (typeof p === 'string') return p;
        if (isRec(p) && typeof p.text === 'string') return p.text;
        return '';
      })
      .join('');
  }
  return '';
}

/* ================================================================== *
 * 方向一：Anthropic 入口 → OpenAI 上游
 * ================================================================== */

/** Anthropic Messages 请求 → OpenAI Chat Completions 请求。 */
export function anthropicToOpenAIRequest(body: unknown): Rec {
  const b = isRec(body) ? body : {};
  const out: Rec = {};
  const messages: Rec[] = [];

  const sys = b.system;
  let systemText = '';
  if (typeof sys === 'string') systemText = sys;
  else if (Array.isArray(sys)) {
    systemText = sys
      .map((c) => (isRec(c) && typeof c.text === 'string' ? c.text : typeof c === 'string' ? c : ''))
      .filter((s) => s.length > 0)
      .join('\n\n');
  }
  if (systemText) messages.push({ role: 'system', content: systemText });

  for (const m of recs(b.messages)) {
    const role = str(m.role) ?? 'user';
    const content = m.content;

    if (typeof content === 'string') {
      messages.push({ role, content });
      continue;
    }

    const blocks = recs(content);

    if (role === 'assistant') {
      const texts: string[] = [];
      const toolCalls: Rec[] = [];
      for (const blk of blocks) {
        if (blk.type === 'text' && typeof blk.text === 'string') texts.push(blk.text);
        else if (blk.type === 'tool_use') {
          toolCalls.push({
            id: str(blk.id) ?? `call_juhe${toolCalls.length}`,
            type: 'function',
            function: {
              name: str(blk.name) ?? '',
              arguments: JSON.stringify(
                isRec(blk.input) || Array.isArray(blk.input) ? blk.input : {},
              ),
            },
          });
        }
        // thinking / redacted_thinking / 未知类型：丢弃
      }
      if (texts.length === 0 && toolCalls.length === 0) continue;
      const msg: Rec = {
        role: 'assistant',
        content: texts.length > 0 ? texts.join('') : null,
      };
      if (toolCalls.length > 0) msg.tool_calls = toolCalls;
      messages.push(msg);
      continue;
    }

    // user（可能同时含 tool_result 与普通内容）
    const parts: Rec[] = [];
    const toolResults: Rec[] = [];
    for (const blk of blocks) {
      const t = blk.type;
      if (t === 'text' && typeof blk.text === 'string') {
        parts.push({ type: 'text', text: blk.text });
      } else if (t === 'image') {
        const src = isRec(blk.source) ? blk.source : {};
        if (src.type === 'base64' && typeof src.data === 'string') {
          parts.push({
            type: 'image_url',
            image_url: {
              url: `data:${str(src.media_type) ?? 'image/png'};base64,${src.data}`,
            },
          });
        } else if (src.type === 'url' && typeof src.url === 'string') {
          parts.push({ type: 'image_url', image_url: { url: src.url } });
        }
      } else if (t === 'tool_result') {
        const tr: Rec = {
          role: 'tool',
          tool_call_id: str(blk.tool_use_id) ?? '',
          content: toolResultText(blk.content),
        };
        if (blk.is_error === true) tr.name = 'error';
        toolResults.push(tr);
      }
    }
    // OpenAI 要求 tool 消息紧跟在带 tool_calls 的 assistant 之后
    for (const tr of toolResults) messages.push(tr);
    if (parts.length > 0) {
      const allText = parts.every((p) => p.type === 'text');
      messages.push({
        role: 'user',
        content: allText ? parts.map((p) => String(p.text)).join('') : parts,
      });
    }
  }

  out.messages = messages;

  const maxTokens = num(b.max_tokens);
  if (maxTokens !== undefined) out.max_tokens = maxTokens;
  if (num(b.temperature) !== undefined) out.temperature = b.temperature;
  if (num(b.top_p) !== undefined) out.top_p = b.top_p;
  if (Array.isArray(b.stop_sequences) && b.stop_sequences.length > 0) {
    out.stop = b.stop_sequences;
  }
  if (b.stream === true) out.stream = true;
  if (typeof b.model === 'string') out.model = b.model;

  const tools: Rec[] = [];
  for (const t of recs(b.tools)) {
    if (t.type === 'function' && isRec(t.function)) {
      tools.push(t);
      continue;
    }
    const fn: Rec = { name: str(t.name) ?? '' };
    if (typeof t.description === 'string') fn.description = t.description;
    fn.parameters = isRec(t.input_schema) ? t.input_schema : { type: 'object', properties: {} };
    tools.push({ type: 'function', function: fn });
  }
  if (tools.length > 0) out.tools = tools;

  const tc = b.tool_choice;
  if (isRec(tc)) {
    switch (tc.type) {
      case 'auto':
        out.tool_choice = 'auto';
        break;
      case 'any':
        out.tool_choice = 'required';
        break;
      case 'none':
        out.tool_choice = 'none';
        break;
      case 'tool':
        if (typeof tc.name === 'string') {
          out.tool_choice = { type: 'function', function: { name: tc.name } };
        }
        break;
      default:
        break;
    }
  }

  // metadata / cache_control / thinking / anthropic 专有字段一律不输出
  return out;
}

/** OpenAI Chat Completions 响应 → Anthropic Messages 响应。 */
export function openAIToAnthropicResponse(
  json: unknown,
  opts: { model: string; messageId?: string },
): Rec {
  const j = isRec(json) ? json : {};
  const choice = recs(j.choices)[0] ?? {};
  const msg = isRec(choice.message) ? choice.message : {};

  const content: Rec[] = [];
  const text = openAIContentText(msg.content);
  if (text.length > 0) content.push({ type: 'text', text });

  for (const tc of recs(msg.tool_calls)) {
    const fn = isRec(tc.function) ? tc.function : {};
    const rawArgs = str(fn.arguments) ?? '';
    let input: unknown = {};
    try {
      const parsed = JSON.parse(rawArgs || '{}');
      input = isRec(parsed) || Array.isArray(parsed) ? parsed : {};
    } catch {
      input = {};
      if (rawArgs) {
        (input as Rec)._raw = rawArgs.slice(0, 2000);
      }
    }
    content.push({
      type: 'tool_use',
      id: str(tc.id) ?? toAnthropicId(undefined, 'toolu'),
      name: str(fn.name) ?? '',
      input,
    });
  }

  // Anthropic 要求 content 至少有一个块
  if (content.length === 0) content.push({ type: 'text', text: '' });

  const out: Rec = {
    id: opts.messageId ?? toAnthropicId(j.id),
    type: 'message',
    role: 'assistant',
    model: str(j.model) ?? opts.model,
    content,
    stop_reason: mapFinishReasonOpenAI(choice.finish_reason),
    stop_sequence: null,
  };
  out.usage = anthropicUsageFromOpenAI(j.usage);
  return out;
}

function anthropicUsageFromOpenAI(raw: unknown): Rec {
  const u = usageFromOpenAI(raw);
  const out: Rec = {
    input_tokens: u?.inputTokens ?? 0,
    output_tokens: u?.outputTokens ?? 0,
  };
  if (u?.cacheReadTokens !== undefined) out.cache_read_input_tokens = u.cacheReadTokens;
  return out;
}

/** OpenAI 错误体 → Anthropic 错误体。 */
export function openAIToAnthropicError(status: number, json: unknown): Rec {
  let message: string | undefined;
  if (isRec(json)) {
    const err = isRec(json.error) ? json.error : undefined;
    if (err) {
      message = str(err.message) ?? str(err.type) ?? str(err.code);
      if (!message) message = JSON.stringify(err).slice(0, 300);
    } else {
      message = str(json.message) ?? (json.type === 'error' ? str(json.error) : undefined);
    }
  } else if (typeof json === 'string' && json.trim()) {
    message = json.trim().slice(0, 300);
  }

  const type =
    status === 401 || status === 403
      ? 'authentication_error'
      : status === 429
        ? 'rate_limit_error'
        : status === 400 || status === 404 || status === 422
          ? 'invalid_request_error'
          : 'api_error';

  return {
    type: 'error',
    error: { type, message: message || `upstream error (HTTP ${status})` },
  };
}

/**
 * OpenAI SSE 流 → Anthropic SSE 流。
 *
 * 事件序列严格为：
 *   message_start → (content_block_start → *_delta* → content_block_stop)*
 *   → message_delta → message_stop
 */
export function openAIToAnthropicStream(
  upstream: ReadableStream<Uint8Array>,
  opts: { model: string; onUsage?: (u: Usage) => void },
): ReadableStream<Uint8Array> {
  return streamFrom(convertStream());

  async function* convertStream(): AsyncGenerator<Uint8Array> {
    let started = false;
    let messageId = toAnthropicId(undefined);
    let nextIndex = 0;
    let textIndex = -1;
    let textOpen = false;
    const tools = new Map<number, { idx: number; id: string; name: string; open: boolean }>();
    let stopReason: string | null = null;
    let usage: Usage | undefined;
    let streamError: string | undefined;

    const startEvents = (): Uint8Array[] => [
      sseBytes('message_start', {
        type: 'message_start',
        message: {
          id: messageId,
          type: 'message',
          role: 'assistant',
          model: opts.model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 0, output_tokens: 0 },
        },
      }),
    ];

    try {
      for await (const chunk of parseSse(upstream)) {
        if (chunk.data === '[DONE]') continue;

        let obj: Rec;
        try {
          const parsed = JSON.parse(chunk.data);
          if (!isRec(parsed)) continue;
          obj = parsed;
        } catch {
          continue;
        }

        // 上游错误（可能是 200 里塞的错误体）
        const errObj = isRec(obj.error) ? obj.error : obj.type === 'error' ? obj : undefined;
        if (errObj) {
          const message =
            str(errObj.message) ??
            (isRec(errObj.error) ? str(errObj.error.message) : undefined) ??
            'upstream error';
          if (!started) {
            yield sseBytes('error', {
              type: 'error',
              error: { type: 'api_error', message },
            });
            return;
          }
          streamError = message;
          break;
        }

        if (typeof obj.id === 'string' && !started) messageId = toAnthropicId(obj.id);

        if (isRec(obj.usage)) {
          const u = usageFromOpenAI(obj.usage);
          if (u) {
            usage = mergeUsage(usage, u);
            opts.onUsage?.(u);
          }
        }

        const choice = recs(obj.choices)[0];
        if (!choice) continue; // 纯 usage chunk / 空 choices

        if (!started) {
          started = true;
          for (const ev of startEvents()) yield ev;
        }

        const delta = isRec(choice.delta) ? choice.delta : {};

        const text = delta.content;
        if (typeof text === 'string' && text.length > 0) {
          if (!textOpen) {
            textIndex = nextIndex;
            nextIndex += 1;
            textOpen = true;
            yield sseBytes('content_block_start', {
              type: 'content_block_start',
              index: textIndex,
              content_block: { type: 'text', text: '' },
            });
          }
          yield sseBytes('content_block_delta', {
            type: 'content_block_delta',
            index: textIndex,
            delta: { type: 'text_delta', text },
          });
        }

        for (const tc of recs(delta.tool_calls)) {
          const ti = num(tc.index) ?? 0;
          const fn = isRec(tc.function) ? tc.function : {};
          let entry = tools.get(ti);
          if (!entry) {
            entry = {
              idx: nextIndex,
              id: str(tc.id) ?? toAnthropicId(undefined, 'toolu'),
              name: str(fn.name) ?? '',
              open: false,
            };
            nextIndex += 1;
            tools.set(ti, entry);
          } else {
            // 有些上游把 name 放在后续分片里
            if (!entry.name && typeof fn.name === 'string' && fn.name) entry.name = fn.name;
            if (entry.id.startsWith('toolu_juhe') && typeof tc.id === 'string' && tc.id) {
              entry.id = tc.id;
            }
          }
          if (!entry.open) {
            entry.open = true;
            yield sseBytes('content_block_start', {
              type: 'content_block_start',
              index: entry.idx,
              content_block: { type: 'tool_use', id: entry.id, name: entry.name, input: {} },
            });
          }
          const args = str(fn.arguments);
          if (args && args.length > 0) {
            yield sseBytes('content_block_delta', {
              type: 'content_block_delta',
              index: entry.idx,
              delta: { type: 'input_json_delta', partial_json: args },
            });
          }
        }

        const fr = choice.finish_reason;
        if (typeof fr === 'string' && fr) stopReason = mapFinishReasonOpenAI(fr);
      }
    } catch {
      // 上游中断：不再抛，尽量把流收尾，避免客户端挂死
      streamError = streamError ?? 'upstream stream interrupted';
    }

    if (!started) {
      for (const ev of startEvents()) yield ev;
    }
    if (textOpen) {
      yield sseBytes('content_block_stop', { type: 'content_block_stop', index: textIndex });
    }
    for (const e of [...tools.values()].sort((a, b) => a.idx - b.idx)) {
      if (e.open) {
        yield sseBytes('content_block_stop', { type: 'content_block_stop', index: e.idx });
      }
    }
    if (streamError) {
      yield sseBytes('error', {
        type: 'error',
        error: { type: 'api_error', message: streamError },
      });
    }

    const finalStop =
      stopReason ?? (tools.size > 0 ? 'tool_use' : 'end_turn');
    const finalUsage: Rec = { output_tokens: usage?.outputTokens ?? 0 };
    if (usage?.inputTokens !== undefined) finalUsage.input_tokens = usage.inputTokens;
    if (usage?.cacheReadTokens !== undefined) {
      finalUsage.cache_read_input_tokens = usage.cacheReadTokens;
    }

    yield sseBytes('message_delta', {
      type: 'message_delta',
      delta: { stop_reason: finalStop, stop_sequence: null },
      usage: finalUsage,
    });
    yield sseBytes('message_stop', { type: 'message_stop' });
  }
}

/* ================================================================== *
 * 方向二：OpenAI 入口 → Anthropic 上游
 * ================================================================== */

const DEFAULT_MAX_TOKENS = 4096;

/** OpenAI Chat Completions 请求 → Anthropic Messages 请求。 */
export function openAIToAnthropicRequest(body: unknown): Rec {
  const b = isRec(body) ? body : {};
  const out: Rec = {};
  const messages: Rec[] = [];

  const sysParts: string[] = [];
  const rawMessages = recs(b.messages);

  for (const m of rawMessages) {
    const role = str(m.role) ?? 'user';

    if (role === 'system' || role === 'developer') {
      const t = openAIContentText(m.content);
      if (t) sysParts.push(t);
      continue;
    }

    if (role === 'tool') {
      const block: Rec = {
        type: 'tool_result',
        tool_use_id: str(m.tool_call_id) ?? '',
        content: openAIContentText(m.content),
      };
      if (str(m.name) === 'error') block.is_error = true;
      // 连续的 tool 消息合并进同一条 user 消息
      const last = messages[messages.length - 1];
      if (
        last &&
        last.role === 'user' &&
        Array.isArray(last.content) &&
        (last.content as Rec[]).every((x) => x.type === 'tool_result')
      ) {
        (last.content as Rec[]).push(block);
      } else {
        messages.push({ role: 'user', content: [block] });
      }
      continue;
    }

    if (role === 'assistant') {
      const blocks: Rec[] = [];
      const text = openAIContentText(m.content);
      if (text) blocks.push({ type: 'text', text });
      for (const tc of recs(m.tool_calls)) {
        const fn = isRec(tc.function) ? tc.function : {};
        const rawArgs = str(fn.arguments) ?? '';
        let input: unknown = {};
        try {
          const parsed = JSON.parse(rawArgs || '{}');
          input = isRec(parsed) || Array.isArray(parsed) ? parsed : {};
        } catch {
          input = {};
        }
        blocks.push({
          type: 'tool_use',
          id: str(tc.id) ?? toAnthropicId(undefined, 'toolu'),
          name: str(fn.name) ?? '',
          input,
        });
      }
      if (blocks.length === 0) continue;
      messages.push({ role: 'assistant', content: blocks });
      continue;
    }

    // user
    if (typeof m.content === 'string') {
      messages.push({ role: 'user', content: m.content });
      continue;
    }
    const blocks: Rec[] = [];
    for (const p of recs(m.content)) {
      if (p.type === 'text' && typeof p.text === 'string') {
        blocks.push({ type: 'text', text: p.text });
      } else if (p.type === 'image_url') {
        const iu = isRec(p.image_url) ? p.image_url : {};
        const url = str(iu.url) ?? '';
        const m2 = /^data:([^;]+);base64,(.*)$/.exec(url);
        if (m2) {
          blocks.push({
            type: 'image',
            source: { type: 'base64', media_type: m2[1], data: m2[2] },
          });
        } else if (url) {
          blocks.push({ type: 'image', source: { type: 'url', url } });
        }
      }
    }
    if (blocks.length > 0) {
      messages.push({ role: 'user', content: blocks });
    }
  }

  // Anthropic 要求首条必须是 user。丢弃开头的 assistant 孤儿消息。
  while (messages.length > 0 && messages[0].role === 'assistant') messages.shift();
  if (messages.length === 0) messages.push({ role: 'user', content: '' });

  if (sysParts.length > 0) out.system = sysParts.join('\n\n');
  out.messages = messages;

  const maxTokens = num(b.max_tokens);
  out.max_tokens = maxTokens !== undefined && maxTokens > 0 ? maxTokens : DEFAULT_MAX_TOKENS;
  if (num(b.temperature) !== undefined) out.temperature = b.temperature;
  if (num(b.top_p) !== undefined) out.top_p = b.top_p;
  if (b.stream === true) out.stream = true;
  if (typeof b.model === 'string') out.model = b.model;

  const stop = b.stop;
  if (typeof stop === 'string') out.stop_sequences = [stop];
  else if (Array.isArray(stop) && stop.length > 0) {
    out.stop_sequences = stop.filter((s) => typeof s === 'string');
  }

  const tools: Rec[] = [];
  for (const t of recs(b.tools)) {
    if (t.type === 'function' && isRec(t.function)) {
      const fn = t.function;
      const tool: Rec = { name: str(fn.name) ?? '' };
      if (typeof fn.description === 'string') tool.description = fn.description;
      tool.input_schema = isRec(fn.parameters) ? fn.parameters : { type: 'object', properties: {} };
      tools.push(tool);
    } else if (typeof t.name === 'string') {
      const tool: Rec = { name: t.name };
      if (typeof t.description === 'string') tool.description = t.description;
      tool.input_schema = isRec(t.input_schema) ? t.input_schema : { type: 'object', properties: {} };
      tools.push(tool);
    }
  }

  const tc = b.tool_choice;
  let toolsDisabled = false;
  if (tc === 'auto') out.tool_choice = { type: 'auto' };
  else if (tc === 'required' || tc === 'any') out.tool_choice = { type: 'any' };
  else if (tc === 'none') toolsDisabled = true;
  else if (isRec(tc) && tc.type === 'function' && isRec(tc.function)) {
    if (typeof tc.function.name === 'string') {
      out.tool_choice = { type: 'tool', name: tc.function.name };
    }
  }

  if (tools.length > 0 && !toolsDisabled) out.tools = tools;

  return out;
}

/** Anthropic Messages 响应 → OpenAI Chat Completions 响应。 */
export function anthropicToOpenAIResponse(json: unknown, opts: { model: string }): Rec {
  const j = isRec(json) ? json : {};
  const blocks = recs(j.content);

  const texts: string[] = [];
  const toolCalls: Rec[] = [];
  for (const blk of blocks) {
    if (blk.type === 'text' && typeof blk.text === 'string') texts.push(blk.text);
    else if (blk.type === 'tool_use') {
      toolCalls.push({
        id: str(blk.id) ?? `call_juhe${toolCalls.length}`,
        type: 'function',
        function: {
          name: str(blk.name) ?? '',
          arguments: JSON.stringify(isRec(blk.input) ? blk.input : {}),
        },
      });
    }
    // thinking 等其它块丢弃
  }

  const message: Rec = { role: 'assistant', content: texts.join('') };
  if (toolCalls.length > 0) message.tool_calls = toolCalls;

  const rawUsage = isRec(j.usage) ? j.usage : {};
  const inTok = num(rawUsage.input_tokens) ?? 0;
  const outTok = num(rawUsage.output_tokens) ?? 0;
  const cacheRead = num(rawUsage.cache_read_input_tokens);

  const usage: Rec = { prompt_tokens: inTok, completion_tokens: outTok, total_tokens: inTok + outTok };
  if (cacheRead !== undefined) usage.prompt_tokens_details = { cached_tokens: cacheRead };

  return {
    id: toAnthropicId(j.id, 'chatcmpl'),
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: str(j.model) ?? opts.model,
    choices: [
      {
        index: 0,
        message,
        finish_reason: mapFinishReasonAnthropic(j.stop_reason),
      },
    ],
    usage,
  };
}

/**
 * Anthropic SSE 流 → OpenAI SSE 流（含结尾的 `data: [DONE]`）。
 */
export function anthropicToOpenAIStream(
  upstream: ReadableStream<Uint8Array>,
  opts: { model: string; onUsage?: (u: Usage) => void },
): ReadableStream<Uint8Array> {
  return streamFrom(convertStream());

  async function* convertStream(): AsyncGenerator<Uint8Array> {
    const id = toAnthropicId(undefined, 'chatcmpl');
    const created = Math.floor(Date.now() / 1000);
    let model = opts.model;
    let roleSent = false;
    let finishReason = 'stop';
    let usage: Usage | undefined;
    let sawError: string | undefined;
    /** Anthropic content block index → OpenAI tool_calls index */
    const toolIndex = new Map<number, number>();
    let nextToolIndex = 0;

    const emit = (delta: Rec, finish: string | null = null): Uint8Array =>
      sseBytes(undefined, {
        id,
        object: 'chat.completion.chunk',
        created,
        model,
        choices: [{ index: 0, delta, finish_reason: finish }],
      });

    try {
      for await (const chunk of parseSse(upstream)) {
        let obj: Rec;
        try {
          const parsed = JSON.parse(chunk.data);
          if (!isRec(parsed)) continue;
          obj = parsed;
        } catch {
          continue;
        }

        const type = str(obj.type) ?? chunk.event;

        if (obj.error !== undefined || type === 'error') {
          const e = isRec(obj.error) ? obj.error : obj;
          sawError = str(e.message) ?? 'upstream error';
          yield sseBytes(undefined, { error: { message: sawError, type: 'api_error' } });
          yield sseBytes(undefined, '[DONE]');
          return;
        }

        if (type === 'message_start') {
          const msg = isRec(obj.message) ? obj.message : {};
          if (typeof msg.model === 'string') model = msg.model;
          const u = usageFromAnthropic(msg.usage);
          if (u) {
            usage = mergeUsage(usage, u);
            opts.onUsage?.(u);
          }
          if (!roleSent) {
            roleSent = true;
            yield emit({ role: 'assistant', content: '' });
          }
          continue;
        }

        if (type === 'content_block_start') {
          const idx = num(obj.index) ?? 0;
          const block = isRec(obj.content_block) ? obj.content_block : {};
          if (block.type === 'tool_use') {
            const oi = nextToolIndex;
            nextToolIndex += 1;
            toolIndex.set(idx, oi);
            yield emit({
              tool_calls: [
                {
                  index: oi,
                  id: str(block.id) ?? `call_juhe${oi}`,
                  type: 'function',
                  function: { name: str(block.name) ?? '', arguments: '' },
                },
              ],
            });
          }
          continue;
        }

        if (type === 'content_block_delta') {
          const idx = num(obj.index) ?? 0;
          const delta = isRec(obj.delta) ? obj.delta : {};
          if (delta.type === 'text_delta' && typeof delta.text === 'string') {
            yield emit({ content: delta.text });
          } else if (delta.type === 'input_json_delta') {
            const oi = toolIndex.get(idx);
            if (oi !== undefined) {
              yield emit({
                tool_calls: [
                  {
                    index: oi,
                    function: { arguments: str(delta.partial_json) ?? '' },
                  },
                ],
              });
            }
          }
          continue;
        }

        if (type === 'message_delta') {
          const delta = isRec(obj.delta) ? obj.delta : {};
          finishReason = mapFinishReasonAnthropic(delta.stop_reason);
          const u = usageFromAnthropic(obj.usage);
          if (u) {
            usage = mergeUsage(usage, u);
            opts.onUsage?.(u);
          }
          continue;
        }

        if (type === 'message_stop') {
          continue;
        }
      }
    } catch {
      sawError = sawError ?? 'upstream stream interrupted';
    }

    if (sawError) {
      yield sseBytes(undefined, { error: { message: sawError, type: 'api_error' } });
      yield sseBytes(undefined, '[DONE]');
      return;
    }

    if (!roleSent) {
      roleSent = true;
      yield emit({ role: 'assistant', content: '' });
    }
    yield emit({}, finishReason);

    const inTok = usage?.inputTokens ?? 0;
    const outTok = usage?.outputTokens ?? 0;
    yield sseBytes(undefined, {
      id,
      object: 'chat.completion.chunk',
      created,
      model,
      choices: [],
      usage: { prompt_tokens: inTok, completion_tokens: outTok, total_tokens: inTok + outTok },
    });
    yield sseBytes(undefined, '[DONE]');
  }
}

/** 导出给测试用：内部事件分片切分。 */
export function splitSsePayload(bytes: string): Array<{ event: string; data: string }> {
  const out: Array<{ event: string; data: string }> = [];
  for (const raw of bytes.split('\n\n')) {
    const block = raw.trim();
    if (!block) continue;
    let event = '';
    const data: string[] = [];
    for (const line of block.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) data.push(line.slice(5).trim());
    }
    out.push({ event, data: data.join('\n') });
  }
  return out;
}

/** 仅供测试：把 SseChunk 转成可读对象。 */
export function describeChunk(c: SseChunk): Rec {
  return { event: c.event, data: c.data };
}
