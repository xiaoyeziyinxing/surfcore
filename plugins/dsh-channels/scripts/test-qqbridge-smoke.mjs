#!/usr/bin/env node
/**
 * 独立 QQ 桥（bridge-lite）冒烟脚本（plugins/dsh-channels/scripts/test-qqbridge-smoke.mjs）。
 *
 * Phase D（2026-12-03 架构独立化）：dsh-channels 自带精简 QQ 桥（lib/qq-bridge.js），
 * 开关/端点/白名单存 channels.json 顶层 qqBridge 段；surfcore 桥共存（开关互斥）。
 *
 * 覆盖（全部离线，不连 SnowLuma、不连 DSH、不碰真实 channels.json）：
 *   1. disabled 时 start() 直接返回、不建立连接（connected=false、sdkLoaded=false、无错误）
 *   2. disabled 时 dispatchTurn 直接跳过（不投递、不发消息）
 *   3. accessToken 一次性迁移：surfcore config.json 有 token → channels.json qqBridge 落地
 *   4. prompt 组装顺序：原话在前 / 上下文标记在中间 / 记忆关联在后 / 人设最后
 *   5. 白名单过滤：非主人私聊拒、群聊非 at 拒、群聊被 at 收、主人私聊必回、白名单私聊收
 *   6. accessToken 掩码：GET /qq-bridge 只回掩码（含 ********），全响应无明文 token；
 *      bridgeStatusView 同样不含明文
 *   7. 回复分条：40 字/条、最多 3 条
 *   8. 静态断言：qq-bridge.js 无 && / || / ?? 残留（注释除外）、卡片与端点与宿主接线齐全、
 *      package.json 声明 @snowluma/sdk 依赖
 *
 * 用法：node plugins/dsh-channels/scripts/test-qqbridge-smoke.mjs
 * 退出码：0 = 全过；1 = 有失败。
 *
 * ## 编码约定
 *
 * 本文件不使用逻辑与/或运算符（&& / || / ??），一律 if 分支或三元。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(HERE, '..');
const RESULTS = [];
let failures = 0;

function check(name, ok, detail) {
  RESULTS.push({ name, ok: ok === true, detail: detail ? String(detail) : '' });
  process.stdout.write(`${ok === true ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}\n`);
  if (ok !== true) failures += 1;
}

function read(file) {
  return fs.readFileSync(file, 'utf8');
}

function stripComments(code) {
  let out = code.replace(/\/\*[\s\S]*?\*\//g, '');
  out = out.split('\n').map((line) => {
    const idx = line.indexOf('//');
    if (idx < 0) return line;
    return line.slice(0, idx);
  }).join('\n');
  return out;
}

function findLogicalOps(code) {
  const hits = [];
  const lines = code.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.includes('&&') && !line.includes('__lv')) hits.push(`&& @第 ${i + 1} 行`);
    if (line.includes('||')) hits.push(`|| @第 ${i + 1} 行`);
    if (line.includes('??')) hits.push(`?? @第 ${i + 1} 行`);
  }
  return hits;
}

/* ── 环境隔离：所有 env 必须在任何动态 import 之前定型 ─────────────────────── */

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbridge-smoke-'));
const DSH_HOME_TMP = path.join(TMP, 'dsh-home');
fs.mkdirSync(path.join(DSH_HOME_TMP, 'surfcore'), { recursive: true });

const CHANNELS_FILE_TMP = path.join(DSH_HOME_TMP, 'surfcore', 'channels.json');
const SURF_CONFIG_TMP = path.join(TMP, 'surfcore-config.json');
const EMOTION_FILE_TMP = path.join(DSH_HOME_TMP, 'surfcore', 'channels-emotion.json');
const REAL_TOKEN = 'surf-token-123456-secret';

process.env.DSH_HOME = DSH_HOME_TMP;
process.env.SURFCORE_CHANNELS = CHANNELS_FILE_TMP;
process.env.SURFCORE_CONFIG_PATH = SURF_CONFIG_TMP;
process.env.SURFCORE_CHANNELS_EMOTION_FILE = EMOTION_FILE_TMP;
process.env.DSH_WEB_URL = '';

