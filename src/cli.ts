/**
 * 聚盒 (juhe) — CLI。
 *
 * 设计取向：所有操作都是「改配置文件」或「开一个进程」，
 * 不需要守护进程、不需要数据库、不需要 npm install。
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { networkInterfaces } from 'node:os';
import { parseArgs } from 'node:util';

import { DEFAULT_CONFIG, type Config, type GatewayKey, type ProviderConfig } from './types.ts';
import {
  JUHE_HOME,
  configExists,
  configBackupPath,
  configPath,
  configWarnings,
  ensureHome,
  expandEnv,
  findProvider,
  formatTarget,
  generateGatewayKey,
  isLoopbackHost,
  loadConfig,
  logDir,
  makeCredential,
  maskKey,
  normalizeBaseUrl,
  parseTargetList,
  removeProvider,
  removeRoute,
  saveConfig,
  setRoute,
  upsertProvider,
  validateConfig,
} from './config.ts';
import { availableModels } from './router.ts';
import { probeAll } from './probe.ts';
import { buildRedactor, collectSecrets } from './redact.ts';
import { readRequestLogs, type RequestLog } from './log.ts';

const VERSION = '0.1.0';

/* ------------------------------------------------------------------ *
 * 输出工具
 * ------------------------------------------------------------------ */

const useColor =
  process.stdout.isTTY === true && process.env.NO_COLOR === undefined;

function c(code: string, s: string): string {
  return useColor ? `\u001b[${code}m${s}\u001b[0m` : s;
}
const bold = (s: string): string => c('1', s);
const dim = (s: string): string => c('2', s);
const green = (s: string): string => c('32', s);
const red = (s: string): string => c('31', s);
const yellow = (s: string): string => c('33', s);
const cyan = (s: string): string => c('36', s);
const magenta = (s: string): string => c('35', s);

/** 协议标识 → 官方 API 名。配置里存的是标识（openai/anthropic/responses），给人看时用真名。 */
const PROTO_LABEL: Record<'openai' | 'anthropic' | 'responses', string> = {
  openai: 'Chat Completions',
  anthropic: 'Messages',
  responses: 'Responses',
};
const formatProtocol = (t: 'openai' | 'anthropic' | 'responses'): string =>
  t === 'anthropic' ? yellow(PROTO_LABEL[t]) : t === 'responses' ? magenta(PROTO_LABEL[t]) : cyan(PROTO_LABEL[t]);

function out(line = ''): void {
  process.stdout.write(`${line}\n`);
}
function err(line: string): void {
  process.stderr.write(`${line}\n`);
}

/** CJK 字符显示宽度按 2 计算。 */
function dwidth(s: string): number {
  let w = 0;
  for (const ch of s) {
    const cp = ch.codePointAt(0) ?? 0;
    w +=
      (cp >= 0x1100 && cp <= 0x115f) ||
      (cp >= 0x2e80 && cp <= 0xa4cf) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe30 && cp <= 0xfe6f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6)
        ? 2
        : 1;
  }
  return w;
}

function pad(s: string, width: number): string {
  return s + ' '.repeat(Math.max(0, width - dwidth(s)));
}

function table(headers: string[], rows: string[][]): void {
  const widths = headers.map((h, i) =>
    Math.max(dwidth(h), ...rows.map((r) => dwidth(r[i] ?? ''))),
  );
  out(headers.map((h, i) => bold(pad(h, widths[i]!))).join('  '));
  out(widths.map((w) => dim('─'.repeat(w))).join('  '));
  for (const r of rows) {
    out(r.map((cell, i) => pad(cell, widths[i]!)).join('  '));
  }
}

/* ------------------------------------------------------------------ *
 * 入口
 * ------------------------------------------------------------------ */

export async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  try {
    switch (cmd) {
      case undefined:
      case 'help':
      case '-h':
      case '--help':
        printHelp();
        return 0;
      case '-v':
      case '--version':
      case 'version':
        out(`juhe ${VERSION}`);
        return 0;
      case 'init':
        return cmdInit(rest);
      case 'provider':
      case 'prov':
      case 'up':
        return cmdProvider(rest);
      case 'route':
      case 'routes':
      case 'alias':
        return cmdRoute(rest);
      case 'key':
      case 'keys':
        return cmdKey(rest);
      case 'serve':
      case 'start':
        return await cmdServe(rest);
      case 'doctor':
      case 'test':
        return await cmdDoctor(rest);
      case 'stats':
        return cmdStats(rest);
      case 'logs':
        return cmdLogs(rest);
      case 'models':
        return cmdModels(rest);
      case 'check':
        return cmdCheck(rest);
      case 'config':
        return cmdConfig(rest);
      default:
        err(red(`未知命令: ${cmd}`));
        printHelp();
        return 1;
    }
  } catch (e) {
    err(red(`错误: ${(e as Error).message}`));
    return 1;
  }
}

