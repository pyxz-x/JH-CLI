/**
 * 聚盒 (juhe) — Web 管理面板后端。
 *
 * 设计取向：**面板不持有任何独立状态。**
 * 它读 config.json、改 config.json，改完调 applyConfig 触发热重载。
 * 于是「网页改配置」与「CLI 改配置」走同一条路径、同一份校验、同一个文件 ——
 * 不存在两套真相，也不需要同步逻辑。
 *
 * 安全边界：
 *  - 面板外壳（HTML）不鉴权也能取到，否则浏览器还没法带密钥时就什么都拿不到；
 *    它里面没有任何数据，只是一段等待密钥的壳。
 *  - 所有 /api/* 数据接口走与网关完全相同的鉴权（见 server.ts）。
 *  - 上游真密钥永不回传：要么是 `${ENV}` 占位符（本来就不是秘密），要么是脱敏串。
 *    提交时用 `__keep__` 哨兵表示「不动原值」。
 */

import { readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type {
  Config,
  EndpointKind,
  GatewayKey,
  ProviderConfig,
  RouteConfig,
  RouteTarget,
} from './types.ts';
import {
  configWarnings,
  findProvider,
  generateGatewayKey,
  makeCredential,
  verifyLogin,
  isLoopbackHost,
  maskKey,
  normalizeBaseUrl,
  removeKeyByName,
  removeProvider,
  removeRoute,
  replaceKey,
  replaceProvider,
  resolvedProvider,
  setKey,
  setRoute,
  updateSettings,
  validateConfig,
} from './config.ts';
import { jsonResponse, VERSION } from './adapters/shared.ts';
import { probeAll, probeProvider, type ProbeResult } from './probe.ts';
import { resolveCandidates } from './router.ts';
import type { ProviderStat, RequestLog, StatsSnapshot } from './log.ts';

/** 浏览器提交这个哨兵值 = 「密钥不动」。 */
export const KEEP_KEY = '__keep__';

type Rec = Record<string, unknown>;

function isRec(v: unknown): v is Rec {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/* ------------------------------------------------------------------ *
 * 与 server.ts 的契约
 * ------------------------------------------------------------------ */

export type AdminSnapshot = StatsSnapshot & {
  limiters: Record<string, unknown>;
  /** 实际绑定的监听地址。与配置值不同时（比如 port=0 或命令行覆盖）以这个为准。 */
  bind?: { host: string; port: number };
};

/** 一次「这个站能不能出这个模型」的实测结果。 */
export interface TestOutcome {
  provider: string;
  model: string;
  ok: boolean;
  status?: number;
  ms: number;
  /** 成功时截取的输出片段，让人确认「真的出内容了」而不只是 200。 */
  sample?: string;
  /** 失败原因（已脱敏）。 */
  error?: string;
  /** 可照做的下一步建议（例如「该站按客户端放行」）。 */
  hint?: string;
  usage?: { inputTokens?: number; outputTokens?: number };
}

export interface AdminApi {
  /** 当前生效的配置（热重载后的）。 */
  getConfig(): Config;
  /** 校验 + 落盘 + 立即生效。 */
  applyConfig(next: Config): { ok: boolean; errors: string[]; warnings: string[] };
  /** 运行期快照：日志统计 + 限流器/熔断器状态。 */
  snapshot(): AdminSnapshot;
  probe(only?: string[]): Promise<ProbeResult[]>;
  /** 对一个「上游 + 模型」发一次真实的最小请求，回报能不能用。 */
  test(req: { provider: string; model: string; stream?: boolean }): Promise<TestOutcome>;
  /**
   * 换监听地址/端口。成功返回新地址；失败时原监听保持不变（调用方应回滚配置）。
   * 可选：测试里可能不提供。
   */
  rebind?(host: string, port: number): Promise<{ host: string; port: number; url: string }>;
  logs(n: number): RequestLog[];
}

export interface AdminRequest {
  method: string;
  /** 以 `/api/` 开头的路径。 */
  path: string;
  query: URLSearchParams;
  /** 已解析的 JSON body。 */
  body: unknown;
  api: AdminApi;
}

/* ------------------------------------------------------------------ *
 * 入口
 * ------------------------------------------------------------------ */

export async function handleAdmin(req: AdminRequest): Promise<Response> {
  const { method, path, api } = req;
  const seg = path.split('/').filter((s) => s.length > 0);
  const area = seg[1] ?? '';
  const rawArg = seg[2];

  let arg: string | undefined;
  if (rawArg !== undefined) {
    try {
      arg = decodeURIComponent(rawArg);
    } catch {
      return fail('路径里的参数不是合法 URL 编码');
    }
  }

  const body = isRec(req.body) ? req.body : undefined;

  switch (area) {
    case 'state':
      if (method !== 'GET') return methodNotAllowed(method, path);
      return jsonResponse(buildState(api));

    case 'logs': {
      if (method !== 'GET') return methodNotAllowed(method, path);
      const raw = Number(req.query.get('n') ?? '100');
      const n = Number.isFinite(raw) ? Math.min(Math.max(Math.trunc(raw), 1), 2000) : 100;
      return jsonResponse(api.logs(n));
    }

    case 'probe': {
      if (method !== 'POST') return methodNotAllowed(method, path);

      // 允许探测「还没保存」的上游：面板上填完地址就能点一下拉模型列表，
      // 省掉「先存、探、再改」这一圈。这是加新站时最费事的环节。
      const adhoc = body?.provider;
      if (isRec(adhoc)) {
        const parsed = readProviderInput(adhoc, undefined);
        if (!parsed.value) return fail(...parsed.errors);
        const provider = resolvedProvider(parsed.value);
        return jsonResponse({ results: [await probeProvider(provider)] });
      }

      const only =
        typeof body?.id === 'string' && body.id ? [body.id] : undefined;
      return jsonResponse({ results: await api.probe(only) });
    }

    case 'test': {
      if (method !== 'POST') return methodNotAllowed(method, path);
      const stream = body?.stream === true;
      const providerId = typeof body?.provider === 'string' ? body.provider : undefined;
      const model = typeof body?.model === 'string' ? body.model.trim() : undefined;
      const alias = typeof body?.alias === 'string' ? body.alias.trim() : undefined;

      // ① 指定「站 + 模型」：回答「这个站到底能不能出这个模型」
      if (providerId && model) {
        return jsonResponse({ ok: true, results: [await api.test({ provider: providerId, model, stream })] });
      }

      // ② 只给别名：按候选顺序挨个实测，回答「这条路由现在靠谁撑着」
      if (!alias) return fail('需要 provider+model，或者 alias');
      const cands = resolveCandidates(api.getConfig(), alias);
      if (!cands || cands.length === 0) return notFound(`未知模型 '${alias}'`);

      const results: TestOutcome[] = [];
      // 串行而不是并发：一是别同时打一批站，二是顺序本身有意义（谁先能用）
      for (const c of cands) {
        results.push(await api.test({ provider: c.provider.id, model: c.model, stream }));
      }
      return jsonResponse({ ok: results.some((r) => r.ok), results });
    }

    case 'providers':
      return handleProviders(method, arg, body, api);

    case 'routes':
      return handleRoutes(method, arg, body, api);

    case 'keys':
      return handleKeys(method, arg, body, api);

    case 'settings':
      return handleSettings(method, body, api);

    case 'admin':
      return handleAdminCredential(method, body, api);

    default:
      return jsonResponse(
        { ok: false, errors: [`未知管理接口 ${method} ${path}`], warnings: [] },
        404,
      );
  }
}

/* ------------------------------------------------------------------ *
 * 响应与提交
 * ------------------------------------------------------------------ */

function fail(...errors: string[]): Response {
  return jsonResponse({ ok: false, errors, warnings: [] }, 400);
}

function notFound(message: string): Response {
  return jsonResponse({ ok: false, errors: [message], warnings: [] }, 404);
}

function conflict(message: string): Response {
  return jsonResponse({ ok: false, errors: [message], warnings: [] }, 409);
}

function methodNotAllowed(method: string, path: string): Response {
  return jsonResponse({ ok: false, errors: [`${method} 不支持 ${path}`], warnings: [] }, 405);
}

interface CommitResult {
  ok: boolean;
  status: number;
  errors: string[];
  warnings: string[];
}

/**
 * 校验 → 落盘 → 立即生效。
 *
 * 返回结构化结果而不是 Response，是因为好几个接口需要在成功之后
 * 追加自己的提示（比如「已自动切换鉴权模式」「这些项要重启」）。
 * 校验失败时绝不写入任何东西 —— 内存里的配置与磁盘上的文件都不会脏。
 */
function commit(api: AdminApi, next: Config): CommitResult {
  const problems = validateConfig(next);
  if (problems.length > 0) {
    return { ok: false, status: 400, errors: problems, warnings: [] };
  }
  const res = api.applyConfig(next);
  return {
    ok: res.ok,
    status: res.ok ? 200 : 400,
    errors: res.errors,
    warnings: res.warnings,
  };
}

function toResponse(c: CommitResult, extraWarnings: string[] = []): Response {
  return jsonResponse(
    { ok: c.ok, errors: c.errors, warnings: [...c.warnings, ...extraWarnings] },
    c.status,
  );
}

/* ------------------------------------------------------------------ *
 * 状态聚合
 * ------------------------------------------------------------------ */

/**
 * 脱敏展示上游密钥。`${ENV}` 占位符不是秘密，原样展示比脱敏有用得多
 * —— 用户需要看到自己配的到底是哪个环境变量。
 */
export function maskProviderKey(apiKey: string | undefined): {
  hasKey: boolean;
  keyDisplay: string;
} {
  if (!apiKey) return { hasKey: false, keyDisplay: '' };
  if (/^\$\{[^}]+\}$/.test(apiKey)) return { hasKey: true, keyDisplay: apiKey };
  return { hasKey: true, keyDisplay: maskKey(apiKey) };
}

interface LimiterView {
  inFlight?: number;
  queued?: number;
  concurrency?: number;
  breaker?: { state: string; failures: number; retryInMs: number };
}

export function buildState(api: AdminApi): unknown {
  const cfg = api.getConfig();
  const snap = api.snapshot();
  const limiters = (snap.limiters ?? {}) as Record<string, LimiterView | undefined>;
  const statsByProvider = (snap.providers ?? {}) as Record<string, ProviderStat | undefined>;

  return {
    version: VERSION,
    // host/port 是**配置值**（设置页要回填的就是它们）；
    // listenHost/listenPort 是**实际绑定地址**，顶栏展示用这个才准。
    host: cfg.host,
    port: cfg.port,
    listenHost: snap.bind?.host ?? cfg.host,
    listenPort: snap.bind?.port ?? cfg.port,
    auth: cfg.auth,
    uptimeMs: snap.uptimeMs,
    providers: cfg.providers.map((p) => {
      const l = limiters[p.id];
      const stat = statsByProvider[p.id];
      const info = maskProviderKey(p.apiKey);
      // 只要有熔断状态或历史统计就给出 runtime，避免把「有过请求」
      // 显示成「从未使用过」。
      const runtime =
        l || stat
          ? {
              inFlight: l?.inFlight ?? 0,
              queued: l?.queued ?? 0,
              concurrency: l?.concurrency ?? p.concurrency ?? cfg.defaults.concurrency,
              breaker: l?.breaker ?? { state: 'closed', failures: 0, retryInMs: 0 },
              stat: stat ?? null,
            }
          : null;
      return {
        id: p.id,
        type: p.type,
        baseUrl: p.baseUrl,
        hasKey: info.hasKey,
        keyDisplay: info.keyDisplay,
        authStyle: p.authStyle ?? null,
        responsesPath: p.responsesPath ?? null,
        userAgent: p.userAgent ?? null,
        modelEndpoints: p.modelEndpoints ?? null,
        headers: p.headers ?? null,
        models: p.models ?? [],
        enabled: p.enabled !== false,
        rpm: p.rpm ?? null,
        concurrency: p.concurrency ?? null,
        timeoutMs: p.timeoutMs ?? null,
        streamUsage: p.streamUsage !== false,
        anthropicVersion: p.anthropicVersion ?? null,
        note: p.note ?? null,
        runtime,
      };
    }),
    routes: cfg.routes.map((r) => ({
      alias: r.alias,
      strategy: r.strategy ?? 'balance',
      targets: r.targets.map((t) => ({
        provider: t.provider,
        model: t.model,
        weight: t.weight ?? 1,
        fallbackOnly: t.fallbackOnly === true,
      })),
    })),
    keys: cfg.keys.map((k) => ({
      name: k.name,
      keyDisplay: maskKey(k.key),
      allow: k.allow ?? [],
      disabled: k.disabled === true,
      note: k.note ?? null,
    })),
    defaults: cfg.defaults,
    stats: {
      startedAt: snap.startedAt,
      uptimeMs: snap.uptimeMs,
      totals: snap.totals,
      providers: snap.providers,
      aliases: snap.aliases,
      ips: snap.ips,
    },
    warnings: configWarnings(cfg),
    errors: validateConfig(cfg),
  };
}

/* ------------------------------------------------------------------ *
 * 字段读取（累积错误；绝不抛异常）
 * ------------------------------------------------------------------ */

function takeString(o: Rec, key: string, errors: string[], fallback?: string): string | undefined {
  if (!(key in o)) return fallback;
  const v = o[key];
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'string') {
    errors.push(`${key} 必须是字符串`);
    return fallback;
  }
  return v;
}

