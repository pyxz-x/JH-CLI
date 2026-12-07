/**
 * 聚盒 (juhe) — adapter 注册表。
 *
 * 选择依据是**入口路径**：adapter 负责产出「入口方言」的输出。
 * 它内部再依据 `provider.type` 决定是否转换，因此同协议时天然走字节透传。
 */

import type { Adapter } from '../types.ts';
import { anthropicAdapter } from './anthropic.ts';
import { openaiAdapter } from './openai.ts';

export const ADAPTERS: Adapter[] = [anthropicAdapter, openaiAdapter];

export function adapterForPath(path: string): Adapter | undefined {
  return ADAPTERS.find((a) => a.supports(path));
}