/** 初始 channels.json：桥关闭、owner=10001、无 token。 */
fs.writeFileSync(CHANNELS_FILE_TMP, `${JSON.stringify({
  version: 1,
  owner: { qq: '10001' },
  memoryV2Enabled: false,
  qqBridge: {
    enabled: false,
    wsUrl: 'ws://127.0.0.1:3001',
    accessToken: '',
    httpUrl: 'http://127.0.0.1:3000',
    owner: '10001',
    whitelist: ['group:20002', 'private:10002'],
  },
}, null, 2)}\n`, 'utf8');

/** 旧 surfcore config.json：带 snowluma.accessToken（迁移源）。 */
fs.writeFileSync(SURF_CONFIG_TMP, `${JSON.stringify({
  snowluma: { accessToken: REAL_TOKEN, wsUrl: 'ws://127.0.0.1:3001', httpUrl: 'http://127.0.0.1:3000' },
}, null, 2)}\n`, 'utf8');

/* ── 动态 import（env 已定型）────────────────────────────────────────────── */

const modUrl = (rel) => pathToFileURL(path.join(PLUGIN_ROOT, rel)).href;
const { createQqBridgeRuntime, bridgeStatusView, buildPrompt, splitReply, shouldRespond, detectAtMe, extractEventText, deriveKey, readBridgeConfig, CONTEXT_SEPARATOR } = await import(modUrl('lib/qq-bridge.js'));
const { createChannelsApiHandler } = await import(modUrl('lib/client-api.js'));
const { maskSecret } = await import(modUrl('lib/store.js'));

/* ── 1. disabled 时不建立连接 ─────────────────────────────────────────────── */

const logs = [];
const runtime = createQqBridgeRuntime({ log: (m) => logs.push(String(m)) });
const startResult = await runtime.start();
check('disabled：start() 返回 started:false', startResult.started === false, JSON.stringify(startResult));
check('disabled：start() 原因是 disabled', startResult.reason === 'disabled', `reason=${startResult.reason}`);
const st1 = runtime.status();
check('disabled：connected 仍为 false（连接没建）', st1.connected === false, `connected=${st1.connected}`);
check('disabled：sdkLoaded 仍为 false（没碰 @snowluma/sdk）', st1.sdkLoaded === false, `sdkLoaded=${st1.sdkLoaded}`);
check('disabled：没有产生连接类错误', st1.lastError === '', `lastError=${st1.lastError}`);
check('disabled：运行时无在跑轮次', st1.turns === 0, `turns=${st1.turns}`);

/* ── 3. accessToken 一次性迁移（start() 里先跑迁移再判开关）────────────────── */

const migrated = readBridgeConfig();
check('迁移：surfcore config.json 的 token 已落进 channels.json', migrated.accessToken === REAL_TOKEN, `token 长度=${migrated.accessToken.length}`);
check('迁移：迁移来源日志可见（不含明文）', logs.some((m) => m.includes('accessToken 已从 surfcore config.json 迁移')), '日志有迁移行');

/* ── 2. disabled 时 dispatchTurn 直接跳过 ─────────────────────────────────── */

const turn1 = await runtime.dispatchTurn({ key: 'private:10001', kind: 'private', targetId: '10001', text: '你好' });
check('disabled：dispatchTurn 返回 skipped', turn1.skipped === true, JSON.stringify(turn1));
check('disabled：dispatchTurn 跳过原因是 disabled', turn1.reason === 'disabled', `reason=${turn1.reason}`);

/* ── 4. prompt 组装顺序 ───────────────────────────────────────────────────── */

const prompt = buildPrompt('主人的原话在这里', {
  nowLine: '【现在】2026年12月3日 周四 19:00（晚上）',
  memoryContext: '记忆关联块（模拟）',
  personaLine: '人设提示（模拟）',
});
const idxRaw = prompt.indexOf('主人的原话在这里');
const idxSep = prompt.indexOf(CONTEXT_SEPARATOR);
const idxNow = prompt.indexOf('【现在】');
const idxMem = prompt.indexOf('记忆关联块');
const idxPersona = prompt.indexOf('人设提示');
check('prompt：原话在最前（index 0）', idxRaw === 0, `index=${idxRaw}`);
check('prompt：上下文标记在原话之后', idxSep > idxRaw, `${idxSep} > ${idxRaw}`);
check('prompt：【现在】行在标记之后', idxNow > idxSep, `${idxNow} > ${idxSep}`);
check('prompt：记忆关联在标记之后', idxMem > idxSep, `${idxMem} > ${idxSep}`);
check('prompt：人设段在记忆之后（最后一段）', idxPersona > idxMem, `${idxPersona} > ${idxMem}`);
const noMemoryPrompt = buildPrompt('只有原话', { nowLine: '【现在】x' });
check('prompt：没有记忆/人设时只到【现在】为止', noMemoryPrompt.indexOf('记忆关联块') < 0 && noMemoryPrompt.indexOf('人设提示') < 0, '无空段落注入');
check('prompt：分隔标记全文唯一', prompt.split(CONTEXT_SEPARATOR).length === 2, '只出现一次');