/**
 * 读一个整数。`min` 默认 1（正整数），但 port 允许 0 —— 0 在聚盒里
 * 是「让系统挑一个空闲端口」的合法写法，不能与「非法」混为一谈。
 */
function takeInt(
  o: Rec,
  key: string,
  errors: string[],
  fallback?: number,
  min = 1,
): number | undefined {
  if (!(key in o)) return fallback;
  const v = o[key];
  if (v === undefined || v === null || v === '') return undefined;
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isInteger(n) || n < min) {
    errors.push(key === 'port' ? 'port 必须是 0-65535 的整数（0 表示自动选空闲端口）' : `${key} 必须是正整数`);
    return fallback;
  }
  return n;
}

function takeBool(o: Rec, key: string, errors: string[], fallback?: boolean): boolean | undefined {
  if (!(key in o)) return fallback;
  const v = o[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'boolean') {
    errors.push(`${key} 必须是布尔值`);
    return fallback;
  }
  return v;
}

function toStringList(v: unknown): string[] {
  if (typeof v === 'string') return v.split(',').map((s) => s.trim()).filter(Boolean);
  if (Array.isArray(v)) {
    return v
      .filter((x): x is string => typeof x === 'string')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

function takeStringList(
  o: Rec,
  key: string,
  errors: string[],
  fallback?: string[],
): string[] | undefined {
  if (!(key in o)) return fallback;
  const v = o[key];
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'string' && !Array.isArray(v)) {
    errors.push(`${key} 必须是字符串数组或逗号分隔的字符串`);
    return fallback;
  }
  const list = toStringList(v);
  return list.length > 0 ? list : undefined;
}

function takeHeaders(
  o: Rec,
  key: string,
  errors: string[],
  fallback?: Record<string, string>,
): Record<string, string> | undefined {
  if (!(key in o)) return fallback;
  const v = o[key];
  if (v === undefined || v === null || v === '') return undefined;
  if (!isRec(v)) {
    errors.push(`${key} 必须是 { "Name": "Value" } 形式的对象`);
    return fallback;
  }
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v)) {
    if (typeof val !== 'string') {
      errors.push(`${key}.${k} 必须是字符串`);
      continue;
    }
    out[k] = val;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/* ------------------------------------------------------------------ *
 * providers
 * ------------------------------------------------------------------ */

function handleProviders(
  method: string,
  id: string | undefined,
  body: Rec | undefined,
  api: AdminApi,
): Response {
  const cfg = api.getConfig();

  if (method === 'POST') {
    if (!body) return fail('请求体必须是 JSON 对象');
    const parsed = readProviderInput(body, undefined);
    if (!parsed.value) return fail(...parsed.errors);
    if (findProvider(cfg, parsed.value.id)) {
      return conflict(`上游 id '${parsed.value.id}' 已存在`);
    }
    return toResponse(commit(api, replaceProvider(cfg, parsed.value)));
  }

  if (!id) return fail('缺少上游 id');

  if (method === 'PATCH') {
    if (!body) return fail('请求体必须是 JSON 对象');
    const existing = findProvider(cfg, id);
    if (!existing) return notFound(`没有这个上游: ${id}`);
    const parsed = readProviderInput(body, existing);
    if (!parsed.value) return fail(...parsed.errors);
    // 替换而非合并：否则提交空字符串清不掉旧密钥
    return toResponse(commit(api, replaceProvider(cfg, parsed.value)));
  }

  if (method === 'DELETE') {
    if (!findProvider(cfg, id)) return notFound(`没有这个上游: ${id}`);
    const affected = cfg.routes.filter((r) => r.targets.some((t) => t.provider === id));
    const next = removeProvider(cfg, id);
    const droppedRoutes = cfg.routes.length - next.routes.length;
    const extra: string[] = [];
    if (affected.length > 0) {
      extra.push(
        `删除 ${id} 后这些路由已相应收缩：${affected.map((r) => r.alias).join(', ')}`,
      );
    }
    if (droppedRoutes > 0) {
      extra.push(`其中 ${droppedRoutes} 条路由因为候选被清空而已整条删除。`);
    }
    return toResponse(commit(api, next), extra);
  }

  return methodNotAllowed(method, `/api/providers${id ? `/${id}` : ''}`);
}

/** 把请求体读成 ProviderConfig。patch 模式下未出现的字段沿用 existing。 */
export function readProviderInput(
  o: Rec,
  existing: ProviderConfig | undefined,
): { value?: ProviderConfig; errors: string[] } {
  const errors: string[] = [];

  const id = takeString(o, 'id', errors, existing?.id)?.trim();
  if (!id) errors.push('缺少 id');
  else if (!/^[A-Za-z0-9._-]+$/.test(id)) errors.push(`id '${id}' 只能包含字母、数字与 . _ -`);

  const typeRaw = 'type' in o ? o.type : existing?.type;
  if (typeRaw !== 'openai' && typeRaw !== 'anthropic' && typeRaw !== 'responses') {
    errors.push("type 只能是 'openai' | 'anthropic' | 'responses'");
  }

  const baseUrlRaw = takeString(o, 'baseUrl', errors, existing?.baseUrl);
  if (!baseUrlRaw) errors.push('缺少 baseUrl');
  else if (!/^(\$\{[^}]+\}|https?:\/\/)/.test(baseUrlRaw)) {
    errors.push("baseUrl 必须以 http(s):// 开头（或写成 '${ENV_NAME}' 占位符）");
  }

  // apiKey 三态：未提交 / __keep__ = 保持原值；'' = 清空；其它 = 设为该值
  let apiKey: string | undefined = existing?.apiKey;
  if ('apiKey' in o) {
    const v = o.apiKey;
    if (v === KEEP_KEY || v === undefined || v === null) apiKey = existing?.apiKey;
    else if (typeof v !== 'string') errors.push('apiKey 必须是字符串');
    else apiKey = v === '' ? undefined : v;
  }

  const authStyle = takeString(o, 'authStyle', errors, existing?.authStyle);
  if (authStyle !== undefined && !['bearer', 'x-api-key', 'none'].includes(authStyle)) {
    errors.push("authStyle 只能是 'bearer' | 'x-api-key' | 'none'");
  }

  const headers = takeHeaders(o, 'headers', errors, existing?.headers);
  const models = takeStringList(o, 'models', errors, existing?.models);
  const enabled = takeBool(o, 'enabled', errors, existing?.enabled);
  const rpm = takeInt(o, 'rpm', errors, existing?.rpm);
  const concurrency = takeInt(o, 'concurrency', errors, existing?.concurrency);
  const timeoutMs = takeInt(o, 'timeoutMs', errors, existing?.timeoutMs);
  const streamUsage = takeBool(o, 'streamUsage', errors, existing?.streamUsage);
  const anthropicVersion = takeString(o, 'anthropicVersion', errors, existing?.anthropicVersion);
  const responsesPath = takeString(o, 'responsesPath', errors, existing?.responsesPath);
  const userAgent = takeString(o, 'userAgent', errors, existing?.userAgent);

  // modelEndpoints: { 模型名: 'chat' | 'responses' | 'messages' }
  let modelEndpoints: Record<string, EndpointKind> | undefined = existing?.modelEndpoints;
  if ('modelEndpoints' in o) {
    const raw = o.modelEndpoints;
    if (raw === null || raw === '') {
      modelEndpoints = undefined;
    } else if (!isRec(raw)) {
      errors.push('modelEndpoints 必须是 { "模型名": "chat|responses|messages" } 形式的对象');
    } else {
      const next: Record<string, EndpointKind> = {};
      for (const [m, kind] of Object.entries(raw)) {
        if (kind !== 'chat' && kind !== 'responses' && kind !== 'messages') {
          errors.push(`modelEndpoints['${m}'] 只能是 chat | responses | messages`);
          continue;
        }
        next[m] = kind;
      }
      modelEndpoints = Object.keys(next).length > 0 ? next : undefined;
    }
  }
  const note = takeString(o, 'note', errors, existing?.note);

  if (errors.length > 0) return { errors };

  const value: ProviderConfig = {
    id: id as string,
    type: typeRaw as ProviderConfig['type'],
    baseUrl: normalizeBaseUrl(baseUrlRaw as string),
  };
  if (apiKey) value.apiKey = apiKey;
  if (authStyle) value.authStyle = authStyle as ProviderConfig['authStyle'];
  if (headers) value.headers = headers;
  if (models) value.models = models;
  if (enabled !== undefined) value.enabled = enabled;
  if (rpm !== undefined) value.rpm = rpm;
  if (concurrency !== undefined) value.concurrency = concurrency;
  if (timeoutMs !== undefined) value.timeoutMs = timeoutMs;
  if (streamUsage !== undefined) value.streamUsage = streamUsage;
  if (anthropicVersion) value.anthropicVersion = anthropicVersion;
  if (responsesPath) value.responsesPath = responsesPath;
  if (userAgent) value.userAgent = userAgent;
  if (modelEndpoints) value.modelEndpoints = modelEndpoints;
  if (note) value.note = note;
  return { value, errors: [] };
}

