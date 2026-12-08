/**
 * 聚盒 (juhe) — Web 管理面板后端（/api/*）测试。
 *
 * 关键断言：
 *  · 上游真密钥永不回传（只有脱敏串或 ${ENV} 占位符）
 *  · `__keep__` 哨兵真的保留原值、`''` 真的清空
 *  · 校验失败时磁盘与内存都不脏
 *  · 面板改完配置，网关**立刻**按新配置服务（不需要重启，也不需要等防抖）
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createServer, type AddressInfo } from 'node:net';

import { startMock } from './mock-upstream.mjs';

// 必须在导入 src/server.ts（进而导入 src/config.ts）之前设好 ——
// JUHE_HOME 是在 config.ts 模块加载时求值的。绝不能碰用户真实的 ~/.juhe。
const HOME = mkdtempSync(join(tmpdir(), 'juhe-admin-'));
process.env.JUHE_HOME = HOME;
// 顺带覆盖 ${ENV} 占位符这条路径
process.env.ANTH_KEY = 'sk-anth-from-env';

const { startServer } = await import('../src/server.ts');
const { maskProviderKey, KEEP_KEY } = await import('../src/web.ts');

const CONFIG = join(HOME, 'config.json');
const KEY = 'juhe_admin_test_key_abcdef';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function writeConfig(cfg) {
  writeFileSync(CONFIG, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });
}

function readConfig() {
  return JSON.parse(readFileSync(CONFIG, 'utf8'));
}

/** 起一套「mock 上游 + 网关」，并从一份干净的配置开始。 */
async function bringUp(overrides = {}) {
  const mock = await startMock();

  const cfg = {
    version: 1,
    host: '127.0.0.1',
    port: 0,
    auth: 'key',
    keys: [{ key: KEY, name: 'admin' }],
    providers: [],
    routes: [],
    defaults: {
      timeoutMs: 5000,
      concurrency: 8,
      breakerThreshold: 2,
      breakerCooldownMs: 60_000,
    },
    ...overrides,
  };
  writeConfig(cfg);

  const server = await startServer({ cfg, host: '127.0.0.1', port: 0, log: () => {} });
  const base = server.url;

  const call = async (method, path, body, opts = {}) => {
    const headers = { 'content-type': 'application/json' };
    if (opts.noAuth !== true) headers['x-api-key'] = opts.key ?? KEY;
    const res = await fetch(`${base}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    return { status: res.status, json, text, headers: res.headers };
  };

  return {
    cfg,
    mock,
    server,
    base,
    call,
    get state() {
      return call('GET', '/api/state');
    },
    async close() {
      await server.close();
      await mock.close();
    },
  };
}

/* ------------------------------------------------------------------ *
 * 面板外壳
 * ------------------------------------------------------------------ */

test('面板 HTML 按 mtime 失效 —— 升级后不重启也能拿到新页面', async () => {
  const h = await bringUp();
  const file = join(import.meta.dirname, '../src/web/ui.html');
  const original = readFileSync(file, 'utf8');
  try {
    const before = await (await fetch(`${h.base}/`)).text();
    assert.equal(before, original, '首次应返回磁盘上的内容');

    // 曾经的真 bug：面板 HTML 只在第一次读取时缓存，之后永不失效。
    // 升级聚盒后，已经跑着的 serve 会一直吐旧页面 —— 表现为
    // 「功能明明加了却找不到入口」，极难排查。必须按 mtime 失效。
    writeFileSync(file, `${original}\n<!-- mtime-probe -->\n`);
    await new Promise((r) => setTimeout(r, 20));
    const after = await (await fetch(`${h.base}/`)).text();
    assert.match(after, /mtime-probe/, '文件改了就该立刻生效');
  } finally {
    writeFileSync(file, original); // 无论如何都要还原（绝不能用 git checkout 兜底）
    await h.close();
  }
});

test('上游「测试」弹窗用下拉选模型，不是自由输入', () => {
  const html = readFileSync(join(import.meta.dirname, '../src/web/ui.html'), 'utf8');
  const start = html.indexOf("act === 'ptest'");
  const end = html.indexOf("if (act === 'add') return openProvider(null, 'create');");
  assert.ok(start > 0 && end > start, '找不到 ptest 分支');
  const block = html.slice(start, end);

  // 用户明确要求：模型从该站已有的模型里挑，不该让人手打
  assert.match(block, /<select name="model"/, '必须是下拉');
  assert.ok(!/<input[^>]*name="model"/.test(block), '不该是自由输入框');
  assert.match(block, /modelOptions\(p\)/, '选项要来自「该站有的模型」');
  assert.match(block, /data-pullmodels/, '下拉为空时要有拉取该站模型的出路');

  // 「该站有的模型」= 声明的 + 路由实际引用过的
  assert.match(html, /function providerTestModels/, '缺少该站模型集合的取法');
  assert.match(html, /t\.provider === p\.id/, '路由引用过的模型也要算进去');
});

test('面板外壳不鉴权也能取到，且是真 HTML', async () => {
  const h = await bringUp();
  try {
    const res = await fetch(`${h.base}/`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /text\/html/);
    const html = await res.text();
    assert.match(html, /<!doctype html>/i);
    assert.ok(html.length > 10_000, `面板太短：${html.length} 字节`);

    // /ui 与 /panel 同义
    assert.equal((await fetch(`${h.base}/ui`)).status, 200);
    assert.equal((await fetch(`${h.base}/panel`)).status, 200);
  } finally {
    await h.close();
  }
});

test('面板外壳内不得有任何外部资源引用（离线可用）', () => {
  const html = readFileSync(join(import.meta.dirname, '../src/web/ui.html'), 'utf8');

  // 真实的「会去外部取东西」的写法，逐类拦掉
  assert.ok(!/<script[^>]*\ssrc=/i.test(html), '不得引用外部脚本');
  assert.ok(
    !/<link[^>]*\shref=["']?(https?:)?\/\//i.test(html),
    '不得引用外部样式（同源相对路径的图标链接是允许的）',
  );
  // 同源相对路径的图片是允许的（这就是「零外部资源」该有的样子）——
  // 只禁绝对 URL / 协议相对 URL。
  assert.ok(
    !/<img[^>]*\ssrc=["']?(https?:)?\/\//i.test(html),
    '不得引用外部图片',
  );
  assert.ok(!/@import\s+(url\(|['"])?\s*https?:/i.test(html), '不得用 @import 引入外部样式');

  const outbound = html.match(/(fetch|WebSocket)\s*\(\s*['"`]https?:[^'"`]*/gi);
  assert.equal(outbound, null, `不得向外部地址发请求：${outbound?.join(', ')}`);

  for (const host of ['unpkg', 'jsdelivr', 'cdnjs', 'googleapis', 'gstatic', 'bootcdn', 'staticfile', 'bootcss']) {
    assert.ok(!html.toLowerCase().includes(host), `不得引用 CDN：${host}`);
  }

  // 页面必须能自己开起来
  assert.match(html, /<!doctype html>/i);
  assert.ok(html.length > 15_000, `面板太小：${html.length} 字节`);
});

test('图标由网关自己提供，且是没有被文本解码弄坏的真 PNG', async () => {
  const h = await bringUp();
  try {
    const paths = ['/favicon.ico', '/favicon.png', '/icon.png', '/apple-touch-icon.png'];
    for (const p of paths) {
      const res = await fetch(`${h.base}${p}`);
      assert.equal(res.status, 200, `${p} 应当可访问`);
      assert.equal(res.headers.get('content-type'), 'image/png', p);
      const buf = Buffer.from(await res.arrayBuffer());
      assert.ok(buf.length > 100, `${p} 太小：${buf.length}`);
      // PNG magic —— 如果走了 response.text() 这条路，这里必然已经被 UTF-8 解码破坏
      assert.deepEqual(
        [...buf.subarray(0, 8)],
        [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
        `${p} 不是合法 PNG，字节很可能被当成文本处理了`,
      );
    }

    // 白名单之外不是「返回 404」而是「根本不走静态资源分支」：
    // 未鉴权会被 401 挡下，带密钥则落到 adapter 查找 → 404。两条路都不会吐文件。
    for (const p of ['/config.json', '/secret.ts', '/web/ui.html', '/assets/icon.png']) {
      const anon = (await fetch(`${h.base}${p}`)).status;
      assert.ok([401, 404].includes(anon), `${p} 匿名访问得到 ${anon}，不该能读到文件`);
      assert.equal((await h.call('GET', p)).status, 404, `${p} 带密钥也不该能读到文件`);
    }
  } finally {
    await h.close();
  }
});

test('面板引用的就是网关提供的图标（链接真实可达）', async () => {
  const h = await bringUp();
  try {
    const html = await (await fetch(`${h.base}/`)).text();
    const hrefs = [...html.matchAll(/<link[^>]+href="([^"]+)"/g)].map((m) => m[1]);
    assert.ok(hrefs.length >= 2, `面板应引用图标：${JSON.stringify(hrefs)}`);
    for (const href of hrefs) {
      assert.ok(href.startsWith('/'), `只允许同源相对路径，收到 ${href}`);
      assert.equal((await fetch(`${h.base}${href}`)).status, 200, `${href} 取不到`);
    }
  } finally {
    await h.close();
  }
});

test('登录页与面板互斥：hidden 在作者样式层也必须真的能藏住', () => {
  const html = readFileSync(join(import.meta.dirname, '../src/web/ui.html'), 'utf8');

  // 曾经的真 bug：#login 上写了 display:grid，而 [hidden]{display:none} 来自
  // **UA 样式表** —— 作者样式优先级更高，于是 hidden 被静默压掉，
  // 登录之后登录页照样渲染，和面板叠在同一页。
  // 必须有一条作者层的 [hidden] 规则兜住，否则任何自带 display 的元素都会复发。
  assert.match(
    html,
    /\[hidden\]\s*\{[^}]*display\s*:\s*none/i,
    '缺少作者层的 [hidden] 规则 —— 自带 display 的元素会压掉 hidden',
  );

  // 两个容器各一个，且初始都是 hidden（否则未登录时会闪出面板）
  assert.match(html, /<div id="login" hidden>/, '登录容器必须初始隐藏');
  assert.match(html, /<div id="app" hidden>/, '面板容器必须初始隐藏');
  assert.equal((html.match(/<div id="login"/g) ?? []).length, 1);
  assert.equal((html.match(/<div id="app"/g) ?? []).length, 1);

  // 切换时两边都要显式设置，不能只设一个
  const toggles = html.match(/\$\('#(login|app)'\)\.hidden\s*=/g) ?? [];
  assert.ok(toggles.length >= 2, `只找到 ${toggles.length} 处 hidden 赋值，登录/面板应当成对切换`);
  assert.ok(html.includes("$('#login').hidden"), '必须在切换里显式设置 #login');
  assert.ok(html.includes("$('#app').hidden"), '必须在切换里显式设置 #app');
});

/* ------------------------------------------------------------------ *
 * 鉴权
 * ------------------------------------------------------------------ */

test('/api/* 与网关共用鉴权：无密钥 401，错密钥 401，对密钥 200', async () => {
  const h = await bringUp();
  try {
    assert.equal((await h.call('GET', '/api/state', undefined, { noAuth: true })).status, 401);
    assert.equal((await h.call('GET', '/api/state', undefined, { key: 'wrong' })).status, 401);
    const ok = await h.call('GET', '/api/state');
    assert.equal(ok.status, 200);
    assert.equal(ok.json.auth, 'key');
  } finally {
    await h.close();
  }
});

/* ------------------------------------------------------------------ *
 * 状态与密钥脱敏
 * ------------------------------------------------------------------ */

test('maskProviderKey：真密钥脱敏，${ENV} 占位符原样展示', () => {
  assert.deepEqual(maskProviderKey(undefined), { hasKey: false, keyDisplay: '' });
  assert.deepEqual(maskProviderKey('${RELAY_A_KEY}'), {
    hasKey: true,
    keyDisplay: '${RELAY_A_KEY}',
  });
  const real = maskProviderKey('sk-abcdefghijklmnop');
  assert.equal(real.hasKey, true);
  assert.ok(!real.keyDisplay.includes('ghijkl'), '真密钥不得原样出现');
  assert.match(real.keyDisplay, /^sk-abc/);
});

test('GET /api/state 完整形状 + 上游真密钥绝不出现在任何字段里', async () => {
  const h = await bringUp();
  try {
    const realKey = 'sk-secret-must-not-leak-1234567890';
    const create = await h.call('POST', '/api/providers', {
      id: 'oai',
      type: 'openai',
      baseUrl: 'https://relay.example.com/v1',
      apiKey: realKey,
      models: ['m1', 'm2'],
      rpm: 600,
      note: '备用站',
    });
    assert.equal(create.status, 200, create.text);

    const st = await h.state;
    assert.equal(st.status, 200);
    const raw = st.text;
    assert.ok(!raw.includes(realKey), '响应体里泄漏了真实密钥！');

    const p = st.json.providers.find((x) => x.id === 'oai');
    assert.equal(p.hasKey, true);
    assert.equal(p.type, 'openai');
    assert.deepEqual(p.models, ['m1', 'm2']);
    assert.equal(p.rpm, 600);
    assert.equal(p.enabled, true);
    assert.equal(p.streamUsage, true);
    assert.equal(p.runtime, null, '还没用过，runtime 应为 null');

    // 顶层字段齐全
    for (const k of ['version', 'host', 'port', 'auth', 'uptimeMs', 'providers', 'routes', 'keys', 'defaults', 'stats', 'warnings', 'errors']) {
      assert.ok(k in st.json, `state 缺少字段 ${k}`);
    }

    // 网关自己的 key 也是脱敏的
    assert.match(st.json.keys[0].keyDisplay, /^juhe_/, 'keyDisplay 应带前缀与脱敏');
    assert.ok(!raw.includes(KEY), '响应体里泄漏了网关密钥！');
  } finally {
    await h.close();
  }
});

/* ------------------------------------------------------------------ *
 * providers CRUD
 * ------------------------------------------------------------------ */

test('上游增删改；重复 id 返回 409；未知 id 返回 404', async () => {
  const h = await bringUp();
  try {
    const created = await h.call('POST', '/api/providers', {
      id: 'p1',
      type: 'anthropic',
      baseUrl: 'https://api.anthropic.com',
      apiKey: '${ANTH_KEY}',
    });
    assert.equal(created.status, 200, created.text);

    const dup = await h.call('POST', '/api/providers', {
      id: 'p1',
      type: 'openai',
      baseUrl: 'https://x/v1',
    });
    assert.equal(dup.status, 409);

    const patched = await h.call('PATCH', '/api/providers/p1', {
      rpm: 120,
      enabled: false,
      note: '临时停用',
    });
    assert.equal(patched.status, 200, patched.text);
    const after = readConfig().providers.find((x) => x.id === 'p1');
    assert.equal(after.rpm, 120);
    assert.equal(after.enabled, false);
    assert.equal(after.note, '临时停用');
    assert.equal(after.apiKey, '${ANTH_KEY}', 'PATCH 后未提交的字段应保持不变');

    assert.equal((await h.call('PATCH', '/api/providers/ghost', { rpm: 1 })).status, 404);

    const del = await h.call('DELETE', '/api/providers/p1');
    assert.equal(del.status, 200);
    assert.equal(readConfig().providers.length, 0);
    assert.equal((await h.call('DELETE', '/api/providers/p1')).status, 404);
  } finally {
    await h.close();
  }
});

test('apiKey 三态：__keep__ 保留原值，空串清空，新值覆盖', async () => {
  const h = await bringUp();
  try {
    await h.call('POST', '/api/providers', {
      id: 'p1',
      type: 'openai',
      baseUrl: 'https://x/v1',
      apiKey: 'sk-original',
    });

    await h.call('PATCH', '/api/providers/p1', { apiKey: KEEP_KEY, rpm: 5 });
    assert.equal(readConfig().providers[0].apiKey, 'sk-original', '__keep__ 应保留原值');

    // 完全不提交 apiKey 字段也应保留
    await h.call('PATCH', '/api/providers/p1', { rpm: 6 });
    assert.equal(readConfig().providers[0].apiKey, 'sk-original');

    await h.call('PATCH', '/api/providers/p1', { apiKey: 'sk-rotated' });
    assert.equal(readConfig().providers[0].apiKey, 'sk-rotated');

    await h.call('PATCH', '/api/providers/p1', { apiKey: '' });
    assert.equal(readConfig().providers[0].apiKey, undefined, '空串应清空密钥');
    assert.equal(readConfig().providers[0].rpm, 6, '清空密钥不该影响其它字段');
  } finally {
    await h.close();
  }
});

test('字段校验失败时磁盘与内存都不脏', async () => {
  const h = await bringUp();
  try {
    const before = readConfig();

    const bad = [
      [{ id: 'x', type: 'gemini', baseUrl: 'https://x/v1' }, /type/],
      [{ id: 'x', type: 'openai', baseUrl: 'ftp://x' }, /baseUrl/],
      [{ id: 'x y', type: 'openai', baseUrl: 'https://x/v1' }, /id/],
      [{ id: 'x', type: 'openai', baseUrl: 'https://x/v1', rpm: -1 }, /rpm/],
      [{ id: 'x', type: 'openai', baseUrl: 'https://x/v1', concurrency: 'abc' }, /concurrency/],
      [{ type: 'openai', baseUrl: 'https://x/v1' }, /id/],
    ];
    for (const [body, re] of bad) {
      const res = await h.call('POST', '/api/providers', body);
      assert.equal(res.status, 400, `应拒绝 ${JSON.stringify(body)}`);
      assert.ok(
        res.json.errors.some((e) => re.test(e)),
        `错误信息应说明问题：${JSON.stringify(res.json.errors)}`,
      );
    }
    assert.deepEqual(readConfig(), before, '失败请求不得改动配置文件');
    assert.equal((await h.state).json.providers.length, 0, '失败请求不得改动内存配置');
  } finally {
    await h.close();
  }
});

test('删除被路由引用的上游会告知路由受影响情况', async () => {
  const h = await bringUp();
  try {
    await h.call('POST', '/api/providers', { id: 'a', type: 'openai', baseUrl: 'https://a/v1' });
    await h.call('POST', '/api/providers', { id: 'b', type: 'openai', baseUrl: 'https://b/v1' });
    await h.call('PUT', '/api/routes', {
      alias: 'keep',
      targets: [
        { provider: 'a', model: 'm' },
        { provider: 'b', model: 'm' },
      ],
    });
    await h.call('PUT', '/api/routes', { alias: 'drop', targets: [{ provider: 'a', model: 'm' }] });

    const del = await h.call('DELETE', '/api/providers/a');
    assert.equal(del.status, 200);
    assert.equal(del.json.warnings.length, 2, '应提示受影响的路由');
    assert.match(del.json.warnings.join(' '), /keep/);
    assert.match(del.json.warnings.join(' '), /drop/);

    const cfg = readConfig();
    assert.equal(cfg.routes.length, 1);
    assert.equal(cfg.routes[0].alias, 'keep');
    assert.deepEqual(cfg.routes[0].targets.map((t) => t.provider), ['b']);
  } finally {
    await h.close();
  }
});

/* ------------------------------------------------------------------ *
 * routes
 * ------------------------------------------------------------------ */

test('路由写入：校验引用的上游、拒绝空候选、保留权重与兜底标记', async () => {
  const h = await bringUp();
  try {
    await h.call('POST', '/api/providers', { id: 'a', type: 'openai', baseUrl: 'https://a/v1' });

    const ghost = await h.call('PUT', '/api/routes', {
      alias: 'r',
      targets: [{ provider: 'nope', model: 'm' }],
    });
    assert.equal(ghost.status, 400);
    assert.match(ghost.json.errors.join(' '), /不存在的上游/);

    const empty = await h.call('PUT', '/api/routes', { alias: 'r', targets: [] });
    assert.equal(empty.status, 400);
    assert.match(empty.json.errors.join(' '), /不能为空/);

    const noModel = await h.call('PUT', '/api/routes', {
      alias: 'r',
      targets: [{ provider: 'a', model: '' }],
    });
    assert.equal(noModel.status, 400);

    const ok = await h.call('PUT', '/api/routes', {
      alias: 'sonnet',
      strategy: 'priority',
      targets: [
        { provider: 'a', model: 'claude-sonnet-4', weight: 3, fallbackOnly: false },
        { provider: 'a', model: 'claude-opus-4', fallbackOnly: true },
      ],
    });
    assert.equal(ok.status, 200, ok.text);

    const st = await h.state;
    const r = st.json.routes.find((x) => x.alias === 'sonnet');
    assert.equal(r.strategy, 'priority');
    assert.deepEqual(r.targets, [
      { provider: 'a', model: 'claude-sonnet-4', weight: 3, fallbackOnly: false },
      { provider: 'a', model: 'claude-opus-4', weight: 1, fallbackOnly: true },
    ]);

    assert.equal((await h.call('DELETE', '/api/routes/sonnet')).status, 200);
    assert.equal((await h.call('DELETE', '/api/routes/sonnet')).status, 404);
  } finally {
    await h.close();
  }
});

/* ------------------------------------------------------------------ *
 * keys
 * ------------------------------------------------------------------ */

test('新建密钥返回一次性完整密钥，并自动把 auth 切成 key', async () => {
  const h = await bringUp({ auth: 'none', keys: [] });
  try {
    assert.equal((await h.state).json.auth, 'none');

    const created = await h.call('POST', '/api/keys', {
      name: 'phone',
      allow: ['sonnet', 'gpt-*'],
      note: '手机用',
    });
    assert.equal(created.status, 200, created.text);
    assert.ok(created.json.key, '新建密钥必须回传完整密钥');
    assert.match(created.json.key, /^juhe_[A-Za-z0-9_-]+$/);
    assert.match(created.json.warnings.join(' '), /自动把鉴权模式/);

    const cfg = readConfig();
    assert.equal(cfg.auth, 'key');
    assert.deepEqual(cfg.keys[0].allow, ['sonnet', 'gpt-*']);

    // 注意：上新钥匙的那一刻 auth 已切成 key，而配置里只有这把新钥匙，
    // 所以后续调用必须换成它 —— 旧的测试钥匙自然失效（这本身也是对的）。
    const NEW = created.json.key;
    const st = await h.call('GET', '/api/state', undefined, { key: NEW });
    assert.equal(st.status, 200, st.text);
    assert.equal(st.json.auth, 'key');
    assert.ok(!st.text.includes(NEW), '后续响应必须脱敏，不得回传完整密钥');
    assert.ok(!st.json.keys[0].keyDisplay.includes(NEW.slice(10)), 'keyDisplay 应是脱敏串');

    const dup = await h.call('POST', '/api/keys', { name: 'phone' }, { key: NEW });
    assert.equal(dup.status, 409);

    // 旧钥匙已失效
    assert.equal((await h.call('GET', '/api/state', undefined, { key: KEY })).status, 401);
  } finally {
    await h.close();
  }
});

test('删掉最后一把密钥：只监听本机时自动切回 auth=none 并告知', async () => {
  const h = await bringUp();
  try {
    const del = await h.call('DELETE', '/api/keys/admin');
    assert.equal(del.status, 200, del.text);
    assert.match(del.json.warnings.join(' '), /最后一把/);
    assert.match(del.json.warnings.join(' '), /none/);
    const cfg = readConfig();
    assert.equal(cfg.keys.length, 0);
    assert.equal(cfg.auth, 'none', '本机监听时不应把自己锁在门外');
    assert.equal((await h.state).json.auth, 'none');
  } finally {
    await h.close();
  }
});

test('删掉最后一把密钥：对局域网开放时拒绝（既不自锁也不裸奔）', async () => {
  const h = await bringUp({ host: '0.0.0.0' });
  try {
    const del = await h.call('DELETE', '/api/keys/admin');
    assert.equal(del.status, 409, del.text);
    assert.match(del.json.errors.join(' '), /最后一把/);
    const cfg = readConfig();
    assert.equal(cfg.keys.length, 1, '拒绝时不得改动配置');
    assert.equal(cfg.auth, 'key');
  } finally {
    await h.close();
  }
});

/* ------------------------------------------------------------------ *
 * settings
 * ------------------------------------------------------------------ */

test('改设置：端口当场重绑、其余立即生效；并发上限仍需重启', async () => {
  const h = await bringUp();
  try {
    const res = await h.call('PATCH', '/api/settings', {
      port: 0, // 0 = 让系统挑空闲端口，正好用来测重绑而不占用固定端口
      defaults: { timeoutMs: 30_000, concurrency: 4 },
    });
    assert.equal(res.status, 200, res.text);

    // 端口不再是「需要重启」——已经当场换过去了
    assert.ok(!res.json.restartRequired.includes('port'), `端口不该再要求重启：${res.json.restartRequired}`);
    assert.ok(res.json.rebound, '应当回报新地址');
    // 但并发上限缓存在限流器里，改它仍需重启
    assert.ok(
      res.json.restartRequired.includes('defaults.concurrency'),
      '并发上限仍应提示需重启',
    );

    const cfg = readConfig();
    assert.equal(cfg.defaults.timeoutMs, 30_000);
    assert.equal(cfg.defaults.concurrency, 4);

    // timeoutMs 是每次请求读的，无需重启即生效
    const port = Number(new URL(res.json.rebound).port) || h.server.port;
    const st = await fetch(`http://127.0.0.1:${port}/api/state`, { headers: { 'x-api-key': KEY } });
    assert.equal((await st.json()).defaults.timeoutMs, 30_000);

    // 切到 auth='none' 且对外监听 → 必须警告
    const open = await h.call('PATCH', '/api/settings', { auth: 'none', host: '0.0.0.0' });
    assert.equal(open.status, 200, open.text);
    assert.match(open.json.warnings.join(' '), /白嫖/);

    const bad = await h.call('PATCH', '/api/settings', { port: -1 });
    assert.equal(bad.status, 400);
    assert.equal((await h.call('PATCH', '/api/settings', {})).status, 400, '空 patch 应被拒绝');
  } finally {
    await h.close();
  }
});

/* ------------------------------------------------------------------ *
 * probe
 * ------------------------------------------------------------------ */

test('POST /api/probe 探测上游并把结果排序', async () => {
  const h = await bringUp();
  try {
    await h.call('POST', '/api/providers', {
      id: 'good',
      type: 'openai',
      baseUrl: `${h.mock.url}/v1`,
      apiKey: 'sk-mock',
    });
    await h.call('POST', '/api/providers', {
      id: 'dead',
      type: 'openai',
      baseUrl: 'http://127.0.0.1:1/v1',
      timeoutMs: 1500,
    });

    const res = await h.call('POST', '/api/probe', {});
    assert.equal(res.status, 200);
    assert.equal(res.json.results.length, 2);
    const good = res.json.results.find((r) => r.id === 'good');
    const dead = res.json.results.find((r) => r.id === 'dead');
    assert.equal(good.ok, true);
    assert.ok(good.models.length >= 1, '应能列出上游模型');
    assert.equal(dead.ok, false);
    assert.ok(dead.error);
    assert.equal(res.json.results[0].id, 'good', '可用的应排在前面');

    const only = await h.call('POST', '/api/probe', { id: 'dead' });
    assert.equal(only.json.results.length, 1);
    assert.equal(only.json.results[0].id, 'dead');
  } finally {
    await h.close();
  }
});

test('POST /api/probe 可探测「还没保存」的上游（填完地址就能拉模型列表）', async () => {
  const h = await bringUp();
  try {
    const r = await h.call('POST', '/api/probe', {
      provider: { id: 'new', type: 'openai', baseUrl: `${h.mock.url}/v1`, apiKey: 'sk-x' },
    });
    assert.equal(r.status, 200, r.text);
    const res = r.json.results[0];
    assert.equal(res.ok, true);
    assert.ok(res.models.length >= 1, '应返回模型列表');
    assert.equal(readConfig().providers.length, 0, '探测不得把上游写进配置');
    assert.equal((await h.state).json.providers.length, 0);

    // 参数不合法仍然是 400，不会拿去发请求
    const bad = await h.call('POST', '/api/probe', { provider: { type: 'openai', baseUrl: 'ftp://x' } });
    assert.equal(bad.status, 400);
    assert.match(bad.json.errors.join(' '), /id|baseUrl/);
  } finally {
    await h.close();
  }
});

test('/v1/models 去重：同名模型挂在多个上游时只列一次，并带出全部来源', async () => {
  const h = await bringUp();
  try {
    for (const id of ['a', 'b', 'c']) {
      await h.call('POST', '/api/providers', {
        id,
        type: 'openai',
        baseUrl: `https://${id}.example.com/v1`,
        models: ['shared-model', `${id}-only`],
      });
    }

    // 用 Authorization: Bearer —— 请求头只用来看协议，路径定不下时才生效
    const res = await fetch(`${h.base}/v1/models`, {
      headers: { authorization: `Bearer ${KEY}` },
    });
    const body = await res.json();
    const ids = body.data.map((m) => m.id);

    assert.ok(!ids.includes('shared-model') === false, 'shared-model 应当出现');
    assert.equal(
      ids.filter((m) => m === 'shared-model').length,
      1,
      `同名模型必须只列一次，实际 ${ids.filter((m) => m === 'shared').length} 次：${ids.join(',')}`,
    );
    const shared = body.data.find((m) => m.id === 'shared-model');
    assert.equal(shared.kind, 'model');
    assert.deepEqual(shared.owners, ['a', 'b', 'c'], '应带出全部来源，客户端才知道这个模型有几个站撑着');
    assert.equal(shared.owned_by, 'a,b,c');
    assert.equal(body.data.find((m) => m.id === 'a-only').owned_by, 'a');
  } finally {
    await h.close();
  }
});

test('/v1/models：别名与上游模型同名时只列一次，并以别名形态出现', async () => {
  const h = await bringUp();
  try {
    await h.call('POST', '/api/providers', {
      id: 'a',
      type: 'openai',
      baseUrl: 'https://a.example.com/v1',
      models: ['shared-model'],
    });
    // 别名与声明的模型同名 —— 请求会走别名，列表也必须只留一条别名
    await h.call('PUT', '/api/routes', {
      alias: 'shared-model',
      targets: [{ provider: 'a', model: 'shared-model' }],
    });

    const res = await fetch(`${h.base}/v1/models`, {
      headers: { authorization: `Bearer ${KEY}` },
    });
    const body = await res.json();
    assert.equal(body.data.filter((m) => m.id === 'shared-model').length, 1);
    const hit = body.data.find((m) => m.id === 'shared-model');
    assert.equal(hit.kind, 'alias', '同名时应以别名形态出现（请求走别名）');
    assert.equal(hit.owned_by, 'juhe');
  } finally {
    await h.close();
  }
});

test('PATCH /api/keys：改白名单与启停，但密钥值不变', async () => {
  const h = await bringUp();
  try {
    const before = readConfig().keys[0].key;

    const patched = await h.call('PATCH', '/api/keys/admin', {
      allow: ['sonnet', 'gpt-*'],
      note: '只在公司网络用',
    });
    assert.equal(patched.status, 200, patched.text);

    const cfg = readConfig();
    // 这是这个接口存在的全部理由：轮换权限不能把密钥本身换掉，
    // 否则所有已经配好它的客户端会一起断，得挨个重配。
    assert.equal(cfg.keys[0].key, before, '密钥值不得改变');
    assert.deepEqual(cfg.keys[0].allow, ['sonnet', 'gpt-*']);
    assert.equal(cfg.keys[0].note, '只在公司网络用');

    assert.equal((await h.call('PATCH', '/api/keys/ghost', { allow: [] })).status, 404);

    // 清空 = 放行全部
    await h.call('PATCH', '/api/keys/admin', { allow: [] });
    assert.equal(readConfig().keys[0].allow, undefined, '空数组应清空白名单');
    assert.equal(readConfig().keys[0].key, before);

    // 停用最后一把密钥：只监听本机时自动切回 none（不能把自己锁在门外）
    const off = await h.call('PATCH', '/api/keys/admin', { disabled: true });
    assert.equal(off.status, 200, off.text);
    assert.match(off.json.warnings.join(' '), /最后一把/);
    assert.equal(readConfig().keys[0].disabled, true);
    assert.equal(readConfig().auth, 'none');
    // 切回 none 之后这把停用的钥匙自然也不再有意义，但请求应能匿名通过
    assert.equal((await h.call('GET', '/api/state')).status, 200);
  } finally {
    await h.close();
  }
});

test('PATCH /api/keys：对局域网开放时，不允许停用最后一把密钥', async () => {
  const h = await bringUp({ host: '0.0.0.0' });
  try {
    const off = await h.call('PATCH', '/api/keys/admin', { disabled: true });
    assert.equal(off.status, 409, off.text);
    assert.match(off.json.errors.join(' '), /最后一把/);
    const cfg = readConfig();
    assert.equal(cfg.keys[0].disabled, undefined, '拒绝时不得改动配置');
    assert.equal(cfg.auth, 'key');
  } finally {
    await h.close();
  }
});

test('路由候选保留各自的上游（不能被统一写成第一个上游）', async () => {
  const h = await bringUp();
  try {
    for (const id of ['a', 'b', 'c']) {
      await h.call('POST', '/api/providers', { id, type: 'openai', baseUrl: `https://${id}/v1` });
    }
    await h.call('PUT', '/api/routes', {
      alias: 'agg',
      targets: [
        { provider: 'a', model: 'm', weight: 3 },
        { provider: 'b', model: 'm' },
        { provider: 'c', model: 'm' },
      ],
    });
    const st = await h.state;
    const r = st.json.routes.find((x) => x.alias === 'agg');
    assert.deepEqual(r.targets.map((t) => t.provider), ['a', 'b', 'c'], '每个候选必须保留自己的上游');

    // 面板生成候选行的代码也必须标出 selected，否则编辑已有路由时
    // 每个下拉都会默认成第一个上游，一保存就把整条路由写坏。
    const html = readFileSync(join(import.meta.dirname, '../src/web/ui.html'), 'utf8');
    assert.match(html, /providerOptions\(providers,/, '候选下拉必须按选中项生成选项');
    assert.match(html, /selected'|\bselected\b/, '必须输出 select 的 selected 标记');
  } finally {
    await h.close();
  }
});

test('PATCH /api/settings 改端口会当场重绑，不必重启（统计与熔断状态都保留）', async () => {
  const h = await bringUp();
  try {
    // 先制造一点状态：一条会失败的请求，让上游统计有数
    await h.call('POST', '/api/providers', {
      id: 'p1',
      type: 'openai',
      baseUrl: `${h.mock.url}/v1`,
      apiKey: 'sk',
      models: ['mock-echo'],
    });
    await h.call('PUT', '/api/routes', { alias: 'm', targets: [{ provider: 'p1', model: 'mock-echo' }] });
    await fetch(`${h.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': KEY },
      body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'x' }] }),
    });

    const before = (await h.state).json.stats.totals.requests;
    assert.ok(before >= 1);

    const port = await new Promise<number>((r) => {
      const srv = createServer();
      srv.listen(0, '127.0.0.1', () => {
        const p = (srv.address() as AddressInfo).port;
        srv.close(() => r(p));
      });
    });
    const res = await h.call('PATCH', '/api/settings', { port });

    assert.equal(res.status, 200, res.text);
    assert.equal(res.json.ok, true);
    // 已经当场换过去了，所以不该再让用户「重启才生效」
    assert.deepEqual(res.json.restartRequired, [], '端口改动不该再要求重启');
    assert.ok(res.json.rebound, '应当回报新地址');

    // 新端口真的活着
    const health = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(health.status, 200);

    // 状态是同一个进程里的，必须延续
    const after = await fetch(`http://127.0.0.1:${port}/api/state`, { headers: { 'x-api-key': KEY } });
    const st = await after.json();
    assert.ok(
      st.stats.totals.requests >= before,
      `统计应当延续（切换前 ${before}，切换后 ${st.stats.totals.requests}）—— 否则说明是重启而非重绑`,
    );

    // 旧端口应已释放
    await new Promise((r) => setTimeout(r, 900));
    await assert.rejects(
      fetch(`http://127.0.0.1:${h.server.port}/health`, { signal: AbortSignal.timeout(1200) }),
      '旧端口应已不再接受连接',
    );

    // 配置也落盘了
    assert.equal(readConfig().port, port);
  } finally {
    await h.close();
  }
});

test('改端口失败（端口被占用）要回滚，服务留在原地址', async () => {
  const h = await bringUp();
  const { createServer } = await import('node:net');
  const blocker = createServer();
  await new Promise<void>((r) => blocker.listen(0, '127.0.0.1', () => r()));
  const takenPort = (blocker.address() as any).port;
  try {
    const before = readConfig();
    const res = await h.call('PATCH', '/api/settings', { port: takenPort });

    assert.equal(res.status, 409, res.text);
    assert.equal(res.json.ok, false);
    assert.match(res.json.errors.join(' '), /已被占用/);
    assert.match(res.json.errors.join(' '), /仍在/, '要告诉用户服务还在哪');

    // 配置必须回滚，否则用户以为改成功了，而服务其实还在老地方
    assert.deepEqual(readConfig(), before, '失败时不得改动配置');

    // 原端口继续服务
    assert.equal((await fetch(`${h.base}/health`)).status, 200);
  } finally {
    await new Promise<void>((r) => blocker.close(() => r()));
    await h.close();
  }
});

test('POST /api/test：逐个实测候选 —— 成功的给内容样本，失败的给上游原话', async () => {
  const h = await bringUp();
  try {
    await h.call('POST', '/api/providers', {
      id: 'ok',
      type: 'openai',
      baseUrl: `${h.mock.url}/v1`,
      apiKey: 'sk-ok',
    });
    await h.call('POST', '/api/providers', {
      id: 'denied',
      type: 'openai',
      baseUrl: `${h.mock.url}/v1`,
      apiKey: 'sk-denied',
    });
    await h.call('PUT', '/api/routes', {
      alias: 'm1',
      strategy: 'priority',
      targets: [
        { provider: 'ok', model: 'mock-echo' },
        { provider: 'denied', model: 'mock-groupdenied' },
      ],
    });

    const res = await h.call('POST', '/api/test', { alias: 'm1' });
    assert.equal(res.status, 200, res.text);
    const [a, b] = res.json.results;
    assert.equal(res.json.results.length, 2, '每个候选都要实测一次');

    assert.equal(a.provider, 'ok');
    assert.equal(a.ok, true);
    assert.equal(a.status, 200);
    assert.match(a.sample, /echo: ping/, '成功时必须带回内容样本，光看 200 不算数');
    assert.ok(a.ms >= 0);

    assert.equal(b.provider, 'denied');
    assert.equal(b.ok, false);
    assert.equal(b.status, 400);
    assert.match(b.error, /本分组不支持模型/, '失败时必须把上游原话带回来');

    // 指定「站 + 模型」：回答「这个站到底能不能出这个模型」
    const single = await h.call('POST', '/api/test', { provider: 'ok', model: 'mock-echo' });
    assert.equal(single.status, 200);
    assert.equal(single.json.results.length, 1);
    assert.equal(single.json.results[0].ok, true);

    // 流式实测也要能拼出完整样本
    const streamed = await h.call('POST', '/api/test', { provider: 'ok', model: 'mock-echo', stream: true });
    assert.equal(streamed.json.results[0].ok, true, streamed.text);
    assert.match(streamed.json.results[0].sample, /echo: ping/);

    // 参数不全 / 未知别名
    assert.equal((await h.call('POST', '/api/test', {})).status, 400);
    assert.equal((await h.call('POST', '/api/test', { alias: 'nope' })).status, 404);
  } finally {
    await h.close();
  }
});

test('POST /api/test 对「按客户端放行」的站给出可照做的提示，设了 userAgent 就通', async () => {
  const h = await bringUp();
  try {
    await h.call('POST', '/api/providers', {
      id: 'gate',
      type: 'openai',
      baseUrl: `${h.mock.url}/v1`,
      apiKey: 'sk-gate',
    });

    // 没设 UA：上游按客户端指纹拒掉，报的是「只支持 Codex CLI…」
    const bad = await h.call('POST', '/api/test', { provider: 'gate', model: 'mock-uaonly' });
    const o = bad.json.results[0];
    assert.equal(o.ok, false, bad.text);
    assert.match(o.error, /only supports Codex CLI/, '上游原话要带回来');
    // 这类失败最容易被误判成「模型不对」或「key 失效」，必须点明真正的原因
    assert.ok(o.hint, '应当给出提示');
    assert.match(o.hint, /只放行特定客户端/);
    // 这条报错有两种原因，提示必须都提到，否则会把人带偏（实测踩过）
    assert.match(o.hint, /端点不对/);
    assert.match(o.hint, /\/v1\/(messages|responses)/);
    assert.match(o.hint, /User-Agent/, '提示要指出可照做的动作');

    // 按提示设上 UA → 立刻通。这就是用户照着做的修复路径。
    const patched = await h.call('PATCH', '/api/providers/gate', { userAgent: 'claude-cli/1.0.0' });
    assert.equal(patched.status, 200, patched.text);

    const good = await h.call('POST', '/api/test', { provider: 'gate', model: 'mock-uaonly' });
    assert.equal(good.json.results[0].ok, true, good.text);
    assert.match(good.json.results[0].sample, /echo: ping/);
    assert.equal(readConfig().providers[0].userAgent, 'claude-cli/1.0.0');

    // userAgent 也要能在面板状态里看到（编辑时回填）
    assert.equal((await h.state).json.providers[0].userAgent, 'claude-cli/1.0.0');
  } finally {
    await h.close();
  }
});

test('提示会按实际端点裁剪：已经走 responses 就不再劝你换端点', async () => {
  const h = await bringUp();
  try {
    await h.call('POST', '/api/providers', {
      id: 'g-chat',
      type: 'openai',
      baseUrl: `${h.mock.url}/v1`,
      apiKey: 'k',
    });
    await h.call('POST', '/api/providers', {
      id: 'g-resp',
      type: 'openai',
      baseUrl: `${h.mock.url}/v1`,
      apiKey: 'k',
      modelEndpoints: { 'mock-uaonly': 'responses' },
    });

    const viaChat = (await h.call('POST', '/api/test', { provider: 'g-chat', model: 'mock-uaonly' })).json.results[0];
    const viaResp = (await h.call('POST', '/api/test', { provider: 'g-resp', model: 'mock-uaonly' })).json.results[0];

    // 走 chat 的：两种原因都得提，先让人试换端点
    assert.match(viaChat.hint, /端点不对/);
    assert.match(viaChat.hint, /\/v1\/chat\/completions/);
    assert.match(viaChat.hint, /User-Agent/);

    // 已经走 responses 的：再劝人「换端点」只会让人怀疑工具在瞎猜
    assert.match(viaResp.hint, /\/v1\/responses/);
    assert.ok(!/端点不对/.test(viaResp.hint), `已走 responses 不该再劝换端点：${viaResp.hint}`);
    assert.match(viaResp.hint, /User-Agent/);
  } finally {
    await h.close();
  }
});

test('POST /api/test 是实测，不写进配置也不该打开熔断', async () => {
  const h = await bringUp();
  try {
    await h.call('POST', '/api/providers', {
      id: 'flaky',
      type: 'openai',
      baseUrl: `${h.mock.url}/v1`,
      apiKey: 'sk-f',
      rpm: undefined,
    });
    const before = readConfig();

    // 连测三次必然失败的组合：如果实测走了熔断计数，这里会把站踢下线
    for (let i = 0; i < 3; i += 1) {
      const r = await h.call('POST', '/api/test', { provider: 'flaky', model: 'mock-groupdenied' });
      assert.equal(r.json.results[0].ok, false);
    }

    assert.deepEqual(readConfig(), before, '实测不得改动配置');
    const limiters = h.server.snapshot().limiters.flaky;
    if (limiters) {
      assert.equal(limiters.breaker.state, 'closed', '「测试」不该把站测进熔断');
      assert.equal(limiters.breaker.failures, 0);
    }
  } finally {
    await h.close();
  }
});

/* ------------------------------------------------------------------ *
 * 端到端：面板改完，网关立刻按新配置服务
 * ------------------------------------------------------------------ */

test('通过 /api/* 建上游与别名后，网关立刻能用（不等防抖、不重启）', async () => {
  const h = await bringUp();
  try {
    await h.call('POST', '/api/providers', {
      id: 'mock',
      type: 'openai',
      baseUrl: `${h.mock.url}/v1`,
      apiKey: 'sk-mock',
    });
    await h.call('PUT', '/api/routes', {
      alias: 'sonnet',
      targets: [{ provider: 'mock', model: 'mock-echo' }],
    });

    // 之前这个别名不存在
    const before = await fetch(`${h.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': KEY },
      body: JSON.stringify({ model: 'sonnet', messages: [{ role: 'user', content: 'x' }] }),
    });
    const beforeText = await before.text();
    // 第一次就已经生效：applyConfig 是同步立即生效的，不等防抖
    assert.equal(before.status, 200, beforeText);
    assert.match(JSON.parse(beforeText).choices[0].message.content, /echo: x/);

    // 改别名指向另一个模型，无需重启也应立刻生效
    await h.call('PUT', '/api/routes', {
      alias: 'sonnet',
      targets: [{ provider: 'mock', model: 'mock-echo' }],
    });
    const after = await fetch(`${h.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': KEY },
      body: JSON.stringify({ model: 'sonnet', messages: [{ role: 'user', content: 'y' }] }),
    });
    assert.equal(after.status, 200);
    assert.match((await after.json()).choices[0].message.content, /echo: y/);

    // 统计也应记到该上游头上
    const st = await h.state;
    assert.ok(st.json.stats.providers.mock.requests >= 2, '统计应记录到面板新建的上游');
  } finally {
    await h.close();
  }
});

/* ------------------------------------------------------------------ *
 * 日志接口与未知接口
 * ------------------------------------------------------------------ */

test('GET /api/logs 返回最近若干条；未知 /api 路径 404', async () => {
  const h = await bringUp();
  try {
    await h.call('POST', '/api/providers', {
      id: 'mock',
      type: 'openai',
      baseUrl: `${h.mock.url}/v1`,
      apiKey: 'sk-mock',
    });
    await h.call('PUT', '/api/routes', {
      alias: 'sonnet',
      targets: [{ provider: 'mock', model: 'mock-echo' }],
    });
    await fetch(`${h.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': KEY },
      body: JSON.stringify({ model: 'sonnet', messages: [{ role: 'user', content: 'log' }] }),
    });
    await sleep(120); // 等日志流刷盘

    const logs = await h.call('GET', '/api/logs?n=5');
    assert.equal(logs.status, 200);
    assert.ok(Array.isArray(logs.json));
    assert.ok(logs.json.length >= 1, '应有至少一条请求日志');
    const last = logs.json[logs.json.length - 1];
    assert.equal(last.alias, 'sonnet');
    assert.equal(last.status, 200);

    assert.equal((await h.call('GET', '/api/nope')).status, 404);
    assert.equal((await h.call('PUT', '/api/state', {})).status, 405);
  } finally {
    await h.close();
  }
});
