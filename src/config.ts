/**
 * 聚盒 (juhe) — 配置读写。冻结接口层。
 *
 * 存储：`$JUHE_HOME/config.json`（默认 `~/.juhe/config.json`），权限 0600。
 * 密钥支持 `${ENV_NAME}` 占位，在读取时展开，落盘时保留占位符 ——
 * 这样配置文件可以安全地进版本库。
 */

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { chmodSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import type {
  AdminCredential,
  Config,
  ProviderConfig,
  RouteConfig,
  RouteTarget,
} from './types.ts';
import { DEFAULT_CONFIG } from './types.ts';

export const JUHE_HOME: string =
  process.env.JUHE_HOME && process.env.JUHE_HOME.length > 0
    ? resolve(process.env.JUHE_HOME)
    : join(homedir(), '.juhe');

export function configPath(): string {
  return join(JUHE_HOME, 'config.json');
}

/** 上一版配置的路径（saveConfig 每次都会留一份）。 */
export function configBackupPath(): string {
  return `${configPath()}.bak`;
}

export function logDir(): string {
  return join(JUHE_HOME, 'logs');
}

export function ensureHome(): void {
  if (!existsSync(JUHE_HOME)) mkdirSync(JUHE_HOME, { recursive: true, mode: 0o700 });
  if (!existsSync(logDir())) mkdirSync(logDir(), { recursive: true, mode: 0o700 });
}

const ENV_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

/** 展开 `${VAR}` 占位。未设置的变量原样保留，由 validateConfig 报错。 */
export function expandEnv(value: string): string {
  return value.replace(ENV_RE, (whole, name: string) => {
    const v = process.env[name];
    return v === undefined ? whole : v;
  });
}

/** 找出仍未被展开的占位符名。 */
export function unresolvedEnvNames(value: string): string[] {
  const out: string[] = [];
  for (const m of value.matchAll(ENV_RE)) {
    if (process.env[m[1] as string] === undefined) out.push(m[1] as string);
  }
  return out;
}

/** 规范化 baseUrl：去尾部斜杠。 */
export function normalizeBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

/**
 * 拼上游 URL。
 *
 * 关键在于**去重路径重叠**：用户把 baseUrl 写成 `https://x/v1`（OpenAI 惯例，很常见）
 * 而我们要接的 suffix 是 `/v1/chat/completions`，直接相加会变成 `/v1/v1/...`。
 * 这里取 base 尾段与 suffix 首段的最长公共前缀并消去。后缀串不应包含 query。
 */
export function joinUrl(baseUrl: string, suffix: string): string {
  const base = normalizeBaseUrl(expandEnv(baseUrl));
  const tail = suffix.startsWith('/') ? suffix : `/${suffix}`;

  const m = /^(https?:\/\/[^/]+)(\/.*)?$/.exec(base);
  const origin = m?.[1] ?? base;
  const basePath = m?.[2] ?? '';

  const segs = (p: string): string[] => p.split('/').filter((s) => s.length > 0);
  const bp = segs(basePath);
  const tp = segs(tail);

  let overlap = 0;
  for (let i = Math.min(bp.length, tp.length); i >= 1; i -= 1) {
    if (bp.slice(-i).join('/') === tp.slice(0, i).join('/')) {
      overlap = i;
      break;
    }
  }

  return `${origin}/${[...bp, ...tp.slice(overlap)].join('/')}`;
}

function applyDefaults(raw: Partial<Config>): Config {
  return {
    version: 1,
    host: raw.host ?? DEFAULT_CONFIG.host,
    port: raw.port ?? DEFAULT_CONFIG.port,
    auth: raw.auth ?? DEFAULT_CONFIG.auth,
    keys: raw.keys ?? [],
    providers: raw.providers ?? [],
    routes: raw.routes ?? [],
    defaults: { ...DEFAULT_CONFIG.defaults, ...(raw.defaults ?? {}) },
  };
}

/** 读取配置。文件不存在时返回默认配置（不落盘）。 */
export function loadConfig(): Config {
  const p = configPath();
  if (!existsSync(p)) return applyDefaults({});
  const text = readFileSync(p, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    throw new Error(`配置文件不是合法 JSON: ${p}\n${(e as Error).message}`);
  }
  if (parsed === null || typeof parsed !== 'object') {
    throw new Error(`配置文件内容不是对象: ${p}`);
  }
  return applyDefaults(parsed as Partial<Config>);
}

/** 原子写入，权限 0600；同时把**上一版**留成 config.json.bak。 */
export function saveConfig(cfg: Config): void {
  ensureHome();
  const p = configPath();
  // 留一份上一版：手写坏、或工具写错目标路径时，至少能回退一步。
  // 只保留一代 —— 目的是「撤销最近一次改动」，不是做版本管理。
  if (existsSync(p)) {
    try {
      copyFileSync(p, `${p}.bak`);
      chmodSync(`${p}.bak`, 0o600);
    } catch {
      /* 留不下备份不该阻断保存本身 */
    }
  }
  const tmp = `${p}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, p);
  try {
    chmodSync(p, 0o600);
  } catch {
    /* 某些文件系统不支持，忽略 */
  }
}

export function configExists(): boolean {
  return existsSync(configPath());
}

/** 校验配置，返回人类可读的问题列表。空数组 = 通过。 */
export function validateConfig(cfg: Config): string[] {
  const out: string[] = [];

  if (!Number.isInteger(cfg.port) || cfg.port < 0 || cfg.port > 65535) {
    // 0 是合法值：意思是「让系统挑一个空闲端口」。
    // 不把它当合法会让 --port 0 起来后整个 Web 面板写不进任何东西。
    out.push(`port 非法: ${String(cfg.port)}（应为 0-65535，0 表示自动选空闲端口）`);
  }
  if (cfg.auth !== 'none' && cfg.auth !== 'key') {
    out.push(`auth 只能是 'none' 或 'key'，当前 ${String(cfg.auth)}`);
  }
  if (cfg.auth === 'key' && cfg.keys.filter((k) => !k.disabled).length === 0) {
    out.push(`auth='key' 但没有任何启用的 keys。运行 juhe key new <名字>。`);
  }

  const ids = new Set<string>();
  for (const p of cfg.providers) {
    if (!p.id) out.push('存在没有 id 的 provider');
    else if (ids.has(p.id)) out.push(`provider id 重复: ${p.id}`);
    ids.add(p.id);

    if (!p.baseUrl) out.push(`provider ${p.id}: 缺少 baseUrl`);
    else if (!/^https?:\/\//.test(expandEnv(p.baseUrl))) {
      out.push(`provider ${p.id}: baseUrl 必须以 http(s):// 开头`);
    } else {
      for (const name of unresolvedEnvNames(p.baseUrl)) {
        out.push(`provider ${p.id}: 环境变量未设置 \${${name}}`);
      }
    }
    if (p.type !== 'openai' && p.type !== 'anthropic' && p.type !== 'responses') {
      out.push(`provider ${p.id}: type 只能是 'openai' | 'anthropic' | 'responses'`);
    }
    if (p.apiKey) {
      for (const name of unresolvedEnvNames(p.apiKey)) {
        out.push(`provider ${p.id}: 环境变量未设置 \${${name}}`);
      }
    }
    for (const [m, kind] of Object.entries(p.modelEndpoints ?? {})) {
      if (kind !== 'chat' && kind !== 'responses' && kind !== 'messages') {
        out.push(`provider ${p.id}: modelEndpoints['${m}'] 只能是 chat | responses | messages`);
      }
    }
    if (p.concurrency !== undefined && p.concurrency < 1) {
      out.push(`provider ${p.id}: concurrency 必须 >= 1`);
    }
    if (p.rpm !== undefined && p.rpm < 1) {
      out.push(`provider ${p.id}: rpm 必须 >= 1`);
    }
  }

  const aliases = new Set<string>();
  for (const r of cfg.routes) {
    if (!r.alias) {
      out.push('存在没有 alias 的 route');
      continue;
    }
    if (aliases.has(r.alias)) out.push(`route alias 重复: ${r.alias}`);
    aliases.add(r.alias);
    if (r.strategy !== undefined && r.strategy !== 'balance' && r.strategy !== 'priority') {
      out.push(`route ${r.alias}: strategy 只能是 'balance' 或 'priority'`);
    }
    if (!Array.isArray(r.targets) || r.targets.length === 0) {
      out.push(`route ${r.alias}: targets 为空`);
      continue;
    }
    for (const t of r.targets) {
      if (!ids.has(t.provider)) {
        out.push(`route ${r.alias}: 引用了不存在的 provider '${t.provider}'`);
      }
      if (!t.model) out.push(`route ${r.alias}: target ${t.provider} 缺少 model`);
      if (t.weight !== undefined && (!Number.isFinite(t.weight) || t.weight <= 0)) {
        out.push(`route ${r.alias}: target ${t.provider} 的 weight 必须为正数`);
      }
    }
  }

  const keySet = new Set<string>();
  for (const k of cfg.keys) {
    if (!k.key) out.push('存在没有 key 的 GatewayKey');
    else if (keySet.has(k.key)) out.push(`网关 key 重复: ${maskKey(k.key)}`);
    keySet.add(k.key);
    if (!k.name) out.push(`网关 key ${maskKey(k.key)} 缺少 name`);
  }

  return out;
}

