/**
 * 聚盒 (juhe) — HTTP 网关。
 *
 * 一个端口同时说两种协议：
 *   /v1/messages            等 → Anthropic 客户端（Claude Code / Anthropic SDK）
 *   /v1/chat/completions    等 → OpenAI 客户端（Cline / Cherry Studio / 各类 SDK）
 *   /v1/models  /health  /stats → 管理用
 *
 * 请求生命周期：
 *   鉴权 → 解析别名 → 选 adapter → 本地作答? → dispatch(带故障转移) → 转发
 *
 * 三条铁律在本文件中的落点：
 *   1. 透传：adapter.wrap 在同协议时返回原响应，这里只做逐字节写盘。
 *   2. 不重试已开流：dispatch 返回 commit 后立刻开写，此后任何错误只收尾不换站。
 *   3. 观测不改流：usage 计量挂在 tapSse 旁路上，计量失败不影响转发。
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { watch, type FSWatcher } from 'node:fs';
import { dirname } from 'node:path';
import type { AddressInfo } from 'node:net';

import type { AttemptRecord, Candidate, Config, GatewayKey, WireProtocol } from './types.ts';
import {
  configPath,
  configWarnings,
  expandEnv,
  loadConfig,
  makeCredential,
  resolvedProvider,
  saveConfig,
  validateConfig,
  verifyLogin,
} from './config.ts';
import { buildRedactor, collectSecrets, type Redactor } from './redact.ts';
import { LimiterRegistry } from './limit.ts';
import { createLog, readRequestLogs, type RequestLog, type StatsSnapshot } from './log.ts';
import { StreamMeter, errorMessageFromJson, usageFromJson } from './meter.ts';
import {
  AbortedError,
  availableModels,
  classifyUpstreamFailure,
  dispatch,
  clientGateHint,
  protocolPathFor,
  resolveCandidates,
  wantsResponsesApi,
  type AttemptResult,
} from './router.ts';
import { adapterForPath } from './adapters/index.ts';
import {
  handleAdmin,
  staticAsset,
  uiPage,
  type AdminApi,
  type AdminSnapshot,
  type TestOutcome,
} from './web.ts';
import { probeAll } from './probe.ts';
import {
  errorResponse,
  extractUpstreamMessage,
  forwardHeaders,
  jsonResponse,
  safeJson,
} from './adapters/shared.ts';
import { tapSse } from './sse.ts';

export interface ServerSnapshot extends StatsSnapshot {
  limiters: Record<string, unknown>;
}

export interface RunningServer {
  url: string;
  host: string;
  port: number;
  /** 换监听地址；失败时原监听保持不动。 */
  rebind(host: string, port: number): Promise<{ host: string; port: number; url: string }>;
  close(): Promise<void>;
  snapshot(): ServerSnapshot;
}

export interface ServeOptions {
  cfg: Config;
  host?: string;
  port?: number;
  /** 流式响应空闲多久后开始发保活注释。 */
  pingAfterMs?: number;
  /** 流式响应空闲多久后判定上游已死。 */
  idleTimeoutMs?: number;
  /** 是否监听配置文件改动并热重载（默认开）。 */
  watchConfig?: boolean;
  /** 控制台输出的去向（默认 stdout）。 */
  log?: (line: string) => void;
  /**
   * 请求日志的落盘目录（默认 `$JUHE_HOME/logs`）。
   *
   * 之所以留这个口子：`JUHE_HOME` 是模块加载时定死的常量，测试没法在运行期改，
   * 于是「断言请求确实写进了日志」这件事只能靠注入目录来做 —— 否则读的会是
   * 用户真实的 `~/.juhe/logs`，那是绝不能被测试碰的东西。
   */
  logDir?: string;
}

const MAX_BODY = 64 * 1024 * 1024;

