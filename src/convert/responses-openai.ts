/**
 * 聚盒 (juhe) — OpenAI Responses API ⇄ Chat Completions 双向转换。
 *
 * 存在的理由：有些上游已经停用了 `/v1/chat/completions`（实测报文
 * `本站已停用 /v1/chat/completions 接口，请改用 /v1/responses`），只留 Responses。
 * 而绝大多数客户端（以及 Claude Code）只会说 chat。这份转换器把两边接上。
 *
 * Responses 不是 chat 的小改，三处根本差异：
 *   请求体   `input` 条目数组（message / function_call / function_call_output）
 *            + 顶层 `instructions`，而不是 `messages`
 *   工具定义 扁平的 `{type:'function', name, description, parameters}`
 *            ，不是 chat 的 `{type:'function', function:{...}}`
 *   流式     语义事件（`response.output_text.delta` 等），不是 delta 分片
 *   工具结果 字段叫 `call_id` 而不是 `id`
 *
 * 与 anthropic-openai.ts 同样的约定：畸形输入一律兜底，绝不抛异常。
 */

import { parseSse, sseBytes, streamFrom } from '../sse.ts';
import type { Usage } from '../types.ts';
import { mergeUsage, usageFromOpenAI } from '../meter.ts';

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

function toChatId(raw: unknown): string {
  const s = str(raw) ?? '';
  if (s.startsWith('chatcmpl')) return s;
  const clean = s.replace(/[^A-Za-z0-9]/g, '').slice(0, 40);
  if (clean) return `chatcmpl_${clean}`;
  seq += 1;
  return `chatcmpl_juhe${Date.now().toString(36)}${seq.toString(36)}`;
}

/** 把 chat 的 content（字符串或分片数组）压成纯文本。 */
function textOf(content: unknown): string {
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

/** chat 的 user content → responses 的输入内容条目。 */
function contentToInput(content: unknown): Rec[] {
  if (typeof content === 'string') {
    return content.length > 0 ? [{ type: 'input_text', text: content }] : [];
  }
  const out: Rec[] = [];
  for (const p of recs(content)) {
    if (p.type === 'text' && typeof p.text === 'string') {
      out.push({ type: 'input_text', text: p.text });
    } else if (p.type === 'image_url') {
      const iu = isRec(p.image_url) ? p.image_url : {};
      if (typeof iu.url === 'string') out.push({ type: 'input_image', image_url: iu.url });
    }
  }
  return out;
}

/** responses 的 usage → chat 的 usage。 */
function chatUsage(raw: unknown): Rec {
  const r = isRec(raw) ? raw : {};
  const u = usageFromOpenAI(raw);
  const inTok = u?.inputTokens ?? 0;
  const outTok = u?.outputTokens ?? 0;
  const total = num(r.total_tokens) ?? inTok + outTok;
  const out: Rec = { prompt_tokens: inTok, completion_tokens: outTok, total_tokens: total };
  if (u?.cacheReadTokens !== undefined) {
    out.prompt_tokens_details = { cached_tokens: u.cacheReadTokens };
  }
  return out;
}

/** responses 的收尾状态 → chat 的 finish_reason。 */
function finishFrom(resp: Rec, hasTools: boolean): string {
  if (hasTools) return 'tool_calls';
  if (resp.status === 'incomplete') {
    // 无论具体原因，chat 侧只有 length 能表达「没说完」
    return 'length';
  }
  return 'stop';
}

/* ================================================================== *
 * 方向一：chat 请求 → responses 请求
 * ================================================================== */

export function chatToResponsesRequest(chat: unknown): Rec {
  const c = isRec(chat) ? chat : {};
  const out: Rec = {};
  const input: Rec[] = [];
  const instructions: string[] = [];

  for (const m of recs(c.messages)) {
    const role = str(m.role) ?? 'user';

    if (role === 'system' || role === 'developer') {
      // responses 没有 system 消息，系统提示走顶层 instructions
      const t = textOf(m.content);
      if (t) instructions.push(t);
      continue;
    }

    if (role === 'tool') {
      input.push({
        type: 'function_call_output',
        call_id: str(m.tool_call_id) ?? '',
        output: textOf(m.content),
      });
      continue;
    }

    if (role === 'assistant') {
      const t = textOf(m.content);
      if (t) {
        input.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: t }] });
      }
      for (const tc of recs(m.tool_calls)) {
        const fn = isRec(tc.function) ? tc.function : {};
        input.push({
          type: 'function_call',
          call_id: str(tc.id) ?? '', // 注意：responses 用的是 call_id
          name: str(fn.name) ?? '',
          arguments: str(fn.arguments) ?? '{}',
        });
      }
      continue;
    }

    const content = contentToInput(m.content);
    if (content.length > 0) input.push({ type: 'message', role: 'user', content });
  }

  if (instructions.length > 0) out.instructions = instructions.join('\n\n');
  // 空 input 会被上游拒掉，兜一个空 user 回合
  out.input =
    input.length > 0 ? input : [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: '' }] }];

  const maxOut = num(c.max_output_tokens) ?? num(c.max_tokens) ?? num(c.max_completion_tokens);
  if (maxOut !== undefined) out.max_output_tokens = maxOut;
  if (num(c.temperature) !== undefined) out.temperature = c.temperature;
  if (num(c.top_p) !== undefined) out.top_p = c.top_p;
  if (c.stream === true) out.stream = true;
  if (typeof c.model === 'string') out.model = c.model;

  const tools: Rec[] = [];
  for (const t of recs(c.tools)) {
    if (t.type === 'function' && isRec(t.function)) {
      const fn = t.function;
      const tool: Rec = { type: 'function', name: str(fn.name) ?? '' };
      if (typeof fn.description === 'string') tool.description = fn.description;
      tool.parameters = isRec(fn.parameters) ? fn.parameters : { type: 'object', properties: {} };
      tools.push(tool);
    } else if (typeof t.name === 'string') {
      // 已经是扁平形状，原样收下
      const tool: Rec = { type: 'function', name: t.name };
      if (typeof t.description === 'string') tool.description = t.description;
      tool.parameters = isRec(t.parameters)
        ? t.parameters
        : isRec(t.input_schema)
          ? t.input_schema
          : { type: 'object', properties: {} };
      tools.push(tool);
    }
  }
  if (tools.length > 0) out.tools = tools;

  const tc = c.tool_choice;
  if (tc === 'auto' || tc === 'required' || tc === 'none') {
    out.tool_choice = tc;
  } else if (isRec(tc) && tc.type === 'function') {
    const nested = isRec(tc.function) ? tc.function : tc;
    if (typeof nested.name === 'string') out.tool_choice = { type: 'function', name: nested.name };
  }

  // stop / n / presence_penalty / frequency_penalty / logit_bias / user 等
  // responses 不认这些字段，一律丢弃 —— 硬塞只会换来 400。
  return out;
}