/* ------------------------------------------------------------------ *
 * routes
 * ------------------------------------------------------------------ */

interface RouteInput {
  alias: string;
  strategy?: 'balance' | 'priority';
  targets: RouteTarget[];
}

function handleRoutes(
  method: string,
  alias: string | undefined,
  body: Rec | undefined,
  api: AdminApi,
): Response {
  const cfg = api.getConfig();

  if (method === 'PUT' || method === 'POST') {
    if (!body) return fail('请求体必须是 JSON 对象');
    const parsed = readRouteInput(body, cfg.providers);
    if (!parsed.value) return fail(...parsed.errors);
    return toResponse(
      commit(api, setRoute(cfg, parsed.value.alias, parsed.value.targets, parsed.value.strategy)),
    );
  }

  if (method === 'DELETE') {
    if (!alias) return fail('缺少别名');
    if (!cfg.routes.some((r) => r.alias === alias)) return notFound(`没有这条路由: ${alias}`);
    return toResponse(commit(api, removeRoute(cfg, alias)));
  }

  return methodNotAllowed(method, `/api/routes${alias ? `/${alias}` : ''}`);
}

export function readRouteInput(
  o: Rec,
  providers: ProviderConfig[],
): { value?: RouteInput; errors: string[] } {
  const errors: string[] = [];

  const alias = typeof o.alias === 'string' ? o.alias.trim() : '';
  if (!alias) errors.push('缺少 alias');
  else if (/\s/.test(alias)) errors.push('alias 不能包含空白字符');

  const stratRaw = o.strategy;
  if (
    stratRaw !== undefined &&
    stratRaw !== null &&
    stratRaw !== '' &&
    stratRaw !== 'balance' &&
    stratRaw !== 'priority'
  ) {
    errors.push("strategy 只能是 'balance' 或 'priority'");
  }

  const rawTargets = o.targets;
  if (!Array.isArray(rawTargets)) errors.push('targets 必须是数组');
  else if (rawTargets.length === 0) {
    errors.push('targets 不能为空 —— 一条没有任何候选的路由没有意义');
  }

  const targets: RouteTarget[] = [];
  if (Array.isArray(rawTargets)) {
    rawTargets.forEach((t, i) => {
      if (!isRec(t)) {
        errors.push(`targets[${i}] 必须是对象`);
        return;
      }
      const provider = typeof t.provider === 'string' ? t.provider.trim() : '';
      const model = typeof t.model === 'string' ? t.model.trim() : '';
      if (!provider) errors.push(`targets[${i}] 缺少 provider`);
      else if (!providers.some((p) => p.id === provider)) {
        errors.push(`targets[${i}] 引用了不存在的上游 '${provider}'`);
      }
      if (!model) errors.push(`targets[${i}] 缺少 model`);

      const target: RouteTarget = { provider, model };
      if (t.weight !== undefined && t.weight !== null && t.weight !== '') {
        const w = typeof t.weight === 'number' ? t.weight : Number(t.weight);
        if (!Number.isFinite(w) || w < 0) errors.push(`targets[${i}].weight 必须是非负数`);
        else if (w !== 1) target.weight = w;
      }
      if (t.fallbackOnly === true) target.fallbackOnly = true;
      targets.push(target);
    });
  }

  if (errors.length > 0) return { errors };
  const value: RouteInput = { alias, targets };
  if (stratRaw === 'balance' || stratRaw === 'priority') value.strategy = stratRaw;
  return { value, errors: [] };
}