function isRec(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** 网关认识的规范端点。 */
const KNOWN_ENDPOINTS = [
  '/v1/chat/completions',
  '/v1/messages/count_tokens',
  '/v1/completions',
  '/v1/embeddings',
  '/v1/responses',
  '/v1/messages',
  '/v1/models',
];

const segs = (p: string): string[] => p.split('/').filter((x) => x.length > 0);

/**
 * 把任意写法的请求路径归一成规范端点；认不出来就原样返回。
 *
 * 客户端写 base URL 的方式千奇百怪，与其让人去猜「我的 base 该写到哪一层」，
 * 不如把常见形态都归一。实测见过：
 *   base = http://host:28080            → /chat/completions        没有 /v1
 *   base = http://host:28080/v1         → /v1/chat/completions     正常
 *   base = http://host:28080/v1/        → /v1/v1/chat/completions  多一层
 *   base = http://host:28080/openai/v1  → /openai/v1/chat/...     带自定义前缀
 *   base = http://host:28080/anthropic  → /anthropic/v1/messages
 *
 * 匹配方式是**按路径段尾对齐**，不是字符串 endsWith —— 后者有天然歧义：
 * `/chat/completions` 也是 `/completions` 的后缀，用 endsWith 会让
 * `/v1/chat/completions` 被误判成 `/v1/completions`（实测撞过）。
 *
 * 只对已知端点做映射，不做全局猜前缀：拼错的路径（/chat/completion）
 * 必须继续报 404，否则会掩盖用户自己的错误。
 */
export function canonicalPath(raw: string): string {
  let p = raw.replace(/\/{2,}/g, '/');
  if (p.length > 1) p = p.replace(/\/+$/, '');
  if (p === '' || p === '/') return '/';

  // 管理接口、探活端点绝不参与归一，否则 /api/xxx 会被误认成上游端点
  if (p.startsWith('/api/') || p === '/health' || p === '/healthz' || p === '/stats') {
    return p;
  }

  // 折掉重复的 /v1 段：/v1/v1/chat/completions → /v1/chat/completions
  p = p.replace(/(?:\/v1)+(?=\/)/g, '/v1');
  if (KNOWN_ENDPOINTS.includes(p)) return p;

  const got = segs(p);
  const byLen = [...KNOWN_ENDPOINTS].sort((a, b) => segs(b).length - segs(a).length);

  // 尾对齐匹配，最具体的端点先试
  for (const ep of byLen) {
    const t = segs(ep);
    if (t.length <= got.length && t.join('/') === got.slice(got.length - t.length).join('/')) {
      return ep;
    }
  }

  // 再试「缺 /v1 的裸形态」：/chat/completions → /v1/chat/completions
  for (const ep of byLen) {
    const t = segs(ep);
    if (t[0] !== 'v1') continue;
    const bare = t.slice(1);
    if (bare.length <= got.length && bare.join('/') === got.slice(got.length - bare.length).join('/')) {
      return ep;
    }
  }

  return p;
}

const OPENAI_AMBIENT = new Set(['openai']);

/**
 * 取客户端 IP。
 *
 * 反代后面 socket 看到的是 127.0.0.1，所以要读 X-Forwarded-For 的第一跳；
 * 同时把 IPv6 映射写法（::ffff:127.0.0.1）归一成 IPv4 —— 否则同一台机器
 * 会以两种形式各记一条统计，看起来像两个用户。
 */
function clientIp(req: IncomingMessage): string {
  const xff = req.headers['x-forwarded-for'];
  const fromHeader = typeof xff === 'string' ? xff.split(',')[0]?.trim() : undefined;
  const raw = (fromHeader && fromHeader.length > 0 ? fromHeader : req.socket.remoteAddress) ?? '';
  const v4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(raw);
  return (v4 ? v4[1] : raw) || 'unknown';
}

/**
 * 判定入口协议。
 *
 * 铁律：**路径能定位协议时就只听路径的**。靠请求头猜协议非常危险 ——
 * 很多 OpenAI 客户端也用 `x-api-key` 而不是 `Authorization: Bearer`，
 * 一旦拿它当信号，那些客户端请求 `/v1/chat/completions` 就会被当成
 * Anthropic 协议处理，得到一个无法解析的响应体。
 *
 * 只有没有协议特征的路径（`/v1/models`、`/stats` 等）才退而看请求头。
 */
export function protocolForPath(path: string, req?: IncomingMessage): WireProtocol {
  if (path.startsWith('/v1/messages')) return 'anthropic';

  const adapter = adapterForPath(path);
  if (adapter) return adapter.id;

  if (req) {
    // Claude Code 每条请求都带 anthropic-version；这是比 x-api-key 可靠得多的信号。
    if (req.headers['anthropic-version'] !== undefined) return 'anthropic';
    const authz = req.headers.authorization;
    if (req.headers['x-api-key'] !== undefined && authz === undefined) return 'anthropic';
  }
  void OPENAI_AMBIENT;
  return 'openai';
}

/* ------------------------------------------------------------------ *
 * 鉴权
 * ------------------------------------------------------------------ */

function sha(s: string): Buffer {
  return createHash('sha256').update(s).digest();
}

function extractToken(req: IncomingMessage): string | undefined {
  const x = req.headers['x-api-key'];
  if (typeof x === 'string' && x.length > 0) return x;
  const authz = req.headers.authorization;
  if (typeof authz === 'string') {
    const m = /^Bearer\s+(.+)$/i.exec(authz.trim());
    if (m) return m[1]!.trim();
  }
  return undefined;
}

/**
 * 面板登录会话。
 *
 * 内存里存，不落盘：重启后重新登录即可，省掉一份需要保护的状态文件。
 * token 只从 Authorization/x-api-key 里认，和网关密钥走同一条提取路径。
 */
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const sessions = new Map<string, number>();

function issueSession(): string {
  const token = `sess_${randomBytes(24).toString('base64url')}`;
  sessions.set(token, Date.now() + SESSION_TTL_MS);
  return token;
}

function sessionValid(token: string): boolean {
  const exp = sessions.get(token);
  if (exp === undefined) return false;
  if (exp < Date.now()) {
    sessions.delete(token);
    return false;
  }
  return true;
}

function dropSession(token: string): void {
  sessions.delete(token);
}

/** 请求者的身份：网关密钥 / 已登录的面板管理员 / 匿名。 */
type Identity = GatewayKey | 'admin' | 'anonymous';

function authenticate(req: IncomingMessage, cfg: Config): Identity | undefined {
  if (cfg.auth === 'none') return 'anonymous';
  const token = extractToken(req);
  if (!token) return undefined;

  // 会话令牌先判：面板登录后走这条，与网关密钥互不干扰
  if (sessionValid(token)) return 'admin';

  const got = sha(token);
  for (const k of cfg.keys) {
    if (k.disabled) continue;
    if (timingSafeEqual(sha(k.key), got)) return k;
  }
  return undefined;
}

/** 模型白名单匹配，支持 `*` 通配。 */
function modelAllowed(key: Identity, model: string): boolean {
  // 面板管理员与匿名都没有模型限制 —— 管理员是配置者，不是调用方
  if (key === 'anonymous' || key === 'admin') return true;
  const allow = key.allow;
  if (!allow || allow.length === 0) return true;
  return allow.some((pat) => {
    if (pat === '*') return true;
    const re = new RegExp(`^${pat.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);
    return re.test(model);
  });
}

/* ------------------------------------------------------------------ *
 * 主体
 * ------------------------------------------------------------------ */

export async function startServer(opts: ServeOptions): Promise<RunningServer> {
  // cfg 有意用 let：配置文件热重载时整个替换引用，所有闭包立即看到新值。
  let cfg = opts.cfg;
  const say = opts.log ?? ((line: string) => process.stdout.write(`${line}\n`));
  const log = createLog(opts.logDir);
  const limiters = new LimiterRegistry();
  const pingAfterMs = opts.pingAfterMs ?? 15_000;
  const idleTimeoutMs = opts.idleTimeoutMs ?? 180_000;
  const sockets = new Set<import('node:net').Socket>();
  const bootedAt = Date.now();

  const host = opts.host ?? cfg.host;
  const port = opts.port ?? cfg.port;

  /** 留一份已生效配置的指纹，用以识别「配置文件的改动就是自己写的」。 */
  let appliedFingerprint = JSON.stringify(cfg);

  /**
   * 按当前配置构造脱敏器：把自家所有密钥（上游 apiKey / 网关 key / 凭据类请求头）
   * 作为字面量一并交出去，保证「我们知道的密钥」一定被盖住。
   */
  const makeRedactor = (c: Config): Redactor =>
    buildRedactor(collectSecrets(c.keys, c.providers, expandEnv));
  let redact: Redactor = makeRedactor(cfg);
  log.setRedactor(redact);

  /**
   * 校验 + 落盘 + 立即生效。
   *
   * Web 面板与热重载共走这一条路径 —— 所以「网页改的」与「手改文件」
   * 行为完全一致，不存在两套生效逻辑。校验不过就一概不写。
   */
  function applyConfig(next: Config): { ok: boolean; errors: string[]; warnings: string[] } {
    const problems = validateConfig(next);
    if (problems.length > 0) return { ok: false, errors: problems, warnings: [] };
    try {
      saveConfig(next);
    } catch (e) {
      return { ok: false, errors: [`写入配置文件失败：${(e as Error).message}`], warnings: [] };
    }
    cfg = next;
    appliedFingerprint = JSON.stringify(next);
    redact = makeRedactor(next);
    log.setRedactor(redact);
    return { ok: true, errors: [], warnings: configWarnings(next) };
  }

  // listen 之后才知道真实端口（port=0 时尤其重要），先给个占位。
  let boundAddress = { host, port };

  /* ---------------- 「这个站能不能出这个模型」实测 ---------------- */

  /** 实测统一走 chat/completions 入口，于是三种上游协议都会被真实转一遍。 */
  const TEST_PATH = '/v1/chat/completions';

  /** 读流的前若干字节，直到满足条件 / 超时 / 到达上限。 */
  async function readHead(
    stream: ReadableStream<Uint8Array>,
    done: (text: string) => boolean,
    maxBytes = 8192,
    maxMs = 10_000,
  ): Promise<string> {
    const reader = stream.getReader();
    const dec = new TextDecoder();
    let out = '';
    const deadline = Date.now() + maxMs;
    try {
      while (out.length < maxBytes && Date.now() < deadline) {
        const { done: eof, value } = await reader.read();
        if (eof) break;
        out += dec.decode(value, { stream: true });
        if (done(out)) break;
      }
    } catch {
      /* 断流也要把已收到的内容留下 */
    } finally {
      reader.cancel().catch(() => undefined);
    }
    return out;
  }

  /**
   * 把一段 chat 协议的 SSE 文本里所有内容分片拼起来。
   *
   * 只取第一段是不够的 —— 上游常常把一句话切成好几段推，只显示首段
   * 会让人以为它只吐了一个词。
   */
  function collectChatText(sseText: string): string {
    const parts: string[] = [];
    for (const block of sseText.split('\n\n')) {
      for (const line of block.split('\n')) {
        if (!line.startsWith('data:')) continue;
        const raw = line.slice(5).trim();
        if (raw === '' || raw === '[DONE]') continue;
        try {
          const obj = JSON.parse(raw) as {
            choices?: Array<{ delta?: { content?: unknown } }>;
          };
          const c = obj.choices?.[0]?.delta?.content;
          if (typeof c === 'string' && c.length > 0) parts.push(c);
        } catch {
          /* 分片本身不完整，跳过 */
        }
      }
    }
    return parts.join('');
  }

  async function testCandidate(req: {
    provider: string;
    model: string;
    stream?: boolean;
  }): Promise<TestOutcome> {
    const t0 = Date.now();
    const stream = req.stream === true;
    const raw = cfg.providers.find((p) => p.id === req.provider);
    if (!raw) {
      return {
        provider: req.provider,
        model: req.model,
        ok: false,
        ms: 0,
        error: `没有这个上游：${req.provider}`,
      };
    }
    if (raw.enabled === false) {
      return {
        provider: req.provider,
        model: req.model,
        ok: false,
        ms: 0,
        error: '这个上游已被停用',
      };
    }

    const provider = resolvedProvider(raw);
    const adapter = adapterForPath(TEST_PATH);
    /** 失败时补一句能照做的提示（比如「该站只放行特定客户端」）。 */
    const withHint = (o: TestOutcome): TestOutcome => {
      // 带上实际打到的上游端点：如果本来就走 responses/messages，
      // 提示就不该再劝人「换个端点」，那样只会让人怀疑工具在瞎猜。
      const hint = o.error
        ? clientGateHint(o.error, protocolPathFor(provider, req.model))
        : undefined;
      return hint ? { ...o, hint } : o;
    };

    const finish = (o: TestOutcome): TestOutcome => {
      log.request({
        ts: t0,
        path: '/api/test',
        alias: req.model,
        provider: o.provider,
        model: o.model,
        status: o.ok ? (o.status ?? 200) : (o.status ?? 0),
        ms: o.ms,
        stream,
        attempts: 1,
        ...(o.usage ? { usage: o.usage } : {}),
        ...(o.error ? { error: o.error } : {}),
      });
      // 所有出口都从这里走，所以在这里统一补提示最不容易漏
      return withHint(o);
    };

    if (!adapter) {
      return finish({ provider: provider.id, model: req.model, ok: false, ms: 0, error: '没有可用适配器' });
    }

    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), provider.timeoutMs ?? cfg.defaults.timeoutMs);

    try {
      const built = adapter.build({
        protocol: 'openai',
        path: TEST_PATH,
        method: 'POST',
        // 最小但合法的请求：只要能吐出一个 token 就算通
        body: {
          model: req.model,
          messages: [{ role: 'user', content: 'ping' }],
          max_tokens: 16,
          stream,
        },
        headers: new Headers(),
        stream,
        provider,
        model: req.model,
        signal: ctl.signal,
      });

      const res = await fetch(built.url, {
        method: built.method,
        headers: built.headers,
        body: built.body,
        signal: ctl.signal,
      });

      const ct = res.headers.get('content-type') ?? '';
      // 中转站挂掉时最常见的表现：200 + HTML 错误页
      if (/text\/html/i.test(ct)) {
        await res.body?.cancel().catch(() => undefined);
        return finish({
          provider: provider.id,
          model: req.model,
          ok: false,
          status: res.status,
          ms: Date.now() - t0,
          error: redact('上游返回了 HTML 而不是 JSON/SSE（中转站可能已宕机或欠费）'),
        });
      }

      const wrapped = await adapter.wrap(res, {
        protocol: 'openai',
        path: TEST_PATH,
        stream,
        provider,
        alias: req.model,
        model: req.model,
      });
      const status = wrapped.status;
      const wct = wrapped.headers.get('content-type') ?? '';

      if (status < 200 || status >= 300) {
        const text = await wrapped.text().catch(() => '');
        const msg = extractUpstreamMessage(status, text, wct);
        return finish({
          provider: provider.id,
          model: req.model,
          ok: false,
          status,
          ms: Date.now() - t0,
          error: redact(msg),
        });
      }

      if (stream) {
        if (!wrapped.body) {
          return finish({ provider: provider.id, model: req.model, ok: false, status, ms: Date.now() - t0, error: '上游返回了空响应体' });
        }
        if (!/text\/event-stream/i.test(wct)) {
          const text = await wrapped.text().catch(() => '');
          return finish({
            provider: provider.id,
            model: req.model,
            ok: false,
            status,
            ms: Date.now() - t0,
            error: redact(`请求了流式但上游回的是「${wct || '未知类型'}」：${text.trim().slice(0, 120)}`),
          });
        }
        // 一直读到收尾或上限，好把完整的一段话拼出来
        const head = await readHead(wrapped.body, (t) => t.includes('[DONE]'), 4096, 10_000);
        if (!/data:/.test(head)) {
          return finish({ provider: provider.id, model: req.model, ok: false, status, ms: Date.now() - t0, error: '流里有 data: 但没有任何分片' });
        }
        const text = collectChatText(head);
        return finish({
          provider: provider.id,
          model: req.model,
          ok: true,
          status,
          ms: Date.now() - t0,
          sample: text ? redact(text).slice(0, 160) : '(流已建立，但没有产出文本)',
        });
      }

      const text = await wrapped.text().catch(() => '');
      const parsed = safeJson(text);
      if (parsed === undefined) {
        return finish({
          provider: provider.id,
          model: req.model,
          ok: false,
          status,
          ms: Date.now() - t0,
          error: redact(`上游返回了非 JSON 内容（${wct || '未知类型'}）：${text.trim().slice(0, 120)}`),
        });
      }
      const inBody = errorMessageFromJson(parsed);
      if (inBody) {
        return finish({ provider: provider.id, model: req.model, ok: false, status, ms: Date.now() - t0, error: redact(`HTTP 200 但体内是错误：${inBody}`) });
      }

      const obj = parsed as {
        choices?: Array<{ message?: { content?: unknown } }>;
        usage?: unknown;
      };
      const content = obj.choices?.[0]?.message?.content;
      const sample = typeof content === 'string' ? content : '';
      const usage = usageFromJson('openai', parsed);

      return finish({
        provider: provider.id,
        model: req.model,
        ok: true,
        status,
        ms: Date.now() - t0,
        sample: redact(sample).slice(0, 120) || '(成功，但内容为空)',
        ...(usage ? { usage } : {}),
      });
    } catch (e) {
      const ms = Date.now() - t0;
      const why = ctl.signal.aborted ? '超时' : describeFetchError(e);
      return finish({ provider: provider.id, model: req.model, ok: false, ms, error: redact(why) });
    } finally {
      clearTimeout(timer);
    }
  }

  const adminApi: AdminApi = {
    getConfig: () => cfg,
    applyConfig,
    snapshot: (): AdminSnapshot => ({
      ...log.snapshot(),
      limiters: limiters.snapshot(),
      bind: { host: boundAddress.address, port: boundAddress.port },
    }),
    probe: (only) => probeAll(cfg.providers, only, redact),
    rebind: (h, p) => rebind(h, p),
    test: testCandidate,
    logs: (n) => readRequestLogs(7).slice(-n),
  };

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const startedAt = Date.now();
    const rawPath = (req.url ?? '/').split('?')[0] ?? '/';
    // 自适应客户端各种 base URL 写法；认不出来就原样用
    const path = canonicalPath(rawPath);
    const protocol = protocolForPath(path, req);

    res.setHeader('access-control-allow-origin', '*');
    res.setHeader('access-control-allow-headers', '*');
    res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');

    if (req.method === 'OPTIONS') {
      res.writeHead(204).end();
      return;
    }

    // ---- 无需鉴权：只暴露计数，不含任何上游文本 ----
    if (path === '/health' || path === '/healthz') {
      sendJson(res, 200, {
        ok: true,
        name: 'juhe',
        version: '0.1.0',
        uptimeMs: Date.now() - bootedAt,
        providers: cfg.providers.filter((p) => p.enabled !== false).length,
        routes: cfg.routes.length,
        auth: cfg.auth,
      });
      return;
    }
    // ---- Web 面板外壳与图标（故意不鉴权） ----
    // 浏览器取 favicon 不会带我们的自定义鉴权头，所以图标必须对外开放；
    // 它只是个图片，没有信息量。
    if (req.method === 'GET' || req.method === 'HEAD') {
      if (path === '/' || path === '/ui' || path === '/panel') {
        await sendResponse(res, uiPage(), { protocol: 'openai' });
        return;
      }
      const asset = staticAsset(path);
      if (asset) {
        await sendResponse(res, asset, { protocol: 'openai' });
        return;
      }
    }

    // ---- 登录 / 登出（登录本身当然不能要求已登录） ----
    if (path === '/api/login' && req.method === 'POST') {
      const raw = await readBody(req).catch(() => undefined);
      if (raw === undefined) {
        sendJson(res, 413, { ok: false, error: '请求体过大' });
        return;
      }
      let cred: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(raw.toString('utf8') || '{}');
        if (parsed && typeof parsed === 'object') cred = parsed as Record<string, unknown>;
      } catch {
        sendJson(res, 400, { ok: false, error: '请求体不是合法 JSON' });
        return;
      }
      const username = typeof cred.username === 'string' ? cred.username : '';
      const password = typeof cred.password === 'string' ? cred.password : '';
      const pw = Buffer.from(password);
      if (pw.length > 512) {
        sendJson(res, 413, { ok: false, error: '密码过长' });
        return;
      }
      if (!verifyLogin(cfg, username, password)) {
        // 统一话术：不告诉对方到底是账号错还是密码错
        sendJson(res, 401, { ok: false, error: '账号或密码不正确' });
        return;
      }
      sendJson(res, 200, {
        ok: true,
        token: issueSession(),
        username,
        expiresInMs: SESSION_TTL_MS,
      });
      return;
    }

    if (path === '/api/logout' && req.method === 'POST') {
      const t = extractToken(req);
      if (t) dropSession(t);
      sendJson(res, 200, { ok: true });
      return;
    }

    // ---- 鉴权 ----
    const key = authenticate(req, cfg);
    if (key === undefined) {
      const r = errorResponse(401, '网关密钥无效或缺失（x-api-key / Authorization: Bearer）', protocol);
      await sendResponse(res, r, { protocol });
      return;
    }

    // /stats 与 /api/* 同权限：它带出按上游聚合的用量与 lastError，
    // 而 lastError 是上游文本，不能对未鉴权的人开放。
    if (path === '/stats') {
      sendJson(res, 200, { ...log.snapshot(), limiters: limiters.snapshot() });
      return;
    }

    // ---- Web 管理 API ----
    if (path === '/api' || path.startsWith('/api/')) {
      let adminBody: unknown;
      if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'DELETE') {
        const rawApi = await readBody(req).catch(() => undefined);
        if (rawApi === undefined) {
          await sendResponse(res, errorResponse(413, '请求体过大', 'openai'), { protocol: 'openai' });
          return;
        }
        if (rawApi.length > 0) {
          try {
            adminBody = JSON.parse(rawApi.toString('utf8'));
          } catch {
            await sendResponse(res, errorResponse(400, '请求体不是合法 JSON', 'openai'), {
              protocol: 'openai',
            });
            return;
          }
        }
      }
      const adminRes = await handleAdmin({
        method: req.method ?? 'GET',
        path,
        query: new URL(req.url ?? '/', 'http://localhost').searchParams,
        body: adminBody,
        api: adminApi,
      });
      await sendResponse(res, adminRes, { protocol: 'openai' });
      return;
    }

    // ---- /v1/models：本地合成（必须在 adapter 查找之前，因为 models 不是 adapter 路径） ----
    if (path === '/v1/models' && (req.method === 'GET' || req.method === 'HEAD')) {
      await sendResponse(res, modelsResponse(cfg, protocol, key), { protocol });
      return;
    }

    // ---- 选 adapter ----
    const adapter = adapterForPath(path);
    if (!adapter) {
      // 未知端点**必须也写日志**。以前这条分支直接返回，什么记录都不留 ——
      // 客户端报「404 未知端点 /chat/completions」时，用户在自己的
      // `juhe logs` 里什么都看不到，根本没法自查是哪个客户端、打的什么路径。
      // 原始路径一并记下：归一化后认不出来的，往往问题就出在原始写法上。
      log.request({
        ts: startedAt,
        // 记**原始**路径：404 场景下客户端到底发了什么才是最关键的线索。
        // 归一后仍认不出来时，问题几乎总出在原始写法上。
        path: rawPath,
        alias: '',
        provider: '',
        model: '',
        status: 404,
        ms: Date.now() - startedAt,
        stream: false,
        client: key === 'anonymous' ? undefined : key === 'admin' ? 'admin' : key.name,
        ip: clientIp(req),
        attempts: 0,
        error: `未知端点 ${rawPath}${rawPath === path ? '' : `（归一后 ${path}）`}`,
      });
      await sendResponse(
        res,
        errorResponse(404, unknownEndpointMessage(rawPath, path), protocol),
        { protocol },
      );
      return;
    }

    if (req.method !== 'POST') {
      await sendResponse(
        res,
        errorResponse(405, `${path} 只支持 POST`, protocol),
        { protocol },
      );
      return;
    }

    // ---- 读 body ----
    let raw: Buffer;
    try {
      raw = await readBody(req);
    } catch (e) {
      await sendResponse(res, errorResponse(413, (e as Error).message, protocol), { protocol });
      return;
    }

    let body: unknown;
    if (raw.length > 0) {
      try {
        body = JSON.parse(raw.toString('utf8'));
      } catch {
        await sendResponse(
          res,
          errorResponse(400, '请求体不是合法 JSON', protocol),
          { protocol },
        );
        return;
      }
    }
    if (!isRec(body)) {
      await sendResponse(res, errorResponse(400, '请求体必须是 JSON 对象', protocol), { protocol });
      return;
    }

    const requestedModel = typeof body.model === 'string' ? body.model.trim() : '';
    const wantsStream = body.stream === true;

    // ---- 解析别名 ----
    const candidates = resolveCandidates(cfg, requestedModel);
    if (!candidates || candidates.length === 0) {
      await sendResponse(
        res,
        errorResponse(404, modelNotFoundMessage(cfg, requestedModel), protocol),
        { protocol },
      );
      return;
    }
    if (!modelAllowed(key, requestedModel)) {
      await sendResponse(
        res,
        errorResponse(403, `当前密钥无权使用模型 '${requestedModel}'`, protocol),
        { protocol },
      );
      return;
    }

    // ---- 客户端断连 → 中止上游 ----
    const clientAbort = new AbortController();
    const onClose = (): void => {
      if (!res.writableEnded) clientAbort.abort();
    };
    res.on('close', onClose);

    const entry: RequestLog = {
      ts: startedAt,
      path,
      alias: requestedModel,
      provider: '',
      model: '',
      status: 0,
      ms: 0,
      stream: wantsStream,
      client: key === 'anonymous' ? undefined : key === 'admin' ? 'admin' : key.name,
      ip: clientIp(req),
      attempts: 0,
      reqBytes: raw.length,
    };

    try {
      // ---- 本地作答（例如 count_tokens 的估算） ----
      if (adapter.local) {
        const localCtx = {
          protocol,
          path,
          method: req.method ?? 'POST',
          body,
          headers: toHeaders(req),
          stream: wantsStream,
          provider: candidates[0]!.provider,
          model: candidates[0]!.model,
          signal: clientAbort.signal,
        };
        const localRes = adapter.local(localCtx, candidates.map((c) => c.provider));
        if (localRes) {
          entry.provider = 'local';
          entry.model = requestedModel;
          entry.status = localRes.status;
          await sendResponse(res, localRes, { protocol });
          return;
        }
      }

      // ---- dispatch：带故障转移 ----
      const outcome = await dispatch({
        cfg,
        limiters,
        candidates,
        signal: clientAbort.signal,
        attempt: (cand, signal) =>
          attemptUpstream({
            cfg,
            redact,
            adapter,
            req,
            path,
            protocol,
            body,
            stream: wantsStream,
            cand,
            signal,
          }),
      });

      entry.attempts = outcome.failures.length + (outcome.response ? 1 : 0);
      if (outcome.failures.length > 0) entry.failures = outcome.failures;
      entry.provider = outcome.candidate?.provider.id ?? candidates[0]!.provider.id;
      entry.model = outcome.candidate?.model ?? candidates[0]!.model;

      if (!outcome.response) {
        entry.status = 502;
        entry.error = outcome.error;
        entry.ms = Date.now() - startedAt;
        await sendResponse(
          res,
          errorResponse(502, redact(summarizeFailures(requestedModel, outcome.failures, cfg)), protocol),
          { protocol },
        );
        return;
      }

      entry.status = outcome.response.status;
      await sendResponse(res, outcome.response, {
        protocol,
        stream: wantsStream,
        pingAfterMs,
        idleTimeoutMs,
        signal: clientAbort.signal,
        onUsage: (u) => {
          entry.usage = u;
        },
      });
    } catch (e) {
      if (e instanceof AbortedError || clientAbort.signal.aborted) {
        entry.status = 499;
        entry.error = 'client aborted';
        return;
      }
      entry.status = 500;
      entry.error = (e as Error).message;
      if (!res.headersSent) {
        await sendResponse(res, errorResponse(500, redact((e as Error).message), protocol), { protocol });
      } else {
        res.end();
      }
    } finally {
      res.off('close', onClose);
      entry.ms = Date.now() - startedAt;
      if (entry.status !== 499) log.request(entry);
    }
  }

  /** 请求处理器。rebind 时新 server 复用它，所以换端口不影响任何行为。 */
  const requestHandler = (req: IncomingMessage, res: ServerResponse): void => {
    sockets.add(res.socket);
    handle(req, res).catch((e: unknown) => {
      try {
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: String((e as Error)?.message ?? e) } }));
        } else {
          res.end();
        }
      } catch {
        /* ignore */
      }
    });
  };

  /** 在一个地址上听；失败时抛错，且不留半死的 server。 */
  async function bind(h: string, p: number): Promise<ReturnType<typeof createServer>> {
    const srv = createServer(requestHandler);
    try {
      await new Promise<void>((resolve, reject) => {
        srv.once('error', reject);
        srv.listen(p, h, () => {
          srv.off('error', reject);
          resolve();
        });
      });
    } catch (e) {
      srv.close();
      throw e;
    }
    return srv;
  }

  let server = await bind(host, port);

  const addr = server.address() as AddressInfo;
  boundAddress = { host: addr.address, port: addr.port };
  const displayHost = addr.address === '::' || addr.address === '0.0.0.0' ? '127.0.0.1' : addr.address;
  const url = `http://${displayHost}:${addr.port}`;
  say(`聚盒 listening on http://${addr.address}:${addr.port}`);

  // ---- 配置热重载 ----
  // 调路由/换成上游时不该被迫重启服务，尤其是编辑器已经连在上面的时候。
  // 注意：并发与 RPM 上限缓存在 LimiterRegistry 里，改这两项仍需重启才生效。
  let watcher: FSWatcher | undefined;
  if (opts.watchConfig !== false) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // 监视目录而非文件：saveConfig 用 rename 原子替换，直接 watch 文件会失效。
      watcher = watch(dirname(configPath()), { persistent: false }, (_ev, filename) => {
        if (filename && String(filename) !== 'config.json') return;
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          try {
            const next = loadConfig();
            // Web 面板改配置时会先自己 applyConfig 并记下指纹；
            // 监视器随后被同一份内容触发，这里跳过，避免重复播报。
            const fingerprint = JSON.stringify(next);
            if (fingerprint === appliedFingerprint) return;
            const problems = validateConfig(next);
            if (problems.length > 0) {
              say(`聚盒 配置未生效：${problems[0]}`);
              return;
            }
            cfg = next;
            appliedFingerprint = fingerprint;
            redact = makeRedactor(next);
            log.setRedactor(redact);
            say(
              `聚盒 已重载配置（${next.providers.length} 个上游 / ${next.routes.length} 条路由）`,
            );
          } catch (e) {
            say(`聚盒 配置重载失败：${(e as Error).message}`);
          }
        }, 250);
      });
      watcher.on('error', () => undefined);
    } catch {
      /* 只读文件系统或不可 watch 的环境：静默降级，不影响服务 */
      watcher = undefined;
    }
  }

  /**
   * 换监听地址/端口。
   *
   * 顺序是**先绑新地址，成功了才放掉旧的** —— 这样新端口被占用时
   * 服务照旧在原端口活着，不会落得「新旧都没有」的结果。
   *
   * 旧 server 不是立刻 close：当前这个请求的响应还在它的 socket 上没发完。
   * 延迟关闭 + 主动断开残留连接，用户那边能正常收到「已切换」的响应。
   */
  async function rebind(nextHost: string, nextPort: number): Promise<{ host: string; port: number; url: string }> {
    const prev = server;
    const next = await bind(nextHost, nextPort);
    const na = next.address() as AddressInfo;
    server = next;
    boundAddress = { host: na.address, port: na.port };
    const dh = na.address === '::' || na.address === '0.0.0.0' ? '127.0.0.1' : na.address;
    const nextUrl = `http://${dh}:${na.port}`;

    const stale = new Set(sockets);
    sockets.clear();
    // 给当前响应留出写回的时间，再收掉旧监听与残留连接
    setTimeout(() => {
      prev.close(() => undefined);
      for (const sock of stale) sock.destroy();
    }, 400).unref?.();

    return { host: na.address, port: na.port, url: nextUrl };
  }

  return {
    url,
    host: addr.address,
    port: addr.port,
    rebind,
    snapshot: () => ({ ...log.snapshot(), limiters: limiters.snapshot() }),
    async close() {
      watcher?.close();
      log.close();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        for (const s of sockets) s.destroy();
        sockets.clear();
      });
    },
  };
}

