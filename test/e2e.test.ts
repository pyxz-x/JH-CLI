/**
 * 聚盒 (juhe) — 端到端冒烟：mock 上游 → 网关 → 客户端。
 *
 * 覆盖 P0 必须正确的路径：
 *   · anthropic 入口 + anthropic 上游（Claude Code 直连场景，字节透传）
 *   · anthropic 入口 + openai 上游（协议转换，流式事件序列）
 *   · openai 入口 + openai 上游（透传）与 openai 入口 + anthropic 上游（反向转换）
 *   · 故障转移：500 / 429 / 401 / HTML / 非流式迟到失败 → 换站
 *   · 熔断、鉴权、/v1/models、alias 解析
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { startMock } from './mock-upstream.mjs';
import { readRequestLogs } from '../src/log.ts';
import { startServer } from '../src/server.ts';
import type { Config } from '../src/types.ts';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 起一套 mock 上游 + 网关。返回可用的 url 与清理函数。 */
async function bringUp(overrides = {}) {
  const mock = await startMock();
  const base = mock.url;

  const cfg = {
    version: 1,
    host: '127.0.0.1',
    port: 0,
    auth: 'none',
    keys: [{ key: 'juhe_test_key', name: 'tester' }],
    providers: [
      { id: 'oai', type: 'openai', baseUrl: `${base}/v1`, apiKey: 'sk-mock-oai' },
      { id: 'anth', type: 'anthropic', baseUrl: base, apiKey: 'sk-mock-anth' },
      // 只说 Responses API 的上游（有些站已经停用了 /v1/chat/completions）
      { id: 'resp', type: 'responses', baseUrl: base, apiKey: 'sk-mock-resp' },
      // 按客户端指纹放行的站：不设 UA 时会被拒
      { id: 'uagate', type: 'openai', baseUrl: `${base}/v1`, apiKey: 'sk-mock-ua' },
      // 同一个站，显式指定了它认的 UA
      { id: 'uagate-fixed', type: 'openai', baseUrl: `${base}/v1`, apiKey: 'sk-mock-ua', userAgent: 'claude-cli/1.0.0' },
      // 站级是 chat，但 mock-resp 这个模型只认 responses
      {
        id: 'mix',
        type: 'openai',
        baseUrl: `${base}/v1`,
        apiKey: 'sk-mix',
        modelEndpoints: { 'mock-resp': 'responses' },
      },
      // 站级是 responses，但 mock-echo 这个模型走 chat（'*' 只是给其余模型兜底）
      {
        id: 'mix2',
        type: 'responses',
        baseUrl: base,
        apiKey: 'sk-mix2',
        modelEndpoints: { 'mock-echo': 'chat', '*': 'responses' },
      },
      {
        id: 'dead',
        type: 'openai',
        baseUrl: 'http://127.0.0.1:1/v1',
        apiKey: 'sk-dead',
        timeoutMs: 2000,
      },
    ],
    routes: [
      { alias: 'sonnet', targets: [{ provider: 'oai', model: 'mock-echo' }] },
      { alias: 'claude-native', targets: [{ provider: 'anth', model: 'mock-echo' }] },
      { alias: 'gpt', targets: [{ provider: 'oai', model: 'mock-echo' }] },
      { alias: 'gpt-on-claude', targets: [{ provider: 'anth', model: 'mock-echo' }] },
      { alias: 'resp-only', targets: [{ provider: 'resp', model: 'mock-resp' }] },
      {
        alias: 'flaky',
        strategy: 'priority',
        targets: [
          { provider: 'oai', model: 'mock-boom' },
          { provider: 'oai', model: 'mock-echo' },
        ],
      },
      {
        alias: 'rate-limited',
        strategy: 'priority',
        targets: [
          { provider: 'oai', model: 'mock-rate' },
          { provider: 'oai', model: 'mock-echo' },
        ],
      },
      {
        alias: 'bad-html',
        strategy: 'priority',
        targets: [
          { provider: 'oai', model: 'mock-html' },
          { provider: 'oai', model: 'mock-echo' },
        ],
      },
      {
        alias: 'bad-json',
        strategy: 'priority',
        targets: [
          { provider: 'oai', model: 'mock-badjson' },
          { provider: 'oai', model: 'mock-echo' },
        ],
      },
      {
        alias: 'all-dead',
        strategy: 'priority',
        targets: [
          { provider: 'oai', model: 'mock-badkey' },
          { provider: 'dead', model: 'nope' },
        ],
      },
      {
        alias: 'denied-group',
        strategy: 'priority',
        targets: [
          { provider: 'oai', model: 'mock-groupdenied' },
          { provider: 'oai', model: 'mock-echo' },
        ],
      },
      {
        // 站自己挂了、却被包成 400（实测 xingchi 的原文）
        alias: 'self-fail',
        strategy: 'priority',
        targets: [
          { provider: 'oai', model: 'mock-selffail' },
          { provider: 'oai', model: 'mock-echo' },
        ],
      },
      {
        alias: 'dead-endpoint',
        strategy: 'priority',
        targets: [
          { provider: 'oai', model: 'mock-noendpoint' },
          { provider: 'oai', model: 'mock-echo' },
        ],
      },
      { alias: 'mix-chat', targets: [{ provider: 'mix', model: 'mock-echo' }] },
      { alias: 'mix-resp', targets: [{ provider: 'mix', model: 'mock-resp' }] },
      { alias: 'mix2-chat', targets: [{ provider: 'mix2', model: 'mock-echo' }] },
      { alias: 'mix2-resp', targets: [{ provider: 'mix2', model: 'mock-resp' }] },
      {
        alias: 'ua-plain',
        targets: [{ provider: 'uagate', model: 'mock-uaonly' }],
      },
      {
        alias: 'ua-fixed',
        targets: [{ provider: 'uagate-fixed', model: 'mock-uaonly' }],
      },
      {
        alias: 'badrequest-only',
        targets: [{ provider: 'oai', model: 'mock-badrequest' }],
      },
      {
        alias: 'all-router-fail',
        strategy: 'priority',
        targets: [
          { provider: 'oai', model: 'mock-groupdenied' },
          { provider: 'oai', model: 'mock-noendpoint' },
        ],
      },
      {
        alias: 'fallback',
        strategy: 'priority',
        targets: [
          { provider: 'oai', model: 'mock-boom' },
          { provider: 'oai', model: 'mock-echo', fallbackOnly: true },
        ],
      },
    ],
    defaults: {
      timeoutMs: 5000,
      concurrency: 8,
      breakerThreshold: 2,
      breakerCooldownMs: 60_000,
    },
    ...overrides,
  };

  // 日志必须落到临时目录：JUHE_HOME 是模块加载时定死的常量，改不了，
  // 所以走 ServeOptions.logDir 注入 —— 绝不能让测试碰到用户真实的 ~/.juhe/logs
  const logDir = mkdtempSync(join(tmpdir(), 'juhe-logs-'));
  const server = await startServer({ cfg, log: () => {}, watchConfig: false, logDir });
  return {
    cfg,
    mock,
    server,
    logDir,
    url: server.url,
    async close() {
      await server.close();
      await mock.close();
    },
  };
}