/** 是否只监听回环地址。 */
export function isLoopbackHost(host: string): boolean {
  return host === '127.0.0.1' || host === 'localhost' || host === '::1';
}

/**
 * 配置的「建议」—— 不影响服务可用性，但值得提醒。
 *
 * 与 validateConfig 分开的原因有两层：
 *  1. 热重载的守门条件只看 errors，否则一条警告就能把新配置挡掉；
 *  2. 默认 host 已经是 0.0.0.0，如果「裸奔」算错误，出厂配置就直接起不来。
 */
export function configWarnings(cfg: Config): string[] {
  const out: string[] = [];
  if (cfg.auth === 'none' && !isLoopbackHost(cfg.host)) {
    out.push(
      `监听 ${cfg.host}:${cfg.port} 且 auth='none' —— 同网段任何人都能白嫖你的上游配额。` +
        `要收口就 juhe key new <名字>（会自动把 auth 切成 key），或把 host 改回 127.0.0.1。`,
    );
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * 变更操作（纯函数，返回新对象；CLI 与测试共用）
 * ------------------------------------------------------------------ */

export function upsertProvider(cfg: Config, p: ProviderConfig): Config {
  const providers = cfg.providers.some((x) => x.id === p.id)
    ? cfg.providers.map((x) => (x.id === p.id ? { ...x, ...p } : x))
    : [...cfg.providers, p];
  return { ...cfg, providers };
}

/**
 * 用完整对象**替换**同 id 的 provider（不合并，不存在的 id 则追加）。
 *
 * 与 upsertProvider 的区别很关键：合并语义下「删除一个字段」无法表达 ——
 * 提交 apiKey:'' 想清空密钥，合并后旧密钥会活下来。
 * Web 面板提交的是完整表单，所以必须走替换语义。
 */
export function replaceProvider(cfg: Config, p: ProviderConfig): Config {
  const providers = cfg.providers.some((x) => x.id === p.id)
    ? cfg.providers.map((x) => (x.id === p.id ? p : x))
    : [...cfg.providers, p];
  return { ...cfg, providers };
}

export function removeProvider(cfg: Config, id: string): Config {
  return {
    ...cfg,
    providers: cfg.providers.filter((p) => p.id !== id),
    routes: cfg.routes
      .map((r) => ({ ...r, targets: r.targets.filter((t) => t.provider !== id) }))
      .filter((r) => r.targets.length > 0),
  };
}

export function setRoute(
  cfg: Config,
  alias: string,
  targets: RouteTarget[],
  strategy?: 'balance' | 'priority',
): Config {
  const routes: RouteConfig[] = cfg.routes.some((r) => r.alias === alias)
    ? cfg.routes.map((r) =>
        r.alias === alias
          ? strategy
            ? { alias, targets, strategy }
            : { alias, targets }
          : r,
      )
    : [...cfg.routes, strategy ? { alias, targets, strategy } : { alias, targets }];
  return { ...cfg, routes };
}

export function removeRoute(cfg: Config, alias: string): Config {
  return { ...cfg, routes: cfg.routes.filter((r) => r.alias !== alias) };
}

/**
 * 新增或覆盖一把网关密钥。
 *
 * 顺带把 auth 从 'none' 切到 'key' —— 新建密钥的人显然想用密钥，
 * 留 auth='none' 会让这把钥匙形同装饰。CLI 与 Web 共用这一条语义。
 */
export function replaceKey(cfg: Config, key: GatewayKey): Config {
  const keys = cfg.keys.some((k) => k.name === key.name)
    ? cfg.keys.map((k) => (k.name === key.name ? key : k))
    : [...cfg.keys, key];
  return { ...cfg, keys };
}

/**
 * 新建/替换密钥，并顺手把 auth 从 'none' 切到 'key'。
 *
 * 注意区分：**「新建时顺手开鉴权」是 setKey 的便利，不是通用规则。**
 * 编辑已有密钥（比如停用、改白名单）必须走 replaceKey，否则会意外地把
 * 已经切成 'none' 的鉴权又打开，或者反过来把该关的关不掉。
 */
export function setKey(cfg: Config, key: GatewayKey): Config {
  return { ...replaceKey(cfg, key), auth: cfg.auth === 'none' ? 'key' : cfg.auth };
}

export function removeKeyByName(cfg: Config, name: string): Config {
  return { ...cfg, keys: cfg.keys.filter((k) => k.name !== name) };
}

/** 改监听地址 / 鉴权模式 / 默认参数。纯函数。 */
export function updateSettings(
  cfg: Config,
  patch: {
    host?: string;
    port?: number;
    auth?: Config['auth'];
    defaults?: Partial<Config['defaults']>;
  },
): Config {
  const next: Config = { ...cfg };
  if (patch.host !== undefined) next.host = patch.host;
  if (patch.port !== undefined) next.port = patch.port;
  if (patch.auth !== undefined) next.auth = patch.auth;
  if (patch.defaults !== undefined) next.defaults = { ...cfg.defaults, ...patch.defaults };
  return next;
}

/**
 * 解析目标写法：
 *   `providerId:modelName`            普通候选
 *   `providerId:modelName@3`          权重 3
 *   `!providerId:modelName`           纯兜底（永不主动选中）
 * 模型名里的 `:` 会被保留（只按第一个 `:` 切）。
 */
export function parseTarget(spec: string): RouteTarget {
  let s = spec.trim();
  let fallbackOnly = false;
  if (s.startsWith('!')) {
    fallbackOnly = true;
    s = s.slice(1).trim();
  }
  const i = s.indexOf(':');
  if (i <= 0) {
    throw new Error(`目标格式应为 '[!]providerId:modelName[@weight]'，收到 '${spec}'`);
  }
  const provider = s.slice(0, i).trim();
  const rest = s.slice(i + 1);
  const [model, weightRaw] = splitWeight(rest);
  const target: RouteTarget = { provider, model: model.trim() };
  if (weightRaw !== undefined) {
    const w = Number(weightRaw);
    if (!Number.isFinite(w) || w < 0) throw new Error(`权重非法: ${weightRaw}`);
    target.weight = w;
  }
  if (fallbackOnly) target.fallbackOnly = true;
  if (!target.provider || !target.model) {
    throw new Error(`目标格式应为 '[!]providerId:modelName[@weight]'，收到 '${spec}'`);
  }
  return target;
}

/** 把 target 反向格式化成 CLI 可复制的写法。 */
export function formatTarget(t: RouteTarget): string {
  const head = t.fallbackOnly ? `!${t.provider}:${t.model}` : `${t.provider}:${t.model}`;
  return t.weight !== undefined && t.weight !== 1 ? `${head}@${t.weight}` : head;
}

/**
 * 拆分 `model@weight`。
 *
 * `@` 一律当作权重分隔符：写错的权重必须在配置时就报错，
 * 而不是静默地变成一个不存在的模型名、等请求来了才 404，非常难排查。
 * 代价是模型名自身不能含 `@`（现实中极罕见）。
 */
function splitWeight(rest: string): [string, string | undefined] {
  const at = rest.lastIndexOf('@');
  if (at < 0) return [rest, undefined];
  const w = rest.slice(at + 1);
  if (!/^\d+(\.\d+)?$/.test(w)) {
    throw new Error(`权重非法: '${w}'（@ 后必须是正数；模型名里不支持 @）`);
  }
  return [rest.slice(0, at), w];
}

/** 解析 CLI 的逗号分隔目标列表。 */
export function parseTargetList(spec: string): RouteTarget[] {
  const parts = spec
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (parts.length === 0) throw new Error('目标列表为空');
  return parts.map(parseTarget);
}

/* ------------------------------------------------------------------ *
 * 面板管理员凭据
 * ------------------------------------------------------------------ */

const SCRYPT_KEYLEN = 32;

/** scrypt 派生。用默认参数（N=16384）—— 登录是低频操作，没必要调参。 */
export function hashPassword(password: string, salt: string): string {
  return scryptSync(password, salt, SCRYPT_KEYLEN).toString('hex');
}

/** 造一份新凭据（随机盐 + 派生哈希）。 */
export function makeCredential(username: string, password: string): AdminCredential {
  const salt = randomBytes(16).toString('hex');
  return { username, salt, passwordHash: hashPassword(password, salt) };
}

/** 常量时间比对，避免用响应时间试探密码。 */
export function verifyCredential(
  cred: AdminCredential,
  username: string,
  password: string,
): boolean {
  if (cred.username !== username) return false;
  const got = Buffer.from(hashPassword(password, cred.salt), 'hex');
  const want = Buffer.from(cred.passwordHash, 'hex');
  if (got.length !== want.length) return false;
  return timingSafeEqual(got, want);
}

/**
 * 校验面板登录。
 *
 * 配置里还没有 admin 时（老配置、或用户从没改过密码），退化为
 * 「用户名 admin + 任一启用的网关密钥」—— 这就是「初始密码等于初始密钥」
 * 那条约定，只是不落盘，避免凭空多出一份重复的凭据。
 */
export function verifyLogin(cfg: Config, username: string, password: string): boolean {
  if (cfg.admin) return verifyCredential(cfg.admin, username, password);
  if (username !== 'admin') return false;
  return cfg.keys.some((k) => {
    if (k.disabled) return false;
    const a = Buffer.from(k.key);
    const b = Buffer.from(password);
    return a.length === b.length && timingSafeEqual(a, b);
  });
}

/** 脱敏展示密钥。`${ENV}` 形式的占位符不是秘密，原样展示更有用。 */
export function maskKey(key: string): string {
  if (/^\$\{[^}]+\}$/.test(key)) return key;
  if (key.length <= 10) return `${key.slice(0, 2)}***`;
  return `${key.slice(0, 6)}...${key.slice(-4)}`;
}

/** 生成一个网关密钥。 */
export function generateGatewayKey(): string {
  const bytes = new Uint8Array(24);
  globalThis.crypto.getRandomValues(bytes);
  const body = Buffer.from(bytes).toString('base64url');
  return `juhe_${body}`;
}

/** 展开后的 provider 视图：apiKey 已解析，baseUrl 已规范化。 */
export function resolvedProvider(p: ProviderConfig): ProviderConfig {
  return {
    ...p,
    baseUrl: normalizeBaseUrl(expandEnv(p.baseUrl)),
    apiKey: p.apiKey ? expandEnv(p.apiKey) : undefined,
    headers: p.headers
      ? Object.fromEntries(Object.entries(p.headers).map(([k, v]) => [k, expandEnv(v)]))
      : undefined,
  };
}

/**
 * 「调用这个上游的这个模型」实际该用哪种协议。
 *
 * 站级 `type` 是默认值；`modelEndpoints` 按模型覆盖，键 `'*'` 覆盖全站。
 * 单列这个函数是因为上游四种组合（站级 × 模型级）到处都要判断，
 * 散着写迟早会出现两处不一致。
 */
export function dialectOf(
  provider: ProviderConfig,
  model: string,
): ProviderConfig['type'] {
  const map = provider.modelEndpoints;
  const kind = map?.[model] ?? map?.['*'];
  if (kind === 'chat') return 'openai';
  if (kind === 'responses') return 'responses';
  if (kind === 'messages') return 'anthropic';
  return provider.type;
}

/** 按模型解析出实际要用的协议，回一个 provider 视图（type 已被覆盖）。 */
export function withDialect(provider: ProviderConfig, model: string): ProviderConfig {
  const t = dialectOf(provider, model);
  return t === provider.type ? provider : { ...provider, type: t };
}

export function findProvider(cfg: Config, id: string): ProviderConfig | undefined {
  return cfg.providers.find((p) => p.id === id);
}

/** 目录是否存在（CLI 用来决定是否提示 init）。 */
export function homeExists(): boolean {
  return existsSync(dirname(configPath()));
}