function printHelp(): void {
  out(`${bold('聚盒 juhe')} ${dim(`v${VERSION}`)} — 多上游 LLM API 聚合网关`);
  out(dim('一个端口，同时说 OpenAI 与 Anthropic 两种协议。'));
  out();
  out(bold('初始化'));
  out('  juhe init                                创建配置（~/.juhe/config.json）');
  out();
  out(bold('管理上游'));
  out('  juhe provider add <id> --type openai|anthropic --base <url> --key <key>');
  out('                      [--models m1,m2] [--rpm N] [--concurrency N]');
  out('                      [--header k:v]... [--auth-style bearer|x-api-key|none]');
  out('                      [--note 备注]');
  out('  juhe provider ls                         列出上游');
  out('  juhe provider rm <id>                    删除上游');
  out('  juhe provider enable|disable <id>        启停');
  out();
  out(bold('别名路由'));
  out('  juhe route set <别名> <p1:model1[,p2:model2[@权重][,...]]> [--priority]');
  out(`    ${dim('例: juhe route set sonnet zz-a:claude-sonnet-4@3,zz-b:claude-3-7-sonnet,!official:claude-sonnet-4-5')}`);
  out(`    ${dim('    @权重  参与加权均衡（默认 1）')}`);
  out(`    ${dim('    !前缀  纯兜底：永不主动选中，只在全部失败后尝试')}`);
  out('  juhe route ls                            列出路由');
  out('  juhe route rm <别名>                     删除路由');
  out();
  out(bold('启动与观测'));
  out(`  juhe serve [--host 0.0.0.0] [--port ${DEFAULT_CONFIG.port}]`);
  out(dim('    一条命令起服务。启动后浏览器打开同端口根路径就是 Web 面板，'));
  out(dim('    上游 / 路由 / 密钥 / 设置都能在面板里点，命令行同样能改，两者改的是同一份配置。'));
  out(dim(`    默认监听 ${DEFAULT_CONFIG.host}:${DEFAULT_CONFIG.port}（局域网/手机直接连）`));
  out(dim('    也可用环境变量 JUHE_HOST / JUHE_PORT，优先级 命令行 > 环境变量 > 配置文件'));
  out('  juhe doctor                              全池探活 + 延迟排名');
  out('  juhe models                              查看客户端可见的模型名');
  out('  juhe stats [--days 7]                    用量统计');
  out('  juhe logs [-n 50] [-v] [-e] [-f]          请求日志');
  out(dim('    -v 展开每个候选各自的失败原因；-e 只看失败的；-f 持续跟踪'));
  out();
  out(bold('网关密钥（局域网共用时必开）'));
  out('  juhe key new <名字> [--allow 别名1,别名2|*]');
  out('  juhe key ls [--reveal] | rm <名字>');
  out();
  out(bold('其它'));
  out('  juhe check                               校验配置');
  out('  juhe config path|show                    配置位置与内容');
  out();
  out(bold('客户端接入'));
  out(dim('  Claude Code:'));
  out(`    export ANTHROPIC_BASE_URL=http://<本机 IP>:${DEFAULT_CONFIG.port}`);
  out(dim('    本机自用就填 127.0.0.1；手机/别的电脑填本机局域网 IP，juhe serve 会把地址打出来'));
  out('    export ANTHROPIC_AUTH_TOKEN=juhe_xxx');
  out(dim('  OpenAI SDK / Cline / Cherry Studio:'));
  out(`    OPENAI_BASE_URL=http://<本机 IP>:${DEFAULT_CONFIG.port}/v1`);
  out('    OPENAI_API_KEY=juhe_xxx');
}

/* ------------------------------------------------------------------ *
 * init / check / config
 * ------------------------------------------------------------------ */

function requireConfig(): Config {
  if (!configExists()) {
    throw new Error(
      `还没有配置（${configPath()}）。先运行 juhe init。`,
    );
  }
  return loadConfig();
}

function cmdInit(args: string[]): number {
  const { values } = parseArgs({
    args,
    options: {
      force: { type: 'boolean', short: 'f' },
      host: { type: 'string' },
      port: { type: 'string' },
      open: { type: 'boolean' },
    },
    allowPositionals: true,
  });

  if (configExists() && !values.force) {
    out(`配置已存在：${configPath()}`);
    out(dim('要覆盖请加 --force'));
    return 0;
  }

  ensureHome();
  const host = values.host ?? process.env.JUHE_HOST ?? DEFAULT_CONFIG.host;
  const port = values.port
    ? positiveInt(values.port, 'port')
    : process.env.JUHE_PORT
      ? positiveInt(process.env.JUHE_PORT, 'port')
      : DEFAULT_CONFIG.port;

  const cfg: Config = { ...structuredClone(DEFAULT_CONFIG), host, port };

  // 默认监听 0.0.0.0：不生成密钥就是出厂裸奔（同网段任何人都能白嫖上游配额）。
  // 所以只要监听非回环地址且用户没有显式 --open，就自动发一把钥匙。
  const needsKey = !values.open && !isLoopbackHost(host);
  let issued: string | undefined;
  if (needsKey) {
    issued = generateGatewayKey();
    cfg.auth = 'key';
    cfg.keys = [{ key: issued, name: 'default' }];
  }

  // 面板登录凭据：初始密码就用刚发的密钥（用户不必记两个），
  // 没发密钥时（--open / 仅本机）另外生成一个，总之面板不能没有密码。
  const panelPassword = issued ?? generateGatewayKey();
  cfg.admin = makeCredential('admin', panelPassword);
  saveConfig(cfg);

  out(`${green('✔')} 已创建 ${bold(configPath())}`);
  out(`  监听 ${bold(`${host}:${port}`)}` + (isLoopbackHost(host) ? dim('（仅本机）') : dim('（局域网可达）')));
  out(`  鉴权 ${cfg.auth === 'key' ? green('key') : yellow('none')}`);
  if (issued) {
    out();
    out(`  网关密钥  ${bold(issued)}`);
    out(dim('  因为监听了 0.0.0.0，已自动开启鉴权。不想鉴权就 juhe init --open（自担风险）。'));
    out(dim('  面板登录：账号 admin，密码同上（进面板后可改）。'));
  } else if (cfg.auth === 'none' && !isLoopbackHost(host)) {
    out();
    out(yellow('  ⚠ auth=none 且监听 0.0.0.0：同网段任何人都能拿你的上游额度。'));
  }
  if (!issued) {
    out();
    out(`  面板登录  ${bold('admin')} / ${bold(panelPassword)}`);
    out(dim('  进面板后可改账号与密码。'));
  }
  out();
  out(bold('下一步'));
  out(dim('  1) 加一个上游'));
  out(`     juhe provider add zz-a --type openai --base https://your-relay.example.com/v1 --key '\${ZZ_A_KEY}'`);
  out(dim('  2) 给模型起个统一别名（客户端只认这个名字）'));
  out('     juhe route set sonnet zz-a:claude-sonnet-4,zz-a:gpt-4o');
  out(dim('  3) 起服务（默认就是 0.0.0.0，局域网/手机直接连）'));
  out('     juhe serve');
  out();
  out(dim('上游密钥建议用环境变量占位（如 ${ZZ_A_KEY}），配置文件可以安全入库。'));
  return 0;
}

