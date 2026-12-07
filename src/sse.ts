/**
 * 聚盒 (juhe) — Server-Sent Events 工具。冻结接口层，无业务依赖。
 *
 * 这里只做「解析 / 生成 / 旁路观测」，不做任何协议转换。
 * convert/ 与 adapters/ 都构建在这之上。
 */

/** 一个已解析的 SSE 事件。 */
export interface SseChunk {
  /** `event:` 字段；多数 OpenAI 响应没有，为空串。 */
  event: string;
  /** 多行 `data:` 以 `\n` 连接后的内容。 */
  data: string;
}

const CR = 13;
const LF = 10;

/**
 * 把一段字节流解析成 SSE 事件。
 *
 * 遵循 WHATWG 规范的关键点：
 *  - 行分隔符可为 `\n` / `\r\n` / `\r`
 *  - 空行 = 事件边界
 *  - `:` 开头为注释，忽略
 *  - 多行 `data:` 用 `\n` 连接
 *  - 无 `data:` 的事件不产生输出
 */
export async function* parseSse(
  stream: ReadableStream<Uint8Array>,
): AsyncGenerator<SseChunk> {
  const decoder = new TextDecoder();
  const reader = stream.getReader();
  let buf = '';
  let event = '';
  let data: string[] = [];

  const flush = (): SseChunk | undefined => {
    if (data.length === 0) {
      event = '';
      return undefined;
    }
    const chunk: SseChunk = { event, data: data.join('\n') };
    event = '';
    data = [];
    return chunk;
  };

  /** 消费 buf 里的所有完整行，返回是否产生了事件。 */
  const drainLines = (): SseChunk[] => {
    const out: SseChunk[] = [];
    let i = 0;
    while (i < buf.length) {
      const nl = buf.indexOf('\n', i);
      const cr = buf.indexOf('\r', i);
      let end = -1;
      let next = -1;
      if (cr >= 0 && (nl < 0 || cr < nl)) {
        end = cr;
        next = buf[cr + 1] === '\n' ? cr + 2 : cr + 1;
      } else if (nl >= 0) {
        end = nl;
        next = nl + 1;
      }
      if (end < 0) break;

      const line = buf.slice(i, end);
      i = next;

      if (line === '') {
        const c = flush();
        if (c) out.push(c);
        continue;
      }
      if (line.charCodeAt(0) === 58 /* ':' */) continue;

      const colon = line.indexOf(':');
      const field = colon < 0 ? line : line.slice(0, colon);
      let value = colon < 0 ? '' : line.slice(colon + 1);
      if (value.charCodeAt(0) === 32 /* ' ' */) value = value.slice(1);

      if (field === 'event') event = value;
      else if (field === 'data') data.push(value);
      // id / retry / 未知字段：本网关不需要，丢弃。
    }
    buf = buf.slice(i);
    return out;
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      for (const c of drainLines()) yield c;
    }
    buf += decoder.decode();
    for (const c of drainLines()) yield c;
    // 流结束：规范上未以空行收尾的最后一个事件同样有效。
    if (data.length > 0) {
      const c = flush();
      if (c) yield c;
    }
  } finally {
    reader.releaseLock();
  }
}

/** 生成一个 SSE 事件的字节表示。data 为对象时自动 JSON 序列化。 */
export function sseBytes(
  event: string | undefined,
  data: unknown,
): Uint8Array {
  const enc = new TextEncoder();
  const payload = typeof data === 'string' ? data : JSON.stringify(data);
  const head = event ? `event: ${event}\n` : '';
  return enc.encode(`${head}data: ${payload}\n\n`);
}

/** 生成一段普通文本的字节表示。 */
export function textBytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

/** 把若干字节块串成一个 ReadableStream。 */
export function streamFrom(
  chunks: Iterable<Uint8Array> | AsyncIterable<Uint8Array>,
): ReadableStream<Uint8Array> {
  const it = (Symbol.asyncIterator in (chunks as object)
    ? (chunks as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]()
    : (chunks as Iterable<Uint8Array>)[Symbol.iterator]()) as
    | AsyncIterator<Uint8Array>
    | Iterator<Uint8Array>;

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const r = await it.next();
      if (r.done) controller.close();
      else controller.enqueue(r.value);
    },
    async cancel(reason) {
      await it.return?.(undefined);
      void reason;
    },
  });
}

/**
 * 字节级透传 + 旁路解析。
 *
 * 这是「响应体永不重新序列化」规则的实现：chunk 原样 enqueue，
 * 同时把解码后的文本喂给 SSE 解析器，逐事件回调。
 * 解析异常绝不影响数据流 —— 旁路观测不允许弄坏主通道。
 */
export function tapSse(
  stream: ReadableStream<Uint8Array>,
  onChunk: (chunk: SseChunk) => void,
): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder();
  let buf = '';
  let event = '';
  let data: string[] = [];

  const emit = () => {
    if (data.length === 0) {
      event = '';
      return;
    }
    try {
      onChunk({ event, data: data.join('\n') });
    } catch {
      /* 观测失败不得中断转发 */
    }
    event = '';
    data = [];
  };

  const scan = (text: string) => {
    buf += text;
    let i = 0;
    for (;;) {
      const nl = buf.indexOf('\n', i);
      if (nl < 0) break;
      let line = buf.slice(i, nl);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      i = nl + 1;
      if (line === '') {
        emit();
        continue;
      }
      if (line.charCodeAt(0) === 58) continue;
      const colon = line.indexOf(':');
      const field = colon < 0 ? line : line.slice(0, colon);
      let value = colon < 0 ? '' : line.slice(colon + 1);
      if (value.charCodeAt(0) === 32) value = value.slice(1);
      if (field === 'event') event = value;
      else if (field === 'data') data.push(value);
    }
    buf = buf.slice(i);
  };

  return stream.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        controller.enqueue(chunk);
        try {
          scan(decoder.decode(chunk, { stream: true }));
        } catch {
          /* ignore */
        }
      },
      flush() {
        try {
          scan(decoder.decode());
          if (buf.trim() !== '') {
            // 未以空行收尾的残行：尽量解析
            const line = buf.trimEnd();
            const colon = line.indexOf(':');
            if (colon >= 0 && line.slice(0, colon) === 'data') {
              let v = line.slice(colon + 1);
              if (v.charCodeAt(0) === 32) v = v.slice(1);
              data.push(v);
            }
          }
          emit();
        } catch {
          /* ignore */
        }
      },
    }),
  );
}
