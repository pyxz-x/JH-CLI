#!/usr/bin/env node
// 聚盒 (juhe) 入口。Node ≥22.18 原生擦除类型，因此无需构建步骤。
import { main } from '../src/cli.ts';

const code = await main(process.argv.slice(2));
process.exit(code);
