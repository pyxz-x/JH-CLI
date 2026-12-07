/**
 * 聚盒 (juhe) — 协议转换器单测。
 *
 * 转换器只在方言不同时被调用，但它的正确性直接决定 Claude Code 能不能用，
 * 因此这里的断言刻意做得严格：事件序列必须逐条对齐。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  anthropicToOpenAIRequest,
  anthropicToOpenAIResponse,
  anthropicToOpenAIStream,
  openAIToAnthropicError,
  openAIToAnthropicRequest,
  openAIToAnthropicResponse,
  openAIToAnthropicStream,
  splitSsePayload,
} from '../src/convert/anthropic-openai.ts';

/* ------------------------------------------------------------------ *
 * 工具
 * ------------------------------------------------------------------ */

type Chunk = { event?: string; data: string };

/** 把若干 SSE 事件拼成一个流，并按给定的分片边界切开，模拟真实网络切包。 */
function sseStream(chunks: Chunk[], splitEvery = 3): ReadableStream<Uint8Array> {
  const raw = chunks
    .map((c) => `${c.event ? `event: ${c.event}\n` : ''}data: ${c.data}\n\n`)
    .join('');
  const bytes = new TextEncoder().encode(raw);
  const pieces: Uint8Array[] = [];
  for (let i = 0; i < bytes.length; i += splitEvery) {
    pieces.push(bytes.subarray(i, i + splitEvery));
  }
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const p of pieces) controller.enqueue(p);
      controller.close();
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

/** 把流跑完，返回解析后的事件数组。 */
async function events(stream: ReadableStream<Uint8Array>): Promise<Array<{ event: string; data: string }>> {
  return splitSsePayload(await drain(stream));
}

const json = (s: string): any => JSON.parse(s);

function openAIChunk(partial: Record<string, unknown>): Chunk {
  return {
    data: JSON.stringify({
      id: 'chatcmpl-1',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'gpt-x',
      ...partial,
    }),
  };
}

/* ------------------------------------------------------------------ *
 * 请求方向：Anthropic → OpenAI
 * ------------------------------------------------------------------ */

test('anthropic→openai 请求：system 字符串/数组、参数透传、专有字段剥离', () => {
  const req = anthropicToOpenAIRequest({
    model: 'claude-x',
    max_tokens: 128,
    temperature: 0.3,
    top_p: 0.9,
    stop_sequences: ['STOP', '###'],
    stream: true,
    system: [{ type: 'text', text: '你是助手' }, { type: 'text', text: '简洁作答' }],
    metadata: { user_id: 'u1' },
    thinking: { type: 'enabled', budget_tokens: 1024 },
    messages: [{ role: 'user', content: '你好' }],
  });

  assert.equal(req.model, 'claude-x');
  assert.equal(req.max_tokens, 128);
  assert.equal(req.temperature, 0.3);
  assert.equal(req.top_p, 0.9);
  assert.deepEqual(req.stop, ['STOP', '###']);
  assert.equal(req.stream, true);
  assert.equal(req.messages[0].role, 'system');
  assert.match(req.messages[0].content, /你是助手/);
  assert.match(req.messages[0].content, /简洁作答/);
  assert.equal(req.messages[1].content, '你好');

  // anthropic 专有字段绝不能漏给严格校验的上游
  assert.equal(req.metadata, undefined);
  assert.equal(req.thinking, undefined);
});

