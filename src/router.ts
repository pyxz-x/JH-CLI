/**
 * 聚盒 (juhe) — 别名解析与故障转移。
 *
 * 这是整个网关的心脏，只做两件事：
 *   1. 把客户端请求的「模型名」翻译成一组有序候选（resolveCandidates）
 *   2. 按候选依次尝试，直到某个上游真正给出可用响应（dispatch）
 *
 * 铁律：dispatch 只在「尚未向客户端写出任何字节」时才会切换候选。
 * 一旦 attempt 返回 commit，调用方必须立刻开始转发，不允许再重试。
 */

import type { AttemptRecord, Candidate, Config, ProviderConfig, RouteConfig, RouteTarget } from './types.ts';
import { LimiterRegistry } from './limit.ts';
import { resolvedProvider } from './config.ts';

/* ------------------------------------------------------------------ *
 * 解析
 * ------------------------------------------------------------------ */

function targetToCandidate(
  cfg: Config,
  t: RouteTarget,
): Candidate | undefined {
  const raw = cfg.providers.find((p) => p.id === t.provider);
  if (!raw) return undefined;
  if (raw.enabled === false) return undefined;
  return {
    provider: resolvedProvider(raw),
    model: t.model,
    weight: typeof t.weight === 'number' && t.weight > 0 ? t.weight : 1,
    fallbackOnly: t.fallbackOnly === true,
  };
}

function routeCandidates(cfg: Config, route: RouteConfig): Candidate[] {
  const out: Candidate[] = [];
  for (const t of route.targets) {
    const c = targetToCandidate(cfg, t);
    if (c) out.push(c);
  }
  return out;
}

/** 加权随机排列：权重越大越可能排在前面，同权重等价于均匀轮转。 */
function weightedShuffle(items: Candidate[], rng: () => number): Candidate[] {
  const pool = items.map((c) => ({ c, key: Math.pow(rng(), 1 / c.weight) }));
  pool.sort((a, b) => b.key - a.key);
  return pool.map((p) => p.c);
}

function defaultRng(): number {
  return Math.random();
}

/**
 * 把请求的模型名解析成候选列表。
 *
 * 顺序：别名路由 → `providerId:model` 显式指定 → provider 的 models 声明兜底。
 * 全部不中则返回 undefined（调用方应回 404 并附上可用清单）。
 */
export function resolveCandidates(
  cfg: Config,
  requested: string,
  rng: () => number = defaultRng,
): Candidate[] | undefined {
  const name = requested.trim();
  if (!name) return undefined;

  // 1) 别名
  const route = cfg.routes.find((r) => r.alias === name);
  if (route) {
    const all = routeCandidates(cfg, route);
    if (all.length === 0) return undefined;
    const primary = all.filter((c) => !c.fallbackOnly);
    const backup = all.filter((c) => c.fallbackOnly);
    const ordered =
      route.strategy === 'priority' || primary.length <= 1
        ? primary
        : weightedShuffle(primary, rng);
    return [...ordered, ...backup];
  }

  // 2) providerId:model 显式指定
  const colon = name.indexOf(':');
  if (colon > 0) {
    const pid = name.slice(0, colon);
    const raw = cfg.providers.find((p) => p.id === pid);
    if (raw && raw.enabled !== false) {
      return [
        {
          provider: resolvedProvider(raw),
          model: name.slice(colon + 1),
          weight: 1,
          fallbackOnly: false,
        },
      ];
    }
  }

  // 3) 任何声明过这个模型的 enabled provider
  const hits: Candidate[] = [];
  for (const p of cfg.providers) {
    if (p.enabled === false) continue;
    if (p.models?.includes(name)) {
      hits.push({ provider: resolvedProvider(p), model: name, weight: 1, fallbackOnly: false });
    }
  }
  if (hits.length > 0) return hits;

  return undefined;
}

/* ------------------------------------------------------------------ *
 * 上游响应分类
 * ------------------------------------------------------------------ */