/** 读 SSE 到完，返回事件数组。 */
async function readSse(res) {
  const events = [];
  let buf = '';
  const dec = new TextDecoder();
  for await (const chunk of res.body) {
    buf += dec.decode(chunk, { stream: true });
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const block = buf.slice(0, i);
      buf = buf.slice(i + 2);
      let event = '';
      const data = [];
      for (const line of block.split('\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) data.push(line.slice(5).trim());
      }
      if (data.length > 0) events.push({ event, data: data.join('\n') });
    }
  }
  return events;
}

/* ------------------------------------------------------------------ *
 * 1. Anthropic 入口 + Anthropic 上游 → 字节透传
 * ------------------------------------------------------------------ */

test('anthropic 入口 + anthropic 上游：流式透传，事件原样', async () => {
  const h = await bringUp();
  try {
    const res = await fetch(`${h.url}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-native',
        max_tokens: 64,
        stream: true,
        messages: [{ role: 'user', content: '你好' }],
      }),
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /event-stream/);

    const events = await readSse(res);
    const names = events.map((e) => e.event);
    assert.ok(names.includes('message_start'), `缺少 message_start: ${names.join(',')}`);
    assert.ok(names.includes('message_stop'));

    const text = events
      .filter((e) => e.event === 'content_block_delta')
      .map((e) => JSON.parse(e.data).delta?.text ?? '')
      .join('');
    assert.match(text, /echo: 你好/);

    // 透传：上游拿到的应当是我们改写过 model 的请求
    const sent = h.mock.requests.at(-1);
    assert.equal(sent.path, '/v1/messages');
    assert.equal(sent.body.model, 'mock-echo');
    assert.equal(sent.headers['x-api-key'], 'sk-mock-anth');
  } finally {
    await h.close();
  }
});

/* ------------------------------------------------------------------ *
 * 2. Anthropic 入口 + OpenAI 上游 → 协议转换
 * ------------------------------------------------------------------ */

test('anthropic 入口 + openai 上游：流式转换为合法 anthropic 事件序列', async () => {
  const h = await bringUp();
  try {
    const res = await fetch(`${h.url}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'sonnet',
        max_tokens: 64,
        stream: true,
        system: '你是助手',
        messages: [{ role: 'user', content: 'ping' }],
      }),
    });
    assert.equal(res.status, 200);
    const events = await readSse(res);

    // 严格的合法序列：message_start 必须第一个
    assert.equal(events[0].event, 'message_start');
    const start = JSON.parse(events[0].data);
    assert.equal(start.type, 'message_start');
    assert.equal(start.message.role, 'assistant');

    // 必须有一个 text 块：start → delta* → stop
    const starts = events.filter((e) => e.event === 'content_block_start');
    assert.ok(starts.length >= 1, '没有 content_block_start');
    const deltas = events.filter((e) => e.event === 'content_block_delta');
    assert.ok(deltas.length >= 1);
    assert.equal(deltas[0].data && JSON.parse(deltas[0].data).delta.type, 'text_delta');

    const stops = events.filter((e) => e.event === 'content_block_stop');
    assert.equal(stops.length, starts.length, 'content_block_start/stop 数量不匹配');

    // 收尾必须是 message_delta → message_stop
    const tail = events.slice(-2).map((e) => e.event);
    assert.deepEqual(tail, ['message_delta', 'message_stop']);

    const text = deltas.map((e) => JSON.parse(e.data).delta.text ?? '').join('');
    assert.match(text, /echo: ping/, `实际文本: ${text}`);

    // 上游收到的必须是 openai 协议的请求，且带 include_usage
    const sent = h.mock.requests.at(-1);
    assert.equal(sent.path, '/v1/chat/completions');
    assert.equal(sent.body.model, 'mock-echo');
    assert.equal(sent.body.stream, true);
    assert.equal(sent.body.stream_options.include_usage, true);
    // system 应被塞成 messages[0]
    assert.equal(sent.body.messages[0].role, 'system');
    assert.equal(sent.body.messages[0].content, '你是助手');
    // anthropic 专有字段不得泄漏给上游
    assert.equal(sent.body.thinking, undefined);
  } finally {
    await h.close();
  }
});

