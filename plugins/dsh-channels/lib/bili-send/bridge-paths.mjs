/**
 * bridge-paths.mjs —— dsh-channels 内部的「桥接根」解析（唯一入口）。
 *
 * 复制自 surfcore 的 lib/paths.js 的 QQBOT_ROOT 段，但**不 import surfcore**：
 * 这是拆包硬规矩 —— 本包要能在 surfcore 未安装时独立运行。
 *
 * 规矩：
 *   ① 候选 + 探针：探针必须同时看到 config.json 和 src/bridge.js；
 *   ② 显式环境变量（SURFCORE_ROOT / SURFCORE_QQBOT_ROOT）优先；
 *   ③ 都没命中时回落到开发仓库布局，让调用方探针失败时报错。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const PLUGIN_ROOT = path.resolve(HERE, '..', '..');
const HOME = process.env.USERPROFILE ? process.env.USERPROFILE : os.homedir();
const DSH_HOME = process.env.DSH_HOME ? process.env.DSH_HOME : path.join(HOME, '.dsh');

function looksLikeQqbotRoot(dir) {
  try {
    const a = fs.existsSync(path.join(dir, 'config.json'));
    const b = fs.existsSync(path.join(dir, 'src', 'bridge.js'));
    if (!a) return false;
    return b;
  } catch {
    return false;
  }
}

const candidates = [
  process.env.SURFCORE_ROOT,
  process.env.SURFCORE_QQBOT_ROOT,
  process.env.QQBILI_QQBOT_ROOT,
  path.resolve(PLUGIN_ROOT, '..', '..'),
  path.resolve(PLUGIN_ROOT, '..', '..', '..'),
  process.cwd(),
].filter(Boolean);

export const QQBOT_ROOT = ((__lv1) => { if (__lv1) return __lv1; return path.resolve(PLUGIN_ROOT, '..', '..'); })(candidates.find(looksLikeQqbotRoot));
export const QQ_CONFIG = path.join(QQBOT_ROOT, 'config.json');
export const QQ_STATE_DIR = path.join(QQBOT_ROOT, 'state');
