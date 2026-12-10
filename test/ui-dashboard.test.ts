import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const html = readFileSync(new URL('../src/web/ui.html', import.meta.url), 'utf8');
const render = html.slice(html.indexOf('function renderStats(banners)'), html.indexOf('\nconst dimMore'));
function dashboard(stats: object) {
  const target = { innerHTML: '' };
  runInNewContext(render + '\nrenderStats([])', {
    S: { stats }, $: () => target, banner: () => '', icon: () => '',
    esc: (v: unknown) => String(v ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`),
    fmt: String, dur: String, ago: () => '刚刚',
  });
  return target.innerHTML;
}

test('统计仪表盘：空数据不产生 NaN 或虚假的成功率', () => {
  const out = dashboard({});
  assert.match(out, /暂无模型调用/);
  assert.match(out, /等待首个请求/);
  assert.doesNotMatch(out, /NaN|Infinity|undefined/);
  assert.equal((out.match(/class="kpi"/g) || []).length, 4);
});

test('统计仪表盘：使用真实计数且转义模型、上游与来源文本', () => {
  const row = { requests: 10, ok: 9, errors: 1, inputTokens: 100, outputTokens: 50 };
  const out = dashboard({ totals: row, aliases: { '<script>': row }, providers: { '<img>': { ...row, avgMs: 200 } }, ips: { '<svg>': { ...row, clients: ['<b>'], models: ['<i>'] } } });
  assert.match(out, /90\.0%/);
  assert.match(out, /上游表现/);
  assert.match(out, /模型明细/);
  assert.match(out, /来源 IP/);
  assert.doesNotMatch(out, /<script>|<img>|<svg>/);
  assert.match(out, /&#60;b&#62;/);
  assert.match(out, /&#60;i&#62;/);
  assert.match(out, /本次进程启动以来/);
});