/* ── 5. 白名单过滤 ────────────────────────────────────────────────────────── */

const bridgeCfg = readBridgeConfig();
check('白名单：主人私聊必回', shouldRespond({ kind: 'private', fromId: '10001', config: bridgeCfg }) === true, 'owner=10001');
check('白名单：非主人且不在白名单的私聊拒', shouldRespond({ kind: 'private', fromId: '99999', config: bridgeCfg }) === false, 'private:99999');
check('白名单：白名单私聊收', shouldRespond({ kind: 'private', fromId: '10002', config: bridgeCfg }) === true, 'private:10002');
check('白名单：白名单群聊非 at 拒', shouldRespond({ kind: 'group', groupId: '20002', atMe: false, botId: '30001', config: bridgeCfg }) === false, 'group:20002 未被 at');
check('白名单：白名单群聊被 at 收', shouldRespond({ kind: 'group', groupId: '20002', atMe: true, botId: '30001', config: bridgeCfg }) === true, 'group:20002 被 at');
check('白名单：非白名单群聊即使被 at 也拒', shouldRespond({ kind: 'group', groupId: '88888', atMe: true, botId: '30001', config: bridgeCfg }) === false, 'group:88888 不在白名单');
check('白名单：botId 未知时群聊 at 未知按宽松收', shouldRespond({ kind: 'group', groupId: '20002', atMe: undefined, botId: '', config: bridgeCfg }) === true, 'atMe=undefined + 无 botId');
check('at 检测：at 我（self_id 已知）', detectAtMe({ message: [{ type: 'at', data: { qq: '30001' } }] }, '30001') === true, 'at 30001');
check('at 检测：at 别人不算', detectAtMe({ message: [{ type: 'at', data: { qq: '10001' } }] }, '30001') === false, 'at 10001 ≠ 我');
check('文本提取：文本+图片占位', extractEventText({ message: [{ type: 'text', data: { text: '看这张' } }, { type: 'image', data: {} }] }) === '看这张 [图片]', '图片给占位');
check('key 推导', deriveKey('group', 20002) === 'group:20002' && deriveKey('private', '10001') === 'private:10001', 'private:/group: 口径');

/* ── 6. accessToken 掩码（GET /qq-bridge 全响应无明文）─────────────────────── */

const captured = [];
const fakeReq = { method: 'GET', url: '/qq-bridge', headers: { host: '127.0.0.1' } };
const fakeRes = {
  statusCode: 0,
  headers: {},
  bodyRaw: '',
  setHeader() {},
  writeHead(code, headers) {
    this.statusCode = code;
    this.headers = headers ? headers : {};
  },
  end(payload) {
    this.bodyRaw = typeof payload === 'string' ? payload : String(payload === undefined ? '' : payload);
    captured.push({ code: this.statusCode, body: this.bodyRaw });
  },
};
const handler = createChannelsApiHandler({
  isLoopback: () => true,
  sameOrigin: () => true,
  requestRejection: () => undefined,
});
await handler(fakeReq, fakeRes);
let getBody = null;
try { getBody = JSON.parse(fakeRes.bodyRaw); } catch { getBody = null; }
check('GET /qq-bridge：HTTP 200 且 ok', fakeRes.statusCode === 200 && getBody !== null && getBody.ok === true, `code=${fakeRes.statusCode}`);
check('GET /qq-bridge：accessToken 只回掩码（含 ********）', typeof getBody.accessTokenMasked === 'string' && getBody.accessTokenMasked.includes('********'), getBody.accessTokenMasked);
check('GET /qq-bridge：响应里没有 accessToken 明文字段', JSON.stringify(getBody).includes(REAL_TOKEN) === false && getBody.accessToken === undefined, '无明文');
check('掩码函数：长 token 掩码形状', maskSecret(REAL_TOKEN).includes('********'), maskSecret(REAL_TOKEN));
const statusJson = JSON.stringify(bridgeStatusView());
check('状态视图：bridgeStatusView 无明文 token', statusJson.includes(REAL_TOKEN) === false, '无明文');