/* ------------------------------------------------------------------ *
 * keys
 * ------------------------------------------------------------------ */

function handleKeys(
  method: string,
  name: string | undefined,
  body: Rec | undefined,
  api: AdminApi,
): Response {
  const cfg = api.getConfig();

  if (method === 'POST') {
    if (!body) return fail('请求体必须是 JSON 对象');
    const errors: string[] = [];
    const keyName = takeString(body, 'name', errors);
    if (!keyName) errors.push('缺少 name');
    const allow = takeStringList(body, 'allow', errors);
    const note = takeString(body, 'note', errors);
    if (errors.length > 0) return fail(...errors);
    if (cfg.keys.some((k) => k.name === keyName)) {
      return conflict(`密钥名 '${keyName}' 已存在`);
    }

    const gatewayKey: GatewayKey = { key: generateGatewayKey(), name: keyName as string };
    if (allow) gatewayKey.allow = allow;
    if (note) gatewayKey.note = note;

    const res = commit(api, setKey(cfg, gatewayKey));
    if (!res.ok) return toResponse(res);

    const warnings = [...res.warnings];
    if (cfg.auth === 'none') warnings.push("已自动把鉴权模式从 'none' 切到 'key'。");
    // 完整密钥只在这一次响应里出现
    return jsonResponse({ ok: true, errors: [], warnings, key: gatewayKey.key });
  }

  if (method === 'PATCH') {
    if (!name) return fail('缺少密钥名');
    const existing = cfg.keys.find((k) => k.name === name);
    if (!existing) return notFound(`没有找到密钥: ${name}`);
    if (!body) return fail('请求体必须是 JSON 对象');

    const errors: string[] = [];
    // 注意：**密钥值本身不可改**。改白名单不该把密钥换掉，
    // 否则已经配好这个 key 的客户端会全部断掉，得挨个重配。
    const next: GatewayKey = { ...existing };

    if ('allow' in body) {
      const raw = body.allow;
      if (raw === null || raw === '' || (Array.isArray(raw) && raw.length === 0)) {
        delete next.allow; // 清空 = 放行全部
      } else {
        const list = takeStringList(body, 'allow', errors);
        if (errors.length > 0) return fail(...errors);
        next.allow = list ?? [];
      }
    }
    if ('disabled' in body) {
      const d = takeBool(body, 'disabled', errors, existing.disabled);
      if (d === undefined) delete next.disabled;
      else next.disabled = d;
    }
    if ('note' in body) {
      const n = takeString(body, 'note', errors);
      if (n) next.note = n;
      else delete next.note;
    }
    if (errors.length > 0) return fail(...errors);

    // 停用最后一把握匙 ≈ 删掉它：要么把自己锁在门外、要么让端口裸奔。
    // 与 DELETE 走完全同一套判断，避免两个入口行为不一致。
    let auth: Config['auth'] = cfg.auth;
    const extra: string[] = [];
    if (next.disabled === true && auth === 'key') {
      const othersActive = cfg.keys.filter((k) => !k.disabled && k.name !== name).length;
      if (othersActive === 0) {
        if (!isLoopbackHost(cfg.host)) {
          return conflict(
            `这是最后一把启用的密钥，而 ${cfg.host} 对局域网开放 —— 停用它会让所有请求被拒绝。` +
              '先新建一把再停这把；若确认不要鉴权，请先把 host 改回 127.0.0.1。',
          );
        }
        auth = 'none';
        extra.push("已停用最后一把密钥，鉴权模式自动切回 'none'（当前只监听本机，不会对外暴露）。");
      }
    }

    // 用 replaceKey —— 改白名单/启停不该触发 setKey 的「新建时顺手开鉴权」
    const res = commit(api, { ...replaceKey(cfg, next), auth });
    return toResponse(res, extra);
  }

  if (method === 'DELETE') {
    if (!name) return fail('缺少密钥名');
    if (!cfg.keys.some((k) => k.name === name)) return notFound(`没有找到密钥: ${name}`);
    const next = removeKeyByName(cfg, name);
    const left = next.keys.filter((k) => !k.disabled).length;

    if (next.auth === 'key' && left === 0) {
      // 删掉最后一把密钥会让 auth='key' 落在「没有任何钥匙可用」的状态，
      // 校验层会直接拒绝写入。两条路都不能走死，所以分开处理：
      //  · 只监听本机 → 自动切回 'none'，反正没有暴露风险；
      //  · 对局域网开放 → 拒绝，否则要么把自己锁在门外、要么端口裸奔。
      if (!isLoopbackHost(cfg.host)) {
        return conflict(
          `这是最后一把启用的密钥，而 ${cfg.host} 对局域网开放。先新建一把再删这把；` +
            '若确认不要鉴权，请先在设置里把 auth 改成 none、并把 host 改回 127.0.0.1。',
        );
      }
      next.auth = 'none';
      return toResponse(commit(api, next), [
        "已删掉最后一把密钥，鉴权模式自动切回 'none'（当前只监听本机，不会对外暴露）。",
      ]);
    }

    return toResponse(commit(api, next));
  }

  return methodNotAllowed(method, `/api/keys${name ? `/${name}` : ''}`);
}

