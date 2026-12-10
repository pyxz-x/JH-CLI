/**
 * 聚盒 (juhe) — CLI 端到端（真起进程）。
 *
 * 存在的理由：`juhe serve` 有一个只在 P0「命令行时代」成立的守卫 ——
 * 没有上游就拒绝启动。Web 面板登场后，正确的第一步恰恰是「先起服务，
 * 再在面板里加上游」，那个守卫等于在用户最需要面板的时候把面板关在门外。
 * 这类「新功能让旧守卫变错」的回归，只有真跑一遍 CLI 才抓得住（单元测试看不到）。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';

const REPO = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
const CLI = join(REPO, 'bin', 'juhe.mjs');

async function freePort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const port = (srv.address() as AddressInfo).port;
  await new Promise<void>((r) => srv.close(() => r()));
  return port;
}

function freshHome(): string {
  return mkdtempSync(join(tmpdir(), 'juhe-cli-'));
}

/** 跑一条 CLI 子命令，拿回 { code, stdout, stderr }。 */
async function runCli(args: string[], home: string): Promise<{ code: number | null; out: string; err: string }> {
  const p = spawn(process.execPath, [CLI, ...args], {
    cwd: REPO,
    env: { ...process.env, JUHE_HOME: home, NO_COLOR: '1' },
  });
  let out = '';
  let err = '';
  p.stdout.on('data', (d) => { out += d.toString(); });
  p.stderr.on('data', (d) => { err += d.toString(); });
  const [code] = (await once(p, 'exit')) as [number | null];
  return { code, out, err };
}

/**
 * 起一个不会自己退出的 serve，返回句柄。
 *
 * `freePort()` 是「先探一个空闲端口、关掉、再交给子进程用」——这中间有个
 * 天然竞态：node --test 默认并行跑多个测试文件，探到的端口在我方子进程真正
 * 绑定之前，可能已经被别的测试抢走，于是子进程 EADDRINUSE 直接退出，
 * 表现为一条和被测逻辑毫无关系的假失败（实测约十次一遇）。
 *
 * 所以这里自己挑端口、并重试：只有「起来了」或「端口被占」才重来，
 * 别的错误照旧立刻上报，免得把真 bug 重试成绿灯。
 */
async function startServe(home: string) {
  const attempts: string[] = [];
  for (let i = 0; i < 5; i += 1) {
    const port = await freePort();
    const p = spawn(process.execPath, [CLI, 'serve', '--host', '127.0.0.1', '--port', String(port)], {
      cwd: REPO,
      env: { ...process.env, JUHE_HOME: home, NO_COLOR: '1' },
    });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => { out += d.toString(); });
    p.stderr.on('data', (d) => { err += d.toString(); });

    // 等它打印 listening；超时就当作起不来
    const deadline = Date.now() + 8000;
    while (!/listening on/.test(out) && Date.now() < deadline) {
      if (p.exitCode !== null) break;
      await new Promise((r) => setTimeout(r, 80));
    }

    const occupied = /EADDRINUSE|address already in use/i.test(err);
    if (!occupied || /listening on/.test(out)) {
      return {
        proc: p,
        port,
        attempts,
        get out() { return out; },
        get err() { return err; },
        async close() {
          if (p.exitCode === null) {
            p.kill('SIGTERM');
            await once(p, 'exit').catch(() => undefined);
          }
        },
      };
    }
    attempts.push(String(port));
  }
  throw new Error(`连续 5 个端口都被占用（${attempts.join(', ')}），无法启动 serve`);
}

/* ------------------------------------------------------------------ *
 * 主回归
 * ------------------------------------------------------------------ */

