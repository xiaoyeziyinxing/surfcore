import fs from 'node:fs';
import path from 'node:path';
import { BILI_CONFIG } from './qr-paths.js';
const DEFAULTS = { owner: { mid: '', name: '' }, self: { mid: '', name: '' } };
function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function merge(base, extra) {
  const out = {};
  const keys = new Set([...Object.keys(base), ...Object.keys(extra)]);
  for (const k of keys) {
    const b = base[k];
    const e = extra[k];
    if (b && e && typeof b === 'object' && typeof e === 'object') out[k] = merge(b, e);
    else out[k] = e !== undefined ? e : b;
  }
  return out;
}
export function readBiliConfig() {
  const user = readJson(BILI_CONFIG, {});
  return { config: merge(DEFAULTS, user), hasUserFile: Object.keys(user).length > 0 };
}
export function saveBiliConfig(incoming) {
  const current = readBiliConfig().config;
  const next = merge(current, incoming);
  fs.mkdirSync(path.dirname(BILI_CONFIG), { recursive: true });
  const tmp = `${BILI_CONFIG}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
  fs.renameSync(tmp, BILI_CONFIG);
  return next;
}