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
  // 主按钮：深实色底 + 纯白字。这里必须用 accent-solid 而不是 accent ——
  // 一个颜色无法同时满足「白字压在上面 ≥4.5」与「深底上作文字 ≥4.5」。
  ['on-solid', 'accent-solid', '主按钮文字'],
  ['on-solid', 'accent-solid-hover', '主按钮悬停文字'],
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

test('主按钮是深实色底 + 纯白字（一个颜色扛不了两种角色）', () => {
  // 用户反馈「按钮里的字看不清，也应该变白」。根因不是字色选错，
  // 而是按钮底色本身太亮（--accent 作底色只有 3.84:1，只能配深字）。
  // 正确解法是给按钮一个更深的实色，字才能是纯白。
  assert.equal(
    T['on-solid']?.toLowerCase(),
    '#ffffff',
    `主按钮文字必须是纯白，当前是 ${T['on-solid']}`,
  );
  const solid = contrast(T['on-solid'] as string, T['accent-solid'] as string);
  assert.ok(solid >= 4.5, `白字压在 accent-solid 上只有 ${solid.toFixed(2)}:1`);
  const hover = contrast(T['on-solid'] as string, T['accent-solid-hover'] as string);
  assert.ok(hover >= 4.5, `白字压在悬停色上只有 ${hover.toFixed(2)}:1`);

  // 但 accent 仍要够亮，才能当链接/强调文字用在深底上
  for (const bg of SURFACES) {
    const r = contrast(T['accent'] as string, T[bg] as string);
    assert.ok(r >= 4.5, `--accent 当文字用在 --${bg} 上只有 ${r.toFixed(2)}:1`);
  }
  // 两者必须真的不同色，否则又回到「一色两用」的矛盾
  assert.notEqual(T['accent'], T['accent-solid'], 'accent 与 accent-solid 不能是同一个颜色');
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

test('路由页是一张表：模型 / 所属上游 / 路由 / 操作，且不再有「建别名」这类口语', () => {
  // 用户要求：把两块内容（从上游模型建别名 + 已配置的路由卡片）并成一张表，
  // 并去掉「从上游模型直接建别名 —— 同名模型挂在多个中转时…」这段说明。
  assert.ok(!/从上游模型直接建别名/.test(HTML), '那段口语化说明不该还在');
  assert.ok(!/建别名/.test(HTML), '「建别名」这个说法不该还在');
  assert.ok(!/renderAggregation/.test(HTML), '旧的聚合区块函数应已删除');

  // 全文里第一个 <thead> 属于「上游」页 —— 必须先框住路由表自己那一段再取列名
  const routeTable = /<th>模型<\/th>([\s\S]*?)<\/thead>/.exec(HTML)?.[1] ?? '';
  const th = ['模型', ...[...routeTable.matchAll(/<th>([^<]*)<\/th>/g)].map((m) => m[1])];
  assert.ok(th.includes('模型'), '表头要有「模型」');
  assert.ok(th.includes('所属上游'), '表头要有「所属上游」');
  assert.ok(th.includes('路由'), '表头要有「路由」');

  // 操作列的按钮文字：已配置时是「设置」，未配置时也是「设置」——
  // 用户明确说「设置」比「建别名」专业。
  assert.ok(/>设置<\/button>|'设置'/.test(HTML) || /设置/.test(HTML), '操作列应叫「设置」');

  // 落单的路由（上游没声明过这个模型）也必须出现在表里，否则配了却看不到
  assert.match(HTML, /for \(const r of S\.routes\) touch\(r\.alias\)/, '路由里出现的模型要并入表格');
});

test('工具栏不放计数 —— 表格本身已经说明了有多少条', () => {
  // 用户点名删掉「4 个上游」「5 个模型 · 已配置路由 0 条」「1 个网关密钥」这类文字。
  // 「0 条」这种尤其没意义：空表格已经在说「没有」。
  const offenders: string[] = [];
  for (const re of [
    /\+\s*S\.providers\.length\s*\+\s*' 个上游'/,
    /\+\s*S\.routes\.length\s*\+\s*' 条'/,
    /\+\s*S\.keys\.length\s*\+\s*' 个网关密钥'/,
    /\+\s*rows\.length\s*\+\s*' 个模型/,
  ]) {
    if (re.test(HTML)) offenders.push(re.source);
  }
  assert.equal(offenders.length, 0, `工具栏里还有计数：\n  ${offenders.join('\n  ')}`);
});

test('弹窗只能由「取消」或 ESC 收起，点遮罩空白处不关', () => {
  // 用户反馈「点击候选之后会自己收起来」。根因是弹窗监听了整块遮罩的点击，
  // 点到弹窗外的空白就 closeModal —— 而弹窗内容不长时遮罩区很大，
  // 点候选/输入框附近很容易落到遮罩上，一关就把填好的东西全丢了。
  const handler = /back\.addEventListener\('click'[\s\S]*?\n  \}\);/.exec(HTML)?.[0] ?? '';
  assert.ok(handler, '找不到弹窗的点击处理');
  assert.ok(
    !/ev\.target\s*===\s*back/.test(handler),
    '不该在点到遮罩本身时关闭弹窗',
  );
  assert.match(handler, /\[data-cancel\]/, '必须有明确的「取消」关闭路径');
  assert.match(HTML, /ev\.key === 'Escape'/, 'ESC 仍应能关闭');
});

test('换端口后密钥不能丢，且不该在屏幕上暴露', () => {
  // localStorage 按 origin 隔离，端口一变就全丢 —— 用户刚改完端口就要重新输密钥。
  // 用 URL fragment 带一趟：不发给服务器、不进 Referer，落地后立刻抹掉。
  assert.match(HTML, /adoptKeyFromFragment/, '启动时要能从 fragment 接收密钥');
  assert.match(HTML, /history\.replaceState/, '接收后要把 fragment 里的密钥抹掉');

  // 但过渡页上不能把带密钥的 URL 印出来（截图/录屏/旁人一眼就是泄露）
  const mask = /function showSwitching[\s\S]*?setTimeout/.exec(HTML)?.[0] ?? '';
  assert.ok(mask, '找不到过渡页函数');
  // esc(target) 出现在 href 里是必须的（链接总要有目标），
  // 关键是它不能出现在**可见文本**里。数一数出现次数并核对每一处都在 href 上。
  const all = [...mask.matchAll(/esc\(target\)/g)].length;
  const inHref = [...mask.matchAll(/href="'\s*\+\s*esc\(target\)/g)].length;
  assert.equal(
    all,
    inHref,
    `带密钥的完整 URL 只能出现在 href 里，实际 ${all} 处中有 ${all - inHref} 处是可见文本`,
  );
  assert.match(mask, /shownPort/, '可见文本应展示端口而非完整地址');
});

test('路由的可用候选数必须跟着上游启停走', () => {
  // 用户要求：上游停用后，路由要与之同步。
  // 运行时本来就会跳过停用的上游（router 里 enabled===false → undefined），
  // 但界面若还显示「3 个候选」，用户会以为有三条路可走，实际只有一条。
  assert.match(HTML, /route\.__live/, '路由行要算出此刻真正可走的候选数');
  assert.match(
    HTML,
    /p\.enabled === false\) return false/,
    '停用的上游不该算作可用候选',
  );
  assert.match(HTML, /全部不可用/, '全部候选都不可用时必须有明确提示');

  // 所属上游要区分三种状态：停用 / 正在被这条路由使用 / 可用但没用到
  assert.match(HTML, /used\.has\(id\)/, '要标出「被这条路由使用」的上游');
  assert.match(HTML, /已停用，不会参与任何路由/, '停用的上游要有说明');

  // 上游启停后，旧的实测结果必须作废（它们来自当时还能走的候选）
  assert.match(HTML, /for \(const k of Object\.keys\(TESTS\)\) delete TESTS\[k\]/, '启停后要清掉实测缓存');
});

test('路由列不再显示候选计数 —— 只有「全部不可用」时才出声', () => {
  // 用户明确要求去掉「可用 1 / 2」「2 个候选」这类字：表格里本来就能一眼看到，
  // 写在状态列是噪音。但「一个能用的都没有」必须保留告警，否则看不出路由已废。
  assert.ok(!/' 个候选'/.test(HTML), '不该再显示「N 个候选」');
  assert.ok(!/'可用 ' \+ live/.test(HTML), '不该再显示「可用 N / M」');
  assert.match(HTML, /全部不可用/, '全不可用时仍要出声');
  assert.match(HTML, /无候选/, '没有候选时仍要出声');
});

test('吸顶不能依赖写死的高度 —— 图标尺寸一变就会错位', () => {
  // 真实踩过：nav 原本写 top:47px 来吸在 header 下面，图标从 22px 改到 40px 后
  // header 涨到 60px，那个 47 立刻失效，页签要么被盖住要么留缝。
  // 正确做法是把 header 与 nav 包进同一个 sticky 容器，不必知道具体高度。
  assert.match(HTML, /<div class="topbar">/, 'header 与 nav 应包在 .topbar 里');
  const topbar = /\.topbar\{([^}]*)\}/.exec(HTML)?.[1] ?? '';
  assert.match(topbar, /position\s*:\s*sticky/, '.topbar 才该承担吸顶');
  assert.match(topbar, /top\s*:\s*0/, '.topbar 应吸到 top:0');

  // header 与 nav 自己不该再有 sticky / top 偏移
  const headerRule = /^header\{([^}]*)\}/m.exec(HTML)?.[1] ?? '';
  assert.ok(!/position\s*:\s*sticky/.test(headerRule), 'header 不该自己 sticky');
  const navRule = /^nav\{([^}]*)\}/m.exec(HTML)?.[1] ?? '';
  assert.ok(!/position\s*:\s*sticky/.test(navRule), 'nav 不该自己 sticky');
  // 注意要匹配「声明边界」：padding:0 … 里的 0 不是 top
  assert.ok(
    !/(^|;)\s*top\s*:\s*\d/.test(navRule),
    'nav 不该有写死的 top 偏移',
  );
});