test('anthropic→openai 请求：tool_use / tool_result 往返转换', () => {
  const req = anthropicToOpenAIRequest({
    model: 'm',
    max_tokens: 64,
    messages: [
      { role: 'user', content: '查一下天气' },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: '用户想查天气' },
          { type: 'text', text: '好的' },
          {
            type: 'tool_use',
            id: 'toolu_1',
            name: 'get_weather',
            input: { city: '上海' },
          },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'toolu_1', content: '晴 25°C' },
          { type: 'text', text: '谢谢' },
        ],
      },
    ],
  });

  const toolMsg = req.messages.find((m: any) => m.role === 'tool');
  assert.ok(toolMsg, '未生成 role:tool 消息');
  assert.equal(toolMsg.tool_call_id, 'toolu_1');
  assert.equal(toolMsg.content, '晴 25°C');

  const assistantMsg = req.messages.find((m: any) => m.role === 'assistant');
  assert.equal(assistantMsg.content, '好的');
  assert.equal(assistantMsg.tool_calls.length, 1);
  assert.equal(assistantMsg.tool_calls[0].id, 'toolu_1');
  assert.equal(assistantMsg.tool_calls[0].function.name, 'get_weather');
  assert.deepEqual(json(assistantMsg.tool_calls[0].function.arguments), { city: '上海' });

  // thinking 块被剥离
  assert.ok(!JSON.stringify(req).includes('用户想查天气'));

  // tool_result 之后的 user 文本独立成一条
  const last = req.messages[req.messages.length - 1];
  assert.equal(last.role, 'user');
  assert.equal(last.content, '谢谢');
});

test('anthropic→openai 请求：图片 base64 → data URL，tools/choice 映射', () => {
  const req = anthropicToOpenAIRequest({
    model: 'm',
    max_tokens: 32,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: '这是什么' },
          {
            type: 'image',
            source: { type: 'base64', media_type: 'image/png', data: 'AAAB' },
          },
        ],
      },
    ],
    tools: [
      {
        name: 'search',
        description: '搜索',
        input_schema: { type: 'object', properties: { q: { type: 'string' } } },
      },
    ],
    tool_choice: { type: 'tool', name: 'search' },
  });

  const part = req.messages[0].content;
  assert.ok(Array.isArray(part), '混合内容应保留为数组');
  const img = part.find((p: any) => p.type === 'image_url');
  assert.equal(img.image_url.url, 'data:image/png;base64,AAAB');

  assert.equal(req.tools.length, 1);
  assert.equal(req.tools[0].type, 'function');
  assert.equal(req.tools[0].function.name, 'search');
  assert.deepEqual(req.tools[0].function.parameters, {
    type: 'object',
    properties: { q: { type: 'string' } },
  });
  assert.deepEqual(req.tool_choice, { type: 'function', function: { name: 'search' } });
});

test('anthropic→openai 请求：tool_choice 的 auto/any/none 映射', () => {
  assert.equal(anthropicToOpenAIRequest({ tool_choice: { type: 'auto' } }).tool_choice, 'auto');
  assert.equal(anthropicToOpenAIRequest({ tool_choice: { type: 'any' } }).tool_choice, 'required');
  assert.equal(anthropicToOpenAIRequest({ tool_choice: { type: 'none' } }).tool_choice, 'none');
});

test('anthropic→openai 请求：畸形输入不抛异常', () => {
  for (const bad of [null, undefined, 42, 'x', [], { messages: 'nope' }, { messages: [null, 7] }]) {
    const r = anthropicToOpenAIRequest(bad);
    assert.equal(typeof r, 'object');
    assert.ok(Array.isArray(r.messages));
  }
});

test('anthropic→openai 错误体：状态码映射到错误类型', () => {
  assert.equal(openAIToAnthropicError(401, { error: { message: 'bad key' } }).error.type, 'authentication_error');
  assert.equal(openAIToAnthropicError(429, { error: { message: 'slow down' } }).error.type, 'rate_limit_error');
  assert.equal(openAIToAnthropicError(400, { error: { message: 'bad' } }).error.type, 'invalid_request_error');
  assert.equal(openAIToAnthropicError(500, { error: { message: 'oops' } }).error.type, 'api_error');
  const e = openAIToAnthropicError(503, 'raw text');
  assert.match(e.error.message, /raw text/);
  assert.equal(openAIToAnthropicError(500, {}).error.message, 'upstream error (HTTP 500)');
});

