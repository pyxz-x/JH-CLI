/**
 * 聚盒 (juhe) — 密钥脱敏。
 *
 * 原则：**任何可能离开进程的文本都要先过这里**。这不是洁癖 ——
 * 上游的错误响应体经常把收到的密钥原样回显（"Incorrect API key provided: sk-…"），
 * 而这类文本会流向四个地方：
 *   ① 回给客户端的错误体（会被 IDE 记录、被贴进 issue）
 *   ② 落盘的 jsonl 日志
 *   ③ 内存统计里的 lastError → /stats 与面板
 *   ④ CLI 的 doctor / stats / logs 输出
 *
 * 两层防御，缺一不可：
 *
 *   精确层 —— 我们**知道**自己的密钥（上游 apiKey 与网关 key），按字面直接替换。
 *             零误伤，一定能盖住自家的密钥。这是主力。
 *   形状层 —— 按常见密钥的形状兜底，覆盖「别的工具、别的项目的密钥碰巧出现在
 *             上游响应体里」这种我们不知道但同样不该外泄的情况。
 *
 * 刻意不做的事：不按「长随机串」这种模糊规则脱敏。那会误伤模型名、请求 id、
 * base64 图片数据，把日志变得没用，反而让人去关掉脱敏。
 */

const MASK = '***';

/** 精确层：把已知密钥按字面替换掉。 */
function redactExact(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const s of secrets) {
    // 太短的字符串（比如用户填的 "none"）替换起来会到处误伤，跳过。
    if (s.length < 8) continue;
    // 用 split/join 而不是 RegExp，避免密钥里的正则元字符把匹配搞坏。
    if (out.includes(s)) out = out.split(s).join(MASK);
  }
  return out;
}

/** 形状层：常见厂商密钥与鉴权头的写法。 */
const SHAPES: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{8,}/g, // OpenAI 及其兼容（含 sk-ant-、sk-proj-、sk-or-）
  /\bjuhe_[A-Za-z0-9_-]{8,}/g,
  /\bAIza[0-9A-Za-z_-]{20,}/g, // Google
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  // key/secret/token 字段后跟的值
  /(["']?(?:api[_-]?key|apikey|secret|token|authorization|x-api-key)["']?\s*[:=]\s*["']?)[A-Za-z0-9._~+/=-]{12,}/gi,
];

function redactShapes(text: string): string {
  let out = text;
  for (const re of SHAPES) {
    re.lastIndex = 0;
    out = out.replace(re, (whole, prefix: string | undefined) =>
      typeof prefix === 'string' ? `${prefix}${MASK}` : MASK,
    );
  }
  return out;
}

export type Redactor = (text: string) => string;

/** 构造一个把已知密钥与常见形状都盖住的脱敏函数。 */
export function buildRedactor(secrets: readonly string[]): Redactor {
  const known = secrets.filter((s) => typeof s === 'string' && s.length >= 8);
  return (text: string): string => {
    if (!text) return text;
    return redactShapes(redactExact(text, known));
  };
}

/** 不依赖配置的兜底脱敏（形状层）。 */
export const redactCommon: Redactor = (text: string): string =>
  text ? redactShapes(text) : text;

/**
 * 从配置里收集所有密钥。
 *
 * 注意取的是**展开后**的值：配置里存的可能是 `${RELAY_A_KEY}` 占位符，
 * 真正的秘密是它展开后的结果，而错误体里回显的也是展开后的值。
 */
export function collectSecrets(
  keys: ReadonlyArray<{ key?: string }>,
  providers: ReadonlyArray<{ apiKey?: string; headers?: Record<string, string> }>,
  expand: (v: string) => string = (v) => v,
): string[] {
  const out: string[] = [];
  for (const k of keys) if (k.key) out.push(k.key);
  for (const p of providers) {
    if (p.apiKey) out.push(expand(p.apiKey));
    for (const [name, value] of Object.entries(p.headers ?? {})) {
      // 只有名字暗示这是凭据的请求头才当密钥，避免把 "X-Channel: vip" 也抹掉
      if (/key|auth|token|secret|bearer/i.test(name)) out.push(expand(value));
    }
  }
  return [...new Set(out)];
}

/** 把一个对象的字符串字段整体脱敏（只处理一层字符串字段）。 */
export function redactFields<T extends Record<string, unknown>>(
  obj: T,
  redact: Redactor,
  fields: readonly string[],
): T {
  const out: Record<string, unknown> = { ...obj };
  for (const f of fields) {
    const v = out[f];
    if (typeof v === 'string') out[f] = redact(v);
  }
  return out as T;
}