/* ------------------------------------------------------------------ *
 * 管理员凭据
 * ------------------------------------------------------------------ */

/**
 * 改账号 / 改密码。
 *
 * 必须提供**当前密码**才算数：面板可能停在别人的浏览器上，
 * 不给这个约束就等于任何摸到已登录页面的人都能改掉管理员。
 * 改完立即生效；已签发的会话不回收（回收会让用户自己掉线，那应该是另一个动作）。
 */
function handleAdminCredential(method: string, body: Rec | undefined, api: AdminApi): Response {
  if (method !== 'PATCH' && method !== 'PUT') return methodNotAllowed(method, '/api/admin');
  if (!body) return fail('请求体必须是 JSON 对象');

  const cfg = api.getConfig();
  const errors: string[] = [];

  const current = takeString(body, 'currentPassword', errors);
  if (!current) errors.push('请填写当前密码');

  const nextUser = takeString(body, 'username', errors) ?? cfg.admin?.username ?? 'admin';
  const nextPass = takeString(body, 'password', errors);

  if (errors.length > 0) return fail(...errors);

  // 当前密码对不对：走与登录完全相同的那条校验，避免两套判定漂移
  if (!verifyLogin(cfg, cfg.admin?.username ?? 'admin', current as string)) {
    return jsonResponse({ ok: false, errors: ['当前密码不正确'], warnings: [] }, 403);
  }

  if (!/^[A-Za-z0-9._-]{2,32}$/.test(nextUser)) {
    return fail('账号只能是 2-32 位的字母、数字、点、下划线、减号');
  }
  if (nextPass !== undefined && nextPass.length < 8) {
    return fail('密码至少 8 位');
  }

  const password = nextPass ?? (current as string);
  const next: Config = { ...cfg, admin: makeCredential(nextUser, password) };
  const res = commit(api, next);
  if (!res.ok) return toResponse(res);

  return jsonResponse({
    ok: true,
    errors: [],
    warnings: res.warnings,
    username: nextUser,
    passwordChanged: nextPass !== undefined,
  });
}