/* ------------------------------------------------------------------ *
 * 单次上游尝试
 * ------------------------------------------------------------------ */

interface AttemptArgs {
  cfg: Config;
  /** 脱敏器：上游错误文本可能回显密钥，一切要往外走的字符串都得先过它。 */
  redact: Redactor;
  adapter: NonNullable<ReturnType<typeof adapterForPath>>;
  req: IncomingMessage;
  path: string;
  protocol: WireProtocol;
  body: Record<string, unknown>;
  stream: boolean;
  cand: Candidate;
  signal: AbortSignal;
}

async function attemptUpstream(a: AttemptArgs): Promise<AttemptResult> {
  const { cand, adapter, protocol, stream, redact } = a;
  const provider = cand.provider;
  const timeoutMs = provider.timeoutMs ?? a.cfg.defaults.timeoutMs;

  const built = adapter.build({
    protocol,
    path: a.path,
    method: a.req.method ?? 'POST',
    body: a.body,
    headers: toHeaders(a.req),
    stream,
    provider,
    model: cand.model,
    signal: a.signal,
  });

  const attemptCtl = new AbortController();
  const timer = setTimeout(() => attemptCtl.abort(), timeoutMs);
  const signal = AbortSignal.any([a.signal, attemptCtl.signal]);

  const wrapCtx = {
    protocol,
    path: a.path,
    stream,
    provider,
    alias: typeof a.body.model === 'string' ? a.body.model : cand.model,
    model: cand.model,
  };

  const clearTimer = (): void => clearTimeout(timer);

  let upstream: Response;
  try {
    upstream = await fetch(built.url, {
      method: built.method,
      headers: built.headers,
      body: built.body,
      signal,
      redirect: 'follow',
    });
  } catch (e) {
    clearTimer();
    if (a.signal.aborted) throw e;
    const timedOut = attemptCtl.signal.aborted;
    return {
      kind: 'retry',
      error: timedOut
        ? `timeout after ${timeoutMs}ms (no response)`
        : describeFetchError(e),
    };
  }

  // ---- 非 2xx ----
  if (upstream.status < 200 || upstream.status >= 300) {
    clearTimer();
    const text = await upstream.text().catch(() => '');
    const verdict = classifyUpstreamFailure(upstream.status, text);
    const ct = upstream.headers.get('content-type') ?? '';
    const message = extractUpstreamMessage(upstream.status, text, ct);
    if (verdict.kind === 'retry') {
      return { kind: 'retry', status: upstream.status, error: redact(`${verdict.reason}: ${message}`) };
    }
    // 调用方自己的问题：按入口协议回传，不切换。
    // 这里必须脱敏 —— 上游 401/403 的响应体经常把收到的密钥原样回显，
    // 原样转发等于把密钥写进用户的 IDE 日志与 issue。
    const safe = redact(text);
    let body = safe;
    if (safe !== text && safeJson(safe) === undefined) {
      // 脱敏把 JSON 结构弄坏了（理论上只可能在密钥含引号时发生）：
      // 退化成只含 message 的合法错误体，宁可少点信息也不给出坏 JSON。
      body = JSON.stringify({ error: { message: redact(message), type: 'api_error' } });
    }
    const echoed = new Response(body, {
      status: upstream.status,
      headers: { 'content-type': ct || 'application/json' },
    });
    return {
      kind: 'client-error',
      status: upstream.status,
      response: await adapter.wrap(echoed, wrapCtx),
    };
  }

  const ct = upstream.headers.get('content-type') ?? '';

  // ---- 中转站经典故障：200 但内容是 HTML 网关错误页 ----
  if (/text\/html/i.test(ct)) {
    clearTimer();
    await upstream.body?.cancel().catch(() => undefined);
    return {
      kind: 'retry',
      status: upstream.status,
      error: 'upstream returned HTML instead of JSON/SSE（中转站很可能已宕机或欠费）',
    };
  }

  // ---- 请求了流式却回了 JSON ----
  if (stream && !/text\/event-stream/i.test(ct)) {
    clearTimer();
    const text = await upstream.text().catch(() => '');
    const parsed = safeJson(text);
    const errMsg = errorMessageFromJson(parsed);
    if (errMsg) {
      return { kind: 'retry', status: 200, error: redact(`HTTP 200 但体内是错误：${errMsg}`) };
    }
    if (parsed === undefined) {
      return {
        kind: 'retry',
        status: 200,
        error: redact(`HTTP 200 但内容无法解析（${ct || 'unknown'}）`),
      };
    }
    const rebuilt = new Response(text, {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
    const wrapped = await adapter.wrap(rebuilt, wrapCtx);
    return { kind: 'commit', response: wrapped };
  }

  // ---- 非流式：整体缓冲，这样传输中途失败也还能换站 ----
  if (!stream) {
    let text: string;
    try {
      text = await upstream.text();
    } catch (e) {
      clearTimer();
      if (a.signal.aborted) throw e;
      return {
        kind: 'retry',
        error: attemptCtl.signal.aborted
          ? `timeout after ${timeoutMs}ms (body)`
          : redact(`body read failed: ${(e as Error).message}`),
      };
    }
    clearTimer();
    const parsed = safeJson(text);
    const errMsg = errorMessageFromJson(parsed);
    if (errMsg) return { kind: 'retry', status: 200, error: `HTTP 200 但体内是错误：${errMsg}` };
    if (parsed === undefined) {
      return {
        kind: 'retry',
        status: 200,
        error: redact(`HTTP 200 但内容无法解析（${ct || 'unknown'}）：${text.trim().slice(0, 160)}`),
      };
    }
    const rebuilt = new Response(text, {
      status: upstream.status,
      headers: { 'content-type': ct || 'application/json' },
    });
    return { kind: 'commit', response: await adapter.wrap(rebuilt, wrapCtx) };
  }

  // ---- 流式：确认拿到 SSE 头即提交，此后绝不换站 ----
  clearTimer();
  if (!upstream.body) {
    return { kind: 'retry', status: upstream.status, error: 'upstream returned empty body' };
  }
  return { kind: 'commit', response: await adapter.wrap(upstream, wrapCtx) };
}

function describeFetchError(e: unknown): string {
  const err = e as { name?: string; message?: string; cause?: { code?: string; message?: string } };
  const cause = err?.cause;
  const code = cause?.code ?? '';
  const msg = cause?.message ?? err?.message ?? String(e);
  if (/ENOTFOUND|EAI_AGAIN/.test(code)) return `DNS 解析失败 (${code})`;
  if (/ECONNREFUSED/.test(code)) return `连接被拒绝 (${code})`;
  if (/ECONNRESET|EPIPE/.test(code)) return `连接被重置 (${code})`;
  if (/CERT|TLS|SSL/.test(code)) return `TLS 握手失败 (${code})`;
  if (err?.name === 'TimeoutError') return '请求超时';
  return code ? `${code}: ${msg}` : msg;
}

/* ------------------------------------------------------------------ *
 * 响应写出
 * ------------------------------------------------------------------ */

interface SendOptions {
  protocol: WireProtocol;
  stream?: boolean;
  pingAfterMs?: number;
  idleTimeoutMs?: number;
  signal?: AbortSignal;
  onUsage?: (u: import('./types.ts').Usage) => void;
}

async function sendResponse(
  res: ServerResponse,
  response: Response,
  opts: SendOptions,
): Promise<void> {
  const headers = forwardHeaders(response);
  const ct = headers['content-type'] ?? '';
  const isSse = /text\/event-stream/i.test(ct);

  // 二进制（favicon 等）必须原样走字节，绝不能用 text() —— 那会按 UTF-8 解码把图弄坏。
  if (/^(image|font|audio|video)\//i.test(ct) || /application\/octet-stream/i.test(ct)) {
    const buf = Buffer.from(await response.arrayBuffer());
    headers['content-length'] = String(buf.length);
    res.writeHead(response.status, headers);
    res.end(buf);
    return;
  }

  if (!isSse) {
    // 非流式：整体读出，顺便计量
    const text = await response.text();
    if (opts.onUsage) {
      const usage = usageFromJson(opts.protocol, safeJson(text));
      if (usage) opts.onUsage(usage);
    }
    const buf = Buffer.from(text, 'utf8');
    headers['content-length'] = String(buf.length);
    res.writeHead(response.status, headers);
    res.end(buf);
    return;
  }

  res.writeHead(response.status, headers);
  res.flushHeaders?.();

  if (!response.body) {
    res.end();
    return;
  }

  const meter = new StreamMeter(opts.protocol);
  const tapped = tapSse(response.body, (c) => meter.onChunk(c));
  const reader = tapped.getReader();

  let lastActivity = Date.now();
  let finished = false;
  const watchdog = setInterval(() => {
    if (finished) return;
    const idle = Date.now() - lastActivity;
    if (idle > (opts.idleTimeoutMs ?? 180_000)) {
      // 上游已死，发一个协议正确的错误事件再收尾
      try {
        res.write(
          opts.protocol === 'anthropic'
            ? 'event: error\ndata: {"type":"error","error":{"type":"api_error","message":"upstream idle timeout"}}\n\n'
            : 'data: {"error":{"message":"upstream idle timeout","type":"api_error"}}\n\n',
        );
      } catch {
        /* ignore */
      }
      reader.cancel().catch(() => undefined);
      if (!res.writableEnded) res.end();
      return;
    }
    if (idle > (opts.pingAfterMs ?? 15_000)) {
      // SSE 注释行：合法且所有解析器都会忽略
      try {
        if (!res.write(': juhe-keepalive\n\n')) {
          /* 背压时忽略，下个周期再试 */
        }
      } catch {
        /* ignore */
      }
    }
  }, 5000);
  watchdog.unref?.();

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      lastActivity = Date.now();
      const ok = res.write(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      if (!ok) {
        await once(res, 'drain').catch(() => undefined);
      }
    }
  } catch {
    /* 客户端断开或上游中断：直接收尾 */
  } finally {
    finished = true;
    clearInterval(watchdog);
    const result = meter.result();
    if (result.usage && opts.onUsage) opts.onUsage(result.usage);
    if (!res.writableEnded) res.end();
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const buf = Buffer.from(JSON.stringify(body), 'utf8');
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(buf.length),
    'access-control-allow-origin': '*',
  });
  res.end(buf);
}