function cmdCheck(args: string[]): number {
  void args;
  const cfg = requireConfig();
  const problems = validateConfig(cfg);
  const warnings = configWarnings(cfg);
  if (problems.length === 0) {
    out(`${green('✔')} 配置校验通过 (${cfg.providers.length} 个上游, ${cfg.routes.length} 条路由)`);
  } else {
    out(`${red('✖')} 发现 ${problems.length} 个问题：`);
    for (const p of problems) out(`  ${red('•')} ${p}`);
  }
  for (const w of warnings) out(`  ${yellow('⚠')} ${w}`);
  return problems.length === 0 ? 0 : 1;
}

function cmdConfig(args: string[]): number {
  const sub = args[0] ?? 'path';
  if (sub === 'path') {
    out(JUHE_HOME);
    out(dim(`配置: ${configPath()}`));
    out(dim(`日志: ${logDir()}`));
    return 0;
  }
  if (sub === 'show') {
    const cfg = requireConfig();
    out(JSON.stringify(cfg, null, 2));
    return 0;
  }
  err(`未知子命令: ${sub}（可用 path|show）`);
  return 1;
}

/* ------------------------------------------------------------------ *
 * provider
 * ------------------------------------------------------------------ */

function cmdProvider(args: string[]): number {
  const [sub, ...rest] = args;
  switch (sub) {
    case undefined:
    case 'ls':
    case 'list':
      return providerList();
    case 'add':
      return providerAdd(rest);
    case 'rm':
    case 'remove':
    case 'del':
      return providerRemove(rest);
    case 'enable':
      return providerToggle(rest, true);
    case 'disable':
      return providerToggle(rest, false);
    default:
      err(`未知子命令: provider ${sub}（可用 add|ls|rm|enable|disable）`);
      return 1;
  }
}

function providerList(): number {
  const cfg = requireConfig();
  if (cfg.providers.length === 0) {
    out(dim('还没有上游。用 juhe provider add 添加。'));
    return 0;
  }
  table(
    ['ID', '协议', 'Base URL', '密钥', '并发', 'RPM', '状态', '模型数'],
    cfg.providers.map((p) => [
      bold(p.id),
      formatProtocol(p.type),
      normalizeBaseUrl(p.baseUrl),
      p.apiKey ? dim(maskKey(p.apiKey)) : dim('(无)'),
      String(p.concurrency ?? cfg.defaults.concurrency),
      p.rpm ? String(p.rpm) : dim('-'),
      p.enabled === false ? red('停用') : green('启用'),
      String((p.models ?? []).length || dim('-')),
    ]),
  );
  return 0;
}

