#!/usr/bin/env node
/**
 * 三通道自检脚本（dsh-channels 包版）—— 一条命令报完 QQ / B站 / 抖音 的状态。
 *
 * 和 `node tools/channels.mjs doctor` 的区别：
 *   · doctor 是给人看的（中文表格，退出码 0/1）
 *   · 本脚本额外检查**代码层**的东西（文件在不在、语法对不对、闸门拦不拦得住），
 *     并且默认把结果同时写到 stdout 和一份 JSON 快照（便于换电脑后比对）。
 *
 * 用法：
 *   node tools/channels-selftest.mjs            人读报告
 *   node tools/channels-selftest.mjs --json     机器读
 *   node tools/channels-selftest.mjs --no-write 不写快照文件
 *
 * 退出码：0 = 全绿；1 = 有非致命问题；2 = 有致命问题。
 *
 * 拆包说明（2026-12-02）：qq-tool-restrict 属于 surfcore 插件，不在本包内。
 * 本脚本会探测 surfcore 是否可达；可达就检查它的白名单（仍是致命项），
 * 不可达就降级成提醒（本包单独安装时这条不适用）。
 *
 * ## 编码约定
 *
 * 本文件不使用逻辑与/或运算符（&& / || / ??），一律 if 分支或三元。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { doctor } from '../lib/index.js';
import { readChannels, publicView, maskPathIn } from '../lib/store.js';
import { resolveBiliTools } from '../lib/bili.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(HERE, '..');
const DSH_HOME = process.env.DSH_HOME ? process.env.DSH_HOME : path.join(
  process.env.USERPROFILE ? process.env.USERPROFILE : '.',
  '.dsh',
);
const SNAPSHOT = path.join(DSH_HOME, 'surfcore', 'channels-selftest.json');

const argv = process.argv.slice(2);
const asJson = argv.indexOf('--json') >= 0;
const noWrite = argv.indexOf('--no-write') >= 0;

const checks = [];
function add(name, ok, detail, fix) {
  checks.push({ name, ok, detail, fix: fix ? fix : '' });
}

function exists(p) {
  try {
    return fs.existsSync(p);
  } catch {
    return false;
  }
}

function errText(error) {
  if (!error) return String(error);
  if (error.message) return String(error.message);
  return String(error);
}

/** 代码层：通道层的文件都在不在。换电脑后最常见的是「装漏了某个文件」。 */
function checkFiles() {
  const files = [
    ['lib/host.js', 'DSH 宿主入口'],
    ['lib/index.js', '统一入口'],
    ['lib/store.js', '配置存储 + 主人闸门'],
    ['lib/qq.js', 'QQ 适配器'],
    ['lib/bili.js', 'B站 适配器'],
    ['lib/douyin.js', '抖音适配器'],
    ['lib/voice.js', '语音适配器（TTS + QQ 语音条）'],
    ['lib/setup.js', '首次运行向导'],
    ['lib/tools.js', 'DSH 工具注册'],
    ['lib/client-api.js', '设置页数据面（/dsh-channels/api）'],
    ['lib/http-guard-lite.js', 'HTTP 护栏（回环/同源）'],
    ['lib/client.js', '设置页（client 半边）'],
    ['tools/channels.mjs', '命令行入口'],
    ['tools/channels-selftest.mjs', '自检脚本'],
    ['tools/client-api-smoke.mjs', 'client API 冒烟脚本'],
    ['lib/env-check.mjs', '环境体检器（第三棒）'],
    ['lib/env-install.mjs', '一键安装器（第三棒）'],
    ['tools/env-doctor.mjs', '环境体检 CLI'],
    ['tools/env-install.mjs', '一键安装 CLI'],
    ['tools/env-smoke.mjs', '环境功能冒烟'],
    ['lib/bili-send/cli.mjs', 'B站 内置工具链入口'],
    ['lib/bili-send/commands/dm.mjs', 'B站 私信（内置）'],
    ['lib/bili-send/commands/comment.mjs', 'B站 评论（内置）'],
    ['lib/bili-send/lib/outbound-guard.mjs', 'B站 出站身份闸（内置）'],
    ['lib/douyin-send/im-send.mjs', '抖音私信发送（内置）'],
    ['lib/douyin-send/chrome.mjs', '抖音 CDP 客户端（内置）'],
    ['cordis.patch.yml', 'bundle 挂载声明'],
    ['package.json', '包清单（含 dsh.client 段）'],
  ];
  const missing = [];
  for (let i = 0; i < files.length; i += 1) {
    const rel = files[i][0];
    if (!exists(path.join(PLUGIN_ROOT, rel))) missing.push(rel);
  }
  if (missing.length) {
    add('通道层文件', false, `缺 ${missing.join('、')}`, '重新安装插件（plugin_manager install_bundle）');
  } else {
    add('通道层文件', true, `${files.length} 个文件都在`, '');
  }
}