/**
 * 4xx 里「**这个上游供不了你要的东西**」的信号。
 *
 * 这类 400/422 的本质不是「请求写错了」，而是「这个站不提供它」——
 * 属于路由问题，换个上游就好。实战里最常见的是这三种：
 *
 *   本分组不支持模型 gpt-6-luna，请更换分组或模型。This group does not support model …
 *   本站已停用 /v1/chat/completions 接口，请改用 /v1/responses（Responses API）
 *   model_not_found / The model `x` does not exist / 无可用渠道
 *
 * 判错方向的代价是不对称的：该换站却没换 → 用户拿不到结果；
 * 不该换却换了 → 多花一次往返。所以这里的信号宁可放宽一点。
 */
const ROUTING_4XX: RegExp[] = [
  // —— 模型层面：这个站 / 这个分组没有这个模型
  /(分组|渠道|group|channel)[^\n]{0,40}(不支持|未开通|无可用|no\s*access|not\s*support)/i,
  /(不支持|未开通|不提供|无法提供|无可用)[^\n]{0,24}(模型|model)/i,
  /(模型|model)[^\n]{0,60}(不支持|未支持|未开通|不可用|not\s*supported|unsupported|not\s*available|unavailable|does\s*not\s*exist|not\s*exist|not\s*found|不存在|未找到|无此|没有)/i,
  /(更换|切换|换个|请换|swap|switch)[^\n]{0,16}(分组|渠道|模型|group|channel|model)/i,
  /\b(model_not_found|model_not_supported|invalid_model|unsupported_model|unknown_model|no_such_model)\b/i,
  /(无可用|没有可用|暂无可用|no\s*available)[^\n]{0,16}(渠道|通道|上游|线路|channel|upstream|provider|route)/i,
  /(渠道|通道|上游|线路)[^\n]{0,12}(不可用|已耗尽|全部失败|no\s*available)/i,
  // —— 端点层面：这个站不认这个接口
  /(接口|端点|endpoint|api)[^\n]{0,24}(已停用|停用|已下线|下线|禁用|不可用|disabled|deprecated|removed|no\s*longer)/i,
  /responses\s*api/i,
  /\/(v1\/)?responses\b/i,
  /(改用|请用|请使用|use|switch\s*to)[^\n]{0,24}\/(v1\/)?responses/i,
  /(不支持|does\s*not\s*support|not\s*support)[^\n]{0,24}(\/v1\/chat\/completions|chat\s*completions|\/v1\/completions)/i,
];

/**
 * 「**该站自己挂了**」的证据，但被包在 4xx 里返回。
 *
 * 实测（xingchi，2026-12-10）：模型明明可用、同一请求稍后重试就成功，却偶发
 * 返回 400 `{"error":{"message":"Upstream request failed"}}` —— 文本里没有一个字
 * 提到请求本身有问题。原先它被归为「调用方的问题」，于是**不换站直接回传**，
 * 用户拿到 400；而实际上另一个候选上游当时是好的。
 *
 * 这类「中转站把内部故障包成 4xx」的写法在实践中很常见（one-api / new-api
 * 系的中转尤其如此），所以单独识别出来当作可重试。
 *
 * 判据刻意保持收窄：只认**明确指向上游/服务自身**的字样。请求本身的问题
 * （messages 缺失、temperature 越界）不会说出「上游请求失败」「系统繁忙」
 * 这类话，所以不会被误伤。
 */
const UPSTREAM_SELF_FAILURE: RegExp[] = [
  // 实测命中的原文
  /upstream[\s_-]*(request[\s_-]*)?(fail(ed|ure)?|error|unavailable|timeout)/i,
  /(上游|后端)[^\n]{0,12}(请求)?[^\n]{0,8}(失败|出错|错误|异常|超时|不可用|无响应|拒绝)/,
  /(系统|服务|网关|服务器|接口)[^\n]{0,10}(繁忙|错误|异常|不可用|维护中|故障|开小差|过载)/,
  /(internal|server|gateway|service)[\s_-]*(error|failure|unavailable|exception|timeout|overload)/i,
  /bad\s*gateway|gateway\s*time[\s-]?out|upstream\s*connect[\s_-]*(error|timeout|refused)/i,
  // 「稍后重试」是瞬时故障的典型措辞；请求写错了不会这么说
  /(请|稍候|稍后)[^\n]{0,10}(稍后|稍候)?[^\n]{0,6}(重试|再试|重发)|try\s*again\s*later|please\s*(try|retry)\s*again/i,
  /\b(one_api|new_api|oneapi|newapi)[\s_-]*error\b/i,
];