function providerAdd(args: string[]): number {
  const { values, positionals } = parseArgs({
    args,
    options: {
      type: { type: 'string', short: 't' },
      'responses-path': { type: 'string' },
      'user-agent': { type: 'string' },
      'model-endpoints': { type: 'string' },
      base: { type: 'string', short: 'b' },
      key: { type: 'string', short: 'k' },
      models: { type: 'string', short: 'm' },
      rpm: { type: 'string' },
      concurrency: { type: 'string' },
      header: { type: 'string', short: 'H', multiple: true },
      'auth-style': { type: 'string' },
      note: { type: 'string' },
      version: { type: 'string' },
      'no-stream-usage': { type: 'boolean' },
    },
    allowPositionals: true,
  });

  const id = positionals[0];
  if (!id) throw new Error('缺少上游 id：juhe provider add <id> --type openai --base <url> --key <key>');
  if (!values.base) throw new Error('缺少 --base');
  const type = (values.type ?? 'openai') as ProviderConfig['type'];
  if (type !== 'openai' && type !== 'anthropic' && type !== 'responses') {
    throw new Error(
      `--type 只能是 openai（Chat Completions）| anthropic（Messages）| responses（Responses），收到 ${type}`,
    );
  }

  const headers: Record<string, string> = {};
  for (const h of values.header ?? []) {
    const i = h.indexOf(':');
    if (i <= 0) throw new Error(`--header 格式应为 'Name: Value'，收到 '${h}'`);
    headers[h.slice(0, i).trim()] = h.slice(i + 1).trim();
  }

  const prov: ProviderConfig = {
    id,
    type,
    baseUrl: normalizeBaseUrl(values.base),
  };
  if (values.key !== undefined) prov.apiKey = values.key;
  if (values['auth-style']) {
    const s = values['auth-style'];
    if (s !== 'bearer' && s !== 'x-api-key' && s !== 'none') {
      throw new Error(`--auth-style 只能是 bearer|x-api-key|none`);
    }
    prov.authStyle = s;
  }
  if (values.models) {
    prov.models = values.models.split(',').map((s) => s.trim()).filter(Boolean);
  }
  if (values.rpm) prov.rpm = positiveInt(values.rpm, 'rpm');
  if (values.concurrency) prov.concurrency = positiveInt(values.concurrency, 'concurrency');
  if (values.version) prov.anthropicVersion = values.version;
  if (values['responses-path']) prov.responsesPath = values['responses-path'];
  if (values['user-agent']) prov.userAgent = values['user-agent'];
  if (values['model-endpoints']) {
    const map: Record<string, 'chat' | 'responses' | 'messages'> = {};
    for (const pair of values['model-endpoints'].split(',')) {
      const i = pair.lastIndexOf('=');
      if (i <= 0) throw new Error(`--model-endpoints 每项应为 'model=chat|responses|messages'，收到 '${pair.trim()}'`);
      const model = pair.slice(0, i).trim();
      const kind = pair.slice(i + 1).trim();
      if (kind !== 'chat' && kind !== 'responses' && kind !== 'messages') {
        throw new Error(`接口类型只能是 chat | responses | messages，收到 '${kind}'`);
      }
      map[model] = kind;
    }
    prov.modelEndpoints = map;
  }
  if (Object.keys(headers).length > 0) prov.headers = headers;
  if (values['no-stream-usage']) prov.streamUsage = false;
  if (values.note) prov.note = values.note;

  const cfg = requireConfig();
  save(upsertProvider(cfg, prov));
  out(`${green('✔')} 已保存上游 ${bold(id)} ${dim(`(${type} · ${prov.baseUrl})`)}`);
  out(dim(`  探活: juhe doctor ${id}`));
  return 0;
}

/**
 * 保存配置，并明示写到了哪个文件。
 *
 * 加这一行是因为踩过：设错 JUHE_HOME（或忘了设）时，命令会静默写到另一个
 * 配置文件里，把真实配置覆盖掉，而输出看起来一切正常。
 */
function save(cfg: Config): void {
  saveConfig(cfg);
  out(dim(`  → 写入 ${configPath()}`));
}

function positiveInt(raw: string, name: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new Error(`--${name} 必须是正整数，收到 '${raw}'`);
  return n;
}

function providerRemove(args: string[]): number {
  const id = args[0];
  if (!id) throw new Error('用法: juhe provider rm <id>');
  const cfg = requireConfig();
  if (!findProvider(cfg, id)) throw new Error(`没有这个上游: ${id}`);
  const affected = cfg.routes.filter((r) => r.targets.some((t) => t.provider === id));
  save(removeProvider(cfg, id));
  out(`${green('✔')} 已删除 ${bold(id)}`);
  for (const r of affected) out(dim(`  路由 ${r.alias} 已相应收缩`));
  return 0;
}

function providerToggle(args: string[], enabled: boolean): number {
  const id = args[0];
  if (!id) throw new Error(`用法: juhe provider ${enabled ? 'enable' : 'disable'} <id>`);
  const cfg = requireConfig();
  const p = findProvider(cfg, id);
  if (!p) throw new Error(`没有这个上游: ${id}`);
  save(upsertProvider(cfg, { ...p, enabled }));
  out(`${green('✔')} ${bold(id)} 已${enabled ? '启用' : '停用'}`);
  return 0;
}

/* ------------------------------------------------------------------ *
 * route
 * ------------------------------------------------------------------ */

function cmdRoute(args: string[]): number {
  const [sub, ...rest] = args;
  switch (sub) {
    case undefined:
    case 'ls':
    case 'list':
      return routeList();
    case 'set':
    case 'add':
      return routeSet(rest);
    case 'rm':
    case 'remove':
    case 'del':
      return routeRemove(rest);
    default:
      err(`未知子命令: route ${sub}（可用 set|ls|rm）`);
      return 1;
  }
}

function routeList(): number {
  const cfg = requireConfig();
  if (cfg.routes.length === 0) {
    out(dim('还没有路由。用 juhe route set <别名> <provider:model,...> 添加。'));
    return 0;
  }
  for (const r of cfg.routes) {
    const strategy = r.strategy === 'priority' ? dim(' [priority]') : '';
    out(`${bold(r.alias)}${strategy}`);
    const primary = r.targets.filter((t) => !t.fallbackOnly);
    const backup = r.targets.filter((t) => t.fallbackOnly);
    primary.forEach((t, i) => {
      out(`  ${dim(`${i + 1}.`)} ${t.provider}${dim(':')}${t.model}${t.weight && t.weight !== 1 ? yellow(` @${t.weight}`) : ''}`);
    });
    for (const t of backup) {
      out(`  ${yellow('兜底')} ${t.provider}${dim(':')}${t.model}`);
    }
  }
  return 0;
}

