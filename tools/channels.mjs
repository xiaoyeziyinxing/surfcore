#!/usr/bin/env node
/**
 * 社交通道层 CLI —— 薄转发（2026-12-02 拆包）。
 *
 * ## 真相在哪里
 *
 * 实现在独立包 dsh-channels 的 tools/channels.mjs。本文件只转发参数，
 * **不持有任何逻辑**（双份真相为零）。
 *
 * ## 为什么不直接删
 *
 * package.json 的 channels:setup / channels:doctor / channels:selftest 三个
 * npm script 和既有习惯用法（node tools/channels.mjs …）还指到这里。
 * 转发让老命令继续可用；确认没有外部引用后可整文件删除。
 *
 * ## 编码约定
 *
 * 本文件不使用逻辑与/或运算符（&& / || / ??），一律 if 分支或三元。
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** 目标：dsh-channels 包的 CLI。两种布局相对路径都成立：
 *  · 开发仓库：plugins/surfcore/tools → 上二级 = plugins → dsh-channels
 *  · profile 安装：node_modules/surfcore/tools → 上二级 = node_modules → dsh-channels */
function resolveTarget() {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const guess = path.resolve(here, '..', '..', 'dsh-channels', 'tools', 'channels.mjs');
  if (fs.existsSync(guess)) return guess;
  try {
    const url = import.meta.resolve('dsh-channels');
    const p = path.join(path.dirname(fileURLToPath(url)), 'tools', 'channels.mjs');
    if (fs.existsSync(p)) return p;
  } catch {
    /* 未装成包 */
  }
  process.stderr.write(
    JSON.stringify({
      ok: false,
      code: 'DSH_CHANNELS_MISSING',
      error: '找不到 dsh-channels 包的 CLI（通道层实现已拆去该独立包）',
      hint: '安装 dsh-channels 插件，或确认 plugins/dsh-channels 目录存在',
    }) + '\n',
  );
  process.exit(2);
}

const target = await resolveTarget();
const r = spawnSync(process.execPath, [target, ...process.argv.slice(2)], {
  stdio: 'inherit',
  windowsHide: true,
});
process.exit(r.status === null ? 1 : r.status);
