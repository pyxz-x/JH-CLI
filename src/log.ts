/**
 * 聚盒 (juhe) — 请求日志与统计。
 *
 * 日志写 jsonl（按天分文件），统计在内存里滚动累计并可由 /stats 读出。
 * 写入必须是非阻塞且**绝不因日志失败而影响请求**。
 */

import { createWriteStream, existsSync, readFileSync, readdirSync, statSync, type WriteStream } from 'node:fs';
import { join } from 'node:path';
import { ensureHome, logDir } from './config.ts';
import type { AttemptRecord, Usage } from './types.ts';
import { redactCommon, type Redactor } from './redact.ts';

export interface RequestLog {
  ts: number;
  path: string;
  alias: string;
  /** 实际生效的上游与模型（final attempt）。 */
  provider: string;
  model: string;
  status: number;
  ms: number;
  ttfbMs?: number;
  stream: boolean;
  /** 客户端 key 的名字（auth='none' 时为 undefined）。 */
  client?: string;
  /** 来源 IP（已规范化，反代场景取 X-Forwarded-For 第一跳）。 */
  ip?: string;
  /** 实际尝试过的候选数量，>1 说明发生了故障转移。 */
  attempts: number;
  failures?: AttemptRecord[];
  usage?: Usage;
  error?: string;
  reqBytes?: number;
  resBytes?: number;
}

export interface ProviderStat {
  requests: number;
  ok: number;
  errors: number;
  failovers: number;
  inputTokens: number;
  outputTokens: number;
  totalMs: number;
  avgMs: number;
  lastError?: string;
  lastAt?: number;
}

export interface AliasStat {
  requests: number;
  ok: number;
  errors: number;
  inputTokens: number;
  outputTokens: number;
}

/** 按来源 IP 聚合。 */
export interface IpStat {
  requests: number;
  ok: number;
  errors: number;
  /** 最近一次请求时间。 */
  lastAt: number;
  /** 这个 IP 用过哪些网关 key 的名字。 */
  clients: string[];
  /** 这个 IP 请求过哪些模型。 */
  models: string[];
}

export interface StatsSnapshot {
  startedAt: number;
  uptimeMs: number;
  totals: {
    requests: number;
    ok: number;
    errors: number;
    failovers: number;
    inputTokens: number;
    outputTokens: number;
  };
  providers: Record<string, ProviderStat>;
  aliases: Record<string, AliasStat>;
  /** 按来源 IP。 */
  ips: Record<string, IpStat>;
}

function emptyProvider(): ProviderStat {
  return {
    requests: 0,
    ok: 0,
    errors: 0,
    failovers: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalMs: 0,
    avgMs: 0,
  };
}

function emptyAlias(): AliasStat {
  return { requests: 0, ok: 0, errors: 0, inputTokens: 0, outputTokens: 0 };
}

