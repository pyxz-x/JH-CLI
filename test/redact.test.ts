/**
 * 聚盒 (juhe) — 密钥泄露防线的回归测试。
 *
 * 要守住的是一个很容易复发的性质：**上游回显了密钥，而我们把那段文本转发出去了。**
 * 真实世界里上游 401/400 的响应体经常长得像
 *     Incorrect API key provided: Bearer sk-xxxxxxxx
 * 这段文本会流向四个出口，每个都得堵住：
 *    ① 回给客户端的错误体   ② 落盘 jsonl   ③ /stats 与面板 /api/state   ④ CLI doctor
 *
 * 这里的断言一律是「原始密钥串在整个响应体/整份日志里一次都不许出现」，
 * 而不是「包含 ***」——后者会因为脱敏写错位置而误判通过。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { startMock } from './mock-upstream.mjs';

const HOME = mkdtempSync(join(tmpdir(), 'juhe-secret-'));
process.env.JUHE_HOME = HOME;

const { startServer } = await import('../src/server.ts');
const { buildRedactor, collectSecrets, redactCommon } = await import('../src/redact.ts');

const CONFIG = join(HOME, 'config.json');
const GATEWAY_KEY = 'juhe_SECRET_gateway_key_do_not_leak';
/** 故意不带 sk- 前缀：形状层认不出来，只有「精确层」能盖住它。 */
const UPSTREAM_KEY = 'zzCANARYmustneverleak0123456789abcdef';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function bringUp(model = 'mock-echokey') {
  const mock = await startMock();
  writeFileSync(
    CONFIG,
    JSON.stringify(
      {
        version: 1,
        host: '127.0.0.1',
        port: 0,
        auth: 'key',
        keys: [{ key: GATEWAY_KEY, name: 't' }],
        providers: [
          {
            id: 'leaky',
            type: 'openai',
            baseUrl: `${mock.url}/v1`,
            apiKey: UPSTREAM_KEY,
          },
        ],
        routes: [{ alias: 'boom', targets: [{ provider: 'leaky', model }] }],
        defaults: { timeoutMs: 5000, concurrency: 4, breakerThreshold: 9, breakerCooldownMs: 60_000 },
      },
      null,
      2,
    ),
  );

  const { loadConfig } = await import('../src/config.ts');
  const server = await startServer({
    cfg: loadConfig(),
    host: '127.0.0.1',
    port: 0,
    log: () => {},
  });

  const call = async (method, path, body, key = GATEWAY_KEY) => {
    const headers = { 'content-type': 'application/json' };
    if (key !== null) headers['x-api-key'] = key;
    const res = await fetch(`${server.url}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json;
    try { json = JSON.parse(text); } catch { json = undefined; }
    return { status: res.status, text, json };
  };

  return {
    mock,
    server,
    call,
    base: server.url,
    async close() {
      await server.close();
      await mock.close();
    },
  };
}

/** 读出所有落盘的日志原文。 */
function logText() {
  const dir = join(HOME, 'logs');
  try {
    return readdirSync(dir)
      .filter((f) => f.endsWith('.jsonl'))
      .map((f) => readFileSync(join(dir, f), 'utf8'))
      .join('\n');
  } catch {
    return '';
  }
}

/* ------------------------------------------------------------------ *
 * 单元：脱敏器本身
 * ------------------------------------------------------------------ */

test('精确层：即使密钥完全不符合任何已知形状，也能被字面替换', () => {
  const r = buildRedactor([UPSTREAM_KEY]);
  const out = r(`上游说：你的凭据 ${UPSTREAM_KEY} 无效`);
  assert.ok(!out.includes(UPSTREAM_KEY), `居然漏了：${out}`);
  assert.match(out, /\*\*\*/);
});

test('形状层：不认识的第三方密钥也按形状盖住', () => {
  const cases = [
    'Incorrect API key provided: sk-proj-abcdefghijklmnop',
    'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6',
    'api_key="AIzaSyA1234567890abcdefghijklmnopq"',
  ];
  for (const c of cases) {
    const out = redactCommon(c);
    assert.match(out, /\*\*\*/, `未脱敏：${out}`);
  }
});

test('不过度脱敏：模型名、URL、普通词原样保留', () => {
  const keep = 'claude-sonnet-4-20250514 https://relay.example.com/v1 mode=balance 中转站';
  assert.equal(redactCommon(keep), keep);
  // 短的值（比如 authStyle 的 none）不该被当成密钥
  assert.equal(redactCommon('authStyle=none'), 'authStyle=none');
});

test('collectSecrets：只把凭据类请求头当密钥，普通头不动', () => {
  const secrets = collectSecrets(
    [{ key: GATEWAY_KEY }],
    [
      {
        apiKey: '${RELAY_KEY}',
        headers: { 'X-Channel': 'vip', 'X-Api-Key': 'hdr-secret-0123456789' },
      },
    ],
    (v) => (v === '${RELAY_KEY}' ? 'resolved-key-value-123456' : v),
  );
  assert.ok(secrets.includes(GATEWAY_KEY));
  assert.ok(secrets.includes('resolved-key-value-123456'), '占位符要取展开后的值');
  assert.ok(secrets.includes('hdr-secret-0123456789'), '凭据类请求头要纳入');
  assert.ok(!secrets.includes('vip'), '普通请求头不该被当密钥');
});

/* ------------------------------------------------------------------ *
 * 集成：四个出口逐一堵死
 * ------------------------------------------------------------------ */

test('出口①：上游 401 回显密钥 → 回给客户端的错误体里不得出现密钥', async () => {
  const h = await bringUp('mock-echokey');
  try {
    const res = await h.call('POST', '/v1/messages', {
      model: 'boom',
      max_tokens: 8,
      messages: [{ role: 'user', content: 'x' }],
    });
    assert.equal(res.status, 502, res.text);
    assert.ok(!res.text.includes(UPSTREAM_KEY), `密钥泄漏到响应体：${res.text}`);
    assert.ok(!res.text.includes(GATEWAY_KEY), '网关密钥不得出现在响应体');
    // 仍然要能看出「上游说密钥错了」这个事实
    assert.match(res.text, /api key|credential|401/i);
  } finally {
    await h.close();
  }
});

test('出口②：落盘 jsonl 里不得出现密钥', async () => {
  const h = await bringUp('mock-echokey');
  try {
    await h.call('POST', '/v1/messages', {
      model: 'boom',
      max_tokens: 8,
      messages: [{ role: 'user', content: 'x' }],
    });
    await sleep(150); // 等日志流刷盘

    const text = logText();
    assert.ok(text.length > 0, '应当写出了日志');
    assert.ok(!text.includes(UPSTREAM_KEY), `密钥落进了日志：${text.slice(0, 400)}`);
    assert.ok(!text.includes(GATEWAY_KEY), '网关密钥落进了日志');
    assert.match(text, /\*\*\*/, '日志里应看得到脱敏痕迹');
  } finally {
    await h.close();
  }
});

test('出口③：/stats 与面板 /api/state 里的 lastError 不得带密钥', async () => {
  const h = await bringUp('mock-echokey');
  try {
    await h.call('POST', '/v1/messages', {
      model: 'boom',
      max_tokens: 8,
      messages: [{ role: 'user', content: 'x' }],
    });

    const stats = await h.call('GET', '/stats');
    assert.equal(stats.status, 200, stats.text);
    assert.ok(!stats.text.includes(UPSTREAM_KEY), `/stats 泄漏：${stats.text.slice(0, 400)}`);

    const state = await h.call('GET', '/api/state');
    assert.equal(state.status, 200);
    assert.ok(!state.text.includes(UPSTREAM_KEY), `面板 API 泄漏：${state.text.slice(0, 400)}`);
    assert.ok(!state.text.includes(GATEWAY_KEY));
    assert.match(state.json.providers[0].runtime.stat.lastError, /\*\*\*/);
  } finally {
    await h.close();
  }
});

test('出口④：400 属于调用方错误，原样回传时也必须脱敏', async () => {
  const h = await bringUp('mock-badrequest');
  try {
    const res = await h.call('POST', '/v1/chat/completions', {
      model: 'boom',
      messages: [{ role: 'user', content: 'x' }],
    });
    // 400 不换站、直接回传（这是有意的设计），但内容必须脱敏
    assert.equal(res.status, 400, res.text);
    assert.ok(!res.text.includes(UPSTREAM_KEY), `密钥随原样回传泄漏：${res.text}`);
    assert.ok(!res.text.includes(GATEWAY_KEY));
    assert.match(res.text, /credential/i, '仍应保留可诊断的信息');
    // 脱敏后仍必须是合法 JSON（客户端要能解析）
    assert.doesNotThrow(() => JSON.parse(res.text));
  } finally {
    await h.close();
  }
});

test('探活失败时的错误文本也必须脱敏（CLI doctor 与面板共用）', async () => {
  const h = await bringUp('mock-echokey');
  try {
    // 探活打的是 GET /v1/models，不带模型名 —— 把故障标记写进 baseUrl 路径来注入。
    await h.call('PATCH', '/api/providers/leaky', {
      baseUrl: `${h.mock.url}/v1-echokey`,
    }).catch(() => undefined);

    const res = await h.call('POST', '/api/probe', {});
    assert.equal(res.status, 200, res.text);
    assert.ok(!res.text.includes(UPSTREAM_KEY), `探活结果泄漏：${res.text}`);
    const r = res.json.results[0];
    assert.equal(r.ok, false);
    assert.ok(r.error && r.error.length > 0);
  } finally {
    await h.close();
  }
});

/* ------------------------------------------------------------------ *
 * 端点权限：不该公开的东西别公开
 * ------------------------------------------------------------------ */

test('/stats 需要鉴权（它带出按上游聚合的 lastError）', async () => {
  const h = await bringUp();
  try {
    assert.equal((await h.call('GET', '/stats', undefined, null)).status, 401, '未鉴权应当被拒');
    assert.equal((await h.call('GET', '/stats', undefined, 'wrong')).status, 401);
    assert.equal((await h.call('GET', '/stats')).status, 200);
  } finally {
    await h.close();
  }
});

test('/health 保持开放，且不含任何上游文本或密钥', async () => {
  const h = await bringUp();
  try {
    const res = await fetch(`${h.base}/health`);
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.ok(!text.includes(UPSTREAM_KEY));
    assert.ok(!text.includes(GATEWAY_KEY));
    const json = JSON.parse(text);
    assert.equal(json.ok, true);
    assert.deepEqual(Object.keys(json).sort(), [
      'auth', 'name', 'ok', 'providers', 'routes', 'uptimeMs', 'version',
    ]);
  } finally {
    await h.close();
  }
});