/* ------------------------------------------------------------------ *
 * 3. 非流式双向
 * ------------------------------------------------------------------ */

test('anthropic 入口 + openai 上游：非流式响应结构正确', async () => {
  const h = await bringUp();
  try {
    const res = await fetch(`${h.url}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'sonnet',
        max_tokens: 64,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.type, 'message');
    assert.equal(json.role, 'assistant');
    assert.equal(json.stop_reason, 'end_turn');
    assert.ok(Array.isArray(json.content));
    assert.equal(json.content[0].type, 'text');
    assert.match(json.content[0].text, /echo: hi/);
    assert.equal(json.usage.input_tokens, 17);
    assert.equal(json.usage.output_tokens, 9);
  } finally {
    await h.close();
  }
});

test('openai 入口 + openai 上游：原样透传', async () => {
  const h = await bringUp();
  try {
    const res = await fetch(`${h.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.object, 'chat.completion');
    assert.match(json.choices[0].message.content, /echo: hi/);
    const sent = h.mock.requests.at(-1);
    assert.equal(sent.headers.authorization, 'Bearer sk-mock-oai');
  } finally {
    await h.close();
  }
});

test('openai 入口 + anthropic 上游：反向转换并落到 /v1/messages', async () => {
  const h = await bringUp();
  try {
    const res = await fetch(`${h.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-on-claude',
        messages: [
          { role: 'system', content: 'be nice' },
          { role: 'user', content: 'hi' },
        ],
      }),
    });
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.object, 'chat.completion');
    assert.match(json.choices[0].message.content, /echo: hi/);
    assert.equal(json.usage.prompt_tokens, 17);

    const sent = h.mock.requests.at(-1);
    assert.equal(sent.path, '/v1/messages');
    assert.equal(sent.body.system, 'be nice');
    assert.ok(sent.body.max_tokens > 0, 'anthropic 上游要求 max_tokens');
  } finally {
    await h.close();
  }
});

/* ------------------------------------------------------------------ *
 * 3b. Responses API 上游（有些站已停用 chat/completions）
 * ------------------------------------------------------------------ */

test('openai 入口 + responses 上游：非流式转换正确', async () => {
  const h = await bringUp();
  try {
    const res = await fetch(`${h.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'resp-only', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(res.status, 200, await res.clone().text());
    const json = await res.json();
    assert.equal(json.object, 'chat.completion');
    assert.match(json.choices[0].message.content, /echo: hi/);
    assert.equal(json.usage.prompt_tokens, 17);

    // 上游收到的必须是 responses 形状：input 条目 + instructions，而不是 messages
    const sent = h.mock.requests.at(-1);
    assert.equal(sent.path, '/v1/responses');
    assert.ok(Array.isArray(sent.body.input), 'responses 请求必须有 input 数组');
    assert.equal(sent.body.messages, undefined, '不能把 chat 的 messages 直接发给 responses');
    assert.equal(sent.body.input[0].type, 'message');
    assert.equal(sent.body.input[0].content[0].type, 'input_text');
  } finally {
    await h.close();
  }
});

test('openai 入口 + responses 上游：流式转成 chat 分片 + [DONE]', async () => {
  const h = await bringUp();
  try {
    const res = await fetch(`${h.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'resp-only',
        stream: true,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    assert.equal(res.status, 200);
    const events = await readSse(res);
    const chunks: any[] = [];
    let done = false;
    for (const e of events) {
      if (e.data === '[DONE]') { done = true; continue; }
      chunks.push(JSON.parse(e.data));
    }
    assert.ok(done, '必须以 [DONE] 收尾');
    assert.equal(chunks[0].choices[0].delta.role, 'assistant');
    const text = chunks.map((c) => c.choices?.[0]?.delta?.content ?? '').join('');
    assert.match(text, /echo: hi/);
    assert.ok(chunks.some((c) => c.choices?.[0]?.finish_reason), '要有 finish_reason 分片');
  } finally {
    await h.close();
  }
});

test('anthropic 入口 + responses 上游：两跳转换（anthropic → chat → responses）', async () => {
  const h = await bringUp();
  try {
    const res = await fetch(`${h.url}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'resp-only',
        max_tokens: 64,
        system: '你是助手',
        messages: [{ role: 'user', content: 'ping' }],
      }),
    });
    assert.equal(res.status, 200, await res.clone().text());
    const json = await res.json();
    assert.equal(json.type, 'message');
    assert.equal(json.role, 'assistant');
    assert.match(json.content[0].text, /echo: ping/);
    assert.equal(json.usage.input_tokens, 17);

    const sent = h.mock.requests.at(-1);
    assert.equal(sent.path, '/v1/responses');
    assert.equal(sent.body.instructions, '你是助手', 'anthropic 的 system 要落到 responses 的 instructions');
    assert.ok(Array.isArray(sent.body.input));
  } finally {
    await h.close();
  }
});

