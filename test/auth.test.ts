/**
 * 聚盒 (juhe) — 面板登录 / 管理员凭据测试。
 *
 * 设计要点：
 *  · 登录用「账号 + 密码」，不是网关密钥 —— 两者是两套凭据：
 *    网关密钥给客户端调 API，账号密码只管面板。
 *  · 初始密码等于 `juhe init` 打印的那把密钥，用户不必记两个。
 *  · 密码只存 scrypt 派生值 + 随机盐，配置与备份里都没有可用明文。
 *  · 改账号/密码必须提供当前密码 —— 面板可能停在别人的浏览器上。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { startMock } from './mock-upstream.mjs';

const HOME = mkdtempSync(join(tmpdir(), 'juhe-auth-'));
process.env.JUHE_HOME = HOME;
const CONFIG = join(HOME, 'config.json');

const { startServer } = await import('../src/server.ts');
const { makeCredential, verifyCredential, verifyLogin } = await import('../src/config.ts');

const readConfig = () => JSON.parse(readFileSync(CONFIG, 'utf8'));

/** 起一个带 admin 凭据的网关；密码就是「初始密钥」。 */
async function bringUp(opts: { withAdmin?: boolean; password?: string } = {}) {
  const mock = await startMock();
  const password = opts.password ?? 'juhe_initial_secret_abc123';

  const cfg: Record<string, unknown> = {
    version: 1,
    host: '127.0.0.1',
    port: 0,
    auth: 'key',
    keys: [{ key: password, name: 'default' }],
    providers: [
      { id: 'p1', type: 'openai', baseUrl: `${mock.url}/v1`, apiKey: 'sk' },
    ],
    routes: [{ alias: 'm', targets: [{ provider: 'p1', model: 'mock-echo' }] }],
    defaults: { timeoutMs: 5000, concurrency: 4, breakerThreshold: 2, breakerCooldownMs: 60000 },
  };
  if (opts.withAdmin !== false) cfg.admin = makeCredential('admin', password);
  writeFileSync(CONFIG, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });

  const server = await startServer({ cfg: cfg as never, host: '127.0.0.1', port: 0, log: () => {} });

  const raw = async (path: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) => {
    const res = await fetch(`${server.url}${path}`, {
      method: init.method ?? 'GET',
      headers: { 'content-type': 'application/json', ...(init.headers ?? {}) },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
    const text = await res.text();
    let json: any;
    try { json = JSON.parse(text); } catch { json = undefined; }
    return { status: res.status, json, text };
  };

  return {
    mock,
    server,
    base: server.url,
    password,
    raw,
    /** 用会话令牌调 API。 */
    call: (path: string, init: { method?: string; body?: unknown } = {}, token?: string) =>
      raw(path, { ...init, headers: token ? { 'x-api-key': token } : {} }),
    async login(username = 'admin', password = 'juhe_initial_secret_abc123') {
      return raw('/api/login', { method: 'POST', body: { username, password } });
    },
    async close() {
      await server.close();
      await mock.close();
    },
  };
}

/* ------------------------------------------------------------------ *
 * 凭据本身
 * ------------------------------------------------------------------ */

test('密码只存 scrypt 派生值 + 盐，配置里没有可用明文', () => {
  const cred = makeCredential('admin', 'super-secret-pw');
  assert.equal(cred.username, 'admin');
  assert.ok(cred.salt.length >= 32, '盐要够长');
  assert.ok(cred.passwordHash.length >= 64, '派生值长度应是 32 字节的 hex');
  assert.ok(!cred.passwordHash.includes('super-secret-pw'), '不能把明文塞进哈希字段');
  assert.equal(verifyCredential(cred, 'admin', 'super-secret-pw'), true);
  assert.equal(verifyCredential(cred, 'admin', 'wrong'), false);
  assert.equal(verifyCredential(cred, 'root', 'super-secret-pw'), false);
});

test('同一密码两次派生结果不同（盐是随机的）', () => {
  const a = makeCredential('admin', 'same');
  const b = makeCredential('admin', 'same');
  assert.notEqual(a.salt, b.salt);
  assert.notEqual(a.passwordHash, b.passwordHash);
  // 但都能验证通过
  assert.equal(verifyCredential(a, 'admin', 'same'), true);
  assert.equal(verifyCredential(b, 'admin', 'same'), true);
});

test('没有 admin 字段时（老配置）退化为「admin + 任一启用的网关密钥」', () => {
  const legacy = {
    keys: [
      { key: 'juhe_first_key_123', name: 'a' },
      { key: 'juhe_disabled_456', name: 'b', disabled: true },
    ],
  } as never;
  assert.equal(verifyLogin(legacy, 'admin', 'juhe_first_key_123'), true, '初始密钥可登录');
  assert.equal(verifyLogin(legacy, 'admin', 'juhe_disabled_456'), false, '停用的 key 不行');
  assert.equal(verifyLogin(legacy, 'other', 'juhe_first_key_123'), false, '用户名必须是 admin');
});

/* ------------------------------------------------------------------ *
 * 登录 / 会话
 * ------------------------------------------------------------------ */

test('登录：错误密码 401、错误账号 401、正确则发会话令牌', async () => {
  const h = await bringUp();
  try {
    const bad1 = await h.login('admin', 'nope');
    assert.equal(bad1.status, 401);
    assert.match(bad1.json.error, /账号或密码不正确/);

    const bad2 = await h.login('root', h.password);
    assert.equal(bad2.status, 401);
    // 话术必须一致：不告诉对方到底是账号错还是密码错
    assert.equal(bad2.json.error, bad1.json.error);

    const ok = await h.login();
    assert.equal(ok.status, 200, ok.text);
    assert.ok(ok.json.token, '必须返回会话令牌');
    assert.match(ok.json.token, /^sess_/);
    assert.equal(ok.json.username, 'admin');

    // 令牌能用
    assert.equal((await h.call('/api/state', {}, ok.json.token)).status, 200);
  } finally {
    await h.close();
  }
});

test('会话令牌与网关密钥互不干扰：两者都能访问 API', async () => {
  const h = await bringUp();
  try {
    const login = await h.login();
    const token = login.json.token;

    assert.equal((await h.call('/api/state', {}, token)).status, 200, '会话令牌应通行');
    assert.equal((await h.call('/api/state', {}, h.password)).status, 200, '网关密钥应仍通行');
    assert.equal((await h.call('/api/state', {}, 'nope')).status, 401);
    assert.equal((await h.call('/api/state')).status, 401, '无凭据应拒绝');
  } finally {
    await h.close();
  }
});

test('登出后令牌立即失效，但不影响网关密钥', async () => {
  const h = await bringUp();
  try {
    const token = (await h.login()).json.token;
    assert.equal((await h.call('/api/state', {}, token)).status, 200);

    assert.equal((await h.call('/api/logout', { method: 'POST' }, token)).status, 200);
    assert.equal((await h.call('/api/state', {}, token)).status, 401, '登出后应失效');
    assert.equal((await h.call('/api/state', {}, h.password)).status, 200, '网关密钥不受影响');
  } finally {
    await h.close();
  }
});

test('登录接口本身不需要鉴权（否则没法登录）', async () => {
  const h = await bringUp();
  try {
    const res = await h.raw('/api/login', { method: 'POST', body: { username: 'admin', password: h.password } });
    assert.equal(res.status, 200);
  } finally {
    await h.close();
  }
});

/* ------------------------------------------------------------------ *
 * 改账号 / 改密码
 * ------------------------------------------------------------------ */

test('改账号密码：必须提供当前密码', async () => {
  const h = await bringUp();
  try {
    const token = (await h.login()).json.token;

    const noCur = await h.call('/api/admin', { method: 'PATCH', body: { password: 'newpass123' } }, token);
    assert.equal(noCur.status, 400);
    assert.match(noCur.json.errors.join(' '), /当前密码/);

    const wrongCur = await h.call(
      '/api/admin',
      { method: 'PATCH', body: { currentPassword: 'nope', password: 'newpass123' } },
      token,
    );
    assert.equal(wrongCur.status, 403);

    // 密码没变
    assert.equal(readConfig().admin.username, 'admin');
  } finally {
    await h.close();
  }
});

test('改账号密码后旧凭据失效、新凭据生效，且落盘为哈希', async () => {
  const h = await bringUp();
  try {
    const token = (await h.login()).json.token;

    const res = await h.call(
      '/api/admin',
      { method: 'PATCH', body: { currentPassword: h.password, username: 'boss', password: 'newpass12345' } },
      token,
    );
    assert.equal(res.status, 200, res.text);
    assert.equal(res.json.username, 'boss');
    assert.equal(res.json.passwordChanged, true);

    // 旧账密不能再用
    assert.equal((await h.login('admin', h.password)).status, 401);
    // 新账密可以
    const fresh = await h.login('boss', 'newpass12345');
    assert.equal(fresh.status, 200, fresh.text);

    // 落盘的是哈希，不是明文
    const stored = readConfig().admin;
    assert.equal(stored.username, 'boss');
    assert.ok(!JSON.stringify(stored).includes('newpass12345'), '配置里不该出现明文密码');
    assert.ok(stored.salt && stored.passwordHash);
  } finally {
    await h.close();
  }
});

test('改账号密码：校验长度与字符集', async () => {
  const h = await bringUp();
  try {
    const token = (await h.login()).json.token;
    const patch = (body: Record<string, unknown>) =>
      h.call('/api/admin', { method: 'PATCH', body: { currentPassword: h.password, ...body } }, token);

    assert.equal((await patch({ password: 'short' })).status, 400, '密码至少 8 位');
    assert.equal((await patch({ username: 'a' })).status, 400, '账号至少 2 位');
    assert.equal((await patch({ username: 'has space' })).status, 400, '账号不许有空白');
    assert.equal((await patch({ username: 'ok-name_1' })).status, 200, '合法字符集应通过');
  } finally {
    await h.close();
  }
});

test('只改账号不改密码时，旧密码仍然有效', async () => {
  const h = await bringUp();
  try {
    const token = (await h.login()).json.token;
    const res = await h.call(
      '/api/admin',
      { method: 'PATCH', body: { currentPassword: h.password, username: 'renamed' } },
      token,
    );
    assert.equal(res.status, 200, res.text);
    assert.equal(res.json.passwordChanged, false);

    // 账号变了、密码没变
    assert.equal((await h.login('admin', h.password)).status, 401);
    assert.equal((await h.login('renamed', h.password)).status, 200);
  } finally {
    await h.close();
  }
});

/* ------------------------------------------------------------------ *
 * 统计：模型调用次数 + 来源 IP
 * ------------------------------------------------------------------ */

test('统计：按模型与来源 IP 累计，X-Forwarded-For 生效', async () => {
  const h = await bringUp();
  try {
    const send = (ip: string | undefined, key: string) =>
      h.raw('/v1/chat/completions', {
        method: 'POST',
        headers: { authorization: `Bearer ${key}`, ...(ip ? { 'x-forwarded-for': ip } : {}) },
        body: { model: 'm', messages: [{ role: 'user', content: 'x' }] },
      });

    await send(undefined, h.password);
    await send('203.0.113.9', h.password);
    await send('203.0.113.9', h.password);
    await send('198.51.100.7', h.password);

    const token = (await h.login()).json.token;
    const st = (await h.call('/api/state', {}, token)).json.stats;

    // 模型调用次数
    assert.equal(st.aliases.m.requests, 4);
    assert.equal(st.aliases.m.ok, 4);
    assert.ok(st.aliases.m.inputTokens > 0);

    // 来源 IP：直连那个 + 两个伪造头
    assert.equal(st.ips['203.0.113.9'].requests, 2);
    assert.equal(st.ips['198.51.100.7'].requests, 1);
    assert.ok(st.ips['127.0.0.1'], '本地直连也要有记录');

    const ip = st.ips['203.0.113.9'];
    assert.deepEqual(ip.models, ['m'], 'IP 上要能看到它调过哪些模型');
    assert.deepEqual(ip.clients, ['default'], 'IP 上要能看到它用了哪个 key');
    assert.ok(ip.lastAt > 0);
  } finally {
    await h.close();
  }
});

test('统计：IPv6 映射写法归一成 IPv4，同一台机器不会记成两条', async () => {
  const h = await bringUp();
  try {
    const token = (await h.login()).json.token;
    const st = (await h.call('/api/state', {}, token)).json.stats;
    // 本机直连走 ::1 或 127.0.0.1，都可能出现；但 ::ffff:127.0.0.1 这种写法必须被归一
    for (const k of Object.keys(st.ips)) {
      assert.ok(!k.startsWith('::ffff:'), `IPv6 映射写法应被归一，实际存在 ${k}`);
    }
  } finally {
    await h.close();
  }
});
