/**
 * 聚盒 (juhe) — Responses API ⇄ Chat Completions 转换器单测。
 *
 * Responses 有三处与 chat 根本不同的地方，任何一处弄错都会让客户端拿到
 * 解析不了的响应：请求体形状、工具定义形状、流式事件语义。
 * 这里逐条盯住它们。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  chatToResponsesRequest,
  responsesErrorToChat,
  responsesToChatResponse,
  responsesToChatStream,
} from '../src/convert/responses-openai.ts';
import { splitSsePayload } from '../src/convert/anthropic-openai.ts';

/* ------------------------------------------------------------------ *
 * 工具
 * ------------------------------------------------------------------ */

/** 把一串 responses 语义事件拼成 SSE 流，并按给定边界切包模拟真实网络。 */
function responsesStream(events: Array<{ type?: string; data: unknown }>, splitEvery = 24) {
  const raw = events
    .map((e) => {
      const d = typeof e.data === 'string' ? e.data : JSON.stringify(e.data);
      return `${e.type ? `event: ${e.type}\n` : ''}data: ${d}\n\n`;
    })
    .join('');
  const bytes = new TextEncoder().encode(raw);
  const pieces: Uint8Array[] = [];
  for (let i = 0; i < bytes.length; i += splitEvery) pieces.push(bytes.subarray(i, i + splitEvery));
  return new ReadableStream<Uint8Array>({
    start(c) {
      for (const p of pieces) c.enqueue(p);
      c.close();
    },
  });
}

async function drain(stream: ReadableStream<Uint8Array>): Promise<string> {
  const dec = new TextDecoder();
  let out = '';
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    out += dec.decode(value, { stream: true });
  }
  return out + dec.decode();
}

/** 跑完流，返回 { events, chunks } —— events 是原始 SSE 事件，chunks 是解析后的 chat 分片。 */
async function collect(stream: ReadableStream<Uint8Array>) {
  const events = splitSsePayload(await drain(stream));
  const chunks: any[] = [];
  let sawDone = false;
  for (const e of events) {
    if (e.data === '[DONE]') {
      sawDone = true;
      continue;
    }
    chunks.push(JSON.parse(e.data));
  }
  return { events, chunks, sawDone };
}

const json = (s: string): any => JSON.parse(s);

/* ------------------------------------------------------------------ *
 * 请求方向
 * ------------------------------------------------------------------ */

test('chat→responses：system/developer 抽成顶层 instructions，不进 input', () => {
  const r = chatToResponsesRequest({
    model: 'gpt-x',
    messages: [
      { role: 'system', content: 'be nice' },
      { role: 'developer', content: 'be brief' },
      { role: 'user', content: 'hi' },
    ],
  });
  assert.equal(r.instructions, 'be nice\n\nbe brief');
  assert.equal(r.input.length, 1);
  assert.equal(r.input[0].type, 'message');
  assert.equal(r.input[0].role, 'user');
  assert.deepEqual(r.input[0].content, [{ type: 'input_text', text: 'hi' }]);
  assert.equal(r.model, 'gpt-x');
});

test('chat→responses：tool_calls 用 call_id、role:tool 用 function_call_output', () => {
  const r = chatToResponsesRequest({
    model: 'm',
    messages: [
      { role: 'user', content: 'go' },
      {
        role: 'assistant',
        content: 'ok',
        tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'f', arguments: '{"a":1}' } }],
      },
      { role: 'tool', tool_call_id: 'call_1', content: 'result-1' },
    ],
  });
  const fc = r.input.find((x: any) => x.type === 'function_call');
  assert.deepEqual(fc, { type: 'function_call', call_id: 'call_1', name: 'f', arguments: '{"a":1}' });
  assert.ok(!JSON.stringify(r).includes('"id":"call_1"'), 'responses 里字段是 call_id，不能是 id');

  const fco = r.input.find((x: any) => x.type === 'function_call_output');
  assert.deepEqual(fco, { type: 'function_call_output', call_id: 'call_1', output: 'result-1' });
});