/* ================================================================== *
 * 方向二：responses 响应 → chat 响应
 * ================================================================== */

export function responsesToChatResponse(json: unknown, opts: { model: string }): Rec {
  const j = isRec(json) ? json : {};
  const texts: string[] = [];
  const toolCalls: Rec[] = [];

  for (const item of recs(j.output)) {
    if (item.type === 'message') {
      for (const part of recs(item.content)) {
        if (part.type === 'output_text' && typeof part.text === 'string') texts.push(part.text);
        else if (part.type === 'refusal' && typeof part.refusal === 'string') texts.push(part.refusal);
      }
      continue;
    }
    if (item.type === 'function_call') {
      toolCalls.push({
        id: str(item.call_id) ?? `call_juhe${toolCalls.length}`,
        type: 'function',
        function: {
          name: str(item.name) ?? '',
          arguments: str(item.arguments) ?? '{}',
        },
      });
    }
    // reasoning 及其它未知 item 类型：跳过
  }

  const message: Rec = { role: 'assistant', content: texts.join('') };
  if (toolCalls.length > 0) message.tool_calls = toolCalls;

  return {
    id: toChatId(j.id),
    object: 'chat.completion',
    created: num(j.created_at) ?? Math.floor(Date.now() / 1000),
    model: str(j.model) ?? opts.model,
    choices: [
      {
        index: 0,
        message,
        finish_reason: finishFrom(j, toolCalls.length > 0),
      },
    ],
    usage: chatUsage(j.usage),
  };
}

export function responsesErrorToChat(status: number, json: unknown): Rec {
  let message: string | undefined;
  if (isRec(json)) {
    const err = isRec(json.error) ? json.error : undefined;
    if (err) {
      message = str(err.message) ?? str(err.type) ?? str(err.code);
      if (!message) message = JSON.stringify(err).slice(0, 300);
    } else {
      message = str(json.message);
      const resp = isRec(json.response) ? json.response : undefined;
      const rerr = resp && isRec(resp.error) ? resp.error : undefined;
      if (!message && rerr) message = str(rerr.message) ?? str(rerr.code);
    }
  } else if (typeof json === 'string' && json.trim()) {
    message = json.trim().slice(0, 300);
  }
  if (!message) message = `upstream error (HTTP ${status})`;

  const type =
    status === 401 || status === 403
      ? 'authentication_error'
      : status === 429
        ? 'rate_limit_error'
        : status === 400 || status === 404 || status === 422
          ? 'invalid_request_error'
          : 'api_error';

  return { error: { message: message.slice(0, 400), type, code: status } };
}

/* ================================================================== *
 * 流式：responses SSE → chat SSE
 * ================================================================== */

