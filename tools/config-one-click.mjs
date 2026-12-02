#!/usr/bin/env node
/**
 * SurfCore 桥接「一键配置」（最小可用：wake / tokenGuard）
 *
 * 边界（别改坏）：
 *   · 只调桥接已有的 /api/socialV2/config，不重写协议层、不碰 MCP；
 *   · 不打印任何密钥明文：令牌只从 config.json 读进内存做请求头；
 *   · 写入前备份整份桥接 config.json；
 *   · 回滚 = 把备份里的 wake/tokenGuard 经同一接口写回（磁盘与内存一致）。
 *
 * 用法：
 *   node config-one-click.mjs get
 *   node config-one-click.mjs set wake noActionLimit 4
 *   node config-one-click.mjs set tokenGuard maxOutboundPerTurn 12
 *   node config-one-click.mjs apply ./patch.json
 *   node config-one-click.mjs list-backups
 *   node config-one-click.mjs rollback <backup-name-or-path>
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// 桥接根解析：插件可能以 link 方式安装，层级不能写死。
// 依次试 SURFCORE_ROOT / 插件目录上三级 / 当前目录 / 常见默认位置，探针必须同时看到 config.json 与 src/bridge.js。
function looksLikeRoot(dir) {
  try {
    return fs.existsSync(path.join(dir, 'config.json')) && fs.existsSync(path.join(dir, 'src', 'bridge.js'));
  } catch { return false; }
}
const ROOT = [
  process.env.SURFCORE_ROOT,
  process.env.SURFCORE_QQBOT_ROOT,
  path.resolve(HERE, '..', '..', '..'),
  process.cwd(),
  path.join(os.homedir(), 'Documents', 'deepseek-harness', 'default-workspace', 'surfcore'),
].filter(Boolean).find(looksLikeRoot);
if (!ROOT) {
  process.stderr.write(`${JSON.stringify({ ok: false, code: 'NO_ROOT', error: '找不到桥接根目录（需要同时有 config.json 和 src/bridge.js）；可用 SURFCORE_ROOT 指定' })}\n`);
  process.exit(1);
}
const CONFIG = path.join(ROOT, 'config.json');
const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const BACKUP_DIR = path.join(DSH_HOME, 'surfcore', 'backups');
const API = '/api/socialV2/config';
const GROUPS = ['wake', 'tokenGuard'];

function bool() { return { kind: 'bool' }; }
function int(min, max) { return { kind: 'int', min, max }; }
function num(min, max) { return { kind: 'num', min, max }; }
function str(max = 5000) { return { kind: 'str', max }; }
function enumOf(values) { return { kind: 'enum', values }; }
function listOfString() { return { kind: 'list', max: 100 }; }

const SCHEMA = {
  wake: {
    defaultMode: enumOf(['diving', 'active']),
    preSleepWaitEnabled: bool(),
    preSleepWaitMs: int(0, 3600000),
    recommendedDefaultInfinite: bool(),
    sleepMinMs: int(0, 86400000),
    sleepMaxMs: int(0, 86400000),
    recommendedSleepMinMs: int(0, 86400000),
    recommendedSleepMaxMs: int(0, 86400000),
    recommendedProbability: num(0, 1),
    recommendedKeywords: listOfString(),
    recommendedAtMention: bool(),
    recommendedNameMention: bool(),
    recommendedQuestion: bool(),
    recommendedPoke: bool(),
    recommendedHint: str(),
    batchWindowMs: int(1000, 3600000),
    batchWindowPrivateMs: int(1000, 3600000),
    batchWindowDirectMs: int(1000, 3600000),
    batchWindowMaxHoldMs: int(0, 3600000),
    localFilterEnabled: bool(),
    localFilterDryRun: bool(),
    localFilterJunk: bool(),
    localFilterRecentReplyMs: int(0, 86400000),
    localFilterRateWindowMs: int(0, 86400000),
    localFilterRateMax: int(0, 1000),
    maxWakePerMinute: int(0, 1000),
    maxWakePerHour: int(0, 10000),
    noActionLimit: int(0, 1000),
    maxWakeConfigReminders: int(0, 100),
  },
  tokenGuard: {
    enabled: bool(),
    maxWakesPerDay: int(0, 10000),
    privateMaxWakesPerDay: int(0, 10000),
    minWakeGapMs: int(0, 86400000),
    directBypassGap: bool(),
    directBypassDay: bool(),
    replyCheckFree: bool(),
    maxOutboundPerTurn: int(0, 100),
    maxDailyCostCNY: num(0, 100000),
    perGroupEnabled: bool(),
    perGroupDailyCostCNY: num(0, 100000),
  },
};

function fail(message, code = 'BAD_INPUT') {
  const err = new Error(message);
  err.code = code;
  throw err;
}

function check(value, rule) {
  switch (rule.kind) {
    case 'bool':
      return typeof value === 'boolean' ? { ok: true } : { ok: false, reason: '必须是 true/false' };
    case 'int':
      return Number.isInteger(value) && value >= rule.min && value <= rule.max
        ? { ok: true } : { ok: false, reason: `必须是 ${rule.min}~${rule.max} 的整数` };
    case 'num':
      return typeof value === 'number' && Number.isFinite(value) && value >= rule.min && value <= rule.max
        ? { ok: true } : { ok: false, reason: `必须是 ${rule.min}~${rule.max} 的数字` };
    case 'str':
      return typeof value === 'string' && value.length <= rule.max
        ? { ok: true } : { ok: false, reason: `必须是 <=${rule.max} 字的字符串` };
    case 'enum':
      return rule.values.includes(value) ? { ok: true } : { ok: false, reason: `只能是 ${rule.values.join('/')}` };
    case 'list':
      return Array.isArray(value) && value.length <= rule.max && value.every((v) => typeof v === 'string')
        ? { ok: true } : { ok: false, reason: `必须是 <=${rule.max} 项的字符串数组` };
    default:
      return { ok: false, reason: '未知规则' };
  }
}

function validatePatch(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) fail('patch 必须是 JSON 对象');
  const out = {};
  for (const group of Object.keys(patch)) {
    if (!GROUPS.includes(group)) fail(`不支持的分组「${group}」；本工具只管 ${GROUPS.join(' / ')}`);
    const values = patch[group];
    if (!values || typeof values !== 'object' || Array.isArray(values)) fail(`${group} 必须是对象`);
    const schema = SCHEMA[group];
    out[group] = {};
    for (const [key, value] of Object.entries(values)) {
      const rule = schema[key];
      if (!rule) fail(`${group}.${key} 不在白名单里（拒绝写入，防止手滑写坏其它参数）`);
      const verdict = check(value, rule);
      if (!verdict.ok) fail(`${group}.${key} ${verdict.reason}`);
      out[group][key] = value;
    }
  }
  if (!Object.keys(out).length) fail('patch 为空，没有要写的字段');
  return out;
}

function readConfig() {
  let text = fs.readFileSync(CONFIG, 'utf8');
  if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
  return JSON.parse(text);
}

function token() {
  const t = String(readConfig().consoleToken ?? '').trim();
  if (!t) fail('config.json 里没有 consoleToken，无法调用桥接管理接口', 'NO_TOKEN');
  return t; // 只进请求头，绝不输出
}

function base() {
  const port = Number(readConfig().consolePort) || 3100;
  return `http://127.0.0.1:${port}`;
}

async function api(pathname, { method = 'GET', body } = {}) {
  const res = await fetch(`${base()}${pathname}`, {
    method,
    headers: {
      accept: 'application/json',
      'x-console-token': token(),
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = { raw: text.slice(0, 300) }; }
  if (!res.ok || data?.ok === false) {
    fail(`桥接口返回 ${res.status}：${data?.error ?? data?.raw ?? text.slice(0, 200)}`, 'API_ERROR');
  }
  return data;
}

function backupConfig(label = 'one-click-config') {
  try {
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const dest = path.join(BACKUP_DIR, `${label}-${stamp}.json`);
    fs.copyFileSync(CONFIG, dest);
    return dest;
  } catch (error) {
    fail(`备份失败，已中止写入（没有恢复点就不写）：${error.message}`, 'BACKUP_FAILED');
  }
}

function resolveBackup(nameOrPath) {
  if (!nameOrPath) fail('rollback 需要备份文件名或路径', 'BAD_INPUT');
  const p = path.isAbsolute(nameOrPath) || nameOrPath.includes(path.sep) || nameOrPath.includes('/')
    ? path.resolve(nameOrPath)
    : path.join(BACKUP_DIR, path.basename(nameOrPath));
  if (!fs.existsSync(p)) fail(`备份不存在：${p}`, 'NOT_FOUND');
  return p;
}

function print(obj) { process.stdout.write(`${JSON.stringify(obj, null, 2)}\n`); }

async function writePatch(rawPatch, action) {
  const validated = validatePatch(rawPatch); // 校验失败直接抛，绝不备份/写入
  const before = await api(API);
  const backup = backupConfig();              // 写入前备份，失败即中止
  const data = await api(API, { method: 'POST', body: validated });
  const after = data.config ?? {};
  const diff = {};
  for (const group of Object.keys(validated)) {
    diff[group] = {};
    for (const key of Object.keys(validated[group])) {
      diff[group][key] = { before: before.config?.[group]?.[key] ?? null, after: after[group]?.[key] ?? null };
    }
  }
  print({
    ok: true,
    action,
    backup,
    applied: validated,
    diff,
    rollback: `node ${path.basename(fileURLToPath(import.meta.url))} rollback "${path.basename(backup)}"`,
    note: '已通过桥接接口写入：磁盘与内存一致，无需重启 DSH 或桥接',
  });
}

async function main() {
  const [cmd, ...args] = process.argv.slice(2);
  if (!cmd || cmd === 'help' || cmd === '-h') {
    process.stdout.write([
      '用法：',
      '  get                                    读当前 wake / tokenGuard',
      '  set <group> <key> <json-value>         改单个字段（值必须是合法 JSON：4 / true / "diving" / ["a","b"]）',
      '  apply <json-file>                      从 JSON 文件批量改，形如 {"wake":{},"tokenGuard":{}}',
      '  list-backups                           列出可回滚的备份',
      '  rollback <backup-name-or-path>         把 wake / tokenGuard 回滚到某次备份',
      '',
    ].join('\n'));
    return;
  }

  if (cmd === 'get') {
    const data = await api(API);
    const config = data.config ?? {};
    print({ ok: true, source: 'bridge /api/socialV2/config', wake: config.wake ?? {}, tokenGuard: config.tokenGuard ?? {} });
    return;
  }

  if (cmd === 'list-backups') {
    const names = fs.existsSync(BACKUP_DIR)
      ? fs.readdirSync(BACKUP_DIR).filter((n) => /^one-click-config-.*\.json$/.test(n)).sort().reverse()
      : [];
    print({ ok: true, backupDir: BACKUP_DIR, backups: names });
    return;
  }

  if (cmd === 'set') {
    const [group, key, rawValue] = args;
    if (!group || !key || rawValue === undefined) fail('set 需要 group / key / json-value 三个参数', 'BAD_INPUT');
    let value;
    try { value = JSON.parse(rawValue); } catch { fail(`值不是合法 JSON：${rawValue}`, 'INVALID_JSON'); }
    return writePatch({ [group]: { [key]: value } }, `set ${group}.${key}`);
  }

  if (cmd === 'apply') {
    const file = args[0];
    if (!file) fail('apply 需要一个 JSON 文件路径', 'BAD_INPUT');
    let patch;
    try { patch = JSON.parse(fs.readFileSync(path.resolve(file), 'utf8')); }
    catch (error) { fail(`JSON 文件解析失败：${error.message}`, 'INVALID_JSON'); }
    return writePatch(patch, `apply ${path.basename(file)}`);
  }

  if (cmd === 'rollback') {
    const backup = resolveBackup(args[0]);
    let snapshot;
    try {
      let text = fs.readFileSync(backup, 'utf8');
      if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
      snapshot = JSON.parse(text);
    } catch (error) { fail(`备份不是合法 JSON：${error.message}`, 'INVALID_JSON'); }
    const oldV2 = snapshot?.socialV2 ?? {};
    const patch = {};
    for (const g of GROUPS) {
      if (oldV2[g] && typeof oldV2[g] === 'object') patch[g] = oldV2[g];
    }
    if (!Object.keys(patch).length) fail('备份里没有 wake / tokenGuard，无法回滚这两块', 'NOT_FOUND');
    const validated = validatePatch(patch);
    const safetyBackup = backupConfig('one-click-rollback-safety');
    const data = await api(API, { method: 'POST', body: validated });
    print({
      ok: true,
      action: 'rollback',
      fromBackup: backup,
      safetyBackup,
      applied: validated,
      current: { wake: data.config?.wake ?? {}, tokenGuard: data.config?.tokenGuard ?? {} },
      note: '已通过桥接接口写回：磁盘与内存一致，无需重启 DSH 或桥接',
    });
    return;
  }

  fail(`未知命令：${cmd}（可运行 help 看用法）`, 'BAD_INPUT');
}

main().catch((error) => {
  process.stderr.write(`${JSON.stringify({ ok: false, code: error.code ?? 'ERROR', error: error.message })}\n`);
  process.exitCode = 1;
});
