/**
 * 聚盒 (juhe) — 面板配色的对比度契约。
 *
 * 存在理由：用户反馈「很多字体与按钮颜色几乎一致导致字很难看清」。
 * 当时量出来的数是 fg-faint 只有 3.52:1（WCAG AA 要求 4.5:1），
 * 而按钮填充 surface-2 与页面底色只有 1.14:1 —— 靠填充区分构件本来就不可靠。
 *
 * 这类问题眼睛看不准、改主色时又会复发，所以钉成可执行的数字：
 *   · 正文/辅助文字       ≥ 4.5:1（WCAG 2.1 AA，1.4.3）
 *   · 可交互构件的边界    ≥ 3.0:1（WCAG 2.1 AA，1.4.11 非文本对比）
 *
 * 填充色差（surface-N 与 bg）不作硬性要求：按钮的边界由 --border-strong 承担，
 * 这是刻意的取舍 —— 深色主题里靠填充拉开 3:1 会亮得刺眼。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const HTML = readFileSync(join(import.meta.dirname, '../src/web/ui.html'), 'utf8');

/** 从 :root 里取 CSS 变量。 */
function tokens(): Record<string, string> {
  const block = /:root\{([\s\S]*?)\n\}/.exec(HTML);
  assert.ok(block, '找不到 :root 变量块');
  const out: Record<string, string> = {};
  for (const m of block[1].matchAll(/--([a-z0-9-]+)\s*:\s*(#[0-9a-fA-F]{3,8})/g)) {
    out[m[1] as string] = m[2] as string;
  }
  return out;
}

function rgb(hex: string): [number, number, number] {
  let h = hex.replace('#', '');
  if (h.length === 3) h = h.split('').map((c) => c + c).join('');
  return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255) as [number, number, number];
}

function luminance(hex: string): number {
  const [r, g, b] = rgb(hex).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG 相对对比度。 */
export function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

const T = tokens();

/** 每个 token 的作用域有限，所以要对「会被它落到的所有底色」分别达标。 */
const SURFACES = ['bg', 'surface', 'surface-2', 'surface-3'];

const TEXT_ON_SURFACES = ['fg', 'fg-dim', 'fg-faint', 'accent', 'ok', 'warn', 'err', 'info'];

const PAIRS: Array<[string, string, string]> = [
  // 语义色各配自己的浅底
  ['ok', 'ok-bg', '成功徽章'],
  ['warn', 'warn-bg', '警告徽章 / 提示条'],
  ['err', 'err-bg', '错误徽章 / 提示条'],
  ['info', 'info-bg', '信息徽章'],
  ['accent-on', 'accent', '主按钮文字'],
  ['accent-on', 'accent-hover', '主按钮悬停文字'],
  ['err-fg', 'err-bg', '错误 toast 正文'],
  ['warn-fg', 'warn-bg', '警告 toast 正文'],
  ['fg', 'surface-4', '悬停行文字'],
  ['fg-dim', 'surface-4', '悬停行次要文字'],
];

test('面板配色：所有文字与其可能落到的底色都达到 WCAG AA 4.5:1', () => {
  const fails: string[] = [];
  for (const fg of TEXT_ON_SURFACES) {
    for (const bg of SURFACES) {
      if (!T[fg] || !T[bg]) {
        fails.push(`缺少变量 --${fg} 或 --${bg}`);
        continue;
      }
      const r = contrast(T[fg] as string, T[bg] as string);
      if (r < 4.5) fails.push(`--${fg} 落在 --${bg} 上只有 ${r.toFixed(2)}:1`);
    }
  }
  for (const [fg, bg, what] of PAIRS) {
    if (!T[fg] || !T[bg]) {
      fails.push(`缺少变量 --${fg} 或 --${bg}（${what}）`);
      continue;
    }
    const r = contrast(T[fg] as string, T[bg] as string);
    if (r < 4.5) fails.push(`${what}：--${fg} / --${bg} 只有 ${r.toFixed(2)}:1`);
  }
  assert.equal(fails.length, 0, `对比度不达标：\n  ${fails.join('\n  ')}`);
});

test('可交互构件的边界达到 WCAG 1.4.11 要求的 3:1', () => {
  // 按钮/输入框的填充与页面底色差得很小（深色主题的常态），
  // 所以「这是一个可点的东西」这件事必须由边框承担，边框就得够清楚。
  for (const bg of ['bg', 'surface', 'surface-2']) {
    const r = contrast(T['border-strong'] as string, T[bg] as string);
    assert.ok(
      r >= 3.0,
      `--border-strong 落在 --${bg} 上只有 ${r.toFixed(2)}:1，可交互构件会认不出来`,
    );
  }
  const hover = contrast(T['border-hover'] as string, T['surface-4'] as string);
  assert.ok(hover >= 2.0, `悬停态边框只有 ${hover.toFixed(2)}:1，悬停看不出变化`);
});

test('三级文本必须真的分得开，而不是三个几乎一样的灰', () => {
  // 三档要拉开差距，否则「哪句是重点」在视觉上等于没有层级
  const d1 = contrast(T['fg'] as string, T['fg-dim'] as string);
  const d2 = contrast(T['fg-dim'] as string, T['fg-faint'] as string);
  assert.ok(d1 >= 1.5, `fg 与 fg-dim 只差 ${d1.toFixed(2)}:1，层级看不出来`);
  assert.ok(d2 >= 1.1, `fg-dim 与 fg-faint 只差 ${d2.toFixed(2)}:1，层级看不出来`);
});

test('配色一律走 token，规则里不许再出现绕过 token 的硬编码颜色', () => {
  const style = /<style>([\s\S]*?)<\/style>/.exec(HTML)?.[1] ?? '';
  const offenders: string[] = [];
  style.split('\n').forEach((line, i) => {
    const code = line.replace(/\/\*[\s\S]*?\*\//g, '');
    if (/^\s*--/.test(code)) return; // token 定义本身
    // 纯黑遮罩是刻意的，与主题色无关
    for (const m of code.matchAll(/#[0-9a-fA-F]{3,8}\b/g)) {
      if (/backdrop|shadow/.test(line)) continue;
      offenders.push(`第 ${i + 1} 行 ${m[0]}：${line.trim().slice(0, 70)}`);
    }
  });
  assert.equal(
    offenders.length,
    0,
    `这些颜色绕过了 token，改主色时不会跟着变：\n  ${offenders.join('\n  ')}`,
  );
});