/* ------------------------------------------------------------------ *
 * 非流式响应：OpenAI → Anthropic
 * ------------------------------------------------------------------ */

test('openai→anthropic 非流式响应：文本 + tool_calls + finish_reason + 缓存 token', () => {
  const msg = openAIToAnthropicResponse(
    {
      id: 'chatcmpl-abc',
      model: 'gpt-x',
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content: '答案',
            tool_calls: [
              {
                id: 'call_1',
                type: 'function',
                function: { name: 'f', arguments: '{"a":1}' },
              },
              {
                id: 'call_bad',
                type: 'function',
                function: { name: 'g', arguments: '{"broken":' },
              },
            ],
          },
          finish_reason: 'tool_calls',
        },
      ],
      usage: {
        prompt_tokens: 11,
        completion_tokens: 7,
        prompt_tokens_details: { cached_tokens: 5 },
      },
    },
    { model: 'fallback' },
  );

  assert.equal(msg.type, 'message');
  assert.equal(msg.role, 'assistant');
  assert.equal(msg.model, 'gpt-x');
  assert.equal(msg.stop_reason, 'tool_use');
  assert.equal(msg.stop_sequence, null);
  assert.equal(msg.content[0].type, 'text');
  assert.equal(msg.content[0].text, '答案');
  assert.equal(msg.content[1].type, 'tool_use');
  assert.deepEqual(msg.content[1].input, { a: 1 });
  // arguments 是坏 JSON：input 兼容为空对象，原文留在 _raw 里可诊断
  assert.equal(msg.content[2].input._raw, '{"broken":');
  assert.equal(msg.usage.input_tokens, 11);
  assert.equal(msg.usage.output_tokens, 7);
  assert.equal(msg.usage.cache_read_input_tokens, 5);
});

test('openai→anthropic 非流式：finish_reason 全映射，空内容也补一个空 text 块', () => {
  const cases: Array<[string, string]> = [
    ['stop', 'end_turn'],
    ['length', 'max_tokens'],
    ['tool_calls', 'tool_use'],
    ['content_filter', 'end_turn'],
    ['weird', 'end_turn'],
  ];
  for (const [input, expect] of cases) {
    const r = openAIToAnthropicResponse(
      { choices: [{ message: { content: '' }, finish_reason: input }] },
      { model: 'm' },
    );
    assert.equal(r.stop_reason, expect, `${input} 应映射为 ${expect}`);
    assert.equal(r.content.length, 1);
    assert.equal(r.content[0].type, 'text');
  }
});

test('openai→anthropic 非流式：畸形输入不抛异常', () => {
  for (const bad of [null, undefined, [], { choices: 'x' }, { choices: [null] }]) {
    const r = openAIToAnthropicResponse(bad, { model: 'm' });
    assert.equal(r.type, 'message');
    assert.ok(Array.isArray(r.content) && r.content.length > 0);
    assert.equal(typeof r.usage.input_tokens, 'number');
  }
});

/* ------------------------------------------------------------------ *
 * 流式响应：OpenAI → Anthropic（核心）
 * ------------------------------------------------------------------ */