test('chat→responses：工具定义扁平化，不是 chat 的嵌套 function', () => {
  const r = chatToResponsesRequest({
    model: 'm',
    messages: [{ role: 'user', content: 'x' }],
    tools: [
      { type: 'function', function: { name: 'f', description: 'd', parameters: { type: 'object', properties: { a: { type: 'string' } } } } },
    ],
    tool_choice: { type: 'function', function: { name: 'f' } },
  });
  assert.deepEqual(r.tools, [
    {
      type: 'function',
      name: 'f',
      description: 'd',
      parameters: { type: 'object', properties: { a: { type: 'string' } } },
    },
  ]);
  assert.ok(!('function' in r.tools[0]), 'responses 的 tools 是扁平的');
  assert.deepEqual(r.tool_choice, { type: 'function', name: 'f' });
});

test('chat→responses：max_tokens 改名、responses 不认的字段一律丢弃', () => {
  const r = chatToResponsesRequest({
    model: 'm',
    messages: [{ role: 'user', content: 'x' }],
    max_tokens: 128,
    temperature: 0.3,
    top_p: 0.9,
    stop: ['END'],
    presence_penalty: 0.5,
    frequency_penalty: 0.2,
    n: 2,
    user: 'u1',
  });
  assert.equal(r.max_output_tokens, 128);
  assert.equal(r.max_tokens, undefined, 'max_tokens 必须改名，不能两个都带');
  assert.equal(r.temperature, 0.3);
  assert.equal(r.top_p, 0.9);
  // Responses 没有 stop / n / presence_penalty 这些字段，硬塞只会换来 400
  for (const k of ['stop', 'stop_sequences', 'presence_penalty', 'frequency_penalty', 'n', 'user']) {
    assert.equal(r[k], undefined, `${k} 不该出现在 responses 请求里`);
  }
});

test('chat→responses：data URL 图片 → input_image；字符串与数组 content 都支持', () => {
  const r = chatToResponsesRequest({
    model: 'm',
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: '看图' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,QUJD' } },
        ],
      },
    ],
  });
  const items = r.input[0].content;
  assert.deepEqual(items[0], { type: 'input_text', text: '看图' });
  assert.deepEqual(items[1], { type: 'input_image', image_url: 'data:image/png;base64,QUJD' });
});

test('chat→responses：畸形输入不抛异常，且总能给出合法最小 input', () => {
  for (const bad of [null, undefined, 42, 'x', [], { messages: 'nope' }, { messages: [null, 7] }]) {
    const r = chatToResponsesRequest(bad);
    assert.ok(Array.isArray(r.input), `input 必须是数组：${JSON.stringify(r)}`);
    assert.ok(r.input.length > 0, '空 input 会被上游拒掉，必须兜一个');
  }
});

/* ------------------------------------------------------------------ *
 * 非流式响应
 * ------------------------------------------------------------------ */

test('responses→chat 非流式：文本 + function_call + reasoning 被跳过 + usage 映射', () => {
  const r = responsesToChatResponse(
    {
      id: 'resp_abc',
      model: 'gpt-x',
      created_at: 123,
      status: 'completed',
      output: [
        { type: 'reasoning', summary: [{ type: 'summary_text', text: '内心戏' }] },
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '答案' }] },
        { type: 'function_call', call_id: 'call_9', name: 'g', arguments: '{"b":2}' },
      ],
      usage: { input_tokens: 11, output_tokens: 7, input_tokens_details: { cached_tokens: 5 } },
    },
    { model: 'fallback' },
  );

  assert.equal(r.object, 'chat.completion');
  assert.equal(r.model, 'gpt-x');
  assert.equal(r.choices[0].message.content, '答案');
  assert.equal(r.choices[0].finish_reason, 'tool_calls');
  assert.equal(r.choices[0].message.tool_calls[0].id, 'call_9');
  assert.equal(r.choices[0].message.tool_calls[0].function.name, 'g');
  assert.equal(r.usage.prompt_tokens, 11);
  assert.equal(r.usage.completion_tokens, 7);
  assert.equal(r.usage.total_tokens, 18);
  assert.equal(r.usage.prompt_tokens_details.cached_tokens, 5);
  assert.ok(!JSON.stringify(r).includes('内心戏'), 'reasoning 不该泄漏到 chat 响应里');
});