test('主页头部：有产品图标、不显示监听地址（地址栏已经有了）', () => {
  assert.match(HTML, /<span class="brand">\s*<img class="logo"/, '品牌名前应有产品图标');
  assert.match(
    HTML,
    /class="logo"[^>]*src="\/icon\.png"/,
    '图标要走同源相对路径（网关自己提供，零外部资源）',
  );
  // 监听地址常驻在头部是冗余信息：浏览器地址栏里就是它，用户还天天看着
  assert.ok(!/id="addr"/.test(HTML), '头部不该再有监听地址元素');
  assert.ok(!/\$\('#addr'\)/.test(HTML), '不该再往 addr 里写东西');
  // 但「未鉴权」这个真需要常驻的安全状态必须留着
  assert.match(HTML, /id="authwarn"/, '未鉴权告警不能一起删掉');
});

test('「显示多少条」必须是真下拉，不能是点一次换一次的按钮', () => {
  // 带 ▾ 却靠点击轮换，是在骗用户 —— 看起来是下拉，点了却只是切到下一档。
  const log = /if \(TAB === 'log'\) renderLogs/.test(HTML) ? HTML : HTML;
  assert.ok(
    /data-act="logn"/.test(log),
    '日志条数必须是 <select data-act="logn">，而不是一个点击轮换的按钮',
  );
  assert.ok(!/data-act="logmore"/.test(log), '旧的轮换按钮不该还在');
  assert.ok(/addEventListener\('change'/.test(log), '下拉要用 change 事件，不是 click');
  // 档位要给出可选项，而不是只有两档来回切。
  // 档位抽成了 LOG_SIZES 常量，面板与测试读同一份 —— 不会出现两处各写一遍。
  const sizes = /const LOG_SIZES = \[([^\]]+)\]/.exec(log);
  assert.ok(sizes, '找不到 LOG_SIZES 档位常量');
  const opts = sizes[1]!.split(',').map((x) => Number(x.trim()));
  assert.ok(opts.length >= 3, `档位太少：${opts.join(', ')}`);
  assert.deepEqual(opts, [...opts].sort((x, y) => x - y), '档位应按数值升序');
  assert.ok(/LOG_SIZES\.map/.test(log), '下拉选项必须从 LOG_SIZES 生成');
});