export function upstreamSelfFailureEvidence(bodyText: string): string | undefined {
  if (!bodyText) return undefined;
  for (const re of UPSTREAM_SELF_FAILURE) {
    const m = re.exec(bodyText);
    if (m) return m[0].replace(/\s+/g, ' ').trim().slice(0, 80);
  }
  return undefined;
}

/** 在错误文本里找「这个站供不了」的证据，返回命中的原文片段。 */
export function routingEvidence(bodyText: string): string | undefined {
  if (!bodyText) return undefined;
  for (const re of ROUTING_4XX) {
    const m = re.exec(bodyText);
    if (m) return m[0].replace(/\s+/g, ' ').trim().slice(0, 80);
  }
  return undefined;
}

/** 错误文本是否在要求 Responses API。 */
export function wantsResponsesApi(bodyText: string): boolean {
  return /responses\s*api|\/(v1\/)?responses\b/i.test(bodyText);
}

/**
 * 「该站按客户端指纹放行」的证据。
 *
 * 实测报文：`This service only supports Codex CLI, Claude Code and Gemini CLI.`
 * 这类站不看 key 对不对，只看请求像不像它认可的客户端 —— 排查时很容易误判成
 * 「模型不对」或「key 失效」，所以单独识别出来给出提示。
 */
const CLIENT_GATE_RES: RegExp[] = [
  /only\s+support[s]?\s+[^\n]{0,60}(CLI|Codex|Claude|Gemini)/i,
  /(仅|只)支持[^\n]{0,24}(CLI|客户端|Codex|Claude|Gemini)/,
  /(请|需)使用[^\n]{0,16}(官方)?[^\n]{0,8}(客户端|CLI)/,
  /unsupported[_\s-]?(client|user[-_]?agent)/i,
  /(user[-_]?agent|客户端)[^\n]{0,30}(not\s*(allowed|supported)|invalid|blocked|forbidden|不(被)?允许|不支持)/i,
];

export function clientGateEvidence(bodyText: string): string | undefined {
  if (!bodyText) return undefined;
  for (const re of CLIENT_GATE_RES) {
    const m = re.exec(bodyText);
    if (m) return m[0].replace(/\s+/g, ' ').trim().slice(0, 70);
  }
  return undefined;
}

/** 协议 → 该模型实际打到的上游端点。 */
export function protocolPathFor(
  provider: { type: string; modelEndpoints?: Record<string, string> },
  model: string,
): string {
  const kind = provider.modelEndpoints?.[model] ?? provider.modelEndpoints?.['*'];
  const t = kind === 'chat' ? 'openai' : kind === 'responses' ? 'responses' : kind === 'messages' ? 'anthropic' : provider.type;
  if (t === 'anthropic') return '/v1/messages';
  if (t === 'responses') return '/v1/responses';
  return '/v1/chat/completions';
}

/**
 * 给「只放行特定客户端」这类失败配一句能照着做的提示。
 *
 * `onPath` 是本次实际打到的上游端点。带上它是因为这条报错有两种原因，
 * 而如果本来就走 /v1/messages 或 /v1/responses，那「换端点」这条根本不适用 ——
 * 对着已经换过端点的人再说一遍「试换端点」，只会让人怀疑工具在瞎猜。
 */
export function clientGateHint(bodyText: string, onPath?: string): string | undefined {
  const ev = clientGateEvidence(bodyText);
  if (!ev) return undefined;
  const head = `该站只放行特定客户端（识别到「${ev}」）。`;
  const ua =
    '网关会把客户端的 User-Agent 透传给上游，而面板「测试」没有 UA —— ' +
    '在该上游设一个 User-Agent 即可；用 Claude Code 直连时它自然就带上了。';

  if (onPath && /^\/v1\/(responses|messages)/.test(onPath)) {
    return `${head}本次已经走 ${onPath}，所以只剩客户端指纹这一种原因：${ua}`;
  }
  return (
    `${head}两种常见原因：① 端点不对 —— 这类客户端走 /v1/messages 或 /v1/responses，` +
    `而本次走的是 ${onPath ?? '/v1/chat/completions'}，先试把该模型的接口协议换掉；` +
    `② 客户端指纹 —— ${ua}`
  );
}

export type UpstreamVerdict =
  | { kind: 'retry'; reason: string }
  | { kind: 'client-error'; reason: string };

