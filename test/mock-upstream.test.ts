/**
 * 聚盒 (juhe) — 假上游自测。
 *
 * 运行：cd juhe && node --test test/mock-upstream.test.ts
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { startMock } from './mock-upstream.mjs';

interface SseEvent {
  event: string;
  data: string;
}

/** 把一个 fetch 响应体解析成 SSE 事件列表（读到流结尾）。 */
async function readSse(res: Response): Promise<SseEvent[]> {
  const body = res.body as ReadableStream<Uint8Array>;
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const events: SseEvent[] = [];
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let idx = buf.indexOf('\n\n');
    while (idx >= 0) {
      const block = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      let event = '';
      const dataLines: string[] = [];
      for (const line of block.split('\n')) {
        if (line.startsWith('event:')) event = line.slice('event:'.length).trim();
        else if (line.startsWith('data:')) dataLines.push(line.slice('data:'.length).replace(/^ /, ''));
      }
      if (dataLines.length > 0) events.push({ event, data: dataLines.join('\n') });
      idx = buf.indexOf('\n\n');
    }
  }
  return events;
}

function sseText(events: SseEvent[]): string {
  return events
    .filter((e) => e.data !== '[DONE]')
    .map((e) => {
      const j = JSON.parse(e.data);
      return j.choices?.[0]?.delta?.content ?? j.delta?.text ?? '';
    })
    .join('');
}

test('openai 非流式：回显最后一条 user 消息 + 非零 usage', async () => {
  const h = await startMock();
  try {
    const res = await fetch(`${h.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer sk-x' },
      body: JSON.stringify({
        model: 'mock-echo',
        messages: [
          { role: 'system', content: 'sys' },
          { role: 'user', content: '第一条' },
          { role: 'assistant', content: 'ok' },
          { role: 'user', content: '你好世界' },
        ],
      }),
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /application\/json/);
    const j = (await res.json()) as any;
    assert.equal(j.object, 'chat.completion');
    assert.equal(j.model, 'mock-echo');
    assert.equal(j.choices[0].message.role, 'assistant');
    assert.equal(j.choices[0].message.content, 'echo: 你好世界');
    assert.equal(j.choices[0].finish_reason, 'stop');
    assert.ok(j.usage.prompt_tokens > 0);
    assert.ok(j.usage.completion_tokens > 0);
  } finally {
    await h.close();
  }
});

test('openai 流式：逐段 delta，最后 [DONE]', async () => {
  const h = await startMock();
  try {
    const res = await fetch(`${h.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'mock-echo',
        stream: true,
        messages: [{ role: 'user', content: '流式文本' }],
      }),
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/);
    const events = await readSse(res);
    assert.ok(events.length >= 3, `期望多个事件，实际 ${events.length}`);
    assert.equal(events.at(-1)!.data, '[DONE]');
    assert.equal(sseText(events), 'echo: 流式文本');
    // 至少有两个 content delta 而不是一次性给出全文。
    const deltas = events.filter((e) => e.data !== '[DONE]' && JSON.parse(e.data).choices?.[0]?.delta?.content);
    assert.ok(deltas.length >= 2, `期望 >=2 个 delta，实际 ${deltas.length}`);
  } finally {
    await h.close();
  }
});

test('anthropic 非流式：回 text block + 非零 usage', async () => {
  const h = await startMock();
  try {
    const res = await fetch(`${h.url}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'sk-ant-x' },
      body: JSON.stringify({
        model: 'mock-echo',
        max_tokens: 128,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'anthropic 你好' }] }],
      }),
    });
    assert.equal(res.status, 200);
    const j = (await res.json()) as any;
    assert.equal(j.type, 'message');
    assert.equal(j.role, 'assistant');
    assert.equal(j.model, 'mock-echo');
    assert.equal(j.content[0].type, 'text');
    assert.equal(j.content[0].text, 'echo: anthropic 你好');
    assert.equal(j.stop_reason, 'end_turn');
    assert.ok(j.usage.input_tokens > 0);
    assert.ok(j.usage.output_tokens > 0);
  } finally {
    await h.close();
  }
});

test('anthropic 流式：完整事件序列', async () => {
  const h = await startMock();
  try {
    const res = await fetch(`${h.url}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'mock-echo',
        stream: true,
        max_tokens: 64,
        messages: [{ role: 'user', content: '事件序列' }],
      }),
    });
    assert.equal(res.status, 200);
    const events = await readSse(res);
    assert.deepEqual(
      events.map((e) => e.event),
      [
        'message_start',
        'content_block_start',
        'content_block_delta',
        'content_block_delta',
        'content_block_stop',
        'message_delta',
        'message_stop',
      ],
    );
    const start = JSON.parse(events[0].data);
    assert.equal(start.type, 'message_start');
    assert.equal(start.message.model, 'mock-echo');
    assert.ok(start.message.usage.input_tokens > 0);
    assert.equal(JSON.parse(events.at(-1)!.data).type, 'message_stop');
    assert.equal(sseText(events), 'echo: 事件序列');
  } finally {
    await h.close();
  }
});