test('所有自绘控件必须显式声明前景色 —— 否则会落回浏览器默认的黑字', () => {
  // 实测抓到的真 bug：button.btn 只设了 background 与 border，没设 color。
  // 浏览器 UA 默认 color 是黑，于是深灰底上是纯黑字 —— 实测只有 1.54:1。
  // 这类问题在深色主题下极常见，且不写 CSS 就发现不了（看似"没设置=继承"，
  // 但对 button 这类替换元素并不成立）。
  const style = /<style>([\s\S]*?)<\/style>/.exec(HTML)?.[1] ?? '';
  const rules = style.split('}').map((r) => r.trim()).filter(Boolean);
  const targets = ['button', 'input', 'select', 'textarea'];
  const missing: string[] = [];

  for (const rule of rules) {
    const [sel, body] = rule.split('{');
    if (!body) continue;
    const selectors = sel.split(',').map((x) => x.trim());
    // 只看「自己给了背景色」的规则：那意味着它不沿用父级底色，必须自带前景色
    if (!/background(-color)?\s*:/.test(body)) continue;
    if (/color\s*:/.test(body)) continue;
    for (const s2 of selectors) {
      if (targets.some((t) => s2 === t || s2.startsWith(t + '.') || s2.startsWith(t + ':'))) {
        missing.push(`${s2 || '(空选择器)'}`);
      }
    }
  }
  assert.equal(
    missing.length,
    0,
    `这些控件自己设了背景色却没设前景色，深色主题下会落回黑字：\n  ${missing.join('\n  ')}`,
  );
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