/**
 * 判断一个非 2xx 的上游响应该不该触发故障转移。
 *
 * 原则：**只对「换个上游可能就好」的错误转移**。
 * 400 多数时候是调用方自己的请求有问题，换站也一样坏，直接回传更快更可诊断；
 * 但只要有「这个站供不了」的证据（模型不在分组、端点已停用……），
 * 那本质就是路由问题，必须换站。
 */
export function classifyUpstreamFailure(status: number, bodyText: string): UpstreamVerdict {
  if (status === 429) return { kind: 'retry', reason: 'upstream 429 rate limited' };
  if (status === 401 || status === 403) {
    return { kind: 'retry', reason: `upstream ${status} auth rejected` };
  }
  if (status === 402) return { kind: 'retry', reason: 'upstream 402 insufficient balance' };
  if (status === 404) return { kind: 'retry', reason: 'upstream 404 (model/route missing)' };
  if (status === 408 || status === 504 || status === 524) {
    return { kind: 'retry', reason: `upstream ${status} timeout` };
  }
  if (status === 409 || status === 425 || status === 423) {
    return { kind: 'retry', reason: `upstream ${status}` };
  }
  if (status >= 500) return { kind: 'retry', reason: `upstream ${status}` };

  // 剩下的 4xx：先看有没有「这个站供不了」的证据，有就换站
  if (status >= 400 && status < 500) {
    const evidence = routingEvidence(bodyText);
    if (evidence) {
      return { kind: 'retry', reason: `这个站供不了：${evidence}` };
    }
    // 再看是不是「站自己挂了、只是被包成 4xx」。这类同样该换站 ——
    // 上游文本里没有一个字指向请求本身，把它算成调用方的错会让用户白丢一次请求。
    const selfFail = upstreamSelfFailureEvidence(bodyText);
    if (selfFail) {
      return { kind: 'retry', reason: `该站自身故障：${selfFail}` };
    }
  }
  return { kind: 'client-error', reason: `upstream ${status}` };
}

/* ------------------------------------------------------------------ *
 * 故障转移执行
 * ------------------------------------------------------------------ */

export type AttemptResult =
  /** 上游可用，响应可以立刻转发给客户端。 */
  | { kind: 'commit'; response: Response }
  /** 上游错误但属于调用方的问题，直接回传，不切换。 */
  | { kind: 'client-error'; response: Response; status: number }
  /** 该候选不可用，换下一个。 */
  | { kind: 'retry'; status?: number; error?: string };

export interface DispatchOptions {
  cfg: Config;
  limiters: LimiterRegistry;
  candidates: Candidate[];
  signal: AbortSignal;
  /** 发起一次上游请求。实现方负责超时、协议转换与响应体缓存策略。 */
  attempt: (candidate: Candidate, signal: AbortSignal) => Promise<AttemptResult>;
}

export interface DispatchOutcome {
  /** 有响应可以转发（可能是客户端错误）。 */
  response?: Response;
  candidate?: Candidate;
  failures: AttemptRecord[];
  /** 是否发生了故障转移。 */
  failedOver: boolean;
  error?: string;
}

export class AbortedError extends Error {
  constructor() {
    super('client aborted');
    this.name = 'AbortedError';
  }
}