test('responses→chat 非流式：status=incomplete → finish_reason=length；空内容给空串', () => {
  const r = responsesToChatResponse(
    {
      id: 'resp_1',
      status: 'incomplete',
      incomplete_details: { reason: 'max_output_tokens' },
      output: [{ type: 'message', role: 'assistant', content: [] }],
      usage: { input_tokens: 1, output_tokens: 1 },
    },
    { model: 'm' },
  );
  assert.equal(r.choices[0].finish_reason, 'length');
  assert.equal(r.choices[0].message.content, '', '没有内容时给空串，不要 null');
  assert.equal(r.choices[0].message.tool_calls, undefined);
});

test('responses→chat 非流式：畸形输入不抛异常', () => {
  for (const bad of [null, undefined, [], { output: 'x' }, { output: [null] }]) {
    const r = responsesToChatResponse(bad, { model: 'm' });
    assert.equal(r.object, 'chat.completion');
    assert.ok(Array.isArray(r.choices) && r.choices.length === 1);
    assert.equal(typeof r.usage.prompt_tokens, 'number');
  }
});

test('responses 错误体 → chat 错误体：状态码映射 type', () => {
  assert.equal(responsesErrorToChat(401, { error: { message: 'bad key' } }).error.type, 'authentication_error');
  assert.equal(responsesErrorToChat(429, { error: { code: 'rate_limit' } }).error.type, 'rate_limit_error');
  assert.equal(responsesErrorToChat(400, { message: 'bad' }).error.type, 'invalid_request_error');
  assert.equal(responsesErrorToChat(500, { error: { message: 'oops' } }).error.type, 'api_error');
  assert.equal(
    responsesErrorToChat(400, { response: { error: { message: 'nested' } } }).error.message,
    'nested',
    '有些错误体把 message 埋在 response.error 里',
  );
  assert.match(responsesErrorToChat(503, {}).error.message, /HTTP 503/);
});

/* ------------------------------------------------------------------ *
 * 流式
 * ------------------------------------------------------------------ */

test('responses→chat 流式：纯文本事件序列，收尾必须是 usage 分片 + [DONE]', async () => {
  const { chunks, sawDone, events } = await collect(
    responsesToChatStream(
      responsesStream([
        { type: 'response.created', data: { type: 'response.created', response: { id: 'resp_1', model: 'gpt-x' } } },
        { type: 'response.output_text.delta', data: { type: 'response.output_text.delta', output_index: 0, delta: 'echo: ' } },
        { type: 'response.output_text.delta', data: { type: 'response.output_text.delta', output_index: 0, delta: 'hi' } },
        {
          type: 'response.completed',
          data: { type: 'response.completed', response: { id: 'resp_1', model: 'gpt-x', status: 'completed', usage: { input_tokens: 3, output_tokens: 2 } } },
        },
      ]),
      { model: 'm' },
    ),
  );

  assert.ok(sawDone, '必须以 data: [DONE] 收尾');
  // 第一个分片必须先给 role
  assert.equal(chunks[0].choices[0].delta.role, 'assistant');
  assert.equal(chunks[0].choices[0].delta.content, '');

  const text = chunks.map((c) => c.choices?.[0]?.delta?.content ?? '').join('');
  assert.equal(text, 'echo: hi');

  const finishChunk = chunks.find((c) => c.choices?.[0]?.finish_reason);
  assert.equal(finishChunk.choices[0].finish_reason, 'stop');

  const usageChunk = chunks.find((c) => c.usage);
  assert.ok(usageChunk, '应当补一条 usage 分片');
  assert.deepEqual(usageChunk.choices, [], 'usage 分片的 choices 必须是空数组');
  assert.equal(usageChunk.usage.prompt_tokens, 3);
  assert.equal(usageChunk.usage.completion_tokens, 2);
  assert.equal(usageChunk.usage.total_tokens, 5);

  assert.equal(events[events.length - 1].data, '[DONE]');
});

