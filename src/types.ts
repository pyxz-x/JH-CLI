/**
 * 聚盒 (juhe) — 冻结接口层。
 *
 * 本文件是所有模块之间的契约：adapters / convert / router / server / cli
 * 都只依赖这里定义的类型。修改本文件等于修改公共接口，必须同步全仓库。
 *
 * 设计要点（三条不可动摇的规则）：
 *  1. 内部 IR 一律为 OpenAI Chat Completions 形状（`OPENAI_IR`）。
 *  2. 当「入口协议 === 上游协议」时走 passthrough：响应体逐字节透传，
 *     绝不重新序列化（只旁路扫描以提取 usage / 检测上游错误）。
 *  3. failover 只允许发生在「首个字节写给客户端之前」。
 */

/* ------------------------------------------------------------------ *
 * 线上协议
 * ------------------------------------------------------------------ */

/** 客户端侧的协议（入口）。 */
export type WireProtocol = 'openai' | 'anthropic';

/**
 * 上游侧的协议。
 *
 * openai    = OpenAI 的 Chat Completions（`/v1/chat/completions`），中转站的主流
 * anthropic = Anthropic Messages（`/v1/messages`）
 * responses = OpenAI 的 Responses API（`/v1/responses`）
 *
 * 单列 responses 是因为它**不是** chat 的小改：请求体（input 条目 vs messages）、
 * 工具定义（扁平 vs 嵌套 function）、流式事件（语义事件 vs delta 分片）全都不同。
 * 有些上游已经停用了 chat/completions，只留 responses。
 */
export type ProviderType = 'openai' | 'anthropic' | 'responses';

/**
 * 调用某个上游模型时该走哪个接口。
 *
 * 为什么需要它：同一台站常常对 A 模型开着 chat/completions，对 B 模型只开
 * responses（分组/渠道差异）。站级一个 type 表达不了，所以允许按模型覆盖。
 */
export type EndpointKind = 'chat' | 'responses' | 'messages';

export const ENDPOINT_PATHS: Record<EndpointKind, string> = {
  chat: '/v1/chat/completions',
  responses: '/v1/responses',
  messages: '/v1/messages',
};

/** EndpointKind → 上游协议。 */
export const ENDPOINT_DIALECT: Record<EndpointKind, ProviderType> = {
  chat: 'openai',
  responses: 'responses',
  messages: 'anthropic',
};

/* ------------------------------------------------------------------ *
 * 配置模型  (~/.juhe/config.json)
 * ------------------------------------------------------------------ */

/**
 * 一个上游。
 *
 * 中转站与官方 API 统一用这个结构描述，差别只在 `type` / `authStyle`。
 */
export interface ProviderConfig {
  /** 唯一 id，也是 `provider:model` 显式路由里用的名字。 */
  id: string;
  /** 上游说哪种协议。 */
  type: ProviderType;
  /** 例如 `https://api.deepseek.com/v1`（可含路径，尾部斜杠会被规范化）。 */
  baseUrl: string;
  /**
   * 上游密钥。支持 `${ENV_NAME}` 占位，读取时由 config.ts 展开。
   * 留空表示不需要鉴权（少见，但部分自建中转如此）。
   */
  apiKey?: string;
  /** 鉴权头风格。openai 默认 bearer，anthropic 默认 x-api-key。 */
  authStyle?: 'bearer' | 'x-api-key' | 'none';
  /**
   * 强制使用的 User-Agent。
   *
   * 有些中转站按客户端指纹放行（报文形如「This service only supports Codex CLI,
   * Claude Code and Gemini CLI.」）。网关默认透传客户端的 UA，但面板里点「测试」
   * 是没有客户端 UA 的；给上游显式设一个，行为就稳定了。
   * 留空 = 透传客户端 UA，没有则用 juhe/<版本>。
   */
  userAgent?: string;
  /** 额外请求头（部分中转站需要自定义渠道标识）。比推导出的默认值优先。 */
  headers?: Record<string, string>;
  /**
   * responses 协议专属：该站实际挂在哪个路径。
   * 少数中转站把 Responses 挂在 `/v1/responses` 之外，默认就是它。
   */
  responsesPath?: string;
  /** 覆盖默认 anthropic-version。 */
  anthropicVersion?: string;
  /** 流式时是否让上游附带 usage（stream_options.include_usage）。默认 true。 */
  streamUsage?: boolean;
  /** 声明该上游可用的模型名（用于 /v1/models 合成与兜底解析）。 */
  models?: string[];
  /**
   * 按模型覆盖接口类型。键是**上游真实模型名**，值是走哪个接口。
   * 用 `'*'` 作为键可覆盖该站全部模型。未列出的沿用 `type`。
   *
   *   { "gpt-6-sol": "responses", "gpt-6.1-sol": "chat" }
   */
  modelEndpoints?: Record<string, EndpointKind>;
  /** false 时路由跳过该上游。默认 true。 */
  enabled?: boolean;
  /** 并发上限。默认取 config.defaults.concurrency。 */
  concurrency?: number;
  /** 每分钟请求上限（令牌桶，突发容量 = rpm）。 */
  rpm?: number;
  /** 单次请求超时（含首字节）。默认取 config.defaults.timeoutMs。 */
  timeoutMs?: number;
  /** 备注，仅给人看。 */
  note?: string;
}