export async function dispatch(opts: DispatchOptions): Promise<DispatchOutcome> {
  const { cfg, limiters, candidates, signal } = opts;
  const failures: AttemptRecord[] = [];
  let lastError: string | undefined;

  for (const cand of candidates) {
    if (signal.aborted) throw new AbortedError();

    const limiter = limiters.get(cand.provider.id, {
      concurrency: cand.provider.concurrency ?? cfg.defaults.concurrency,
      rpm: cand.provider.rpm,
      threshold: cfg.defaults.breakerThreshold,
      cooldownMs: cfg.defaults.breakerCooldownMs,
    });

    if (!limiter.breaker.allow()) {
      failures.push({
        provider: cand.provider.id,
        model: cand.model,
        outcome: 'failover',
        ms: 0,
        error: `circuit open (${limiter.breaker.consecutiveFailures} consecutive failures)`,
      });
      lastError = `provider ${cand.provider.id}: circuit breaker open`;
      continue;
    }

    const release = await limiter.sem.acquire(signal);
    const t0 = Date.now();
    try {
      await limiter.rate?.take(signal, 2000);
      const result = await opts.attempt(cand, signal);
      const ms = Date.now() - t0;

      if (result.kind === 'commit') {
        limiter.breaker.recordSuccess();
        return {
          response: result.response,
          candidate: cand,
          failures,
          failedOver: failures.length > 0,
        };
      }
      if (result.kind === 'client-error') {
        // 上游活着，只是这次请求本身有问题，不该惩罚它的健康度。
        limiter.breaker.recordSuccess();
        return {
          response: result.response,
          candidate: cand,
          failures,
          failedOver: failures.length > 0,
        };
      }
      limiter.breaker.recordFailure();
      failures.push({
        provider: cand.provider.id,
        model: cand.model,
        status: result.status,
        outcome: 'failover',
        ms,
        error: result.error,
      });
      lastError = `provider ${cand.provider.id}: ${result.error ?? `HTTP ${result.status}`}`;
    } catch (e) {
      const ms = Date.now() - t0;
      if (signal.aborted) throw new AbortedError();
      limiter.breaker.recordFailure();
      const msg = (e as Error)?.message ?? String(e);
      failures.push({
        provider: cand.provider.id,
        model: cand.model,
        outcome: 'failover',
        ms,
        error: msg,
      });
      lastError = `provider ${cand.provider.id}: ${msg}`;
    } finally {
      release();
    }
  }

  return {
    failures,
    failedOver: failures.length > 0,
    error: lastError ?? 'no candidates available',
  };
}

/* ------------------------------------------------------------------ *
 * 诊断辅助
 * ------------------------------------------------------------------ */

/**
 * 汇总所有**此刻真的能用**的模型名。
 *
 * 这是「收口」的对外投影：客户端 `GET /v1/models` 看到的就是这份清单。
 * 三条约束：
 *  1. **按 id 去重**。同一个模型常常同时挂在好几个中转上，不去重客户端下拉里
 *     就会出现多条一样的选项。
 *  2. **别名优先占位**。若某个别名恰好与某个上游声明的模型同名，客户端请求会走
 *     别名（resolveCandidates 先查路由），所以这里只列一条并标成别名。
 *  3. **不可用的不列**。别名背后的候选全被停用/删除时，它就该从清单里消失 ——
 *     列出来只会让用户在客户端里选到一个必然失败的模型。同样，只被停用上游
 *     声明的模型也不列。
 *
 * 判定口径必须与 resolveCandidates 一致，否则清单与实际路由能力会漂移。
 */
export interface AvailableModel {
  id: string;
  kind: 'alias' | 'model';
  /** 提供该模型的上游 id；别名不含上游（它背后是一整条路由）。 */
  owners: string[];
}

export function availableModels(cfg: Config): AvailableModel[] {
  const byId = new Map<string, AvailableModel>();

  for (const r of cfg.routes) {
    // 别名只在「至少还有一个能用的候选」时才出现
    const usable = candidateUsable(cfg, r.targets);
    if (usable.length === 0) continue;
    byId.set(r.alias, { id: r.alias, kind: 'alias', owners: usable });
  }

  for (const p of cfg.providers) {
    if (p.enabled === false) continue;
    for (const m of p.models ?? []) {
      const hit = byId.get(m);
      if (hit) {
        // 已被别名覆盖就保持别名形态；否则把上游归并进 owners
        if (hit.kind === 'model' && !hit.owners.includes(p.id)) hit.owners.push(p.id);
        continue;
      }
      byId.set(m, { id: m, kind: 'model', owners: [p.id] });
    }
  }

  return [...byId.values()];
}

/**
 * 从一组 target 里挑出此刻真能走的那些上游 id。
 *
 * 「能走」= 上游存在且未被停用。熔断是**临时**状态（冷却后会自己恢复），
 * 所以不据此把模型从清单里摘掉 —— 那样会出现「模型忽隐忽现」，
 * 比暂时不可用更难排查。这条口径必须与 resolveCandidates 保持一致。
 */
function candidateUsable(cfg: Config, targets: RouteTarget[]): string[] {
  const out: string[] = [];
  for (const t of targets) {
    const p = cfg.providers.find((x) => x.id === t.provider);
    if (!p || p.enabled === false) continue;
    if (!out.includes(p.id)) out.push(p.id);
  }
  return out;
}