test('openai→anthropic 流式：纯文本事件序列严格合法', async () => {
  const events_ = await events(
    openAIToAnthropicStream(
      sseStream([
        openAIChunk({ choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] }),
        openAIChunk({ choices: [{ index: 0, delta: { content: 'echo: ' }, finish_reason: null }] }),
        openAIChunk({ choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: null }] }),
        openAIChunk({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }),
        openAIChunk({ choices: [], usage: { prompt_tokens: 3, completion_tokens: 2 } }),
        { data: '[DONE]' },
      ]),
      { model: 'm' },
    ),
  );

  const names = events_.map((e) => e.event);
  assert.deepEqual(names, [
    'message_start',
    'content_block_start',
    'content_block_delta',
    'content_block_delta',
    'content_block_stop',
    'message_delta',
    'message_stop',
  ]);

  assert.equal(json(events_[0].data).message.role, 'assistant');
  assert.equal(json(events_[1].data).content_block.type, 'text');
  assert.equal(json(events_[1].data).index, 0);
  assert.equal(json(events_[2].data).delta.type, 'text_delta');
  assert.equal(json(events_[2].data).delta.text, 'echo: ');
  assert.equal(json(events_[3].data).delta.text, 'hi');
  assert.equal(json(events_[4].data).index, 0);
  assert.equal(json(events_[5].data).delta.stop_reason, 'end_turn');
  // 末尾 usage 分片（choices 为空）不得产出内容块，但要被计量
  assert.equal(json(events_[5].data).usage.output_tokens, 2);
  assert.equal(json(events_[5].data).usage.input_tokens, 3);
});

test('openai→anthropic 流式：并行 tool_calls（含参数分片归组）', async () => {
  const events_ = await events(
    openAIToAnthropicStream(
      sseStream([
        openAIChunk({ choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] }),
        openAIChunk({
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  { index: 0, id: 'call_a', type: 'function', function: { name: 'foo', arguments: '' } },
                ],
              },
              finish_reason: null,
            },
          ],
        }),
        openAIChunk({
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  { index: 1, id: 'call_b', type: 'function', function: { name: 'bar', arguments: '{"x"' } },
                ],
              },
              finish_reason: null,
            },
          ],
        }),
        openAIChunk({
          choices: [
            {
              index: 0,
              delta: { tool_calls: [{ index: 0, function: { arguments: '{"a":1' } }] },
              finish_reason: null,
            },
          ],
        }),
        openAIChunk({
          choices: [
            {
              index: 0,
              delta: { tool_calls: [{ index: 0, function: { arguments: '}' } }] },
              finish_reason: null,
            },
          ],
        }),
        openAIChunk({
          choices: [
            {
              index: 0,
              delta: { tool_calls: [{ index: 1, function: { arguments: ':2}' } }] },
              finish_reason: null,
            },
          ],
        }),
        openAIChunk({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }),
        { data: '[DONE]' },
      ]),
      { model: 'm' },
    ),
  );

  const starts = events_.filter((e) => e.event === 'content_block_start');
  assert.equal(starts.length, 2, '应有两个 tool_use 块');
  const b0 = json(starts[0].data);
  const b1 = json(starts[1].data);
  assert.equal(b0.index, 0);
  assert.equal(b0.content_block.type, 'tool_use');
  assert.equal(b0.content_block.id, 'call_a');
  assert.equal(b0.content_block.name, 'foo');
  assert.deepEqual(b0.content_block.input, {});
  assert.equal(b1.index, 1);
  assert.equal(b1.content_block.id, 'call_b');
  assert.equal(b1.content_block.name, 'bar');

  const deltas = events_.filter((e) => e.event === 'content_block_delta').map((e) => json(e.data));
  assert.equal(deltas.length, 4, 'call_b 一段 + call_a 两段 + call_b 一段');
  assert.equal(deltas[0].index, 1, 'call_b 的第一段参数应归到 index 1');
  assert.equal(deltas[0].delta.type, 'input_json_delta');
  assert.equal(deltas[0].delta.partial_json, '{"x"');
  assert.equal(deltas[1].index, 0);
  assert.equal(deltas[1].delta.partial_json, '{"a":1');
  assert.equal(deltas[2].index, 0);
  assert.equal(deltas[2].delta.partial_json, '}');
  assert.equal(deltas[3].index, 1);
  assert.equal(deltas[3].delta.partial_json, ':2}');

  // 每个块都要被正确关闭
  const stops = events_.filter((e) => e.event === 'content_block_stop').map((e) => json(e.data).index);
  assert.deepEqual(stops.sort((a, b) => a - b), [0, 1]);

  const tail = events_.slice(-2).map((e) => e.event);
  assert.deepEqual(tail, ['message_delta', 'message_stop']);
  assert.equal(json(events_[events_.length - 2].data).delta.stop_reason, 'tool_use');
});

