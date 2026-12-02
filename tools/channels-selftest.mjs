#!/usr/bin/env node
/**
 * 通道自检 —— 薄转发（2026-12-02 拆包）：真身在 dsh-channels/tools/channels-selftest.mjs。
 *
 * ## 编码约定
 *
 * 本文件不使用逻辑与/或运算符（&& / || / ??），一律 if 分支或三元。
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** 目标：dsh-channels 包的自检脚本（相对路径两种布局都成立，见 channels.mjs 的说明）。 */
function resolveTarget() {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const guess = path.resolve(here, '..', '..', 'dsh-channels', 'tools', 'channels-selftest.mjs');
  if (fs.existsSync(guess)) return guess;
  try {
    const url = import.meta.resolve('dsh-channels');
    const p = path.join(path.dirname(fileURLToPath(url)), 'tools', 'channels-selftest.mjs');
    if (fs.existsSync(p)) return p;
  } catch {
    /* 未装成包 */
  }
  process.stderr.write(
    JSON.stringify({
      ok: false,
      code: 'DSH_CHANNELS_MISSING',
      error: '找不到 dsh-channels 包的自检脚本（通道层实现已拆去该独立包）',
      hint: '安装 dsh-channels 插件，或确认 plugins/dsh-channels 目录存在',
    }) + '\n',
  );
  process.exit(2);
}

const target = resolveTarget();
const r = spawnSync(process.execPath, [target, ...process.argv.slice(2)], {
  stdio: 'inherit',
  windowsHide: true,
});
process.exit(r.status === null ? 1 : r.status);