/** 别名的一个候选上游。 */
export interface RouteTarget {
  provider: string;
  /** 该上游上的真实模型名。 */
  model: string;
  /** 加权随机的相对权重，默认 1；越大越常被选中。0 视为不参与均衡。 */
  weight?: number;
  /**
   * 纯兜底：永不主动选中，只在其它候选全部失败后才按声明顺序尝试。
   * 用来挂「贵但一定活着」的官方 API。
   */
  fallbackOnly?: boolean;
}

/**
 * 别名路由。客户端只认 `alias`，网关翻译成任意上游的真实模型名并做故障转移。
 */
export interface RouteConfig {
  alias: string;
  targets: RouteTarget[];
  /**
   * balance（默认）：按 weight 加权随机排列候选，天然分摊配额。
   * priority：严格按 targets 声明顺序，前一个不可用才轮到下一个。
   */
  strategy?: 'balance' | 'priority';
}

/**
 * 面板管理员凭据。
 *
 * 与网关密钥（`keys`）是两件事：`keys` 给客户端调 API 用，这里只管登录面板。
 * 初始密码等于 `juhe init` 打印的那把密钥，用户不必记两个。
 *
 * 密码只存 scrypt 派生值 + 随机盐 —— 配置文件和备份里都不该出现可用的明文密码。
 */
export interface AdminCredential {
  username: string;
  /** scrypt 派生结果的 hex。 */
  passwordHash: string;
  /** 每个凭据独立的随机盐（hex）。 */
  salt: string;
}

/** 发给客户端（而非上游）的网关密钥。 */
export interface GatewayKey {
  key: string;
  name: string;
  /** 可选模型白名单，支持 `*` 通配。省略 = 全部放行。 */
  allow?: string[];
  disabled?: boolean;
  note?: string;
}

export interface Config {
  version: 1;
  /** 监听地址。默认 0.0.0.0（全部网卡）；只想本机用就改成 127.0.0.1。 */
  host: string;
  port: number;
  /**
   * none = 不校验客户端密钥（仅在本机监听时才允许）；
   * key  = 校验 keys 列表。
   */
  auth: 'none' | 'key';
  keys: GatewayKey[];
  /**
   * 面板登录凭据。缺失时退化为「用户名 admin + 任一启用的网关密钥」，
   * 这样老配置不用手动迁移，用户改一次密码后就会落成正式凭据。
   */
  admin?: AdminCredential;
  providers: ProviderConfig[];
  routes: RouteConfig[];
  defaults: {
    timeoutMs: number;
    concurrency: number;
    /** 连续失败多少次后熔断该上游。 */
    breakerThreshold: number;
    /** 熔断冷却毫秒数。 */
    breakerCooldownMs: number;
  };
}