test('openai→anthropic 流式：没有 finish_reason 但有工具块时收尾为 tool_use', async () => {
  const events_ = await events(
    openAIToAnthropicStream(
      sseStream([
        openAIChunk({
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  { index: 0, id: 'c', type: 'function', function: { name: 'f', arguments: '{}' } },
                ],
              },
              finish_reason: null,
            },
          ],
        }),
        { data: '[DONE]' },
      ]),
      { model: 'm' },
    ),
  );
  const last = events_.filter((e) => e.event === 'message_delta');
  assert.equal(last.length, 1);
  assert.equal(json(last[0].data).delta.stop_reason, 'tool_use');
});

test('openai→anthropic 流式：空 content 的 delta 不产生内容块', async () => {
  const events_ = await events(
    openAIToAnthropicStream(
      sseStream([
        openAIChunk({ choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] }),
        openAIChunk({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }),
        { data: '[DONE]' },
      ]),
      { model: 'm' },
    ),
  );
  assert.equal(events_.filter((e) => e.event === 'content_block_start').length, 0);
  assert.deepEqual(events_.map((e) => e.event), ['message_start', 'message_delta', 'message_stop']);
});

test('openai→anthropic 流式：上游 error 在开头 → 单个 error 事件后终止', async () => {
  const events_ = await events(
    openAIToAnthropicStream(
      sseStream([{ data: JSON.stringify({ error: { message: 'invalid api key', type: 'auth' } }) }]),
      { model: 'm' },
    ),
  );
  assert.equal(events_.length, 1);
  assert.equal(events_[0].event, 'error');
  assert.equal(json(events_[0].data).error.message, 'invalid api key');
});

test('openai→anthropic 流式：上游中途断流也要收尾，客户端不挂死', async () => {
  // 注意：ReadableStream 的 error() 会丢弃队列，所以必须在「下一次 pull」里制造错误，
  // 才能模拟真实场景：先收到一段数据，再断流。
  let pulls = 0;
  const upstream = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls += 1;
      if (pulls === 1) {
        controller.enqueue(
          new TextEncoder().encode(
            `data: ${JSON.stringify({
              choices: [{ index: 0, delta: { content: 'half' }, finish_reason: null }],
            })}\n\n`,
          ),
        );
      } else {
        controller.error(new Error('socket hang up'));
      }
    },
  });
  const events_ = await events(openAIToAnthropicStream(upstream, { model: 'm' }));
  assert.equal(events_[0].event, 'message_start');
  assert.ok(events_.some((e) => e.event === 'content_block_stop'), '缺少块收尾');
  assert.equal(events_[events_.length - 1].event, 'message_stop');
  const err = events_.find((e) => e.event === 'error');
  assert.ok(err, '中断应以 error 事件告知');
  assert.match(json(err!.data).error.message, /interrupt/i);
});

test('openai→anthropic 流式：onUsage 回调拿到最终用量', async () => {
  const seen: Array<Record<string, number>> = [];
  await drain(
    openAIToAnthropicStream(
      sseStream([
        openAIChunk({ choices: [{ index: 0, delta: { content: 'x' }, finish_reason: 'stop' }] }),
        openAIChunk({ choices: [], usage: { prompt_tokens: 42, completion_tokens: 8 } }),
        { data: '[DONE]' },
      ]),
      { model: 'm', onUsage: (u) => seen.push(u as Record<string, number>) },
    ),
  );
  assert.equal(seen.length, 1);
  assert.equal(seen[0].inputTokens, 42);
  assert.equal(seen[0].outputTokens, 8);
});

