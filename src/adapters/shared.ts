/**
 * 聚盒 (juhe) — adapter 共用工具。
 */

import { sseBytes, streamFrom } from '../sse.ts';
import type { ProviderConfig, WireProtocol } from '../types.ts';

/** 转发给客户端时必须剥掉的逐跳头。content-length/encoding 由我们自己重算。 */
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'content-length',
  'content-encoding',
]);

export const VERSION = '0.1.0';

/** 从上游 Response 提取可安全转发给客户端的响应头。 */
export function forwardHeaders(res: Response): Record<string, string> {
  const out: Record<string, string> = {};
  res.headers.forEach((value, key) => {
    if (!HOP_BY_HOP.has(key.toLowerCase())) out[key] = value;
  });
  return out;
}

/** 组装上游请求头。 */
export function upstreamHeaders(
  provider: ProviderConfig,
  inbound: Headers,
  opts: { json: boolean; stream: boolean },
): Record<string, string> {
  // 一律用小写 key 收口：否则 "User-Agent" 与 "user-agent" 会同时躺在同一个对象里，
  // 到底哪个生效取决于序列化顺序 —— 这种 bug 没法排查。
  const h = new Map<string, string>();

  // ---- ① 网关推导出的默认值 ----
  if (opts.json) h.set('content-type', 'application/json');
  h.set('accept', opts.stream ? 'text/event-stream' : 'application/json');
  // 让上游别做压缩，旁路扫描与转发都更可预测
  h.set('accept-encoding', 'identity');

  // 尽量透传客户端的 UA：不少中转站按客户端指纹放行
  const inboundUa = inbound.get('user-agent');
  h.set('user-agent', inboundUa && inboundUa.length > 0 ? inboundUa : `juhe/${VERSION}`);

  const style = provider.authStyle ?? (provider.type === 'anthropic' ? 'x-api-key' : 'bearer');
  if (provider.apiKey) {
    if (style === 'bearer') h.set('authorization', `Bearer ${provider.apiKey}`);
    else if (style === 'x-api-key') h.set('x-api-key', provider.apiKey);
  }

  if (provider.type === 'anthropic') {
    h.set('anthropic-version', provider.anthropicVersion ?? '2023-06-01');
    const beta = inbound.get('anthropic-beta');
    if (beta) h.set('anthropic-beta', beta);
  }

  // ---- ② 配置里显式写的一律最后覆盖 ----
  // 显式配置必须赢过推导出的默认值。曾经的顺序反了（headers 先铺、UA 后盖），
  // 结果是「在面板里设了 User-Agent 却不生效」—— 对一个按 UA 放行的站来说，
  // 表现为一个毫无线索的 404。
  if (provider.userAgent) h.set('user-agent', provider.userAgent);
  for (const [k, v] of Object.entries(provider.headers ?? {})) {
    h.set(k.toLowerCase(), v);
  }

  return Object.fromEntries(h);
}

/** 安全 JSON 解析。 */
export function safeJson(text: string): unknown {
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** 把上游错误体里的可读信息抠出来。 */
export function extractUpstreamMessage(status: number, bodyText: string, ct: string): string {
  const parsed = safeJson(bodyText);
  if (parsed && typeof parsed === 'object') {
    const o = parsed as Record<string, unknown>;
    const err = o.error as Record<string, unknown> | undefined;
    if (err) {
      const m = err.message ?? err.type ?? err.code;
      if (typeof m === 'string' && m) return m;
      return JSON.stringify(err).slice(0, 300);
    }
    if (typeof o.message === 'string' && o.message) return o.message;
  }
  const trimmed = bodyText.trim();
  if (trimmed && !/^</.test(trimmed)) return trimmed.slice(0, 300);
  if (/^</.test(trimmed)) {
    return `upstream returned ${ct || 'HTML'} instead of JSON (HTTP ${status}) — 中转站可能已宕机或返回了网关错误页`;
  }
  return `HTTP ${status}`;
}

/** 构造一个符合指定方言的错误响应。 */
export function errorResponse(
  status: number,
  message: string,
  protocol: WireProtocol,
  extra?: Record<string, string>,
): Response {
  const type =
    status === 401 ? 'authentication_error' : status === 400 ? 'invalid_request_error' : 'api_error';
  const body =
    protocol === 'anthropic'
      ? { type: 'error', error: { type, message } }
      : { error: { message, type, code: status } };
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...(extra ?? {}) },
  });
}

/** 把错误信息渲染成一段 SSE 错误流（用于「已经开流了才出错」的场景）。 */
export function sseErrorStream(protocol: WireProtocol, message: string): ReadableStream<Uint8Array> {
  if (protocol === 'anthropic') {
    return streamFrom([
      sseBytes('error', { type: 'error', error: { type: 'api_error', message } }),
    ]);
  }
  return streamFrom([
    sseBytes(undefined, { error: { message, type: 'api_error', code: 500 } }),
    sseBytes(undefined, '[DONE]'),
  ]);
}

/**
 * 把一条完整的 OpenAI chat.completion 展开成合法的 SSE 分片序列。
 *
 * 用途与 synthesizeAnthropicSse 对称：上游无视 stream 回了完整 JSON 时兜底。
 */