test('responses→chat 流式：并行 function_call 的参数分片按 output_index 归组', async () => {
  const { chunks, sawDone } = await collect(
    responsesToChatStream(
      responsesStream([
        { type: 'response.created', data: { type: 'response.created', response: { id: 'r', model: 'm' } } },
        { type: 'response.output_item.added', data: { type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', call_id: 'call_a', name: 'foo', arguments: '' } } },
        { type: 'response.output_item.added', data: { type: 'response.output_item.added', output_index: 1, item: { type: 'function_call', call_id: 'call_b', name: 'bar', arguments: '' } } },
        { type: 'response.function_call_arguments.delta', data: { type: 'response.function_call_arguments.delta', output_index: 0, delta: '{"a":1' } },
        { type: 'response.function_call_arguments.delta', data: { type: 'response.function_call_arguments.delta', output_index: 1, delta: '{"x"' } },
        { type: 'response.function_call_arguments.delta', data: { type: 'response.function_call_arguments.delta', output_index: 0, delta: '}' } },
        { type: 'response.function_call_arguments.delta', data: { type: 'response.function_call_arguments.delta', output_index: 1, delta: ':2}' } },
        { type: 'response.completed', data: { type: 'response.completed', response: { id: 'r', status: 'completed' } } },
      ]),
      { model: 'm' },
    ),
  );

  assert.ok(sawDone);

  // 两个 function_call 各自一个 index，且 index 与 output_index 一一对应
  const starts = chunks
    .map((c) => c.choices?.[0]?.delta?.tool_calls?.[0])
    .filter((t) => t && t.id);
  assert.equal(starts.length, 2);
  assert.equal(starts[0].index, 0);
  assert.equal(starts[0].id, 'call_a');
  assert.equal(starts[0].function.name, 'foo');
  assert.equal(starts[1].index, 1);
  assert.equal(starts[1].id, 'call_b');
  assert.equal(starts[1].function.name, 'bar');

  // 参数分片：output_index 0 的片段必须落到 index 0，1 的落到 index 1
  const args = chunks
    .map((c) => c.choices?.[0]?.delta?.tool_calls?.[0])
    .filter((t) => t && !t.id);
  const byIndex = new Map<number, string>();
  for (const t of args) byIndex.set(t.index, (byIndex.get(t.index) ?? '') + (t.function?.arguments ?? ''));
  assert.equal(byIndex.get(0), '{"a":1}');
  assert.equal(byIndex.get(1), '{"x":2}');

  const finishChunk = chunks.find((c) => c.choices?.[0]?.finish_reason);
  assert.equal(finishChunk.choices[0].finish_reason, 'tool_calls');
});

test('responses→chat 流式：上游没发 response.created 时补发 role 分片（且只发一次）', async () => {
  const { chunks } = await collect(
    responsesToChatStream(
      responsesStream([
        { type: 'response.output_text.delta', data: { type: 'response.output_text.delta', output_index: 0, delta: 'x' } },
        { type: 'response.output_item.added', data: { type: 'response.output_item.added', output_index: 1, item: { type: 'function_call', call_id: 'c', name: 'f', arguments: '' } } },
        { type: 'response.completed', data: { type: 'response.completed', response: { status: 'completed' } } },
      ]),
      { model: 'm' },
    ),
  );
  const roleCount = chunks.filter((c) => c.choices?.[0]?.delta?.role).length;
  assert.equal(roleCount, 1, 'role 分片只能发一次');
  assert.equal(chunks[0].choices[0].delta.role, 'assistant');
});

test('responses→chat 流式：response.failed / error → 错误分片 + [DONE]', async () => {
  for (const bad of [
    [{ type: 'response.failed', data: { type: 'response.failed', response: { error: { message: 'model overloaded' } } } }],
    [{ type: 'error', data: { type: 'error', error: { message: 'bad api key', type: 'auth' } } }],
  ]) {
    const { events, sawDone } = await collect(responsesToChatStream(responsesStream(bad), { model: 'm' }));
    const err = events.find((e) => e.data.includes('"error"'));
    assert.ok(err, `应当产出错误分片：${events.map((e) => e.data).join('|')}`);
    assert.ok(sawDone, '错误后也要收尾 [DONE]');
  }
});

test('responses→chat 流式：上游中途断流也要收尾，客户端不挂死', async () => {
  // ReadableStream 的 error() 会丢弃队列，所以要在下一次 pull 里制造错误
  let pulls = 0;
  const upstream = new ReadableStream<Uint8Array>({
    pull(c) {
      pulls += 1;
      if (pulls === 1) {
        c.enqueue(
          new TextEncoder().encode(
            `event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', output_index: 0, delta: 'half' })}\n\n`,
          ),
        );
      } else {
        c.error(new Error('socket hang up'));
      }
    },
  });
  const { chunks, sawDone } = await collect(responsesToChatStream(upstream, { model: 'm' }));
  assert.equal(chunks.map((c) => c.choices?.[0]?.delta?.content ?? '').join(''), 'half');
  assert.ok(chunks.some((c) => c.choices?.[0]?.finish_reason), '断流也要补 finish 分片');
  assert.ok(sawDone, '断流也要 [DONE]');
});

test('responses→chat 流式：未知事件与坏 JSON 不影响已发内容', async () => {
  const { chunks, sawDone } = await collect(
    responsesToChatStream(
      responsesStream([
        { type: 'response.in_progress', data: { type: 'response.in_progress' } },
        { data: '{"broken' },
        { type: 'response.output_text.delta', data: { type: 'response.output_text.delta', output_index: 0, delta: 'ok' } },
        { type: 'response.content_part.done', data: { type: 'response.content_part.done' } },
        { type: 'response.reasoning_summary_text.delta', data: { type: 'response.reasoning_summary_text.delta', delta: '内心戏' } },
        { type: 'response.completed', data: { type: 'response.completed', response: { status: 'completed' } } },
      ]),
      { model: 'm' },
    ),
  );
  const text = chunks.map((c) => c.choices?.[0]?.delta?.content ?? '').join('');
  assert.equal(text, 'ok', '未知事件与坏 JSON 不得混进内容');
  assert.ok(!JSON.stringify(chunks).includes('内心戏'), '推理摘要不该出现在 chat 分片里');
  assert.ok(sawDone);
});

test('responses→chat 流式：onUsage 回调拿到用量', async () => {
  const seen: Array<Record<string, number>> = [];
  await drain(
    responsesToChatStream(
      responsesStream([
        { type: 'response.created', data: { type: 'response.created', response: { id: 'r', model: 'm' } } },
        { type: 'response.output_text.delta', data: { type: 'response.output_text.delta', output_index: 0, delta: 'x' } },
        { type: 'response.completed', data: { type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 42, output_tokens: 8 } } } },
      ]),
      { model: 'm', onUsage: (u) => seen.push(u as Record<string, number>) },
    ),
  );
  assert.equal(seen.length, 1);
  assert.equal(seen[0].inputTokens, 42);
  assert.equal(seen[0].outputTokens, 8);
});