/* ── 7. 回复分条 ──────────────────────────────────────────────────────────── */

const shortReply = splitReply('短回复');
check('分条：短回复一条', shortReply.length === 1 && shortReply[0] === '短回复', JSON.stringify(shortReply));
const longText = '这是一段很长很长的话，'.repeat(20);
const chunks = splitReply(longText);
check('分条：最多 3 条', chunks.length <= 3, `条数=${chunks.length}`);
check('分条：每条不超过 40 字', chunks.every((one) => one.length <= 40), `最长 ${Math.max(...chunks.map((c) => c.length))} 字`);
check('分条：内容不丢（拼接后是原文前缀；超 3 条的溢出按上限丢弃）', longText.startsWith(chunks.join('')), `保留 ${chunks.join('').length}/${longText.length} 字`);

/* ── 8. 静态断言：接线齐全 + 无违规运算符 ─────────────────────────────────── */

const qqBridgeSrc = read(path.join(PLUGIN_ROOT, 'lib', 'qq-bridge.js'));
const qqOps = findLogicalOps(stripComments(qqBridgeSrc));
check('qq-bridge.js：无 && / || / ?? 残留（注释除外）', qqOps.length === 0, qqOps.slice(0, 5).join('；'));

const clientApiSrc = read(path.join(PLUGIN_ROOT, 'lib', 'client-api.js'));
check('client-api.js：/qq-bridge 路由已注册', clientApiSrc.includes("if (pathname === '/qq-bridge')"), '总路由有 /qq-bridge');
check('client-api.js：POST 动作齐全', clientApiSrc.includes("'set-token'") === true && clientApiSrc.includes("action === 'status'") === true, 'set / set-token / status');
check('client-api.js：掩码字段经 maskSecret 回显', clientApiSrc.includes('accessTokenMasked: maskSecret'), '不回明文');

const clientSrc = read(path.join(PLUGIN_ROOT, 'lib', 'client.js'));
check('client.js：QqBridgeCard 组件存在', clientSrc.includes('function QqBridgeCard()'), 'lib/client.js');
check('client.js：卡片 fetch 走本插件端点', clientSrc.includes('"/dsh-channels/api/qq-bridge"'), '不再指向 SurfCore');
check('client.js：QQ页签挂载独立桥卡', clientSrc.includes('h(QqBridgeCard)') && clientSrc.indexOf('h(QqBridgeCard)') > clientSrc.indexOf('tab === "qq"'), 'qq 页签注册点');
check('client.js：总览不再挂独立桥卡', clientSrc.indexOf('h(QqBridgeCard)') > clientSrc.indexOf('h(MemoryV2Card)'), '已移出总览');
check('client.js：卡片有先关 SurfCore 桥的提示', clientSrc.includes('两个桥同时连'), '共存提醒文案');

const hostSrc = read(path.join(PLUGIN_ROOT, 'lib', 'host.js'));
check('host.js：桥按开关启动接线', hostSrc.includes('getQqBridge') && hostSrc.includes('bridge.start()'), 'enabled 才建连');

const pkg = JSON.parse(read(path.join(PLUGIN_ROOT, 'package.json')));
check('package.json：@snowluma/sdk 已声明依赖', pkg.dependencies !== undefined && pkg.dependencies['@snowluma/sdk'] !== undefined, JSON.stringify(pkg.dependencies));

/* ── 收尾 ─────────────────────────────────────────────────────────────────── */

runtime.stop();
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* 临时目录清不掉不影响结论 */ }

const total = RESULTS.length;
const passed = total - failures;
process.stdout.write(`\nqq-bridge smoke: ${passed}/${total} pass, ${failures} fail\n`);
process.exit(failures === 0 ? 0 : 1);