test('openai→anthropic 流式：畸形分片（坏 JSON / 注释 / 空行）不与主流程冲突', async () => {
  const events_ = await events(
    openAIToAnthropicStream(
      sseStream([
        { data: '{"broken' },
        openAIChunk({ choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] }),
        { data: '[[[' },
        { data: '[DONE]' },
      ]),
      { model: 'm' },
    ),
  );
  const text = events_
    .filter((e) => e.event === 'content_block_delta')
    .map((e) => json(e.data).delta.text)
    .join('');
  assert.equal(text, 'ok');
  assert.equal(events_[0].event, 'message_start');
  assert.equal(events_[events_.length - 1].event, 'message_stop');
});

/* ------------------------------------------------------------------ *
 * 反向：OpenAI 入口 → Anthropic 上游
 * ------------------------------------------------------------------ */

test('openai→anthropic 请求：system 抽顶层、tool 消息合并、max_tokens 兜底', () => {
  const req = openAIToAnthropicRequest({
    model: 'gpt-x',
    messages: [
      { role: 'system', content: 'be brief' },
      { role: 'user', content: 'hi' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: 'call_1', type: 'function', function: { name: 'f', arguments: '{"a":1}' } },
        ],
      },
      { role: 'tool', tool_call_id: 'call_1', content: 'result-1' },
      { role: 'tool', tool_call_id: 'call_2', content: 'result-2' },
    ],
    stop: ['END'],
    tools: [
      { type: 'function', function: { name: 'f', description: 'd', parameters: { type: 'object' } } },
    ],
  });

  assert.equal(req.system, 'be brief');
  assert.equal(req.max_tokens, 4096, 'anthropic 上游要求 max_tokens');
  assert.equal(req.stream, undefined);
  assert.deepEqual(req.stop_sequences, ['END']);

  assert.equal(req.messages[0].role, 'user');
  assert.equal(req.messages[0].content, 'hi');
  assert.equal(req.messages[1].role, 'assistant');
  assert.equal(req.messages[1].content[0].type, 'tool_use');
  assert.deepEqual(req.messages[1].content[0].input, { a: 1 });
  // 连续的两条 tool 消息必须合并进同一条 user 消息的两个 tool_result 块
  assert.equal(req.messages[2].role, 'user');
  assert.equal(req.messages[2].content.length, 2);
  assert.ok(req.messages[2].content.every((b: any) => b.type === 'tool_result'));

  assert.equal(req.tools[0].name, 'f');
  assert.deepEqual(req.tools[0].input_schema, { type: 'object' });
});

test('openai→anthropic 请求：图片 data URL → base64 块；tool_choice=none 丢弃 tools', () => {
  const req = openAIToAnthropicRequest({
    model: 'm',
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: '看图' },
          { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,QUJD' } },
        ],
      },
    ],
    tools: [{ type: 'function', function: { name: 'f' } }],
    tool_choice: 'none',
  });
  const blocks = req.messages[0].content;
  assert.equal(blocks[0].type, 'text');
  assert.equal(blocks[1].type, 'image');
  assert.deepEqual(blocks[1].source, { type: 'base64', media_type: 'image/jpeg', data: 'QUJD' });
  assert.equal(req.tools, undefined, 'tool_choice=none 时不应发 tools');
});

test('openai→anthropic 请求：开头的 assistant 孤儿消息被丢弃（anthropic 要求首条为 user）', () => {
  const req = openAIToAnthropicRequest({
    model: 'm',
    messages: [
      { role: 'assistant', content: '我先前说过' },
      { role: 'user', content: 'hi' },
    ],
  });
  assert.equal(req.messages[0].role, 'user');
  assert.equal(req.messages.length, 1);
});

