/**
 * 聚盒 (juhe) — 入口为 Anthropic 方言的 adapter（Claude Code 走这条）。
 */

import type { Adapter, BuildContext, BuiltRequest, ProviderConfig, WrapContext } from '../types.ts';
import { joinUrl, withDialect } from '../config.ts';
import {
  anthropicToOpenAIRequest,
  openAIToAnthropicError,
  openAIToAnthropicResponse,
  openAIToAnthropicStream,
} from '../convert/anthropic-openai.ts';
import {
  chatToResponsesRequest,
  responsesErrorToChat,
  responsesToChatResponse,
  responsesToChatStream,
} from '../convert/responses-openai.ts';
import {
  errorResponse,
  extractUpstreamMessage,
  jsonResponse,
  safeJson,
  sseHeaders,
  synthesizeAnthropicSse,
  upstreamHeaders,
} from './shared.ts';

type Rec = Record<string, unknown>;

const PATHS = new Set(['/v1/messages', '/v1/messages/count_tokens']);

function isRec(v: unknown): v is Rec {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function withModel(body: unknown, model: string): Rec {
  const out: Rec = isRec(body) ? { ...body } : {};
  out.model = model;
  return out;
}

/** 粗略的本地 token 估算：上游没有 count_tokens 端点时的兜底。 */
function estimateInputTokens(body: unknown): number {
  const b = isRec(body) ? body : {};
  let chars = 0;
  const walk = (v: unknown, depth: number): void => {
    if (depth > 6 || v === null || v === undefined) return;
    if (typeof v === 'string') {
      chars += v.length;
      return;
    }
    if (Array.isArray(v)) {
      for (const x of v) walk(x, depth + 1);
      return;
    }
    if (typeof v === 'object') {
      for (const [k, x] of Object.entries(v as Rec)) {
        // 图片 base64 与模型名不该计入
        if (k === 'data' || k === 'model' || k === 'type') continue;
        walk(x, depth + 1);
      }
    }
  };
  walk(b.system, 0);
  walk(b.messages, 0);
  walk(b.tools, 0);
  // 中英混排下约 3.2 字符/token
  return Math.max(1, Math.round(chars / 3.2));
}

export const anthropicAdapter: Adapter = {
  id: 'anthropic',

  supports(path: string): boolean {
    return PATHS.has(path);
  },

  local(ctx: BuildContext, providers: ProviderConfig[]): Response | undefined {
    // 所有候选都是 openai 方言时，count_tokens 没有对应端点可转发，本地估算。
    if (
      ctx.path === '/v1/messages/count_tokens' &&
      providers.length > 0 &&
      providers.every((p) => p.type === 'openai')
    ) {
      return jsonResponse({ input_tokens: estimateInputTokens(ctx.body) });
    }
    return undefined;
  },

  build(rawCtx: BuildContext): BuiltRequest {
    // 站级 type 只是默认值；同一台站可能对 A 模型开 chat、对 B 模型只开 responses。
    // 这里把 provider 换成一个「方言已按模型解析」的视图，下面的逻辑就不用关心来源。
    const ctx: BuildContext = { ...rawCtx, provider: withDialect(rawCtx.provider, rawCtx.model) };
    if (ctx.provider.type === 'responses') {
      // 两跳：anthropic → chat → responses。
      // 复用手写并已测过的 anthropic↔chat 转换，比为 responses 再写一套
      // anthropic 直转要安全得多。
      const body = chatToResponsesRequest(anthropicToOpenAIRequest(ctx.body));
      body.model = ctx.model;
      if (ctx.stream) body.stream = true;
      return {
        url: joinUrl(ctx.provider.baseUrl, ctx.provider.responsesPath ?? '/v1/responses'),
        method: 'POST',
        headers: upstreamHeaders(ctx.provider, ctx.headers, { json: true, stream: ctx.stream }),
        body: JSON.stringify(body),
      };
    }

    if (ctx.provider.type === 'openai') {
      const body = anthropicToOpenAIRequest(ctx.body);
      body.model = ctx.model;
      if (ctx.stream) {
        body.stream = true;
        if (ctx.provider.streamUsage !== false && body.stream_options === undefined) {
          body.stream_options = { include_usage: true };
        }
      }
      return {
        url: joinUrl(ctx.provider.baseUrl, '/v1/chat/completions'),
        method: 'POST',
        headers: upstreamHeaders(ctx.provider, ctx.headers, { json: true, stream: ctx.stream }),
        body: JSON.stringify(body),
      };
    }

    // 同协议：只重写模型名，其余原样转发（含 thinking / cache_control / beta 头）。
    return {
      url: joinUrl(ctx.provider.baseUrl, ctx.path),
      method: 'POST',
      headers: upstreamHeaders(ctx.provider, ctx.headers, { json: true, stream: ctx.stream }),
      body: JSON.stringify(withModel(ctx.body, ctx.model)),
    };
  },

  wrap(res: Response, rawCtx: WrapContext): Response | Promise<Response> {
    const ctx: WrapContext = { ...rawCtx, provider: withDialect(rawCtx.provider, rawCtx.model) };
    if (ctx.provider.type === ctx.protocol) return res; // identity → 字节透传
    if (ctx.provider.type === 'responses') return fromResponses(res, ctx);
    return toAnthropicDialect(res, ctx);
  },
};

/** responses 响应 → anthropic。同样是两跳：responses → chat → anthropic。 */
async function fromResponses(res: Response, ctx: WrapContext): Promise<Response> {
  const ct = res.headers.get('content-type') ?? '';

  if (res.status >= 400) {
    const text = await res.text().catch(() => '');
    const parsed = safeJson(text);
    const chatErr = responsesErrorToChat(res.status, parsed === undefined ? text : parsed);
    return jsonResponse(openAIToAnthropicError(res.status, chatErr), res.status);
  }

  if (ctx.stream) {
    if (res.body && ct.includes('text/event-stream')) {
      const chat = responsesToChatStream(res.body, { model: ctx.model });
      return new Response(openAIToAnthropicStream(chat, { model: ctx.model }), {
        status: 200,
        headers: sseHeaders('anthropic'),
      });
    }
    const text = await res.text().catch(() => '');
    const json = safeJson(text);
    if (json === undefined) {
      return errorResponse(
        502,
        `上游返回了非预期内容（${ct || 'unknown content-type'}）：${text.trim().slice(0, 200)}`,
        'anthropic',
      );
    }
    const chat = responsesToChatResponse(json, { model: ctx.model });
    return new Response(synthesizeAnthropicSse(openAIToAnthropicResponse(chat, { model: ctx.model })), {
      status: 200,
      headers: sseHeaders('anthropic'),
    });
  }

  const text = await res.text().catch(() => '');
  const json = safeJson(text);
  if (json === undefined) {
    return errorResponse(
      502,
      `上游返回了非 JSON 内容（${ct || 'unknown content-type'}）：${text.trim().slice(0, 200)}`,
      'anthropic',
    );
  }
  return jsonResponse(
    openAIToAnthropicResponse(responsesToChatResponse(json, { model: ctx.model }), {
      model: ctx.model,
    }),
  );
}

async function toAnthropicDialect(res: Response, ctx: WrapContext): Promise<Response> {
  const ct = res.headers.get('content-type') ?? '';

  if (res.status >= 400) {
    const text = await res.text().catch(() => '');
    const parsed = safeJson(text);
    const message = extractUpstreamMessage(res.status, text, ct);
    return jsonResponse(
      openAIToAnthropicError(res.status, parsed ?? message),
      res.status,
    );
  }

  if (ctx.stream) {
    if (res.body && ct.includes('text/event-stream')) {
      return new Response(openAIToAnthropicStream(res.body, { model: ctx.model }), {
        status: 200,
        headers: sseHeaders('anthropic'),
      });
    }
    // 上游无视 stream 回了完整 JSON → 补一个合法事件流给客户端
    const text = await res.text().catch(() => '');
    const json = safeJson(text);
    if (json === undefined) {
      return errorResponse(
        502,
        `上游返回了非预期内容（${ct || 'unknown content-type'}）：${text.trim().slice(0, 200)}`,
        'anthropic',
      );
    }
    const message = openAIToAnthropicResponse(json, { model: ctx.model });
    return new Response(synthesizeAnthropicSse(message), {
      status: 200,
      headers: sseHeaders('anthropic'),
    });
  }

  const text = await res.text().catch(() => '');
  const json = safeJson(text);
  if (json === undefined) {
    return errorResponse(
      502,
      `上游返回了非 JSON 内容（${ct || 'unknown content-type'}）：${text.trim().slice(0, 200)}`,
      'anthropic',
    );
  }
  return jsonResponse(openAIToAnthropicResponse(json, { model: ctx.model }));
}
