/**
 * 聚盒 (juhe) — 入口为 OpenAI 方言的 adapter。
 *
 * 注意选择逻辑：adapter 是**按入口路径**选的（它负责产出入口方言的输出），
 * 内部再看 `provider.type` 决定要不要转换。同协议时 wrap 直接返回原响应，
 * 从而让响应体逐字节透传。
 */

import type { Adapter, BuildContext, BuiltRequest, WrapContext } from '../types.ts';
import { joinUrl, withDialect } from '../config.ts';
import {
  anthropicToOpenAIResponse,
  anthropicToOpenAIStream,
  openAIToAnthropicRequest,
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
  synthesizeOpenAISse,
  upstreamHeaders,
} from './shared.ts';

type Rec = Record<string, unknown>;

const PATHS = new Set([
  '/v1/chat/completions',
  '/v1/completions',
  '/v1/embeddings',
  '/v1/responses',
]);

function isRec(v: unknown): v is Rec {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * 上游能否把字节原样喂回去。
 *
 * 除了「方言相同」，还有一个特例：客户端本来就是 Responses 请求
 * （入口路径 /v1/responses），而上游是 responses 方言 —— 这时也是直通，
 * 千万别再转一次。
 */
function isPassthrough(providerType: string, protocol: string, path: string): boolean {
  if (providerType === protocol) return true;
  return providerType === 'responses' && path === '/v1/responses';
}

/** 同协议透传时唯一允许的改动：把模型名换成解析后的上游真名。 */
function withModel(body: unknown, model: string): Rec {
  const out: Rec = isRec(body) ? { ...body } : {};
  out.model = model;
  return out;
}

export const openaiAdapter: Adapter = {
  id: 'openai',

  supports(path: string): boolean {
    return PATHS.has(path);
  },

  build(rawCtx: BuildContext): BuiltRequest {
    // 站级 type 只是默认值；同一台站可能对 A 模型开 chat、对 B 模型只开 responses。
    // 这里把 provider 换成一个「方言已按模型解析」的视图，下面的逻辑就不用关心来源。
    const ctx: BuildContext = { ...rawCtx, provider: withDialect(rawCtx.provider, rawCtx.model) };
    if (ctx.provider.type === 'anthropic') {
      if (ctx.path !== '/v1/chat/completions') {
        throw new Error(
          `上游 ${ctx.provider.id} 是 anthropic 方言，无法承接 ${ctx.path}（没有对应端点）`,
        );
      }
      const body = openAIToAnthropicRequest(ctx.body);
      body.model = ctx.model;
      if (ctx.stream) body.stream = true;
      return {
        url: joinUrl(ctx.provider.baseUrl, '/v1/messages'),
        method: 'POST',
        headers: upstreamHeaders(ctx.provider, ctx.headers, { json: true, stream: ctx.stream }),
        body: JSON.stringify(body),
      };
    }

    if (ctx.provider.type === 'responses') {
      const url = joinUrl(ctx.provider.baseUrl, ctx.provider.responsesPath ?? '/v1/responses');
      // 客户端本来就是 responses 请求：只改模型名，其余原样
      if (ctx.path === '/v1/responses') {
        return {
          url,
          method: 'POST',
          headers: upstreamHeaders(ctx.provider, ctx.headers, { json: true, stream: ctx.stream }),
          body: JSON.stringify(withModel(ctx.body, ctx.model)),
        };
      }
      if (ctx.path !== '/v1/chat/completions') {
        throw new Error(
          `上游 ${ctx.provider.id} 是 responses 方言，无法承接 ${ctx.path}（没有对应端点）`,
        );
      }
      const body = chatToResponsesRequest(ctx.body);
      body.model = ctx.model;
      if (ctx.stream) body.stream = true;
      return {
        url,
        method: 'POST',
        headers: upstreamHeaders(ctx.provider, ctx.headers, { json: true, stream: ctx.stream }),
        body: JSON.stringify(body),
      };
    }

    const body = withModel(ctx.body, ctx.model);
    if (
      ctx.stream &&
      ctx.path === '/v1/chat/completions' &&
      ctx.provider.streamUsage !== false &&
      body.stream_options === undefined
    ) {
      // 让上游在流末尾补一个 usage 分片，否则流式请求无从计费。
      body.stream_options = { include_usage: true };
    }
    return {
      url: joinUrl(ctx.provider.baseUrl, ctx.path),
      method: 'POST',
      headers: upstreamHeaders(ctx.provider, ctx.headers, { json: true, stream: ctx.stream }),
      body: JSON.stringify(body),
    };
  },

  wrap(res: Response, rawCtx: WrapContext): Response | Promise<Response> {
    const ctx: WrapContext = { ...rawCtx, provider: withDialect(rawCtx.provider, rawCtx.model) };
    if (isPassthrough(ctx.provider.type, ctx.protocol, ctx.path)) return res; // identity → 字节透传
    if (ctx.provider.type === 'responses') return fromResponses(res, ctx);
    return toOpenAIDialect(res, ctx);
  },
};

/** responses 响应 → chat/completions 响应。 */
async function fromResponses(res: Response, ctx: WrapContext): Promise<Response> {
  const ct = res.headers.get('content-type') ?? '';

  if (res.status >= 400) {
    const text = await res.text().catch(() => '');
    const parsed = safeJson(text);
    const body = responsesErrorToChat(res.status, parsed === undefined ? text : parsed);
    return jsonResponse(body, res.status);
  }

  if (ctx.stream) {
    if (res.body && ct.includes('text/event-stream')) {
      return new Response(responsesToChatStream(res.body, { model: ctx.model }), {
        status: 200,
        headers: sseHeaders('openai'),
      });
    }
    // 上游无视 stream 直接回了完整 JSON → 合成一个合法分片流
    const text = await res.text().catch(() => '');
    const json = safeJson(text);
    if (json === undefined) {
      return errorResponse(
        502,
        `上游返回了非预期内容（${ct || 'unknown content-type'}）：${text.trim().slice(0, 200)}`,
        'openai',
      );
    }
    return new Response(
      synthesizeOpenAISse(responsesToChatResponse(json, { model: ctx.model }), ctx.model),
      { status: 200, headers: sseHeaders('openai') },
    );
  }

  const text = await res.text().catch(() => '');
  const json = safeJson(text);
  if (json === undefined) {
    return errorResponse(
      502,
      `上游返回了非 JSON 内容（${ct || 'unknown content-type'}）：${text.trim().slice(0, 200)}`,
      'openai',
    );
  }
  return jsonResponse(responsesToChatResponse(json, { model: ctx.model }));
}

async function toOpenAIDialect(res: Response, ctx: WrapContext): Promise<Response> {
  const ct = res.headers.get('content-type') ?? '';

  if (res.status >= 400) {
    const text = await res.text().catch(() => '');
    const message = extractUpstreamMessage(res.status, text, ct);
    return errorResponse(res.status, message, 'openai');
  }

  if (ctx.stream) {
    if (res.body && ct.includes('text/event-stream')) {
      return new Response(anthropicToOpenAIStream(res.body, { model: ctx.model }), {
        status: 200,
        headers: sseHeaders('openai'),
      });
    }
    // 上游无视 stream 直接回了完整 JSON：合成一个合法的事件流，
    // 否则等着吃流式分片的客户端会直接解析失败。
    const text = await res.text().catch(() => '');
    const json = safeJson(text);
    if (json === undefined) {
      return errorResponse(
        502,
        `上游返回了非预期内容（${ct || 'unknown content-type'}）：${text.trim().slice(0, 200)}`,
        'openai',
      );
    }
    const completion = anthropicToOpenAIResponse(json, { model: ctx.model });
    return new Response(synthesizeOpenAISse(completion, ctx.model), {
      status: 200,
      headers: sseHeaders('openai'),
    });
  }

  const text = await res.text().catch(() => '');
  const json = safeJson(text);
  if (json === undefined) {
    return errorResponse(
      502,
      `上游返回了非 JSON 内容（${ct || 'unknown content-type'}）：${text.trim().slice(0, 200)}`,
      'openai',
    );
  }
  return jsonResponse(anthropicToOpenAIResponse(json, { model: ctx.model }));
}