test('anthropic→openai 非流式响应与流式响应（反向）', async () => {
  const completion = anthropicToOpenAIResponse(
    {
      id: 'msg_1',
      model: 'claude-x',
      stop_reason: 'tool_use',
      content: [
        { type: 'text', text: '想好了' },
        { type: 'thinking', thinking: '内心戏' },
        { type: 'tool_use', id: 'toolu_9', name: 'g', input: { b: 2 } },
      ],
      usage: { input_tokens: 5, output_tokens: 6 },
    },
    { model: 'fallback' },
  );
  assert.equal(completion.object, 'chat.completion');
  assert.equal(completion.model, 'claude-x');
  assert.equal(completion.choices[0].message.content, '想好了');
  assert.equal(completion.choices[0].finish_reason, 'tool_calls');
  assert.equal(completion.choices[0].message.tool_calls[0].function.name, 'g');
  assert.equal(completion.usage.prompt_tokens, 5);
  assert.equal(completion.usage.total_tokens, 11);
  assert.ok(!JSON.stringify(completion).includes('内心戏'), 'thinking 块应被剥离');

  const events_ = await events(
    anthropicToOpenAIStream(
      sseStream([
        { event: 'message_start', data: JSON.stringify({ type: 'message_start', message: { id: 'msg_1', model: 'claude-x', usage: { input_tokens: 4 } } }) },
        { event: 'content_block_start', data: JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }) },
        { event: 'content_block_delta', data: JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '你' } }) },
        { event: 'content_block_delta', data: JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '好' } }) },
        { event: 'content_block_stop', data: JSON.stringify({ type: 'content_block_stop', index: 0 }) },
        { event: 'content_block_start', data: JSON.stringify({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_9', name: 'g', input: {} } }) },
        { event: 'content_block_delta', data: JSON.stringify({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"b"' } }) },
        { event: 'content_block_delta', data: JSON.stringify({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: ':2}' } }) },
        { event: 'content_block_stop', data: JSON.stringify({ type: 'content_block_stop', index: 1 }) },
        { event: 'message_delta', data: JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 6 } }) },
        { event: 'message_stop', data: JSON.stringify({ type: 'message_stop' }) },
      ], 1),
      { model: 'm' },
    ),
  );

  assert.equal(events_[events_.length - 1].data, '[DONE]', '最后一条必须是 [DONE]');
  const chunkData = events_.slice(0, -1).map((e) => json(e.data));

  assert.equal(chunkData[0].choices[0].delta.role, 'assistant');
  const text = chunkData
    .map((c) => c.choices?.[0]?.delta?.content ?? '')
    .join('');
  assert.equal(text, '你好');

  const toolChunks = chunkData.filter((c) => c.choices?.[0]?.delta?.tool_calls);
  assert.equal(toolChunks.length, 3, 'tool 分片应为 组头 + 两段参数');
  assert.equal(toolChunks[0].choices[0].delta.tool_calls[0].id, 'toolu_9');
  assert.equal(toolChunks[0].choices[0].delta.tool_calls[0].function.name, 'g');
  const args = toolChunks
    .map((c) => c.choices[0].delta.tool_calls[0].function.arguments ?? '')
    .join('');
  assert.equal(args, '{"b":2}');

  const finish = chunkData.find((c) => c.choices?.[0]?.finish_reason);
  assert.equal(finish.choices[0].finish_reason, 'tool_calls');

  const usageChunk = chunkData.find((c) => c.usage);
  assert.equal(usageChunk.usage.prompt_tokens, 4);
  assert.equal(usageChunk.usage.completion_tokens, 6);
});

test('anthropic→openai 流式：上游 error 事件 → error 分片 + [DONE]', async () => {
  const events_ = await events(
    anthropicToOpenAIStream(
      sseStream([
        { event: 'error', data: JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'boom' } }) },
      ]),
      { model: 'm' },
    ),
  );
  assert.equal(events_.length, 2);
  assert.ok(json(events_[0].data).error);
  assert.equal(events_[0].data.includes('boom'), true);
  assert.equal(events_[1].data, '[DONE]');
});