test('juhe serve 在没有上游时也必须能启动 —— 面板才是第一步的配置入口', async () => {
  const home = freshHome();
  const init = await runCli(['init'], home);
  assert.equal(init.code, 0, init.err);
  assert.match(init.out, /监听 0\.0\.0\.0:28080/);

  const s = await startServe(home);
  const port = s.port;
  try {
    // 旧行为：这里会直接退出并打印「没有任何上游」
    assert.equal(s.proc.exitCode, null, `serve 不应退出。stdout=${s.out} stderr=${s.err}`);
    assert.match(s.out, /listening on/, s.out);
    assert.match(s.out, /还没有上游/, '应当明确指出还没有上游，并给出下一步');
    assert.match(s.out, /还没有上游[\s\S]*面板/, '应当引导用户去面板加，而不是让他卡住');

    // 服务真的在跑，面板真的能开
    const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.providers, 0);

    const panel = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(panel.status, 200);
    assert.match(panel.headers.get('content-type') ?? '', /text\/html/);

    // 面板的鉴权接口在 0 上游时也应正常应答（登录后就能添加上游）
    const cfgText = (await import('node:fs')).readFileSync(join(home, 'config.json'), 'utf8');
    const key = JSON.parse(cfgText).keys[0].key;
    const state = await fetch(`http://127.0.0.1:${port}/api/state`, { headers: { 'x-api-key': key } });
    assert.equal(state.status, 200);
    assert.equal((await state.json()).providers.length, 0);
  } finally {
    await s.close();
  }
});

test('juhe init 之后立刻 serve：0 上游 + key 鉴权这个组合不会把自己锁死', async () => {
  const home = freshHome();
  await runCli(['init'], home);
  const cfg = JSON.parse((await import('node:fs')).readFileSync(join(home, 'config.json'), 'utf8'));
  assert.equal(cfg.auth, 'key');
  assert.equal(cfg.keys.length, 1, 'init 应当自动签发一把密钥');

  const s = await startServe(home);
  const port = s.port;
  try {
    assert.equal(s.proc.exitCode, null, `serve 不应退出。${s.err}`);
    // 面板里新建上游 → 立刻能服务，这就是「先起服务再配置」的完整闭环
    const H = { 'content-type': 'application/json', 'x-api-key': cfg.keys[0].key };
    const created = await fetch(`http://127.0.0.1:${port}/api/providers`, {
      method: 'POST',
      headers: H,
      body: JSON.stringify({ id: 'relay-a', type: 'openai', baseUrl: 'https://relay.example.com/v1' }),
    });
    assert.equal(created.status, 200, await created.text());

    const after = await (await fetch(`http://127.0.0.1:${port}/api/state`, { headers: H })).json();
    assert.equal(after.providers.length, 1);
  } finally {
    await s.close();
  }
});

/* ------------------------------------------------------------------ *
 * 其它子命令在空配置下的表现
 * ------------------------------------------------------------------ */

test('0 上游时不报错：check / models / provider ls / route ls 都应体面地提示', async () => {
  const home = freshHome();
  await runCli(['init'], home);

  const check = await runCli(['check'], home);
  assert.equal(check.code, 0, check.err);

  for (const cmd of [['models'], ['provider', 'ls'], ['route', 'ls'], ['key', 'ls']]) {
    const r = await runCli(cmd, home);
    assert.equal(r.code, 0, `${cmd.join(' ')} 退出码应为 0，实际 ${r.code}: ${r.err}`);
  }

  const models = await runCli(['models'], home);
  assert.match(models.out, /先加路由|看不到任何模型|尚未/, models.out);
});

test('没有配置时给出可执行的下一条命令，而不是抛栈', async () => {
  const home = freshHome();
  const r = await runCli(['check'], home);
  assert.equal(r.code, 1);
  assert.match(r.err, /juhe init/);
  assert.ok(!/at Object|ERR_|node:internal/.test(r.err), `不该出现栈：${r.err}`);
});

test('serve 在缺配置时也给出可执行提示，且不抛栈', async () => {
  const home = freshHome();
  const r = await runCli(['serve'], home);
  assert.equal(r.code, 1);
  assert.match(r.err, /juhe init/);
  assert.ok(!/node:internal/.test(r.err), `不该出现栈：${r.err}`);
});
