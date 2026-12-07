/**
 * 聚盒 (juhe) — 配置层单测。
 *
 * joinUrl 的去重逻辑曾经把 `https://x/v1` + `/v1/chat/completions`
 * 拼成 `/v1/v1/chat/completions`，整个网关直接 502。这里做回归保护。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  configWarnings,
  formatTarget,
  generateGatewayKey,
  isLoopbackHost,
  joinUrl,
  maskKey,
  normalizeBaseUrl,
  parseTarget,
  parseTargetList,
  removeProvider,
  removeRoute,
  setRoute,
  upsertProvider,
  validateConfig,
} from '../src/config.ts';
import { DEFAULT_CONFIG, type Config } from '../src/types.ts';

/* ------------------------------------------------------------------ *
 * joinUrl
 * ------------------------------------------------------------------ */

test('joinUrl：baseUrl 已含 /v1（OpenAI 惯例）时不得重复拼接', () => {
  assert.equal(joinUrl('https://api.example.com/v1', '/v1/chat/completions'), 'https://api.example.com/v1/chat/completions');
  assert.equal(joinUrl('https://api.example.com/v1/', '/v1/messages'), 'https://api.example.com/v1/messages');
  assert.equal(joinUrl('https://api.example.com/v1', '/v1/messages/count_tokens'), 'https://api.example.com/v1/messages/count_tokens');
});

test('joinUrl：不带 /v1 的裸域名正常补全', () => {
  assert.equal(joinUrl('https://api.example.com', '/v1/chat/completions'), 'https://api.example.com/v1/chat/completions');
  assert.equal(joinUrl('https://api.example.com/', '/v1/messages'), 'https://api.example.com/v1/messages');
});

test('joinUrl：自定义前缀路径保留，只去重叠段', () => {
  assert.equal(joinUrl('https://api.example.com/openai/v1', '/v1/chat/completions'), 'https://api.example.com/openai/v1/chat/completions');
  assert.equal(joinUrl('https://api.example.com/api', '/v1/messages'), 'https://api.example.com/api/v1/messages');
});

test('joinUrl：展开环境变量占位符', () => {
  process.env.JUHE_TEST_BASE = 'https://env.example.com/v1';
  assert.equal(joinUrl('${JUHE_TEST_BASE}', '/v1/models'), 'https://env.example.com/v1/models');
  delete process.env.JUHE_TEST_BASE;
});

/* ------------------------------------------------------------------ *
 * 目标解析
 * ------------------------------------------------------------------ */

test('parseTarget：权重、兜底、模型名里的冒号与斜杠', () => {
  assert.deepEqual(parseTarget('zz-a:claude-sonnet-4'), { provider: 'zz-a', model: 'claude-sonnet-4' });
  assert.deepEqual(parseTarget('zz-a:m@3'), { provider: 'zz-a', model: 'm', weight: 3 });
  assert.deepEqual(parseTarget('!official:m'), { provider: 'official', model: 'm', fallbackOnly: true });
  assert.deepEqual(parseTarget('!official:m@2'), { provider: 'official', model: 'm', weight: 2, fallbackOnly: true });
  // 模型名里的斜杠（如 openrouter 的 openai/gpt-4o）必须原样保留
  assert.deepEqual(parseTarget('r:openai/gpt-4o'), { provider: 'r', model: 'openai/gpt-4o' });
  // 只按第一个冒号切分
  assert.deepEqual(parseTarget('r:vendor:model'), { provider: 'r', model: 'vendor:model' });
});

test('parseTarget：非法写法抛错并说清格式', () => {
  for (const bad of ['', 'noColon', ':model', 'prov:']) {
    assert.throws(() => parseTarget(bad), /目标格式/);
  }
  assert.throws(() => parseTarget('a:m@x'), /权重非法/);
});

test('parseTargetList / formatTarget：往返一致', () => {
  const spec = 'a:m1@3,b:m2,!c:m3';
  const list = parseTargetList(spec);
  assert.equal(list.length, 3);
  assert.equal(list[0].weight, 3);
  assert.equal(list[2].fallbackOnly, true);
  assert.equal(list.map(formatTarget).join(','), spec);
  // weight=1 不写出来（默认值）
  assert.equal(formatTarget({ provider: 'a', model: 'm', weight: 1 }), 'a:m');
});

/* ------------------------------------------------------------------ *
 * 校验
 * ------------------------------------------------------------------ */

const base = (over: Partial<Config> = {}): Config => ({
  ...structuredClone(DEFAULT_CONFIG),
  ...over,
});

test('默认配置：监听 0.0.0.0 供局域网共用，端口选在 Linux 临时端口段之下', () => {
  assert.equal(DEFAULT_CONFIG.host, '0.0.0.0');
  assert.equal(DEFAULT_CONFIG.port, 28080);
  // 绑一个落在 32768-60999 里的端口，理论上会与系统随机分配的外连源端口撞车。
  assert.ok(
    DEFAULT_CONFIG.port < 32768,
    '默认端口应低于 Linux 临时端口段起点 32768',
  );
  assert.ok(DEFAULT_CONFIG.port > 1024, '不应落在特权端口段');
});

test('isLoopbackHost：只认本机三件套', () => {
  for (const h of ['127.0.0.1', 'localhost', '::1']) assert.equal(isLoopbackHost(h), true);
  for (const h of ['0.0.0.0', '10.0.0.4', '::', '192.168.1.1']) assert.equal(isLoopbackHost(h), false);
});