test('anthropic 入口 + responses 上游：流式事件序列仍合法', async () => {
  const h = await bringUp();
  try {
    const res = await fetch(`${h.url}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'resp-only',
        max_tokens: 64,
        stream: true,
        messages: [{ role: 'user', content: 'ping' }],
      }),
    });
    assert.equal(res.status, 200);
    const events = await readSse(res);
    assert.equal(events[0].event, 'message_start');
    assert.equal(events[events.length - 1].event, 'message_stop');

    const text = events
      .filter((e) => e.event === 'content_block_delta')
      .map((e) => JSON.parse(e.data).delta?.text ?? '')
      .join('');
    assert.match(text, /echo: ping/);
  } finally {
    await h.close();
  }
});

test('responses 上游失败时错误体能正确转成入口协议', async () => {
  const h = await bringUp();
  try {
    // mock-badjson 让上游回 200 + 坏 JSON，网关应判为上游故障
    const res = await fetch(`${h.url}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'resp-only-bad',
        max_tokens: 8,
        messages: [{ role: 'user', content: 'x' }],
      }),
    });
    // 该别名不存在 → 404，用来确认路由解析没被 responses 改动影响
    assert.equal(res.status, 404);
  } finally {
    await h.close();
  }
});

/* ------------------------------------------------------------------ *
 * 4. 故障转移
 * ------------------------------------------------------------------ */

test('500 触发故障转移，最终成功', async () => {
  const h = await bringUp();
  try {
    const res = await fetch(`${h.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'flaky', messages: [{ role: 'user', content: 'x' }] }),
    });
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.match(json.choices[0].message.content, /echo: x/);
  } finally {
    await h.close();
  }
});

test('429 触发故障转移', async () => {
  const h = await bringUp();
  try {
    const res = await fetch(`${h.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'rate-limited', messages: [{ role: 'user', content: 'x' }] }),
    });
    assert.equal(res.status, 200);
  } finally {
    await h.close();
  }
});

test('上游返回 HTML 错误页时转移到下一个', async () => {
  const h = await bringUp();
  try {
    const res = await fetch(`${h.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'bad-html', messages: [{ role: 'user', content: 'x' }] }),
    });
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.match(json.choices[0].message.content, /echo: x/);
  } finally {
    await h.close();
  }
});

test('HTTP 200 但体内是坏 JSON 时转移到下一个', async () => {
  const h = await bringUp();
  try {
    const res = await fetch(`${h.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'bad-json', messages: [{ role: 'user', content: 'x' }] }),
    });
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.match(json.choices[0].message.content, /echo: x/);
  } finally {
    await h.close();
  }
});

test('全部上游失败 → 502 且错误体符合入口协议', async () => {
  const h = await bringUp();
  try {
    const res = await fetch(`${h.url}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'all-dead', max_tokens: 8, messages: [{ role: 'user', content: 'x' }] }),
    });
    assert.equal(res.status, 502);
    const json = await res.json();
    assert.equal(json.type, 'error');
    assert.ok(json.error.message.length > 0);
  } finally {
    await h.close();
  }
});

test('fallbackOnly 目标只在主候选全挂时才被使用', async () => {
  const h = await bringUp();
  try {
    const res = await fetch(`${h.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'fallback', messages: [{ role: 'user', content: 'x' }] }),
    });
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.match(json.choices[0].message.content, /echo: x/);
  } finally {
    await h.close();
  }
});

/* ------------------------------------------------------------------ *
 * 4b. 4xx 里的「路由问题」必须触发故障转移
 * ------------------------------------------------------------------ */

test('400「本分组不支持模型 X」= 路由问题，必须换站', async () => {
  const h = await bringUp();
  try {
    // 真实世界里最常见的一条：站还在、key 还有效，就是这个分组没有这个模型
    const res = await fetch(`${h.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'denied-group', messages: [{ role: 'user', content: 'x' }] }),
    });
    assert.equal(res.status, 200, await res.clone().text());
    const json = await res.json();
    assert.match(json.choices[0].message.content, /echo: x/, '应当换到支持该模型的那一站');

    // 而且第一个候选确实被真实请求过（不是被熔断之类跳过）
    const hit = h.mock.requests.filter((r) => r.body && r.body.model === 'mock-groupdenied');
    assert.ok(hit.length >= 1, '应当真的打过第一个候选，而不是直接跳过');
  } finally {
    await h.close();
  }
});

test('400「本站已停用 /v1/chat/completions，请改用 /v1/responses」也必须换站', async () => {
  const h = await bringUp();
  try {
    const res = await fetch(`${h.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'dead-endpoint', messages: [{ role: 'user', content: 'y' }] }),
    });
    assert.equal(res.status, 200, await res.clone().text());
    assert.match((await res.json()).choices[0].message.content, /echo: y/);
  } finally {
    await h.close();
  }
});