/* ------------------------------------------------------------------ *
 * 杂项
 * ------------------------------------------------------------------ */

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    size += buf.length;
    if (size > MAX_BODY) throw new Error(`请求体超过 ${MAX_BODY} 字节上限`);
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

function toHeaders(req: IncomingMessage): Headers {
  const h = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined) continue;
    if (Array.isArray(v)) for (const x of v) h.append(k, x);
    else h.set(k, v);
  }
  return h;
}

function modelsResponse(cfg: Config, protocol: WireProtocol, key: Identity): Response {
  const models = availableModels(cfg).filter((m) => modelAllowed(key, m.id));
  if (protocol === 'anthropic') {
    const data = models.map((m) => ({
      id: m.id,
      type: 'model',
      display_name: m.id,
      created_at: new Date(0).toISOString().replace(/\.\d+Z$/, 'Z'),
    }));
    return jsonResponse(
      {
        data,
        has_more: false,
        first_id: data[0]?.id ?? null,
        last_id: data[data.length - 1]?.id ?? null,
      },
      200,
    );
  }
  return jsonResponse({
    object: 'list',
    data: models.map((m) => ({
      id: m.id,
      object: 'model',
      created: Math.floor(Date.now() / 1000),
      // 多个上游提供同一个模型时把他俩都列出来，客户端一眼看出这个模型有几个站撑着
      owned_by: m.owners.length > 0 ? m.owners.join(',') : 'juhe',
      owners: m.owners,
      kind: m.kind,
    })),
  });
}