/** 依赖层：B站 写操作走本包内置工具链（独立化后不再依赖 surfcore）。 */
function checkBiliTools() {
  const cfg = readChannels();
  const r = resolveBiliTools(cfg.channels.bili.biliTools);
  if (r.ok) {
    add('B站 工具链（内置）', true, `${maskPathIn(r.file)}（via ${r.via}）`, '');
  } else {
    add('B站 工具链（内置）', false, r.error, r.hint);
  }
}

/** 代码层：凭据文件权限（在 Windows 上只看是否存在；POSIX 上额外看 0600）。 */
function checkPerms() {
  const cfg = readChannels();
  const file = cfg.channels.bili.credFile;
  if (!file) {
    add('凭据文件', false, 'channels.json 里没有 bili.credFile', 'node tools/channels.mjs setup --only bili');
    return;
  }
  if (!exists(file)) {
    add('凭据文件', false, `没有 ${maskPathIn(file)}`, '把 cookie 写进这个文件，或跑 setup --only bili');
    return;
  }
  if (process.platform === 'win32') {
    add('凭据文件', true, `${maskPathIn(file)}（Windows 不检查 POSIX 权限）`, '');
    return;
  }
  try {
    const mode = fs.statSync(file).mode & 0o777;
    const tight = mode & 0o077;
    if (tight === 0) {
      add('凭据文件', true, `${maskPathIn(file)} 权限 ${mode.toString(8)}`, '');
    } else {
      add('凭据文件', false, `${maskPathIn(file)} 权限 ${mode.toString(8)}（组/其他人可读）`, `chmod 600 "${file}"`);
    }
  } catch (error) {
    add('凭据文件', false, `读不到权限：${errText(error)}`, '');
  }
}

/** 安全层：主人闸门必须真的拦得住（自测里跑一遍，不依赖人记得）。 */
async function checkOwnerGate() {
  const { assertOwnerScope } = await import('../lib/store.js');
  const cfg = readChannels();
  const owner = String(cfg.owner.qq);
  const cases = [
    ['本机会话', undefined, true],
    ['主人私聊', `private:${owner}`, true],
    ['他人私聊', 'private:999999999', false],
    ['群聊', 'group:123456', false],
    ['乱码标识', 'whatever', false],
  ];
  const bad = [];
  for (let i = 0; i < cases.length; i += 1) {
    const label = cases[i][0];
    const scope = cases[i][1];
    const want = cases[i][2];
    const got = assertOwnerScope(scope, cfg);
    if (got.ok !== want) bad.push(`${label}（期望 ${want}，实际 ${got.ok}）`);
  }
  if (bad.length) {
    add('主人闸门', false, bad.join('；'), '这是安全边界，必须修好再发消息');
  } else {
    add('主人闸门', true, '群聊/他人私聊被拒、主人私聊放行', '');
  }
}

/** 安全层：QQ 私聊越界必须被本地拦住（不依赖网关拒绝）。 */
async function checkQqBoundary() {
  const { send } = await import('../lib/index.js');
  const cfg = readChannels();
  const owner = String(cfg.owner.qq);
  const fake = owner === '1000000001' ? '1000000002' : '1000000001';
  const r = await send({ channel: 'qq', target: fake, text: 'selftest-boundary' });
  if (r.ok === true) {
    add('QQ 越界拦截', false, `私聊 ${fake} 竟然发出去了`, '检查 lib/qq.js 的 ownerQQ 闸门');
    return;
  }
  if (r.code === 'NOT_OWNER') {
    add('QQ 越界拦截', true, '非主人私聊在本地被拒（没有发请求）', '');
    return;
  }
  add('QQ 越界拦截', false, `返回了 ${r.code}，不是预期的 NOT_OWNER`, '检查闸门顺序');
}

/** 安全层：qq-tool-restrict 白名单（属于 surfcore；探测到才检查，否则降级为提醒）。 */
function checkToolRestrict() {
  // surfcore 插件目录：先按包解析，再按平级目录猜
  let surfDir = '';
  try {
    surfDir = path.dirname(fileURLToPath(import.meta.resolve('surfcore')));
  } catch {
    surfDir = '';
  }
  if (!surfDir) {
    const guess = path.resolve(PLUGIN_ROOT, '..', 'surfcore');
    if (exists(path.join(guess, 'qq-tool-restrict.mjs'))) surfDir = guess;
  }
  if (!surfDir) {
    add('qq-tool-restrict（surfcore）', true, '未检测到 surfcore —— 本包单独安装时不受它约束（安装 surfcore 后自检会复查）', '');
    return;
  }
  const allow = path.join(surfDir, 'qq-tool-restrict.allow.json');
  const impl = path.join(surfDir, 'qq-tool-restrict.mjs');
  if (!exists(impl)) {
    add('qq-tool-restrict（surfcore）', false, 'surfcore 里 qq-tool-restrict.mjs 不见了', '从备份恢复；这是 QQ 侧的硬边界');
    return;
  }
  if (!exists(allow)) {
    add('qq-tool-restrict（surfcore）', false, 'qq-tool-restrict.allow.json 不见了', '从备份恢复白名单');
    return;
  }
  try {
    const raw = JSON.parse(fs.readFileSync(allow, 'utf8'));
    const exact = Array.isArray(raw.exact) ? raw.exact.length : 0;
    const prefixes = Array.isArray(raw.prefixes) ? raw.prefixes.length : 0;
    add('qq-tool-restrict（surfcore）', true, `白名单在（exact ${exact} 项 / prefixes ${prefixes} 项）`, '');
  } catch (error) {
    add('qq-tool-restrict（surfcore）', false, `白名单不是合法 JSON：${errText(error)}`, '修好 JSON，或从 .bak-* 恢复');
  }
}