/* ------------------------------------------------------------------ *
 * settings
 * ------------------------------------------------------------------ */

/** 改这些必须重启进程：监听套接字已绑定、限流器已实例化。 */
const RESTART_BOUND = new Set([
  'host',
  'port',
  'defaults.concurrency',
  'defaults.breakerThreshold',
  'defaults.breakerCooldownMs',
]);

const DEFAULT_FIELDS = ['timeoutMs', 'concurrency', 'breakerThreshold', 'breakerCooldownMs'] as const;

async function handleSettings(
  method: string,
  body: Rec | undefined,
  api: AdminApi,
): Promise<Response> {
  if (method !== 'PATCH' && method !== 'PUT') return methodNotAllowed(method, '/api/settings');
  if (!body) return fail('请求体必须是 JSON 对象');

  const cfg = api.getConfig();
  const errors: string[] = [];
  const patch: Parameters<typeof updateSettings>[1] = {};
  const restartRequired: string[] = [];

  if ('host' in body) {
    const host = takeString(body, 'host', errors);
    if (host === undefined) errors.push('host 不能为空');
    else {
      patch.host = host;
      restartRequired.push('host');
    }
  }

  // 端口只能从命令行改：面板改端口会让「当前这个页面」自己失联，
  // 而改端口本来就是部署期的事，不属于运行期配置。
  if ('port' in body) {
    errors.push('端口只能通过命令行修改：juhe serve --port <端口>');
  }

  if ('auth' in body) {
    if (body.auth !== 'none' && body.auth !== 'key') errors.push("auth 只能是 'none' 或 'key'");
    else patch.auth = body.auth;
  }

  if ('defaults' in body && body.defaults !== undefined && body.defaults !== null) {
    if (!isRec(body.defaults)) {
      errors.push('defaults 必须是对象');
    } else {
      const merged: Partial<Config['defaults']> = { ...cfg.defaults };
      for (const k of DEFAULT_FIELDS) {
        if (!(k in body.defaults)) continue;
        const v = takeInt(body.defaults, k, errors, cfg.defaults[k]);
        if (v === undefined) errors.push(`defaults.${k} 必须是正整数`);
        else {
          merged[k] = v;
          if (RESTART_BOUND.has(`defaults.${k}`)) restartRequired.push(`defaults.${k}`);
        }
      }
      patch.defaults = merged;
    }
  }

  if (errors.length > 0) return fail(...errors);
  if (Object.keys(patch).length === 0) return fail('没有任何要改的字段');

  const next = updateSettings(cfg, patch);
  const res = commit(api, next);
  if (!res.ok) return toResponse(res);

  const warnings = [...res.warnings];
  const bound: string[] = [];

  // 监听地址变了就当场重绑 —— 不必让用户自己重启，
  // 也不必把面板看到一半的东西全丢掉（统计、熔断、限流都是同一个进程里的状态）。
  // 端口不在此列：它只能从命令行改。
  const endpointChanged = patch.host !== undefined;
  if (endpointChanged && api.rebind) {
    try {
      const b = await api.rebind(next.host, next.port);
      bound.push(b.url);
      const i = restartRequired.indexOf('host');
      if (i >= 0) restartRequired.splice(i, 1);
      const j = restartRequired.indexOf('port');
      if (j >= 0) restartRequired.splice(j, 1);
    } catch (e) {
      // 新端口绑不上：把配置回滚，服务留在原地址继续跑。
      // 否则用户会以为改成功了，而实际上服务已经不在他以为的地方。
      const back = commit(api, cfg);
      const why = (e as { code?: string }).code === 'EADDRINUSE'
        ? `${next.host}:${next.port} 已被占用`
        : (e as Error).message;
      return jsonResponse({
        ok: false,
        errors: [`切换监听地址失败：${why}。已保持原配置，服务仍在 ${cfg.host}:${cfg.port}。`],
        warnings: back.warnings,
        restartRequired: [],
      }, 409);
    }
  }
  if (next.auth === 'none' && !isLoopbackHost(next.host)) {
    warnings.push(
      `auth 已设为 'none'，而 ${next.host} 对局域网开放 —— 同网段任何人都能白嫖你的上游。`,
    );
  }
  return jsonResponse({
    ok: true,
    errors: [],
    warnings,
    restartRequired: [...new Set(restartRequired)],
    /** 重绑成功后的实际地址；面板据此把用户带到新地址。 */
    ...(bound.length > 0 ? { rebound: bound[0] } : {}),
  });
}