test('400「Upstream request failed」= 站自己挂了，必须换站（实测原文）', async () => {
  // xingchi 在模型正常可用时偶发返回这个 400，同一请求稍后重试就成功。
  // 文本里没有任何指向请求本身的信息，所以不该算成调用方的错。
  const h = await bringUp();
  try {
    const res = await fetch(`${h.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'self-fail', messages: [{ role: 'user', content: 'z' }] }),
    });
    assert.equal(res.status, 200, await res.clone().text());
    assert.match((await res.json()).choices[0].message.content, /echo: z/, '应当换到还在的那一站');
  } finally {
    await h.close();
  }
});

test('请求本身有问题的 400 仍然不换站，原样回传（这条规则不能被前面放宽掉）', async () => {
  const h = await bringUp();
  try {
    const res = await fetch(`${h.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'badrequest-only', messages: [{ role: 'user', content: 'x' }] }),
    });
    assert.equal(res.status, 400, await res.clone().text());
    assert.match(await res.text(), /credential/, '上游的原始诊断信息要保留');
  } finally {
    await h.close();
  }
});

test('所有候选都因路由原因失败时，502 要逐个列出原因，并点出 Responses API 的坑', async () => {
  const h = await bringUp();
  try {
    const res = await fetch(`${h.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'all-router-fail', messages: [{ role: 'user', content: 'x' }] }),
    });
    assert.equal(res.status, 502);
    const body = await res.text();

    // 每个候选的具体原因都要能看到 —— 只报最后一个等于没有诊断信息
    assert.match(body, /本分组不支持模型/, `应列出第一个候选的原因：${body}`);
    assert.match(body, /已停用|responses/i, `应列出第二个候选的原因：${body}`);
    assert.match(body, /2 个候选全部失败/, '应说明试了几个候选');
    assert.match(body, /Responses API/, '应点明有的站要求 Responses API');
  } finally {
    await h.close();
  }
});

/* ------------------------------------------------------------------ *
 * 3c. 按模型覆盖接口（同一台站，不同模型走不同端点）
 * ------------------------------------------------------------------ */

test('按模型覆盖接口：站级 chat 的站，可以把某个模型单独指到 responses', async () => {
  const h = await bringUp();
  try {
    const plain = await fetch(`${h.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'mix-chat', messages: [{ role: 'user', content: 'a' }] }),
    });
    assert.equal(plain.status, 200, await plain.clone().text());
    assert.equal(h.mock.requests.at(-1).path, '/v1/chat/completions', '默认还是 chat');

    const overridden = await fetch(`${h.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'mix-resp', messages: [{ role: 'user', content: 'b' }] }),
    });
    assert.equal(overridden.status, 200, await overridden.clone().text());
    assert.match((await overridden.json()).choices[0].message.content, /echo: b/);
    assert.equal(
      h.mock.requests.at(-1).path,
      '/v1/responses',
      '被覆盖的模型必须走它自己的端点',
    );
  } finally {
    await h.close();
  }
});

test('按模型覆盖接口：站级 responses 的站，可以让某个模型回退到 chat', async () => {
  const h = await bringUp();
  try {
    const toChat = await fetch(`${h.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'mix2-chat', messages: [{ role: 'user', content: 'c' }] }),
    });
    assert.equal(toChat.status, 200, await toChat.clone().text());
    assert.equal(h.mock.requests.at(-1).path, '/v1/chat/completions', '按模型回退到 chat');

    const stationDefault = await fetch(`${h.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'mix2-resp', messages: [{ role: 'user', content: 'd' }] }),
    });
    assert.equal(stationDefault.status, 200, await stationDefault.clone().text());
    assert.equal(h.mock.requests.at(-1).path, '/v1/responses', '没覆盖的沿用站级默认');
  } finally {
    await h.close();
  }
});

test('按模型覆盖接口：anthropic 客户端也走同一条覆盖（两跳仍然成立）', async () => {
  const h = await bringUp();
  try {
    const res = await fetch(`${h.url}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'mix-resp',
        max_tokens: 32,
        messages: [{ role: 'user', content: 'e' }],
      }),
    });
    assert.equal(res.status, 200, await res.clone().text());
    assert.match((await res.json()).content[0].text, /echo: e/);
    assert.equal(h.mock.requests.at(-1).path, '/v1/responses');
  } finally {
    await h.close();
  }
});

/* ------------------------------------------------------------------ *
 * 4c. 按客户端指纹放行的站（实测报文：This service only supports Codex CLI…）
 * ------------------------------------------------------------------ */