export class Stats {
  #startedAt = Date.now();
  #providers = new Map<string, ProviderStat>();
  #aliases = new Map<string, AliasStat>();
  #ips = new Map<string, IpStat>();
  #totals = {
    requests: 0,
    ok: 0,
    errors: 0,
    failovers: 0,
    inputTokens: 0,
    outputTokens: 0,
  };

  record(e: RequestLog): void {
    this.#totals.requests += 1;
    if (e.status >= 200 && e.status < 300) this.#totals.ok += 1;
    else this.#totals.errors += 1;
    const failedOver = (e.failures?.length ?? 0) > 0;
    if (failedOver) this.#totals.failovers += 1;
    if (e.usage?.inputTokens) this.#totals.inputTokens += e.usage.inputTokens;
    if (e.usage?.outputTokens) this.#totals.outputTokens += e.usage.outputTokens;

    let p = this.#providers.get(e.provider);
    if (!p) {
      p = emptyProvider();
      this.#providers.set(e.provider, p);
    }
    p.requests += 1;
    if (e.status >= 200 && e.status < 300) p.ok += 1;
    else {
      p.errors += 1;
      p.lastError = e.error ?? `HTTP ${e.status}`;
    }
    p.lastAt = e.ts;
    p.failovers += e.failures?.length ?? 0;
    p.totalMs += e.ms;
    p.avgMs = Math.round(p.totalMs / p.requests);
    if (e.usage?.inputTokens) p.inputTokens += e.usage.inputTokens;
    if (e.usage?.outputTokens) p.outputTokens += e.usage.outputTokens;

    if (e.alias) {
      let a = this.#aliases.get(e.alias);
      if (!a) {
        a = emptyAlias();
        this.#aliases.set(e.alias, a);
      }
      a.requests += 1;
      if (e.status >= 200 && e.status < 300) a.ok += 1;
      else a.errors += 1;
      if (e.usage?.inputTokens) a.inputTokens += e.usage.inputTokens;
      if (e.usage?.outputTokens) a.outputTokens += e.usage.outputTokens;
    }

    if (e.ip) {
      let ip = this.#ips.get(e.ip);
      if (!ip) {
        ip = { requests: 0, ok: 0, errors: 0, lastAt: 0, clients: [], models: [] };
        this.#ips.set(e.ip, ip);
      }
      ip.requests += 1;
      if (e.status >= 200 && e.status < 300) ip.ok += 1;
      else ip.errors += 1;
      ip.lastAt = Math.max(ip.lastAt, e.ts);
      if (e.client && !ip.clients.includes(e.client)) ip.clients.push(e.client);
      if (e.alias && !ip.models.includes(e.alias)) ip.models.push(e.alias);
    }
  }

  snapshot(): StatsSnapshot {
    const providers: Record<string, ProviderStat> = {};
    for (const [k, v] of this.#providers) providers[k] = { ...v };
    const aliases: Record<string, AliasStat> = {};
    for (const [k, v] of this.#aliases) aliases[k] = { ...v };
    const ips: Record<string, IpStat> = {};
    for (const [k, v] of this.#ips) ips[k] = { ...v, clients: [...v.clients], models: [...v.models] };
    return {
      startedAt: this.#startedAt,
      uptimeMs: Date.now() - this.#startedAt,
      totals: { ...this.#totals },
      providers,
      aliases,
      ips,
    };
  }
}

/** 按天滚动的 jsonl 写入器。 */
export class JsonlLog {
  #dir: string;
  #stream?: WriteStream;
  #day = '';
  #broken = false;

  constructor(dir?: string) {
    this.#dir = dir ?? logDir();
  }

  #file(day: string): string {
    return join(this.#dir, `juhe-${day}.jsonl`);
  }

  #ensureStream(): WriteStream | undefined {
    if (this.#broken) return undefined;
    const day = new Date().toISOString().slice(0, 10);
    if (this.#stream && day === this.#day) return this.#stream;
    try {
      this.#stream?.end();
      this.#day = day;
      this.#stream = createWriteStream(this.#file(day), { flags: 'a', mode: 0o600 });
      this.#stream.on('error', () => {
        this.#broken = true;
        this.#stream = undefined;
      });
    } catch {
      this.#broken = true;
      return undefined;
    }
    return this.#stream;
  }

  write(entry: RequestLog): void {
    const s = this.#ensureStream();
    if (!s) return;
    try {
      s.write(`${JSON.stringify(entry)}\n`);
    } catch {
      /* 日志失败不得影响请求 */
    }
  }

  close(): void {
    this.#stream?.end();
    this.#stream = undefined;
  }
}

/**
 * 日志条目脱敏。
 *
 * 这里是**唯一的收口**：只要在写入前抹一次，落盘日志、内存统计里的 lastError、
 * 由它衍生的 /stats 与面板 /api/state 就全都被覆盖 —— 不必在四个消费端各打一次补丁。
 */
function sanitize(e: RequestLog, redact: Redactor): RequestLog {
  const out: RequestLog = { ...e };
  if (out.error) out.error = redact(out.error);
  if (out.failures && out.failures.length > 0) {
    out.failures = out.failures.map((f) =>
      f.error ? { ...f, error: redact(f.error) } : f,
    );
  }
  return out;
}

export interface Logger {
  request: (e: RequestLog) => void;
  /** 换成按当前配置构造的脱敏器（含精确层）。热重载后应重新设置。 */
  setRedactor: (r: Redactor) => void;
  stats: Stats;
  snapshot: () => StatsSnapshot;
  close: () => void;
}

/** 组装日志 + 统计。 */
export function createLog(dir?: string): Logger {
  try {
    ensureHome();
  } catch {
    /* 只读场景（如 doctor 的临时实例）不阻塞 */
  }
  const stats = new Stats();
  const jsonl = new JsonlLog(dir);
  // 默认就用形状层兜底：即使调用方忘了 setRedactor，也不会把 sk-... 原样落盘。
  let redact: Redactor = redactCommon;
  return {
    request: (raw: RequestLog) => {
      const e = sanitize(raw, redact);
      try {
        stats.record(e);
      } catch {
        /* ignore */
      }
      jsonl.write(e);
    },
    setRedactor: (r: Redactor) => {
      redact = r;
    },
    stats,
    snapshot: () => stats.snapshot(),
    close: () => jsonl.close(),
  };
}

/**
 * 把 jsonl 日志读回来（最近 days 天，时间升序）。
 *
 * CLI 的 `juhe stats` / `juhe logs` 与 Web 的 /api/logs 共用这一份实现 ——
 * 两边各自解析日志必然会漂移。
 */
export function readRequestLogs(days = 7, dir?: string): RequestLog[] {
  const base = dir ?? logDir();
  if (!existsSync(base)) return [];
  const files = readdirSync(base)
    .filter((f) => f.startsWith('juhe-') && f.endsWith('.jsonl'))
    .sort()
    .slice(-Math.max(1, days));

  const out: RequestLog[] = [];
  for (const f of files) {
    const full = join(base, f);
    try {
      if (!statSync(full).isFile()) continue;
    } catch {
      continue;
    }
    let text: string;
    try {
      text = readFileSync(full, 'utf8');
    } catch {
      continue;
    }
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue;
      try {
        out.push(JSON.parse(line) as RequestLog);
      } catch {
        // 写入过程中被读到的半行，跳过
      }
    }
  }
  return out;
}
