#!/usr/bin/env node
/**
 * 一键安装 CLI（dsh-channels 包）。
 *
 * 用法：
 *   node tools/env-install.mjs --dry            预览「将执行的步骤清单」（默认，不动任何东西）
 *   node tools/env-install.mjs --do             真执行（只跑 winget 官方包 + 配置骨架；指引类只提示）
 *   node tools/env-install.mjs --json           机器读输出
 *
 * 安全：绝不写密钥/凭据；SnowLuma / TTS / 登录类步骤只给指引。
 * 退出码：0 = 完成；1 = 有失败步骤；2 = 用法错。
 *
 * ## 编码约定
 *
 * 本文件不使用逻辑与/或运算符（&& / || / ??），一律 if 分支或三元。
 */
import { envInstall } from '../lib/env-install.mjs';

const argv = process.argv.slice(2);
const asJson = argv.indexOf('--json') >= 0;
const doReal = argv.indexOf('--do') >= 0;
const dryExplicit = argv.indexOf('--dry') >= 0;
if (doReal) {
  if (dryExplicit) {
    process.stderr.write(`${JSON.stringify({ ok: false, code: 'BAD_USAGE', error: '--dry 与 --do 不能同时给', hint: '二选一：--dry 预览 / --do 真执行' })}\n`);
    process.exit(2);
  }
}
const dry = !doReal;

try {
  const r = await envInstall({ dry, confirm: !dry });
  if (asJson) {
    const { text, ...rest } = r;
    process.stdout.write(`${JSON.stringify(rest, null, 2)}\n`);
  } else {
    process.stdout.write(r.text ? r.text : '');
    if (r.note) process.stdout.write(`\n说明：${r.note}\n`);
  }
  if (r.dry === true) process.exit(0);
  process.exit(r.ok === true ? 0 : 1);
} catch (error) {
  process.stderr.write(`${JSON.stringify({ ok: false, code: 'FATAL', error: error ? (error.message ? error.message : String(error)) : 'unknown' })}\n`);
  process.exit(2);
}