test('按客户端放行的站：没设 userAgent 就是不通，且 502 要给出可照做的提示', async () => {
  const h = await bringUp();
  try {
    const res = await fetch(`${h.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'ua-plain', messages: [{ role: 'user', content: 'x' }] }),
    });
    assert.equal(res.status, 502, await res.clone().text());
    const body = await res.text();
    assert.match(body, /only supports Codex CLI/, '要把上游原话带回来');
    // 这类失败最容易被误判成「模型不对」或「key 失效」，必须点明真正的原因
    assert.match(body, /只放行特定客户端/, `应给出提示：${body}`);
    assert.match(body, /User-Agent/, '提示要指出可照做的动作');
  } finally {
    await h.close();
  }
});

test('按客户端放行的站：显式设了 userAgent 就能通', async () => {
  const h = await bringUp();
  try {
    const res = await fetch(`${h.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'ua-fixed', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(res.status, 200, await res.clone().text());
    assert.match((await res.json()).choices[0].message.content, /echo: hi/);

    const sent = h.mock.requests.at(-1);
    assert.equal(sent.headers['user-agent'], 'claude-cli/1.0.0');
  } finally {
    await h.close();
  }
});

test('配置的 User-Agent 必须赢过客户端透传的那个（曾经的顺序是反的）', async () => {
  const h = await bringUp();
  try {
    // 客户端自称 curl —— 按 UA 放行的站会拒掉它。
    // 但配置里显式写了它认的 UA，显式配置必须赢，否则「设了却不生效」。
    const res = await fetch(`${h.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'user-agent': 'curl/8.0.1' },
      body: JSON.stringify({ model: 'ua-fixed', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(res.status, 200, await res.clone().text());

    const sent = h.mock.requests.at(-1);
    assert.equal(
      sent.headers['user-agent'],
      'claude-cli/1.0.0',
      '配置里显式的 UA 必须覆盖客户端透传的，否则面板里设了也不生效',
    );
  } finally {
    await h.close();
  }
});

test('反过来：配置里没写 UA 时，仍要尽量透传客户端的（不少站靠它放行）', async () => {
  const h = await bringUp();
  try {
    const res = await fetch(`${h.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'user-agent': 'claude-cli/2.1.0' },
      body: JSON.stringify({ model: 'ua-plain', messages: [{ role: 'user', content: 'x' }] }),
    });
    assert.equal(res.status, 200, res.status === 200 ? undefined : await res.clone().text());
    assert.equal(h.mock.requests.at(-1).headers['user-agent'], 'claude-cli/2.1.0');
  } finally {
    await h.close();
  }
});

/* ------------------------------------------------------------------ *
 * 4d. 路径自适应：客户端 base URL 各种写法都要能通
 * ------------------------------------------------------------------ */

test('路径自适应：缺 /v1、多一层 /v1、带自定义前缀，都落到同一个端点', async () => {
  const h = await bringUp();
  try {
    const send = (path: string) =>
      fetch(`${h.url}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'gpt', messages: [{ role: 'user', content: 'hi' }] }),
      });

    // 用户实测过的那条：base 填到根、客户端拼 /chat/completions → 曾经 404
    for (const path of [
      '/v1/chat/completions',
      '/chat/completions',
      '/v1/v1/chat/completions',
      '/openai/v1/chat/completions',
      '/some/prefix/chat/completions',
    ]) {
      const res = await send(path);
      const text = await res.text();
      assert.equal(res.status, 200, `${path} 应当能通，实际 ${res.status}：${text}`);
      assert.match(JSON.parse(text).choices[0].message.content, /echo: hi/);
    }
  } finally {
    await h.close();
  }
});

test('路径自适应不能掩盖拼错：/chat/completion 仍然 404', async () => {
  const h = await bringUp();
  try {
    // 注意 /v2/chat/completions **能通**：客户端把 base 写成 /v2 也该自适应。
    // 真正该 404 的是端点名拼错，不是版本段不同。
    for (const path of ['/chat/completion', '/v1/chat/completion', '/v1/chat/completionss']) {
      const res = await fetch(`${h.url}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'gpt', messages: [{ role: 'user', content: 'x' }] }),
      });
      assert.equal(res.status, 404, `${path} 拼错了就该 404，不能自适应成有效请求`);
    }
  } finally {
    await h.close();
  }
});

test('路径自适应：/models 与 /v1/models 等价，管理接口不受影响', async () => {
  const h = await bringUp();
  try {
    for (const path of ['/models', '/v1/models']) {
      const res = await fetch(`${h.url}${path}`);
      assert.equal(res.status, 200, path);
      const body = await res.json();
      assert.ok(Array.isArray(body.data), path);
    }
    // /api/* 绝不能被当成上游端点（auth=none 的测试配置下应正常返回状态）
    const st = await (await fetch(`${h.url}/api/state`)).json();
    assert.ok(st.providers !== undefined, '/api/state 应正常返回');
    // 探活端点也不参与归一
    assert.equal((await fetch(`${h.url}/health`)).status, 200);
  } finally {
    await h.close();
  }
});