test('故障注入：500 / 429(Retry-After) / 401', async () => {
  const h = await startMock();
  try {
    const send = (model: string) =>
      fetch(`${h.url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }] }),
      });

    const boom = await send('mock-boom');
    assert.equal(boom.status, 500);
    assert.equal(((await boom.json()) as any).error.message, 'mock boom');

    const rate = await send('mock-rate');
    assert.equal(rate.status, 429);
    assert.equal(rate.headers.get('retry-after'), '1');
    assert.equal(((await rate.json()) as any).error.message, 'mock rate limited');

    const badkey = await send('mock-badkey');
    assert.equal(badkey.status, 401);
    assert.equal(((await badkey.json()) as any).error.message, 'mock invalid api key');

    // 故障注入对 anthropic 协议同样生效。
    const aBoom = await fetch(`${h.url}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'mock-boom', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(aBoom.status, 500);
  } finally {
    await h.close();
  }
});

test('requests 记录：method/path/headers(小写)/body/at', async () => {
  const h = await startMock();
  try {
    await fetch(`${h.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer secret-token' },
      body: JSON.stringify({ model: 'mock-echo', messages: [{ role: 'user', content: 'hi' }] }),
    });
    await fetch(`${h.url}/v1/models`);

    assert.equal(h.requests.length, 2);
    const [chat, models] = h.requests;
    assert.equal(chat.method, 'POST');
    assert.equal(chat.path, '/v1/chat/completions');
    assert.equal(chat.headers['authorization'], 'Bearer secret-token');
    assert.equal(chat.headers['content-type'], 'application/json');
    assert.equal((chat.body as any).model, 'mock-echo');
    assert.equal(typeof chat.at, 'number');
    assert.ok(chat.at > 0);

    assert.equal(models.method, 'GET');
    assert.equal(models.path, '/v1/models');
    assert.equal(models.body, undefined);
  } finally {
    await h.close();
  }
});

test('GET /v1/models 与 count_tokens', async () => {
  const h = await startMock();
  try {
    const listRes = await fetch(`${h.url}/v1/models`);
    const list = (await listRes.json()) as any;
    assert.equal(list.object, 'list');
    assert.ok(Array.isArray(list.data));
    assert.ok(list.data.length > 0);
    assert.equal(list.data[0].object, 'model');
    const ids = list.data.map((m: any) => m.id);
    for (const needed of ['mock-echo', 'mock-boom', 'mock-rate']) {
      assert.ok(ids.includes(needed), `模型列表缺少 ${needed}`);
    }

    const countRes = await fetch(`${h.url}/v1/messages/count_tokens`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'mock-echo', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(countRes.status, 200);
    assert.ok(((await countRes.json()) as any).input_tokens > 0);
  } finally {
    await h.close();
  }
});

test('带 tools 且模型含 tool：返回 tool_calls / tool_use', async () => {
  const h = await startMock();
  try {
    const tools = [
      { type: 'function', function: { name: 'get_weather', parameters: { type: 'object' } } },
    ];
    const oRes = await fetch(`${h.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'mock-tool', messages: [{ role: 'user', content: '天气' }], tools }),
    });
    const o = (await oRes.json()) as any;
    assert.equal(o.choices[0].finish_reason, 'tool_calls');
    assert.equal(o.choices[0].message.tool_calls[0].function.name, 'get_weather');

    const aRes = await fetch(`${h.url}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'mock-tool',
        max_tokens: 32,
        messages: [{ role: 'user', content: '天气' }],
        tools: [{ name: 'get_weather', input_schema: { type: 'object' } }],
      }),
    });
    const a = (await aRes.json()) as any;
    assert.equal(a.content[0].type, 'tool_use');
    assert.equal(a.content[0].name, 'get_weather');
    assert.equal(a.stop_reason, 'tool_use');
  } finally {
    await h.close();
  }
});

test('坏响应注入：返回 HTML 页面 / 200 但非法 JSON', async () => {
  const h = await startMock();
  try {
    const html = await fetch(`${h.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'mock-html', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(html.status, 200);
    assert.match(html.headers.get('content-type') ?? '', /text\/html/);
    assert.equal(await html.text(), '<html>502 Bad Gateway</html>');

    const bad = await fetch(`${h.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'mock-badjson', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(bad.status, 200);
    assert.match(bad.headers.get('content-type') ?? '', /application\/json/);
    assert.equal(await bad.text(), '{"oops":');
  } finally {
    await h.close();
  }
});

test('slow：延迟约 2000ms 后才响应', async () => {
  const h = await startMock();
  try {
    const t0 = Date.now();
    const res = await fetch(`${h.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'mock-slow', messages: [{ role: 'user', content: '慢' }] }),
    });
    const elapsed = Date.now() - t0;
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as any).choices[0].message.content, 'echo: 慢');
    assert.ok(elapsed >= 1800, `期望 >=1800ms，实际 ${elapsed}ms`);
  } finally {
    await h.close();
  }
});