/** 隐私层：配置里不该出现明文凭据（channels.json 允许有 token，但报告里必须掩码）。 */
function checkMasking() {
  const view = publicView(readChannels());
  const text = JSON.stringify(view);
  const leaks = [];
  if (text.indexOf('"accessToken"') >= 0) leaks.push('accessToken 字段出现在公开视图里');
  if (text.indexOf('sessdata') >= 0) leaks.push('sessdata 出现在公开视图里');
  if (text.indexOf('bili_jct') >= 0) leaks.push('bili_jct 出现在公开视图里');
  if (leaks.length) {
    add('凭据掩码', false, leaks.join('；'), 'publicView 必须只给掩码');
  } else {
    add('凭据掩码', true, '公开视图里没有 token / cookie 明文字段', '');
  }
}

async function main() {
  // ① 三通道实时状态（端口/登录态/profile）
  const live = await doctor({});

  // ② 代码层 + 依赖层 + 安全层
  checkFiles();
  checkBiliTools();
  checkPerms();
  await checkOwnerGate();
  await checkQqBoundary();
  checkToolRestrict();
  checkMasking();

  const fatal = [];
  const warn = [];
  for (let i = 0; i < checks.length; i += 1) {
    if (checks[i].ok) continue;
    if (checks[i].name === '通道层文件') fatal.push(checks[i]);
    else if (checks[i].name === '主人闸门') fatal.push(checks[i]);
    else if (checks[i].name === 'QQ 越界拦截') fatal.push(checks[i]);
    else if (checks[i].name === 'qq-tool-restrict（surfcore）') fatal.push(checks[i]);
    else warn.push(checks[i]);
  }
  const channelsDown = live.channels.filter((c) => c.ready !== true);

  const report = {
    at: new Date().toISOString(),
    pluginRoot: maskPathIn(PLUGIN_ROOT),
    channels: live.channels,
    checks,
    summary: {
      channelsReady: `${live.ready}/${live.total}`,
      checksPassed: `${checks.filter((c) => c.ok).length}/${checks.length}`,
      fatal: fatal.length,
      warn: warn.length,
      channelsDown: channelsDown.map((c) => c.channel),
      ok: fatal.length === 0,
    },
    config: live.config,
  };

  if (asJson) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    const lines = [];
    lines.push('');
    lines.push('══════════ 社交通道 · 自检（dsh-channels）══════════');
    lines.push('');
    lines.push('── 通道状态 ──');
    const label = { qq: 'QQ  ', bili: 'B站 ', douyin: '抖音' };
    for (let i = 0; i < live.channels.length; i += 1) {
      const r = live.channels[i];
      const mark = r.ready === true ? '✓' : '✗';
      lines.push(`${mark} ${label[r.channel]} ${r.detail}`);
      if (r.ready !== true) {
        if (r.fix) lines.push(`     → ${r.fix}`);
      }
    }
    lines.push('');
    lines.push('── 代码 / 依赖 / 安全 ──');
    for (let i = 0; i < checks.length; i += 1) {
      const c = checks[i];
      const mark = c.ok ? '✓' : '✗';
      lines.push(`${mark} ${c.name}：${c.detail}`);
      if (!c.ok) {
        if (c.fix) lines.push(`     → ${c.fix}`);
      }
    }
    lines.push('');
    lines.push('── 汇总 ──');
    lines.push(`通道就绪：${report.summary.channelsReady}`);
    lines.push(`检查通过：${report.summary.checksPassed}`);
    lines.push(`致命问题：${report.summary.fatal}　提醒：${report.summary.warn}`);
    if (channelsDown.length) lines.push(`未就绪通道：${channelsDown.map((c) => c.channel).join(' / ')}`);
    lines.push(`配置文件：${live.config.file}`);
    lines.push(`主人 QQ ：${live.config.ownerQQ}`);
    if (!noWrite) lines.push(`快照：${maskPathIn(SNAPSHOT)}`);
    lines.push('');
    process.stdout.write(lines.join('\n'));
  }

  if (!noWrite) {
    try {
      fs.mkdirSync(path.dirname(SNAPSHOT), { recursive: true });
      fs.writeFileSync(SNAPSHOT, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    } catch {
      /* 写快照失败不影响判定 */
    }
  }

  if (fatal.length) process.exit(2);
  if (warn.length) process.exit(1);
  if (channelsDown.length) process.exit(1);
  process.exit(0);
}

main().catch((error) => {
  process.stderr.write(`${JSON.stringify({ ok: false, code: 'FATAL', error: errText(error) })}\n`);
  process.exit(2);
});