/**
 * 把所有候选的失败原因汇总成一条可诊断的报错。
 *
 * 只报最后一个候选是没用的 —— 用户看到的是「所有上游都不可用」却不知道
 * 每个站各自因为什么拒绝。三五个候选排下来，一眼就能看出是该换分组、
 * 该补 key，还是该换个站。
 */
function summarizeFailures(alias: string, failures: AttemptRecord[], cfg: Config): string {
  if (failures.length === 0) {
    return `没有可用于 '${alias}' 的上游候选 —— 检查这个别名有没有配候选，以及候选上游是否被停用。`;
  }
  const lines = failures.map((f) => {
    const where = f.model && f.model !== alias ? `${f.provider}/${f.model}` : f.provider;
    const why = f.error ?? '未知原因';
    const code = f.status ? ` (HTTP ${f.status})` : '';
    return `  • ${where}${code}: ${why}`;
  });

  const out = [
    `'${alias}' 的 ${failures.length} 个候选全部失败：`,
    ...lines,
  ];

  // 有站要求 Responses API 是最容易误判的一种失败 —— 看起来像「模型不对」，
  // 其实是「端点不对」。点明它，别让人白折腾分组。
  const gate = failures
    .map((f) => {
      const raw = cfg.providers.find((x) => x.id === f.provider);
      return clientGateHint(
        f.error ?? '',
        raw ? protocolPathFor(raw, f.model) : undefined,
      );
    })
    .find(Boolean);
  if (gate) out.push('', `提示：${gate}`);

  if (failures.some((f) => wantsResponsesApi(f.error ?? ''))) {
    out.push(
      '',
      '提示：有上游要求改用 Responses API（/v1/responses）。聚盒目前只转换 ' +
        '/v1/chat/completions，暂不支持该端点 —— 需要的话请给该模型再挂一个支持 ' +
        'chat/completions 的上游。',
    );
  }
  return out.join('\n');
}

/** 未知端点的提示：把「客户端写的」与「网关认识的」都摆出来，便于自查。 */
function unknownEndpointMessage(rawPath: string, canonical: string): string {
  const bits = [`未知端点 ${rawPath}。`];
  if (rawPath !== canonical) {
    bits.push(`归一后是 ${canonical}，但这个也不是可用端点。`);
  }
  bits.push(
    '可用：/v1/messages（Anthropic 协议）、/v1/chat/completions、/v1/embeddings、' +
      '/v1/responses、/v1/models（OpenAI 协议）、/health、/stats。' +
      'base URL 写到根或写到 /v1 都可以，网关会自己归一。',
  );
  return bits.join('');
}

function modelNotFoundMessage(cfg: Config, requested: string): string {
  const aliases = cfg.routes.map((r) => r.alias);
  const models = [...new Set(cfg.providers.flatMap((p) => p.models ?? []))];
  const parts = [`未知模型 '${requested}'。`];
  if (aliases.length > 0) parts.push(`可用别名：${aliases.join(', ')}`);
  if (models.length > 0) parts.push(`已声明模型：${models.slice(0, 20).join(', ')}`);
  parts.push(`也可以用 'providerId:model' 显式指定上游。`);
  return parts.join(' ');
}