function routeSet(args: string[]): number {
  const { values, positionals } = parseArgs({
    args,
    options: { priority: { type: 'boolean' }, balance: { type: 'boolean' } },
    allowPositionals: true,
  });
  const alias = positionals[0];
  const spec = positionals[1];
  if (!alias || !spec) {
    throw new Error('用法: juhe route set <别名> <provider:model[,provider:model[@权重][,!provider:model]]>');
  }
  const cfg = requireConfig();
  const targets = parseTargetList(spec);
  for (const t of targets) {
    if (!findProvider(cfg, t.provider)) {
      throw new Error(`目标引用了不存在的上游 '${t.provider}'。先 juhe provider add。`);
    }
  }
  const strategy = values.priority ? 'priority' : values.balance ? 'balance' : undefined;
  save(setRoute(cfg, alias, targets, strategy));
  out(`${green('✔')} 路由 ${bold(alias)} ↓`);
  out(`  ${targets.map(formatTarget).join(', ')}`);
  return 0;
}

function routeRemove(args: string[]): number {
  const alias = args[0];
  if (!alias) throw new Error('用法: juhe route rm <别名>');
  const cfg = requireConfig();
  save(removeRoute(cfg, alias));
  out(`${green('✔')} 已删除路由 ${bold(alias)}`);
  return 0;
}

/* ------------------------------------------------------------------ *
 * key
 * ------------------------------------------------------------------ */

function cmdKey(args: string[]): number {
  const [sub, ...rest] = args;
  switch (sub) {
    case undefined:
    case 'ls':
    case 'list':
      return keyList(rest);
    case 'new':
    case 'add':
      return keyNew(rest);
    case 'rm':
    case 'remove':
    case 'del':
      return keyRemove(rest);
    default:
      err(`未知子命令: key ${sub}（可用 new|ls|rm）`);
      return 1;
  }
}

function keyList(args: string[]): number {
  const { values } = parseArgs({
    args,
    options: { reveal: { type: 'boolean' } },
    allowPositionals: true,
  });
  const cfg = requireConfig();
  if (cfg.keys.length === 0) {
    out(dim('还没有网关密钥。'));
    if (cfg.auth === 'key') out(yellow('  当前 auth=key，但没有可用密钥 —— 服务会拒绝所有请求。'));
    return 0;
  }
  const reveal = values.reveal === true;
  table(
    ['名字', '密钥', '允许模型', '状态'],
    cfg.keys.map((k) => [
      bold(k.name),
      // 默认脱敏；Web 面板登录要粘贴完整密钥，所以留了 --reveal
      reveal ? k.key : dim(maskKey(k.key)),
      k.allow && k.allow.length > 0 ? k.allow.join(', ') : dim('全部'),
      k.disabled ? red('停用') : green('启用'),
    ]),
  );
  out();
  out(dim(`auth 模式: ${cfg.auth}`));
  if (!reveal) out(dim('要看到完整密钥（比如登 Web 面板用）：juhe key ls --reveal'));
  return 0;
}

function keyNew(args: string[]): number {
  const { values, positionals } = parseArgs({
    args,
    options: { allow: { type: 'string', short: 'a' }, note: { type: 'string' } },
    allowPositionals: true,
  });
  const name = positionals[0];
  if (!name) throw new Error('用法: juhe key new <名字> [--allow 模型1,模型2|*]');

  const cfg = requireConfig();
  if (cfg.keys.some((k) => k.name === name)) throw new Error(`密钥名已存在: ${name}`);

  const key: GatewayKey = { key: generateGatewayKey(), name };
  if (values.allow) {
    key.allow = values.allow.split(',').map((s) => s.trim()).filter(Boolean);
  }
  if (values.note) key.note = values.note;

  const next: Config = { ...cfg, keys: [...cfg.keys, key] };
  // 只要开了 key，就顺手把 auth 切到 key —— 否则新密钥毫无意义。
  if (next.auth === 'none') next.auth = 'key';
  save(next);

  out(`${green('✔')} 已创建网关密钥 ${bold(name)}`);
  out();
  out(`  ${bold(key.key)}`);
  out();
  out(dim('  客户端用这个当 api key。密钥只在此处完整显示一次（配置文件里也是明文，权限已设 600）。'));
  if (next.auth === 'key') out(dim(`  auth 模式已设为 key。局域网/公网监听前请务必确认。`));
  return 0;
}

function keyRemove(args: string[]): number {
  const target = args[0];
  if (!target) throw new Error('用法: juhe key rm <名字|完整密钥>');
  const cfg = requireConfig();
  const keys = cfg.keys.filter((k) => k.name !== target && k.key !== target);
  if (keys.length === cfg.keys.length) throw new Error(`没有找到密钥: ${target}`);
  save({ ...cfg, keys });
  out(`${green('✔')} 已删除网关密钥 ${bold(target)}`);
  return 0;
}

/* ------------------------------------------------------------------ *
 * serve
 * ------------------------------------------------------------------ */