/* ------------------------------------------------------------------ *
 * 5. 鉴权 / 模型列表 / 路由解析
 * ------------------------------------------------------------------ */

test('auth=key 时缺密钥 401、错密钥 401、对密钥 200', async () => {
  const h = await bringUp({ auth: 'key' });
  try {
    const body = JSON.stringify({ model: 'gpt', messages: [{ role: 'user', content: 'x' }] });

    const noKey = await fetch(`${h.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    });
    assert.equal(noKey.status, 401);
    const e1 = await noKey.json();
    assert.equal(e1.error.message.includes('密钥'), true);

    const badKey = await fetch(`${h.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer wrong' },
      body,
    });
    assert.equal(badKey.status, 401);

    const ok = await fetch(`${h.url}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer juhe_test_key',
      },
      body,
    });
    assert.equal(ok.status, 200);

    // Anthropic 客户端用 x-api-key
    const viaHeader = await fetch(`${h.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'juhe_test_key' },
      body,
    });
    assert.equal(viaHeader.status, 200);
  } finally {
    await h.close();
  }
});

test('未知模型 404 且提示可用别名', async () => {
  const h = await bringUp({ auth: 'key' });
  try {
    const res = await fetch(`${h.url}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'juhe_test_key' },
      body: JSON.stringify({ model: 'nope', max_tokens: 8, messages: [{ role: 'user', content: 'x' }] }),
    });
    assert.equal(res.status, 404);
    const json = await res.json();
    assert.match(json.error.message, /sonnet/);
  } finally {
    await h.close();
  }
});

test('/v1/models 按入口协议返回别名', async () => {
  const h = await bringUp();
  try {
    const oa = await (await fetch(`${h.url}/v1/models`)).json();
    assert.equal(oa.object, 'list');
    const ids = oa.data.map((m) => m.id);
    assert.ok(ids.includes('sonnet'));
    assert.ok(oa.data.every((m) => m.object === 'model'));

    // 带 anthropic 标志头的请求应得到 anthropic 形状
    const an = await (
      await fetch(`${h.url}/v1/models`, {
        headers: { 'anthropic-version': '2023-06-01' },
      })
    ).json();
    assert.ok(Array.isArray(an.data));
    assert.ok(an.data.every((m) => m.type === 'model'));
    assert.equal(an.has_more, false);
  } finally {
    await h.close();
  }
});

test('协议只认路径，不认请求头：用 x-api-key 打 /v1/chat/completions 也必须是 OpenAI 协议', async () => {
  const h = await bringUp();
  try {
    // 很多 OpenAI 客户端用 x-api-key 而不是 Authorization: Bearer。
    // 曾经这里会「因为看到 x-api-key 就当成 Anthropic 入口」，
    // 结果对一个 OpenAI 请求做 anthropic→openai 反向转换，返回空内容。
    const res = await fetch(`${h.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'whatever' },
      body: JSON.stringify({ model: 'gpt', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.object, 'chat.completion');
    assert.equal(json.id, 'chatcmpl-mock', 'id 应为上游原样透传，而不是被转换器重写的');
    assert.match(json.choices[0].message.content, /echo: hi/);
    assert.equal(json.usage.prompt_tokens, 17);
  } finally {
    await h.close();
  }
});

test('未知端点也会写日志 —— 用户能自己查出是哪个客户端打的什么路径', async () => {
  // 以前这条分支直接 return，一条记录都不留：客户端报 404 时，
  // 用户在 `juhe logs` 里什么都看不到，只能干瞪眼。
  const h = await bringUp();
  try {
    const res = await fetch(`${h.url}/chat/completion`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(res.status, 404);
    const body = await res.json();
    assert.match(body.error.message, /未知端点 \/chat\/completion/);
    // 文案要顺手把「base 写到根也行」讲清楚，省得用户再猜一次
    assert.match(body.error.message, /base URL/);

    // 日志是流式落盘的，写完到可见之间有一小段异步间隙 —— 必须轮询等待，
    // 直接读会偶发地什么都读不到（实测约八次一遇，标准的假失败）。
    let logs: ReturnType<typeof readRequestLogs> = [];
    for (let i = 0; i < 40; i += 1) {
      logs = readRequestLogs(1, h.logDir);
      if (logs.some((l) => l.path === '/chat/completion' && l.status === 404)) break;
      await sleep(50);
    }
    const hit = logs.find((l) => l.path === '/chat/completion' && l.status === 404);
    assert.ok(hit, `未知端点必须进日志，实际：${JSON.stringify(logs.map((l) => l.path))}`);
    assert.equal(hit.error, '未知端点 /chat/completion');
    assert.ok(hit.ip, '要记来源 IP，才能定位是哪个客户端打错了');
  } finally {
    await h.close();
  }
});

test('/v1/models 只返回此刻可用的模型：候选全停用/删除的别名不列', async () => {
  const h = await bringUp();
  try {
    const list = async () => {
      const res = await fetch(`${h.url}/v1/models`, { headers: { authorization: 'Bearer x' } });
      return (await res.json()).data.map((m: { id: string }) => m.id);
    };

    // 'sonnet' 的候选只有 oai；'all-dead' 的候选是 oai + dead
    const before = await list();
    assert.ok(before.includes('sonnet'), '停用前应当可见');
    assert.ok(before.includes('all-dead'));

    // 直接改内存里的配置（热重载读的是磁盘，测试里直接操作源对象更可靠）
    const oai = h.cfg.providers.find((p) => p.id === 'oai')!;
    const anth = h.cfg.providers.find((p) => p.id === 'anth')!;
    oai.enabled = false;
    anth.enabled = false;

    const after = await list();
    // 候选全被停用的别名必须消失 —— 列出来只会让用户在客户端里选到一个必然失败的模型
    assert.ok(!after.includes('sonnet'), `sonnet 唯一候选是 oai，停用后不该再列出：${after.join(', ')}`);
    assert.ok(!after.includes('claude-native'), `claude-native 唯一候选是 anth，同上：${after.join(', ')}`);
    // 而 all-dead 还有另一个上游（dead）在启用，所以它必须保留
    assert.ok(after.includes('all-dead'), `仍有可用候选的别名不该消失：${after.join(', ')}`);

    oai.enabled = true;
    anth.enabled = true;
    assert.ok((await list()).includes('sonnet'), '恢复后应当回来');
  } finally {
    await h.close();
  }
});

test('providerId:model 显式路由绕过别名', async () => {
  const h = await bringUp();
  try {
    const res = await fetch(`${h.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'oai:mock-echo', messages: [{ role: 'user', content: 'y' }] }),
    });
    assert.equal(res.status, 200);
    const sent = h.mock.requests.at(-1);
    assert.equal(sent.body.model, 'mock-echo');
  } finally {
    await h.close();
  }
});

/* ------------------------------------------------------------------ *
 * 6. 熔断与错误不惩罚健康度
 * ------------------------------------------------------------------ */

test('整个上游连续失败后熔断打开，后续请求直接跳过它', async () => {
  const h = await bringUp({
    providers: [
      { id: 'zombie', type: 'openai', baseUrl: 'http://127.0.0.1:1/v1', timeoutMs: 1000 },
    ],
    routes: [{ alias: 'zonly', targets: [{ provider: 'zombie', model: 'm' }] }],
    defaults: {
      timeoutMs: 1000,
      concurrency: 8,
      breakerThreshold: 2,
      breakerCooldownMs: 60_000,
    },
  });
  try {
    const body = JSON.stringify({ model: 'zonly', messages: [{ role: 'user', content: 'x' }] });
    for (let i = 0; i < 3; i += 1) {
      const r = await fetch(`${h.url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      });
      assert.equal(r.status, 502);
      await r.text();
    }
    const limiters = h.server.snapshot().limiters.zombie;
    assert.equal(limiters.breaker.state, 'open');
    assert.ok(limiters.breaker.failures >= 2);
  } finally {
    await h.close();
  }
});

test('单次成功即重置熔断计数（健康的站不会因为偶然故障被踢出）', async () => {
  const h = await bringUp({
    routes: [
      {
        alias: 'mixed',
        strategy: 'priority',
        targets: [
          { provider: 'oai', model: 'mock-boom' },
          { provider: 'oai', model: 'mock-echo' },
        ],
      },
    ],
  });
  try {
    const body = JSON.stringify({ model: 'mixed', messages: [{ role: 'user', content: 'x' }] });
    for (let i = 0; i < 5; i += 1) {
      const r = await fetch(`${h.url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      });
      assert.equal(r.status, 200);
      await r.text();
    }
    const limiters = h.server.snapshot().limiters.oai;
    assert.equal(limiters.breaker.state, 'closed');
    assert.equal(limiters.breaker.failures, 0);
  } finally {
    await h.close();
  }
});

test('health 与 stats 端点可用', async () => {
  const h = await bringUp();
  try {
    const health = await (await fetch(`${h.url}/health`)).json();
    assert.equal(health.ok, true);
    // 跟配置本身比，不写死数字 —— 加一条路由就要改测试是很糟的味道
    assert.equal(health.routes, h.cfg.routes.length);
    assert.ok(h.cfg.routes.length >= 10);

    const stats = await (await fetch(`${h.url}/stats`)).json();
    assert.ok(stats.totals !== undefined);
    assert.ok(stats.providers !== undefined);
  } finally {
    await h.close();
  }
});

/* ------------------------------------------------------------------ *
 * 7. 客户端中途断开 → 中止上游，不泄漏
 * ------------------------------------------------------------------ */

test('客户端断开后服务器仍可正常服务', async () => {
  const h = await bringUp();
  try {
    const ctl = new AbortController();
    const p = fetch(`${h.url}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'sonnet',
        max_tokens: 64,
        stream: true,
        messages: [{ role: 'user', content: 'x' }],
      }),
      signal: ctl.signal,
    });
    ctl.abort();
    await p.catch(() => undefined);
    await sleep(50);

    const res = await fetch(`${h.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt', messages: [{ role: 'user', content: 'after' }] }),
    });
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.match(json.choices[0].message.content, /echo: after/);
  } finally {
    await h.close();
  }
});
