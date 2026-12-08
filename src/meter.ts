/**
 * 聚盒 (juhe) — 用量与错误旁路提取。
 *
 * 这里只在**已经发往客户端的字节**上做只读观测，绝不改写数据流。
 * 之所以能这样做：passthrough 时客户端看到的字节与上游一致，
 * 因此这里看到的协议永远等于**入口协议**。
 */

import type { SseChunk } from './sse.ts';
import type { Usage, WireProtocol } from './types.ts';

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function pick(obj: Record<string, unknown>, ...keys: string[]): unknown {
  for (const k of keys) {
    if (obj[k] !== undefined) return obj[k];
  }
  return undefined;
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
}

/** 从 OpenAI 风格的 usage 对象提取。 */
export function usageFromOpenAI(raw: unknown): Usage | undefined {
  const u = asRecord(raw);
  if (!u) return undefined;
  const input = num(pick(u, 'prompt_tokens', 'input_tokens'));
  const output = num(pick(u, 'completion_tokens', 'output_tokens'));
  const details = asRecord(pick(u, 'prompt_tokens_details', 'input_tokens_details'));
  const cacheRead = details ? num(pick(details, 'cached_tokens', 'cache_read_tokens')) : undefined;
  if (input === undefined && output === undefined && cacheRead === undefined) return undefined;
  const out: Usage = {};
  if (input !== undefined) out.inputTokens = input;
  if (output !== undefined) out.outputTokens = output;
  if (cacheRead !== undefined) out.cacheReadTokens = cacheRead;
  return out;
}

/** 从 Anthropic 风格的 usage 对象提取。 */
export function usageFromAnthropic(raw: unknown): Usage | undefined {
  const u = asRecord(raw);
  if (!u) return undefined;
  const input = num(pick(u, 'input_tokens'));
  const output = num(pick(u, 'output_tokens'));
  const cacheRead = num(pick(u, 'cache_read_input_tokens'));
  const cacheWrite = num(pick(u, 'cache_creation_input_tokens'));
  if (
    input === undefined &&
    output === undefined &&
    cacheRead === undefined &&
    cacheWrite === undefined
  ) {
    return undefined;
  }
  const out: Usage = {};
  if (input !== undefined) out.inputTokens = input;
  if (output !== undefined) out.outputTokens = output;
  if (cacheRead !== undefined) out.cacheReadTokens = cacheRead;
  if (cacheWrite !== undefined) out.cacheWriteTokens = cacheWrite;
  return out;
}

export function mergeUsage(a: Usage | undefined, b: Usage | undefined): Usage | undefined {
  if (!a) return b;
  if (!b) return a;
  const out: Usage = { ...a };
  for (const k of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'] as const) {
    const bv = b[k];
    // output 是累进的，取更完整的一方；其余取最后一次出现的非空值。
    if (bv !== undefined) out[k] = k === 'outputTokens' ? Math.max(out[k] ?? 0, bv) : bv;
  }
  return out;
}

export interface MeterResult {
  usage?: Usage;
  error?: string;
  events: number;
}

/**
 * 流式旁路计量器。喂入 tapSse 解析出的事件，产出可选的 usage 与上游错误。
 * 完全容错：任何解析失败都只是静默忽略。
 */
export class StreamMeter {
  #protocol: WireProtocol;
  #usage?: Usage;
  #error?: string;
  #events = 0;

  constructor(protocol: WireProtocol) {
    this.#protocol = protocol;
  }

  onChunk(chunk: SseChunk): void {
    this.#events += 1;
    if (chunk.data === '[DONE]') return;
    let obj: Record<string, unknown> | undefined;
    try {
      obj = asRecord(JSON.parse(chunk.data));
    } catch {
      return;
    }
    if (!obj) return;

    if (this.#protocol === 'anthropic') {
      const type = typeof obj.type === 'string' ? obj.type : chunk.event;
      const msg = asRecord(obj.message);
      if (msg) {
        const u = usageFromAnthropic(msg.usage);
        if (u) this.#usage = mergeUsage(this.#usage, u);
      }
      const u = usageFromAnthropic(obj.usage);
      if (u) this.#usage = mergeUsage(this.#usage, u);
      if (type === 'error' || chunk.event === 'error') {
        const err = asRecord(obj.error);
        this.#error = (err && typeof err.message === 'string' && err.message) || 'upstream error';
      }
      return;
    }

    // openai
    const u = usageFromOpenAI(obj.usage);
    if (u) this.#usage = mergeUsage(this.#usage, u);
    const err = asRecord(obj.error);
    if (err) {
      this.#error = (typeof err.message === 'string' && err.message) || 'upstream error';
    }
  }

  result(): MeterResult {
    const out: MeterResult = { events: this.#events };
    if (this.#usage) out.usage = this.#usage;
    if (this.#error) out.error = this.#error;
    return out;
  }
}

/** 非流式响应体的用量提取。 */
export function usageFromJson(protocol: WireProtocol, body: unknown): Usage | undefined {
  const obj = asRecord(body);
  if (!obj) return undefined;
  if (protocol === 'anthropic') return usageFromAnthropic(obj.usage);
  return usageFromOpenAI(obj.usage);
}

/** 判断响应体是否是一个上游错误（含 200 却返回错误对象的中转站）。 */
export function errorMessageFromJson(body: unknown): string | undefined {
  const obj = asRecord(body);
  if (!obj) return undefined;
  const err = asRecord(obj.error);
  if (err) {
    return (typeof err.message === 'string' && err.message) || JSON.stringify(err).slice(0, 300);
  }
  // Anthropic 错误体：{type:'error', error:{...}}
  if (obj.type === 'error') {
    return typeof obj.message === 'string' ? obj.message : 'upstream error';
  }
  return undefined;
}