export function responsesToChatStream(
  upstream: ReadableStream<Uint8Array>,
  opts: { model: string; onUsage?: (u: Usage) => void },
): ReadableStream<Uint8Array> {
  return streamFrom(convert());

  async function* convert(): AsyncGenerator<Uint8Array> {
    let id = toChatId(undefined);
    let created = Math.floor(Date.now() / 1000);
    let model = opts.model;
    let roleSent = false;
    let sawTool = false;
    /** responses 的 output_index → chat 的 tool_calls index */
    const toolIndex = new Map<number, number>();
    let nextToolIndex = 0;
    let finish: string | null = null;
    let usage: Usage | undefined;

    const emit = (delta: Rec, fr: string | null = null): Uint8Array =>
      sseBytes(undefined, {
        id,
        object: 'chat.completion.chunk',
        created,
        model,
        choices: [{ index: 0, delta, finish_reason: fr }],
      });

    /** 角色分片只在最前面发一次 —— 不论是哪个事件先到。 */
    function* role(): Generator<Uint8Array> {
      if (roleSent) return;
      roleSent = true;
      yield emit({ role: 'assistant', content: '' });
    }

    const takeUsage = (raw: unknown): void => {
      const u = usageFromOpenAI(raw);
      if (!u) return;
      usage = mergeUsage(usage, u);
      opts.onUsage?.(u);
    };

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

        const type = str(obj.type) ?? chunk.event ?? '';

        // ---- 失败：error / response.failed 都要转成一条错误分片并收尾
        if (type === 'error' || type === 'response.failed' || obj.error !== undefined) {
          const resp = isRec(obj.response) ? obj.response : undefined;
          const e = isRec(obj.error)
            ? obj.error
            : resp && isRec(resp.error)
              ? resp.error
              : obj;
          const msg = str(e.message) ?? str(e.code) ?? 'upstream error';
          yield sseBytes(undefined, { error: { message: msg, type: 'api_error' } });
          yield sseBytes(undefined, '[DONE]');
          return;
        }

        if (type === 'response.created') {
          const r = isRec(obj.response) ? obj.response : {};
          if (typeof r.id === 'string') id = toChatId(r.id);
          if (typeof r.model === 'string') model = r.model;
          if (num(r.created_at) !== undefined) created = r.created_at as number;
          takeUsage(r.usage);
          yield* role();
          continue;
        }

        if (type === 'response.output_item.added') {
          const item = isRec(obj.item) ? obj.item : {};
          const oi = num(obj.output_index) ?? 0;
          if (item.type === 'function_call') {
            sawTool = true;
            let ti = toolIndex.get(oi);
            if (ti === undefined) {
              // 按 output_index 分配 chat 的 tool_calls index，并行调用才不会串到一起
              ti = nextToolIndex;
              nextToolIndex += 1;
              toolIndex.set(oi, ti);
            }
            yield* role();
            yield emit({
              tool_calls: [
                {
                  index: ti,
                  id: str(item.call_id) ?? `call_juhe${ti}`,
                  type: 'function',
                  function: { name: str(item.name) ?? '', arguments: '' },
                },
              ],
            });
          }
          continue;
        }

        if (type === 'response.output_text.delta' || type === 'response.refusal.delta') {
          const d = str(obj.delta) ?? '';
          if (d.length > 0) {
            yield* role();
            yield emit({ content: d });
          }
          continue;
        }

        if (type === 'response.function_call_arguments.delta') {
          const oi = num(obj.output_index) ?? 0;
          let ti = toolIndex.get(oi);
          if (ti === undefined) {
            ti = nextToolIndex;
            nextToolIndex += 1;
            toolIndex.set(oi, ti);
            sawTool = true;
          }
          const d = str(obj.delta) ?? '';
          if (d.length > 0) {
            yield* role();
            yield emit({ tool_calls: [{ index: ti, function: { arguments: d } }] });
          }
          continue;
        }

        // 推理摘要：chat 没有对应位置，丢弃（丢弃推理内容优于产出非法结构）
        if (
          type === 'response.reasoning_summary_text.delta' ||
          type === 'response.reasoning_text.delta' ||
          type === 'response.reasoning_summary_part.added'
        ) {
          continue;
        }

        if (type === 'response.completed') {
          const r = isRec(obj.response) ? obj.response : {};
          if (typeof r.id === 'string') id = toChatId(r.id);
          if (typeof r.model === 'string') model = r.model;
          takeUsage(r.usage);
          finish = finishFrom(r, sawTool);
          continue;
        }

        // 其余语义事件（in_progress / output_item.done / content_part.* …）忽略
      }
    } catch {
      // 上游中途断流：不抛，尽量把流收尾，避免客户端挂死
    }

    yield* role();
    yield emit({}, finish ?? (sawTool ? 'tool_calls' : 'stop'));

    if (usage) {
      const inTok = usage.inputTokens ?? 0;
      const outTok = usage.outputTokens ?? 0;
      yield sseBytes(undefined, {
        id,
        object: 'chat.completion.chunk',
        created,
        model,
        choices: [],
        usage: { prompt_tokens: inTok, completion_tokens: outTok, total_tokens: inTok + outTok },
      });
    }
    yield sseBytes(undefined, '[DONE]');
  }
}

