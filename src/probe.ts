/**
 * 聚盒 (juhe) — 上游探活。
 *
 * 用 `GET {baseUrl}/v1/models` 作为健康检查：两种协议都有这个端点，
 * 免费、不消耗 token、还顺带把该站真实支持的模型列出来。
 *
 * CLI 的 `juhe doctor` 与 Web 的「一键探活」共用这一份实现。
 */

import type { ProviderConfig } from './types.ts';
import { joinUrl, normalizeBaseUrl } from './config.ts';
import { upstreamHeaders } from './adapters/shared.ts';
import { redactCommon, type Redactor } from './redact.ts';

export interface ProbeResult {
  id: string;
  ok: boolean;
  status?: number;
  /** 往返毫秒数。 */
  ms: number;
  models?: string[];
  error?: string;
}

const DEFAULT_TIMEOUT_MS = 15_000;

export async function probeProvider(p: ProviderConfig, redact: Redactor = redactCommon): Promise<ProbeResult> {
  const t0 = Date.now();
  const url = joinUrl(p.baseUrl, '/v1/models');
  const headers = upstreamHeaders(
    { ...p, baseUrl: normalizeBaseUrl(p.baseUrl) },
    new Headers(),
    { json: false, stream: false },
  );

  try {
    const res = await fetch(url, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(p.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    });
    const ms = Date.now() - t0;

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      return {
        id: p.id,
        ok: false,
        status: res.status,
        ms,
        error: redact(`HTTP ${res.status} ${text.trim().slice(0, 160)}`.trim()),
      };
    }

    const ct = res.headers.get('content-type') ?? '';
    if (/text\/html/i.test(ct)) {
      // 中转站挂掉时最常见的表现：200 + 网关错误页
      return { id: p.id, ok: false, status: res.status, ms, error: '返回 HTML 而非 JSON（可能是网关错误页）' };
    }

    const json = (await res.json().catch(() => undefined)) as
      | { data?: Array<{ id?: unknown }> }
      | undefined;
    const models = (json?.data ?? [])
      .map((m) => m?.id)
      .filter((x): x is string => typeof x === 'string');

    return { id: p.id, ok: true, status: res.status, ms, models };
  } catch (e) {
    const err = e as { name?: string; message?: string; cause?: { code?: string } };
    const code = err.cause?.code;
    const reason =
      err.name === 'TimeoutError' || err.name === 'AbortError'
        ? '超时'
        : code
          ? code
          : (err.message ?? String(e));
    return { id: p.id, ok: false, ms: Date.now() - t0, error: reason };
  }
}

/** 并发探测一批上游，结果按「可用优先、延迟升序」排序。 */
export async function probeAll(
  providers: ProviderConfig[],
  only?: string[],
  redact: Redactor = redactCommon,
): Promise<ProbeResult[]> {
  const targets = providers.filter(
    (p) => p.enabled !== false && (only === undefined || only.length === 0 || only.includes(p.id)),
  );
  const results = await Promise.all(targets.map((p) => probeProvider(p, redact)));
  results.sort((a, b) => (a.ok === b.ok ? a.ms - b.ms : a.ok ? -1 : 1));
  return results;
}