async function cmdServe(args: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      host: { type: 'string' },
      port: { type: 'string', short: 'p' },
      quiet: { type: 'boolean', short: 'q' },
    },
    allowPositionals: true,
  });

  const cfg = requireConfig();
  const problems = validateConfig(cfg);
  if (problems.length > 0) {
    err(red('配置有问题，拒绝启动：'));
    for (const p of problems) err(`  • ${p}`);
    return 1;
  }
  for (const w of configWarnings(cfg)) err(yellow(`⚠ ${w}`));

  // 优先级：命令行 > 环境变量 > 配置文件
  const host = values.host ?? process.env.JUHE_HOST ?? cfg.host;
  const port = values.port
    ? positiveInt(values.port, 'port')
    : process.env.JUHE_PORT
      ? positiveInt(process.env.JUHE_PORT, 'port')
      : cfg.port;

  const { startServer } = await import('./server.ts');
  let server;
  try {
    server = await startServer({ cfg, host, port });
  } catch (e) {
    const code = (e as { code?: string }).code;
    if (code === 'EADDRINUSE') {
      err(red(`${host}:${port} 已被占用。`));
      // 先看看是不是另一个聚盒 —— 这种情况最常见，而且不用换端口
      const existing = await probeExisting(port);
      if (existing) {
        err(yellow(`  看起来已经有一个聚盒在跑了（版本 ${existing.version}）—— 直接打开面板即可：`));
        err(`    http://127.0.0.1:${port}/`);
        err(dim('  确认是残留进程就先停掉，或换端口：juhe serve --port 28081'));
      } else {
        err(dim('  换一个端口：juhe serve --port 28081'));
      }
      return 1;
    }
    if (code === 'EACCES') {
      err(red(`没有权限绑定 ${host}:${port}（小于 1024 的端口需要特权）。`));
      err(dim('  换一个大于 1024 的端口。'));
      return 1;
    }
    throw e;
  }

  const lan = !isLoopbackHost(host);
  const lanIps = lan ? lanAddresses() : [];

  if (!values.quiet) {
    out();
    if (lan && lanIps.length > 0) {
      // 绑 0.0.0.0 时 server.url 是 127.0.0.1，对「别的设备连进来」毫无用处。
      // 这里把真实网卡地址摆出来：手机 / 平板 / 另一台电脑用这个。
      out(`  ${bold('端点')}`);
      out(`    本机     ${cyan(`http://127.0.0.1:${server.port}`)}`);
      for (const ip of lanIps) {
        out(`    局域网   ${cyan(`http://${ip}:${server.port}`)}`);
      }
    } else {
      out(`  ${bold('端点')}  ${cyan(server.url)}${isLoopbackHost(host) ? dim('（仅本机）') : ''}`);
    }
    const panelLocal = `http://127.0.0.1:${server.port}/`;
    const panelLan = lanIps.length > 0 ? `http://${lanIps[0]}:${server.port}/` : undefined;
    out(`  ${bold('面板')}  ${cyan(panelLocal)}${panelLan ? dim(`  或  ${panelLan}`) : ''}`);
    out(`  ${bold('监听')}  ${host}:${server.port}`);
    const upstreams = cfg.providers.filter((p) => p.enabled !== false).length;
    out(
      `  ${bold('上游')}  ${upstreams} 个启用` +
        (upstreams === 0 ? red('   ← 还没有上游') : ''),
    );
    out(`  ${bold('路由')}  ${cfg.routes.map((r) => r.alias).join(', ') || dim('(无)')}`);
    out(`  ${bold('鉴权')}  ${cfg.auth === 'key' ? green('key') : yellow('none')}`);

    const publicBase = lanIps.length > 0 ? `http://${lanIps[0]}:${server.port}` : server.url;
    const token = cfg.keys[0] ? maskKey(cfg.keys[0].key) : 'juhe_xxx';
    out();
    out(dim('  Claude Code（本机）:'));
    out(`    export ANTHROPIC_BASE_URL=${server.url}`);
    out(`    export ANTHROPIC_AUTH_TOKEN=${token}`);
    if (lanIps.length > 0) {
      out(dim('  Claude Code（手机 / 另一台电脑）:'));
      out(`    export ANTHROPIC_BASE_URL=${publicBase}`);
      out(`    export ANTHROPIC_AUTH_TOKEN=${token}`);
    }
    out(dim('  OpenAI 客户端:'));
    out(`    OPENAI_BASE_URL=${server.url}/v1`);
    out();
    if (upstreams === 0 || cfg.routes.length === 0) {
      out();
      if (upstreams === 0) {
        out(`  ${yellow('还没有上游。')}上面那个地址打开就是面板，在「上游」页签里加即可；命令行也行：`);
        out(`    ${dim('juhe provider add relay-a --type openai --base https://你的中转站/v1 --key \'${RELAY_A_KEY}\'')}`);
      }
      if (cfg.routes.length === 0) {
        out(`  ${dim('还没有别名路由。不加也能用 —— 客户端直接把模型名写成 providerId:model 即可。')}`);
        out(`    ${dim('juhe route set sonnet relay-a:claude-sonnet-4,!official:claude-sonnet-4-5')}`);
      }
      if (cfg.auth === 'key') {
        out(dim(`  ${dim('网关密钥忘了？')} juhe key ls --reveal`));
      }
    }
    out();
    out(dim('  改 config.json 会自动热重载（concurrency / rpm 除外）'));
    out(dim('  Ctrl-C 退出'));
    out();
  }

  await new Promise<void>((resolve) => {
    const stop = (): void => {
      out(dim('\n正在关闭…'));
      void server.close().then(() => resolve());
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });
  return 0;
}

/** 探一下该端口上是不是已经有一个聚盒在跑。 */
async function probeExisting(port: number): Promise<{ version?: string } | undefined> {
  for (const host of ['127.0.0.1', 'localhost']) {
    try {
      const res = await fetch(`http://${host}:${port}/health`, {
        signal: AbortSignal.timeout(1500),
      });
      if (!res.ok) continue;
      const json = (await res.json()) as { name?: string; version?: string };
      if (json && json.name === 'juhe') return { version: json.version };
    } catch {
      /* 不是我们的服务，或压根连不上 */
    }
  }
  return undefined;
}

/** 本机所有可被外部访问的 IPv4 地址。 */
function lanAddresses(): string[] {
  const out: string[] = [];
  for (const list of Object.values(networkInterfaces())) {
    for (const ni of list ?? []) {
      if (ni.family === 'IPv4' && !ni.internal) out.push(ni.address);
    }
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * doctor
 * ------------------------------------------------------------------ */

async function cmdDoctor(args: string[]): Promise<number> {
  const cfg = requireConfig();
  const only = args.filter((a) => !a.startsWith('-'));
  const targets = cfg.providers.filter(
    (p) => p.enabled !== false && (only.length === 0 || only.includes(p.id)),
  );
  if (targets.length === 0) {
    out(dim('没有可探测的上游。'));
    return 0;
  }

  out(dim(`探测 ${targets.length} 个上游的 /v1/models …`));
  // doctor 会把上游错误体打出来，而错误体可能回显密钥 —— 先脱敏再打印。
  const redact = buildRedactor(collectSecrets(cfg.keys, cfg.providers, expandEnv));
  const probes = await probeAll(cfg.providers, only, redact);

  const rows = probes.map((p) => [
    bold(p.id),
    p.ok ? green('✔ 通') : red('✖ 断'),
    p.ok ? p.status ? `${p.ms}ms` : '-' : dim(String(p.status ?? '-')),
    p.ok ? String(p.models?.length ?? 0) : dim('-'),
    p.ok ? '' : red(p.error ?? ''),
  ]);
  table(['ID', '状态', '延迟', '模型', '错误'], rows);

  const reachable = new Set(probes.filter((p) => p.ok).map((p) => p.id));

  out();
  for (const r of cfg.routes) {
    const usable = r.targets.filter((t) => reachable.has(t.provider));
    const mark = usable.length > 0 ? green('✔') : red('✖');
    const primary = r.targets.filter((t) => !t.fallbackOnly && reachable.has(t.provider)).length;
    out(
      `${mark} 路由 ${bold(r.alias)}  可用 ${usable.length}/${r.targets.length}` +
        (primary === 0 ? red('  (无主候选可用，只能靠兜底)') : ''),
    );
  }
  return probes.every((p) => p.ok) ? 0 : 2;
}

/* ------------------------------------------------------------------ *
 * models
 * ------------------------------------------------------------------ */

function cmdModels(args: string[]): number {
  void args;
  const cfg = requireConfig();
  const models = availableModels(cfg);
  if (models.length === 0) {
    out(dim('客户端目前看不到任何模型。先加路由或给上游声明 --models。'));
    return 0;
  }
  table(
    ['模型名（客户端填写）', '类型', '来源'],
    models.map((m) => [
      bold(m.id),
      m.kind === 'alias' ? cyan('别名') : dim('直连'),
      m.owners.length > 0 ? m.owners.join(', ') : dim('路由'),
    ]),
  );
  return 0;
}

/* ------------------------------------------------------------------ *
 * stats
 * ------------------------------------------------------------------ */

function cmdStats(args: string[]): number {
  const { values } = parseArgs({
    args,
    options: { days: { type: 'string', short: 'd' } },
    allowPositionals: true,
  });
  const days = values.days ? Number(values.days) : 7;
  const lines = readRequestLogs(days);
  if (lines.length === 0) {
    out(dim(`最近 ${days} 天没有请求记录（${logDir()}）。`));
    return 0;
  }

  const byProvider = new Map<string, { n: number; ok: number; ms: number; in: number; out: number; fo: number }>();
  const byAlias = new Map<string, { n: number; ok: number; in: number; out: number }>();
  let totalIn = 0;
  let totalOut = 0;
  let totalFo = 0;

  for (const l of lines) {
    const p = byProvider.get(l.provider) ?? { n: 0, ok: 0, ms: 0, in: 0, out: 0, fo: 0 };
    p.n += 1;
    if (l.status >= 200 && l.status < 300) p.ok += 1;
    p.ms += l.ms;
    p.in += l.usage?.inputTokens ?? 0;
    p.out += l.usage?.outputTokens ?? 0;
    p.fo += l.failures?.length ?? 0;
    byProvider.set(l.provider, p);

    const a = byAlias.get(l.alias || '(空)') ?? { n: 0, ok: 0, in: 0, out: 0 };
    a.n += 1;
    if (l.status >= 200 && l.status < 300) a.ok += 1;
    a.in += l.usage?.inputTokens ?? 0;
    a.out += l.usage?.outputTokens ?? 0;
    byAlias.set(l.alias || '(空)', a);

    totalIn += l.usage?.inputTokens ?? 0;
    totalOut += l.usage?.outputTokens ?? 0;
    totalFo += l.failures?.length ?? 0;
  }

  out(bold(`最近 ${days} 天 · ${lines.length} 次请求`));
  out();
  table(
    ['上游', '请求', '成功率', '均延迟', '输入 token', '输出 token', '故障转移'],
    [...byProvider.entries()]
      .sort((a, b) => b[1].n - a[1].n)
      .map(([id, s]) => [
        bold(id),
        String(s.n),
        `${Math.round((s.ok / s.n) * 100)}%`,
        `${Math.round(s.ms / s.n)}ms`,
        s.in.toLocaleString(),
        s.out.toLocaleString(),
        s.fo > 0 ? yellow(String(s.fo)) : dim('0'),
      ]),
  );
  out();
  table(
    ['别名', '请求', '成功率', '输入 token', '输出 token'],
    [...byAlias.entries()]
      .sort((a, b) => b[1].n - a[1].n)
      .map(([id, s]) => [
        bold(id),
        String(s.n),
        `${Math.round((s.ok / s.n) * 100)}%`,
        s.in.toLocaleString(),
        s.out.toLocaleString(),
      ]),
  );
  out();
  out(
    `合计  输入 ${bold(totalIn.toLocaleString())}  输出 ${bold(totalOut.toLocaleString())}  ` +
      `故障转移 ${totalFo > 0 ? yellow(String(totalFo)) : dim('0')} 次`,
  );
  return 0;
}

/* ------------------------------------------------------------------ *
 * logs
 * ------------------------------------------------------------------ */

function cmdLogs(args: string[]): number {
  const { values } = parseArgs({
    args,
    options: {
      n: { type: 'string', short: 'n' },
      follow: { type: 'boolean', short: 'f' },
      verbose: { type: 'boolean', short: 'v' },
      errors: { type: 'boolean', short: 'e' },
    },
    allowPositionals: true,
  });
  if (!existsSync(logDir())) {
    out(dim('还没有日志。'));
    return 0;
  }
  const files = readdirSync(logDir())
    .filter((f) => f.startsWith('juhe-') && f.endsWith('.jsonl'))
    .sort();
  if (files.length === 0) {
    out(dim('还没有日志。'));
    return 0;
  }
  const current = join(logDir(), files[files.length - 1]!);
  const n = values.n ? Number(values.n) : 30;
  const verbose = values.verbose === true;
  const onlyErrors = values.errors === true;
  let all = readFileSync(current, 'utf8').split('\n').filter((l) => l.trim());
  if (onlyErrors) all = all.filter((l) => !/"status":2\d\d/.test(l));
  for (const line of all.slice(-n)) printLogLine(line, verbose);
  if (!verbose && all.length > 0) {
    out(dim('  （想看每个候选各自失败的原因：juhe logs -v；只看失败的加 -e）'));
  }

  if (values.follow) {
    let offset = statSync(current).size;
    out(dim('— 跟踪中，Ctrl-C 退出 —'));
    const timer = setInterval(() => {
      try {
        const size = statSync(current).size;
        if (size <= offset) return;
        const fd = readFileSync(current);
        const chunk = fd.subarray(offset).toString('utf8');
        offset = size;
        for (const line of chunk.split('\n')) {
          if (!line.trim()) continue;
          if (onlyErrors && /"status":2\d\d/.test(line)) continue;
          printLogLine(line, verbose);
        }
      } catch {
        /* ignore */
      }
    }, 400);
    const stop = (): void => {
      clearInterval(timer);
      process.exit(0);
    };
    process.once('SIGINT', stop);
    return 0;
  }
  return 0;
}

function printLogLine(raw: string, verbose = false): void {
  let l: RequestLog;
  try {
    l = JSON.parse(raw) as RequestLog;
  } catch {
    return;
  }
  // 本地时间 —— 人在自己机器上看日志，UTC 只会让人多算一次时差
  const time = new Date(l.ts).toTimeString().slice(0, 8);
  const status = l.status >= 200 && l.status < 300 ? green(String(l.status)) : red(String(l.status));
  const failures = l.failures ?? [];
  const fo = failures.length > 0 ? yellow(` ⇄${failures.length}`) : '';
  const tok =
    l.usage && (l.usage.inputTokens || l.usage.outputTokens)
      ? dim(` ${l.usage.inputTokens ?? 0}↑${l.usage.outputTokens ?? 0}↓`)
      : '';
  const err = l.error && failures.length === 0 ? red(` ${l.error.slice(0, 80)}`) : '';

  out(
    `${dim(time)} ${status} ${bold(l.alias || '-')} ${dim('→')} ${l.provider || dim('-')}` +
      `${l.model && l.model !== l.alias ? dim(`/${l.model}`) : ''} ` +
      `${dim(`${l.ms}ms`)}${tok}${fo}${err}`,
  );

  if (!verbose) return;

  // 逐个候选摊开：谁被跳过、谁拒了、为什么。排查「为什么这个模型出不来」
  // 全靠这一段 —— 只报最后一个候选等于没有诊断信息。
  for (const f of failures) {
    const where = f.model && f.model !== l.alias ? `${f.provider}/${f.model}` : f.provider;
    const why = f.error ?? (f.status ? `HTTP ${f.status}` : '未知');
    const skipped = /circuit open|breaker/i.test(why);
    out(
      `      ${skipped ? yellow('⏭') : red('✖')} ${where}` +
        (f.status ? ` ${dim(String(f.status))}` : '') +
        ` ${dim(`${f.ms}ms`)} ${skipped ? yellow(why) : red(why)}`,
    );
  }
  // 只有请求真的成功时才说「最终由谁提供」—— 502 时说这句话是自相矛盾的
  if (failures.length > 0 && l.provider && l.status >= 200 && l.status < 300) {
    out(`      ${green('✔')} 最终由 ${bold(l.provider)} 提供`);
  }
}