test('configWarnings：裸奔的 0.0.0.0 给出警告', () => {
  const w = configWarnings(base({ host: '0.0.0.0', auth: 'none' }));
  assert.equal(w.length, 1);
  assert.match(w[0], /白嫖/);
  assert.match(w[0], /28080/);

  // 回环地址下 auth=none 不算警告：本机自用合情合理
  assert.equal(configWarnings(base({ host: '127.0.0.1', auth: 'none' })).length, 0);
  assert.equal(
    configWarnings(base({ host: '0.0.0.0', auth: 'key', keys: [{ key: 'k', name: 'n' }] })).length,
    0,
  );
});

test('validateConfig 不再把「0.0.0.0 + auth=none」当错误（否则默认配置直接起不来）', () => {
  assert.equal(validateConfig(base({ host: '0.0.0.0', auth: 'none' })).length, 0);
  assert.equal(validateConfig(base()).length, 0, '出厂默认配置必须是可用的');
});

test('validateConfig：auth=key 但没有任何密钥', () => {
  const problems = validateConfig(base({ auth: 'key', keys: [] }));
  assert.ok(problems.some((p) => /没有任何启用的 keys/.test(p)));
});

test('validateConfig：未设置的 ${ENV} 占位符会被点名', () => {
  const cfg = base({
    providers: [
      { id: 'p', type: 'openai', baseUrl: 'https://x/v1', apiKey: '${JUHE_NOPE_1}' },
    ],
  });
  const problems = validateConfig(cfg);
  assert.ok(problems.some((p) => p.includes('JUHE_NOPE_1')));
});

test('validateConfig：重复 id / 悬空 provider / 非法 type 全部抓出', () => {
  const cfg = base({
    providers: [
      { id: 'dup', type: 'openai', baseUrl: 'https://a/v1' },
      { id: 'dup', type: 'openai', baseUrl: 'https://b/v1' },
      { id: 'bad', type: 'gemini' as never, baseUrl: 'https://c/v1' },
    ],
    routes: [{ alias: 'r', targets: [{ provider: 'ghost', model: 'm' }] }],
  });
  const problems = validateConfig(cfg);
  assert.ok(problems.some((p) => p.includes('provider id 重复')));
  assert.ok(problems.some((p) => p.includes('type 只能是')));
  assert.ok(problems.some((p) => p.includes('不存在的 provider')));
});

/* ------------------------------------------------------------------ *
 * 纯函数变更
 * ------------------------------------------------------------------ */

test('upsertProvider：新增 vs 合并', () => {
  const c0 = base({ providers: [{ id: 'a', type: 'openai', baseUrl: 'https://a/v1' }] });
  const added = upsertProvider(c0, { id: 'b', type: 'openai', baseUrl: 'https://b/v1' });
  assert.equal(added.providers.length, 2);

  const merged = upsertProvider(c0, { id: 'a', type: 'openai', baseUrl: 'https://a2/v1', rpm: 100 });
  assert.equal(merged.providers.length, 1);
  assert.equal(merged.providers[0].baseUrl, 'https://a2/v1');
  assert.equal(merged.providers[0].rpm, 100);
  // 纯函数：原对象不被改动
  assert.equal(c0.providers[0].baseUrl, 'https://a/v1');
});

test('removeProvider：同时收缩引用它的路由，不留下空路由', () => {
  const cfg = base({
    providers: [
      { id: 'a', type: 'openai', baseUrl: 'https://a/v1' },
      { id: 'b', type: 'openai', baseUrl: 'https://b/v1' },
    ],
    routes: [
      { alias: 'keep', targets: [{ provider: 'a', model: 'm' }, { provider: 'b', model: 'm' }] },
      { alias: 'drop', targets: [{ provider: 'a', model: 'm' }] },
    ],
  });
  const next = removeProvider(cfg, 'a');
  assert.equal(next.providers.length, 1);
  assert.equal(next.routes.length, 1);
  assert.equal(next.routes[0].alias, 'keep');
  assert.deepEqual(next.routes[0].targets.map((t) => t.provider), ['b']);
});

test('setRoute：新增 / 覆盖 / 带 strategy', () => {
  const c0 = base({ providers: [{ id: 'a', type: 'openai', baseUrl: 'https://a/v1' }] });
  const c1 = setRoute(c0, 'alias1', [{ provider: 'a', model: 'm1' }]);
  assert.equal(c1.routes.length, 1);

  const c2 = setRoute(c1, 'alias1', [{ provider: 'a', model: 'm2' }], 'priority');
  assert.equal(c2.routes.length, 1);
  assert.equal(c2.routes[0].targets[0].model, 'm2');
  assert.equal(c2.routes[0].strategy, 'priority');

  // 不带 strategy 的覆盖应清掉旧 strategy
  const c3 = setRoute(c2, 'alias1', [{ provider: 'a', model: 'm3' }]);
  assert.equal(c3.routes[0].strategy, undefined);

  assert.equal(removeRoute(c3, 'alias1').routes.length, 0);
});

/* ------------------------------------------------------------------ *
 * 小工具
 * ------------------------------------------------------------------ */

test('maskKey：环境变量占位符原样展示，真密钥脱敏', () => {
  assert.equal(maskKey('${MY_KEY}'), '${MY_KEY}');
  assert.equal(maskKey('sk-abcdefghijklmnop'), 'sk-abc...mnop');
  assert.equal(maskKey('short'), 'sh***');
});

test('generateGatewayKey：前缀正确且每次不同', () => {
  const a = generateGatewayKey();
  const b = generateGatewayKey();
  assert.match(a, /^juhe_[A-Za-z0-9_-]+$/);
  assert.notEqual(a, b);
  assert.ok(a.length > 20);
});

test('normalizeBaseUrl：去尾部斜杠与空白', () => {
  assert.equal(normalizeBaseUrl('  https://x/v1///  '), 'https://x/v1');
  assert.equal(normalizeBaseUrl('https://x'), 'https://x');
});