export function synthesizeOpenAISse(
  completion: Record<string, unknown>,
  model: string,
): ReadableStream<Uint8Array> {
  const chunks: Uint8Array[] = [];
  const id = typeof completion.id === 'string' ? completion.id : 'chatcmpl_juhe';
  const created =
    typeof completion.created === 'number' ? completion.created : Math.floor(Date.now() / 1000);
  const choices = Array.isArray(completion.choices)
    ? (completion.choices as Record<string, unknown>[])
    : [];
  const choice = choices[0] ?? {};
  const message =
    choice.message && typeof choice.message === 'object'
      ? (choice.message as Record<string, unknown>)
      : {};

  const base = { id, object: 'chat.completion.chunk', created, model };

  chunks.push(
    sseBytes(undefined, {
      ...base,
      choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }],
    }),
  );

  if (typeof message.content === 'string' && message.content.length > 0) {
    chunks.push(
      sseBytes(undefined, {
        ...base,
        choices: [{ index: 0, delta: { content: message.content }, finish_reason: null }],
      }),
    );
  }

  const toolCalls = Array.isArray(message.tool_calls)
    ? (message.tool_calls as Record<string, unknown>[])
    : [];
  toolCalls.forEach((tc, index) => {
    const fn =
      tc.function && typeof tc.function === 'object'
        ? (tc.function as Record<string, unknown>)
        : {};
    chunks.push(
      sseBytes(undefined, {
        ...base,
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index,
                  id: tc.id,
                  type: 'function',
                  function: { name: fn.name, arguments: String(fn.arguments ?? '') },
                },
              ],
            },
            finish_reason: null,
          },
        ],
      }),
    );
  });

  chunks.push(
    sseBytes(undefined, {
      ...base,
      choices: [{ index: 0, delta: {}, finish_reason: choice.finish_reason ?? 'stop' }],
    }),
  );

  if (completion.usage !== undefined) {
    chunks.push(sseBytes(undefined, { ...base, choices: [], usage: completion.usage }));
  }
  chunks.push(sseBytes(undefined, '[DONE]'));

  return streamFrom(chunks);
}

/** 构造 JSON 响应。 */
export function jsonResponse(
  body: unknown,
  status = 200,
  extra?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...(extra ?? {}) },
  });
}

/** SSE 响应头。`x-accel-buffering: no` 让 nginx 类反代不要攒包。 */
export function sseHeaders(protocol: WireProtocol): Record<string, string> {
  void protocol;
  return {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  };
}

/** 把一条完整的 Anthropic message 展开成合法的 SSE 事件序列。
 *
 * 用途：有些中转站在请求了 stream 之后仍然回一个完整 JSON。
 * 直接把 JSON 丢给 Claude Code 会解析失败，这里补成一个标准事件流。
 */
export function synthesizeAnthropicSse(message: Record<string, unknown>): ReadableStream<Uint8Array> {
  const chunks: Uint8Array[] = [];
  const content = Array.isArray(message.content) ? (message.content as Record<string, unknown>[]) : [];
  const usage = (message.usage as Record<string, unknown> | undefined) ?? {};

  chunks.push(
    sseBytes('message_start', {
      type: 'message_start',
      message: {
        id: message.id ?? 'msg_juhe',
        type: 'message',
        role: 'assistant',
        model: message.model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: {
          input_tokens: typeof usage.input_tokens === 'number' ? usage.input_tokens : 0,
          output_tokens: 0,
        },
      },
    }),
  );

  content.forEach((block, index) => {
    const type = block.type;
    if (type === 'text') {
      chunks.push(
        sseBytes('content_block_start', {
          type: 'content_block_start',
          index,
          content_block: { type: 'text', text: '' },
        }),
        sseBytes('content_block_delta', {
          type: 'content_block_delta',
          index,
          delta: { type: 'text_delta', text: String(block.text ?? '') },
        }),
        sseBytes('content_block_stop', { type: 'content_block_stop', index }),
      );
      return;
    }
    if (type === 'tool_use') {
      chunks.push(
        sseBytes('content_block_start', {
          type: 'content_block_start',
          index,
          content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} },
        }),
        sseBytes('content_block_delta', {
          type: 'content_block_delta',
          index,
          delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input ?? {}) },
        }),
        sseBytes('content_block_stop', { type: 'content_block_stop', index }),
      );
      return;
    }
    if (type === 'thinking') {
      chunks.push(
        sseBytes('content_block_start', {
          type: 'content_block_start',
          index,
          content_block: { type: 'thinking', thinking: '' },
        }),
        sseBytes('content_block_delta', {
          type: 'content_block_delta',
          index,
          delta: { type: 'thinking_delta', thinking: String(block.thinking ?? '') },
        }),
        sseBytes('content_block_stop', { type: 'content_block_stop', index }),
      );
    }
    // 其它类型直接跳过
  });

  chunks.push(
    sseBytes('message_delta', {
      type: 'message_delta',
      delta: { stop_reason: message.stop_reason ?? 'end_turn', stop_sequence: null },
      usage: {
        output_tokens: typeof usage.output_tokens === 'number' ? usage.output_tokens : 0,
      },
    }),
    sseBytes('message_stop', { type: 'message_stop' }),
  );

  return streamFrom(chunks);
}

/** Anthropic 端的上游路径映射。 */
export function upstreamPathFor(
  inboundPath: string,
  providerType: WireProtocol,
  inboundProtocol: WireProtocol,
): string | undefined {
  if (providerType === inboundProtocol) return inboundPath;
  if (inboundProtocol === 'anthropic' && providerType === 'openai') {
    if (inboundPath === '/v1/messages') return '/v1/chat/completions';
    return undefined;
  }
  if (inboundProtocol === 'openai' && providerType === 'anthropic') {
    if (inboundPath === '/v1/chat/completions') return '/v1/messages';
    return undefined;
  }
  return undefined;
}