/* ------------------------------------------------------------------ *
 * 面板外壳
 * ------------------------------------------------------------------ */

/**
 * 面板 HTML 缓存。
 *
 * 必须按 mtime 失效，不能只读一次：升级聚盒之后，已经跑着的 serve 进程
 * 会一直吐旧页面 —— 表现为「功能明明加了却找不到入口」，极难排查。
 */
let cachedUi: string | undefined;
let cachedUiMtime = -1;

const FALLBACK_UI = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<title>聚盒 · 面板缺失</title>
<style>
body{background:#14161a;color:#e6e8eb;font:14px/1.7 ui-monospace,SFMono-Regular,Menlo,monospace;
max-width:44rem;margin:12vh auto;padding:0 1.5rem}
code{background:#22262d;padding:.15em .4em;border-radius:4px}
</style></head><body>
<h1>面板文件缺失</h1>
<p>网关本身工作正常，只是找不到 <code>src/web/ui.html</code>。</p>
<p>用命令行继续管理即可：<code>juhe provider ls</code> / <code>juhe route ls</code> / <code>juhe key ls</code>。</p>
</body></html>`;

/**
 * 面板外壳。故意不鉴权：浏览器在拿到密钥之前也必须能打开这个页面，
 * 否则登录框都没地方弹。页面里没有任何数据，只是一段等待密钥的壳。
 */
export function uiPage(): Response {
  const file = join(dirname(fileURLToPath(import.meta.url)), 'web', 'ui.html');
  let mtime = -1;
  try {
    mtime = statSync(file).mtimeMs;
  } catch {
    mtime = -1;
  }
  if (cachedUi === undefined || mtime !== cachedUiMtime) {
    try {
      cachedUi = mtime === -1 ? FALLBACK_UI : readFileSync(file, 'utf8');
      cachedUiMtime = mtime;
    } catch {
      cachedUi = FALLBACK_UI;
      cachedUiMtime = -1;
    }
  }
  return new Response(cachedUi, {
    status: 200,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
}

/** 面板文件是否真的存在（供诊断与测试用）。 */
export function uiAvailable(): boolean {
  try {
    readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'web', 'ui.html'));
    return true;
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ *
 * 静态资源（图标）
 * ------------------------------------------------------------------ */

/**
 * 白名单映射，而不是拼路径 —— 这样根本不存在目录穿越的可能。
 * 图标故意不鉴权：浏览器取 favicon 不会带我们的自定义头。
 */
const ASSETS: Record<string, { file: string; type: string }> = {
  '/favicon.ico': { file: 'favicon.png', type: 'image/png' },
  '/favicon.png': { file: 'favicon.png', type: 'image/png' },
  '/icon.png': { file: 'icon.png', type: 'image/png' },
  '/apple-touch-icon.png': { file: 'icon.png', type: 'image/png' },
  '/apple-touch-icon-precomposed.png': { file: 'icon.png', type: 'image/png' },
};

export function staticAsset(path: string): Response | undefined {
  const spec = ASSETS[path];
  if (!spec) return undefined;
  try {
    const buf = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'web', spec.file));
    return new Response(buf, {
      status: 200,
      headers: {
        'content-type': spec.type,
        'cache-control': 'public, max-age=86400',
        'access-control-allow-origin': '*',
      },
    });
  } catch {
    return new Response('', { status: 404 });
  }
}