test('hang：客户端 abort 后能立即脱身，且 close 不留句柄', async () => {
  const h = await startMock();
  try {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 60);
    await assert.rejects(
      fetch(`${h.url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'mock-hang', messages: [{ role: 'user', content: 'hi' }] }),
        signal: ac.signal,
      }),
    );
    clearTimeout(timer);
    // 请求仍然被记录。
    assert.equal(h.requests.at(-1)!.path, '/v1/chat/completions');
  } finally {
    await h.close();
  }
});

test('badstream：流式中途断连（无 [DONE]）', async () => {
  const h = await startMock();
  try {
    const res = await fetch(`${h.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'mock-badstream',
        stream: true,
        messages: [{ role: 'user', content: '断流' }],
      }),
    });
    assert.equal(res.status, 200);
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder();
    let text = '';
    let errored = false;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        text += decoder.decode(value, { stream: true });
      }
    } catch {
      errored = true;
    }
    assert.ok(errored, '期望流读取抛错（socket 被断开）');
    assert.ok(!text.includes('[DONE]'), '断流前不应出现 [DONE]');
    const dataLines = text.split('\n').filter((l) => l.startsWith('data:'));
    assert.ok(dataLines.length >= 2, `期望至少 2 个 delta，实际 ${dataLines.length}`);
  } finally {
    await h.close();
  }
});

test('close 后端口释放，close 幂等', async () => {
  const h = await startMock();
  const url = h.url;
  await h.close();
  await h.close();
  await assert.rejects(fetch(`${url}/v1/models`));
});

test('并发：多次 startMock 端口互不冲突，均可独立关闭', async () => {
  const a = await startMock();
  const b = await startMock();
  try {
    assert.notEqual(a.port, b.port);
    const [ra, rb] = await Promise.all([fetch(`${a.url}/v1/models`), fetch(`${b.url}/v1/models`)]);
    assert.equal(ra.status, 200);
    assert.equal(rb.status, 200);
  } finally {
    await Promise.all([a.close(), b.close()]);
  }
});

test('指定端口：opts.port 生效', async () => {
  const seed = await startMock();
  const port = seed.port;
  await seed.close();
  const h = await startMock({ port });
  try {
    assert.equal(h.port, port);
    assert.equal(h.url, `http://127.0.0.1:${port}`);
    const res = await fetch(`${h.url}/v1/models`);
    assert.equal(res.status, 200);
  } finally {
    await h.close();
  }
});