export const DEFAULT_CONFIG: Omit<Config, 'providers' | 'routes' | 'keys'> & {
  providers: ProviderConfig[];
  routes: RouteConfig[];
  keys: GatewayKey[];
} = {
  version: 1,
  /**
   * 默认监听全部网卡，开箱就是给局域网/手机共用的。
   * 因此 `juhe init` 在非回环地址下会自动生成一把网关密钥（auth='key'）——
   * 裸奔的 0.0.0.0 等于把上游配额公开给同网段任何人。
   */
  host: '0.0.0.0',
  /**
   * 8080 前面加个 2。刻意选在 Linux 临时端口段（32768-60999）之下：
   * 落在那一带的服务端口理论上会与系统随机分配的外连源端口撞车，重启时偶发 EADDRINUSE。
   */
  port: 28080,
  auth: 'none',
  keys: [],
  providers: [],
  routes: [],
  defaults: {
    timeoutMs: 600_000,
    concurrency: 8,
    breakerThreshold: 3,
    breakerCooldownMs: 30_000,
  },
};

/* ------------------------------------------------------------------ *
 * Adapter 契约
 * ------------------------------------------------------------------ */

/** 交给 adapter 的入口侧上下文。 */
export interface BuildContext {
  /** 客户端说的协议。 */
  protocol: WireProtocol;
  /** 客户端打的路径，例如 `/v1/messages`。 */
  path: string;
  method: string;
  /** 已解析的入口 JSON body（GET 为 undefined）。 */
  body: unknown;
  /** 入口请求头（只读使用）。 */
  headers: Headers;
  /** 入口是否请求流式。 */
  stream: boolean;
  provider: ProviderConfig;
  /** 解析别名之后、真正要发给上游的模型名。 */
  model: string;
  signal: AbortSignal;
}

/** adapter 组装好的上游请求。 */
export interface BuiltRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  /** 已序列化的 JSON body；无 body 时省略。 */
  body?: string;
}

/** adapter 包装上游响应时的上下文。 */
export interface WrapContext {
  /** 入口协议 —— 输出必须说这种协议。 */
  protocol: WireProtocol;
  path: string;
  stream: boolean;
  provider: ProviderConfig;
  /** 客户端请求的别名（回显用）。 */
  alias: string;
  /** 实际使用的上游模型名。 */
  model: string;
}

export interface Adapter {
  readonly id: WireProtocol;
  /** 该 adapter 能否处理这个入口路径。 */
  supports(path: string): boolean;
  /**
   * 完全在本地作答、无需访问上游的路径。返回 undefined 表示照常路由。
   * `providers` 是本次请求解析出的候选上游（已展开环境变量）。
   */
  local?(ctx: BuildContext, providers: ProviderConfig[]): Response | undefined;
  /** 依据入口请求组装上游请求。 */
  build(ctx: BuildContext): BuiltRequest;
  /**
   * 把上游响应包装成「说入口协议」的响应。
   *
   * 协议相同时必须原样返回（identity），以便响应体逐字节透传。
   */
  wrap(res: Response, ctx: WrapContext): Response | Promise<Response>;
}

/* ------------------------------------------------------------------ *
 * 计量
 * ------------------------------------------------------------------ */

export interface Usage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

/* ------------------------------------------------------------------ *
 * 路由与运行期记录
 * ------------------------------------------------------------------ */

/** 一次请求尝试的终局。 */
export type AttemptOutcome =
  | 'ok'
  | 'failover' // 上游错误，已切下一个候选
  | 'exhausted' // 所有候选都失败
  | 'client-error' // 4xx 属于调用方的问题，直接回传不切换
  | 'aborted';

export interface AttemptRecord {
  provider: string;
  model: string;
  status?: number;
  outcome: AttemptOutcome;
  ms: number;
  error?: string;
}

/** 一次请求解析出的候选上游（router.resolveCandidates 的产物）。 */
export interface Candidate {
  /** 已展开环境变量、规范化 URL 的 provider。 */
  provider: ProviderConfig;
  /** 该上游上的真实模型名。 */
  model: string;
  weight: number;
  fallbackOnly: boolean;
}
