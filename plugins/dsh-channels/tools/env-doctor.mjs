#!/usr/bin/env node
/**
 * 环境体检 CLI（dsh-channels 包）。
 *
 * 用法：
 *   node tools/env-doctor.mjs           人读报告
 *   node tools/env-doctor.mjs --json    机器读
 *
 * 退出码：0 = 全部就绪；1 = 有缺失/提醒。
 *
 * ## 编码约定
 *
 * 本文件不使用逻辑与/或运算符（&& / || / ??），一律 if 分支或三元。
 */
import { envCheck, formatEnvCheck } from '../lib/env-check.mjs';

const asJson = process.argv.indexOf('--json') >= 0;

try {
  const report = await envCheck();
  if (asJson) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(formatEnvCheck(report));
  }
  process.exit(report.summary.ok ? 0 : 1);
} catch (error) {
  process.stderr.write(`${JSON.stringify({ ok: false, code: 'FATAL', error: error ? (error.message ? error.message : String(error)) : 'unknown' })}\n`);
  process.exit(2);
}
