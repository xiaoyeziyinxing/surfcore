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
 *   3b. 迁移文本层 migrateAccessTokenFromText（内存文本，不碰真实文件）：
 *       带 BOM + 非法控制字符的 JSON 也能解析出 token（线上故障②的复现形状）；
 *       正常 JSON / 无 snowluma 段 / token 空 / 解析不了 → reason 各归各位
 *   3b-2. 迁移文件层 migrateAccessTokenIfMissing（注入临时候选路径，不碰真实凭据）：
 *         候选1缺失+候选2有token → 命中候选2；两候选都不存在 → no-candidate-file；
 *         候选1无token+候选2有token → 命中候选2；候选都在但都无token → no-surfcore-token
 *   4. prompt 组装顺序：原话在前 / 上下文标记在中间 / 记忆关联在后 / 人设最后
 *   5. 白名单过滤：非主人私聊拒、群聊非 at 拒、群聊被 at 收、主人私聊必回、白名单私聊收
 *   6. accessToken 掩码：GET /qq-bridge 只回掩码（含 ********），全响应无明文 token；
 *      bridgeStatusView 同样不含明文
 *   7. 回复分条：40 字/条、最多 3 条
 *   8. 静态断言：qq-bridge.js 无 && / || / ?? 残留（注释除外）、卡片与端点与宿主接线齐全、
 *      package.json 声明 @snowluma/sdk 依赖
 *   9. 回复等待上限（2026-12-04）：默认 30 分钟 / 配置 30 分钟 deadline 用 1800000 /
 *      配置缺失回落默认 / 非法值夹到 1~60 分钟 / 等满超时发一句提示且同轮只发一次 /
 *      正常回复（未超时）行为不变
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

function numOrZero(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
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
const { createQqBridgeRuntime, bridgeStatusView, buildPrompt, ONENESS_ANCHOR, splitReply, shouldRespond, detectAtMe, extractEventText, deriveKey, readBridgeConfig, migrateAccessTokenIfMissing, migrateAccessTokenFromText, normalizeReplyTimeout, normalizeQuickReply, simplifyForQQ, endsWithContinuationPunct, voiceTailIsExtension, looksLikeEnglishThinking, detectDecisionReply, bridgeConfigDefaults, CONTEXT_SEPARATOR, REPLY_TIMEOUT_NOTICE, REPLY_TIMEOUT_MIN_MS, REPLY_TIMEOUT_MAX_MS, DSH_HTTP_TIMEOUT_MS, QUICK_REPLY_MS, QUICK_REPLY_MIN_MS, QUICK_REPLY_MAX_MS, PENDING_REPLY_MAX, PENDING_REPLY_MAX_AGE_MS, PENDING_REPLY_MAX_SENDS, PENDING_REPLY_STALE_LOAD_MS, PENDING_REPLY_FINGERPRINT_WINDOW_MS, PENDING_REPLY_GIVEUP_NOTICE, SIMPLIFY_FALLBACK, INBOX_QUEUE_MAX, INBOX_QUEUE_TTL_MS, INBOX_QUEUE_NOTICE, DISPATCH_ACK, DISPATCH_ACK_POOLS, classifyDispatchAck, pickDispatchAck, ANCHOR_REF_LINE } = await import(modUrl('lib/qq-bridge.js'));
const { createChannelsApiHandler } = await import(modUrl('lib/client-api.js'));
const { maskSecret } = await import(modUrl('lib/store.js'));
const { decodeHistoryMessages, pickFreshMessages, readReplaySeen, replaySeenPatch, historyUrl, replayId } = await import(modUrl('lib/qq-replay.js'));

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

/* ── 3b. 迁移文本层：BOM + 非法控制字符也能解析出 token（内存文本，不碰真实文件）── */

const textTokenA = 'smoke-fake-token-0001';
const textTokenC = 'smoke-fake-token-0003';
// 线上故障②的复现形状：字符串字面量里埋裸控制字符（\u0002 / \u0003），文件头再带 BOM。
const dirtyText = [
  '\uFEFF{',
  '  "snowluma": {',
  `    "accessToken": "${textTokenA}",`,
  '    "note": "before\u0002after\u0003end"',
  '  },',
  '  "dsh": { "baseUrl": "http://127.0.0.1:0" }',
  '}',
].join('\n');
const ctrlOnlyText = dirtyText.slice(1);
let strictCtrlThrew = false;
let strictCtrlMsg = '';
try { JSON.parse(ctrlOnlyText); } catch (error) {
  strictCtrlThrew = true;
  strictCtrlMsg = String(error.message ? error.message : error);
}
check('迁移文本：裸控制字符在严格 JSON.parse 下确实抛错（故障复现前提）', strictCtrlThrew === true, strictCtrlMsg);
const dirtyParsed = migrateAccessTokenFromText(dirtyText);
check('迁移文本：BOM + 非法控制字符 → 能解析出 token', dirtyParsed.changed === true, `reason=${dirtyParsed.reason}`);
check('迁移文本：解析出的 token 与源一致（没被打脏）', dirtyParsed.token === textTokenA, '值相等');
const cleanParsed = migrateAccessTokenFromText(JSON.stringify({ snowluma: { accessToken: textTokenC } }, null, 2));
check('迁移文本：正常 JSON（无 BOM 无控制字符）→ 解析出 token', cleanParsed.changed === true, `reason=${cleanParsed.reason}`);
check('迁移文本：正常 JSON 的 token 值一致', cleanParsed.token === textTokenC, '值相等');
const noSnowlumaParsed = migrateAccessTokenFromText(JSON.stringify({ dsh: { baseUrl: 'http://127.0.0.1:0' } }));
check('迁移文本：正常 JSON 但无 snowluma 段 → changed:false', noSnowlumaParsed.changed === false, `changed=${noSnowlumaParsed.changed}`);
check('迁移文本：无 snowluma 段 → reason=no-surfcore-token', noSnowlumaParsed.reason === 'no-surfcore-token', `reason=${noSnowlumaParsed.reason}`);
const emptyTokenParsed = migrateAccessTokenFromText(JSON.stringify({ snowluma: { accessToken: '' } }));
check('迁移文本：token 为空 → changed:false', emptyTokenParsed.changed === false, `changed=${emptyTokenParsed.changed}`);
check('迁移文本：token 为空 → reason=no-surfcore-token', emptyTokenParsed.reason === 'no-surfcore-token', `reason=${emptyTokenParsed.reason}`);
const garbageParsed = migrateAccessTokenFromText('这根本不是 JSON');
check('迁移文本：解析不了 → changed:false', garbageParsed.changed === false, `changed=${garbageParsed.changed}`);
check('迁移文本：解析不了 → reason=read-failed', garbageParsed.reason === 'read-failed', `reason=${garbageParsed.reason}`);
const haveTokenResult = migrateAccessTokenIfMissing({ accessToken: 'smoke-fake-token-already-set' });
check('迁移：cfg 已有 token → 不迁移', haveTokenResult.changed === false, `changed=${haveTokenResult.changed}`);
check('迁移：cfg 已有 token → reason=have-token', haveTokenResult.reason === 'have-token', `reason=${haveTokenResult.reason}`);

/* ── 3b-2. 迁移文件层：有序候选路径回退（os.tmpdir 造临时文件，不碰真实凭据）── */

const fbTokenB = 'smoke-fake-token-fb2';
const fbDir = path.join(TMP, 'pathfallback');
fs.mkdirSync(fbDir, { recursive: true });
const candMissing1 = path.join(fbDir, 'no-such-1.json');
const candMissing2 = path.join(fbDir, 'no-such-2.json');
const candWithToken = path.join(fbDir, 'cand-with-token.json');
const candNoToken1 = path.join(fbDir, 'cand-no-token-1.json');
const candNoToken2 = path.join(fbDir, 'cand-no-token-2.json');
fs.writeFileSync(candWithToken, `${JSON.stringify({ snowluma: { accessToken: fbTokenB } }, null, 2)}\n`, 'utf8');
fs.writeFileSync(candNoToken1, `${JSON.stringify({ dsh: { baseUrl: 'http://127.0.0.1:0' } }, null, 2)}\n`, 'utf8');
fs.writeFileSync(candNoToken2, `${JSON.stringify({ other: true }, null, 2)}\n`, 'utf8');
const fbA = migrateAccessTokenIfMissing({ accessToken: '' }, [candMissing1, candWithToken]);
check('迁移路径回退：候选1缺失+候选2有token → 迁移成功', fbA.changed === true, `reason=${fbA.reason}`);
check('迁移路径回退：命中的 token 与候选2一致', fbA.token === fbTokenB, `token 长度=${fbA.token.length}`);
const fbB = migrateAccessTokenIfMissing({ accessToken: '' }, [candMissing1, candMissing2]);
check('迁移路径回退：两候选都不存在 → changed:false', fbB.changed === false, `changed=${fbB.changed}`);
check('迁移路径回退：两候选都不存在 → reason=no-candidate-file', fbB.reason === 'no-candidate-file', `reason=${fbB.reason}`);
const fbC = migrateAccessTokenIfMissing({ accessToken: '' }, [candNoToken1, candWithToken]);
check('迁移路径回退：候选1无token+候选2有token → 命中候选2', fbC.changed === true, `reason=${fbC.reason}`);
check('迁移路径回退：命中候选2的 token（不是候选1的）', fbC.token === fbTokenB, '值相等');
const fbD = migrateAccessTokenIfMissing({ accessToken: '' }, [candNoToken1, candNoToken2]);
check('迁移路径回退：候选文件都在但都没 token → reason=no-surfcore-token', fbD.reason === 'no-surfcore-token', `reason=${fbD.reason}`);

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

/* ── 4b. 一体人格锚定（2026-12-06 主人铁律）─────────────────────────────────
 * 聊天路径的 prompt 必须含锚定、不含内部机制词；
 * 角色分裂话术不能写进锚定本身——模型读到禁词反而会学去自称（这正是根因）。 */
const INTERNAL_TERMS = ['小工', '后台', '派发', '工作会话', '子agent', 'dispatch', '分身', '子会话'];
check('一体锚定：常量已导出且非空', typeof ONENESS_ANCHOR === 'string' ? ONENESS_ANCHOR.length > 0 : false, `长度=${ONENESS_ANCHOR.length}`);
check('一体锚定：锚定话术自身不含内部机制词', INTERNAL_TERMS.every((w) => ONENESS_ANCHOR.includes(w) === false), '无小工/后台/派发等词');
const defaultPrompt = buildPrompt('你在干嘛');
check('一体锚定：默认 buildPrompt 产物含锚定', defaultPrompt.includes(ONENESS_ANCHOR) === true, '含锚定');
check('一体锚定：默认 buildPrompt 产物不含内部机制词', INTERNAL_TERMS.every((w) => defaultPrompt.includes(w) === false), '聊天路径干净');
check('一体锚定：原话仍在第 0 位', defaultPrompt.indexOf('你在干嘛') === 0, '原话在前');
check('一体锚定：锚定挂在系统上下文标记之后', defaultPrompt.indexOf(ONENESS_ANCHOR) > defaultPrompt.indexOf(CONTEXT_SEPARATOR), '锚定在标记后');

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
check('client.js：独立桥卡组件保留（端点仍可用）', clientSrc.includes('function QqBridgeCard()'), '组件定义保留，便于日后恢复');
check('client.js：QQ页签已移除独立桥卡挂载（去重）', clientSrc.indexOf('h(QqBridgeCard)') < 0, '不再重复显示 QQ 配置');
check('client.js：卡片有先关 SurfCore 桥的提示', clientSrc.includes('两个桥同时连'), '共存提醒文案');

const hostSrc = read(path.join(PLUGIN_ROOT, 'lib', 'host.js'));
check('host.js：桥按开关启动接线', hostSrc.includes('getQqBridge') && hostSrc.includes('bridge.start()'), 'enabled 才建连');

const pkg = JSON.parse(read(path.join(PLUGIN_ROOT, 'package.json')));
check('package.json：@snowluma/sdk 已声明依赖', pkg.dependencies !== undefined && pkg.dependencies['@snowluma/sdk'] !== undefined, JSON.stringify(pkg.dependencies));

/* ── 9. 回复等待上限（2026-12-04）───────────────────────────────────────── */

check('回复上限：默认 1800000 毫秒（30 分钟）', bridgeConfigDefaults().replyTimeoutMs === 1800000, `默认=${bridgeConfigDefaults().replyTimeoutMs}`);
check('回复上限：配置缺失回落默认 1800000', normalizeReplyTimeout({}) === 1800000, `结果=${normalizeReplyTimeout({})}`);
check('回复上限：非对象入参回落默认 1800000', normalizeReplyTimeout(undefined) === 1800000, `结果=${normalizeReplyTimeout(undefined)}`);
check('回复上限：非数字回落默认 1800000', normalizeReplyTimeout({ replyTimeoutMs: 'abc' }) === 1800000, `结果=${normalizeReplyTimeout({ replyTimeoutMs: 'abc' })}`);
check('回复上限：配置 1800000 → 用 1800000', normalizeReplyTimeout({ replyTimeoutMs: 1800000 }) === 1800000, `结果=${normalizeReplyTimeout({ replyTimeoutMs: 1800000 })}`);
check('回复上限：0 夹到下限 60000（1 分钟）', normalizeReplyTimeout({ replyTimeoutMs: 0 }) === REPLY_TIMEOUT_MIN_MS, `结果=${normalizeReplyTimeout({ replyTimeoutMs: 0 })}`);
check('回复上限：负数夹到下限 60000', normalizeReplyTimeout({ replyTimeoutMs: -5000 }) === REPLY_TIMEOUT_MIN_MS, `结果=${normalizeReplyTimeout({ replyTimeoutMs: -5000 })}`);
check('回复上限：超大值夹到上限 3600000（60 分钟）', normalizeReplyTimeout({ replyTimeoutMs: 999999999 }) === REPLY_TIMEOUT_MAX_MS, `结果=${normalizeReplyTimeout({ replyTimeoutMs: 999999999 })}`);
check('回复上限：合法值 120000 原样保留', normalizeReplyTimeout({ replyTimeoutMs: 120000 }) === 120000, `结果=${normalizeReplyTimeout({ replyTimeoutMs: 120000 })}`);
check('回复上限：readBridgeConfig 无配置字段时用默认', readBridgeConfig().replyTimeoutMs === 1800000, `当前=${readBridgeConfig().replyTimeoutMs}`);

// 静态钉住：pollReply 的 deadline 必须由生效上限算出，且上限来源为配置/注入点。
// （2026-12-04 补：pollReply 支持 limitOverride 快速窗口——主轮次传 quickMs，不传回落 effectiveReplyTimeoutMs。）
const deadlineUsesLimit = qqBridgeSrc.includes(': effectiveReplyTimeoutMs()');
const deadlineFromLimit = qqBridgeSrc.includes('const deadline = Date.now() + limit');
let deadlineOk = false;
if (deadlineUsesLimit === true) deadlineOk = deadlineFromLimit;
check('回复上限：pollReply deadline 用 effectiveReplyTimeoutMs', deadlineOk, 'deadline 由生效上限计算');
check('回复上限：无 limitOverride 时回落生效上限（主动开口/联想不变）', qqBridgeSrc.includes(': effectiveReplyTimeoutMs()') === true, '回落路径钉住');
check('回复上限：effectiveReplyTimeoutMs 读配置', qqBridgeSrc.includes('return normalizeReplyTimeout(readBridgeConfig().replyTimeoutMs)'), '线上走 channels.json 配置');
check('回复上限：POLL_STEP_MS 保持 2500', qqBridgeSrc.includes('export const POLL_STEP_MS = 2500') === true, '步长未改');

// 行为验证：注入上限 1800000 + 立刻可用的回复 → pollReply 立刻拿到，日志记录的上限是 1800000。
const rtLogs = [];
const assistantRecord = { event: { type: 'assistant/message', seq: 1, data: { message: { content: [{ type: 'text', text: '正常回复' }] } } } };
const rtFast = createQqBridgeRuntime({
  log: (m) => rtLogs.push(String(m)),
  readReplyTimeoutMs: () => 1800000,
  readWaitValueImpl: async () => ({ running: false, reason: 'idle', output: { records: [assistantRecord] } }),
  pollStepMs: 1,
});
const normalReply = await rtFast.pollReplyOnce('private:10001', Date.now() - 30000);
check('回复上限：pollReply 用 1800000 作 deadline（日志实证）', rtLogs.some((m) => m.includes('pollReply 等待上限 1800000 毫秒')), rtLogs.filter((m) => m.includes('等待上限')).join('；'));
check('回复上限：正常回复（未超时）行为不变——拿到文本', normalReply.text === '正常回复', `text=${normalReply.text}`);
check('回复上限：正常回复（未超时）行为不变——waitState idle', normalReply.waitState === 'idle', `waitState=${normalReply.waitState}`);
check('回复上限：正常回复不发超时提示', rtLogs.some((m) => m.includes('发一句超时提示')) === false, '无超时提示日志');
rtFast.stop();

// 行为验证：注入极小上限 + 一直 running → 真实走满 deadline，返回 poll-timeout-running。
const timeoutLogs = [];
const rtTimeout = createQqBridgeRuntime({
  log: (m) => timeoutLogs.push(String(m)),
  readReplyTimeoutMs: () => 8,
  readWaitValueImpl: async () => ({ running: true, reason: 'timeout', output: { records: [] } }),
  pollStepMs: 1,
});
const timedOut = await rtTimeout.pollReplyOnce('private:10001', Date.now() - 30000);
check('回复上限：等满上限返回 poll-timeout-running', timedOut.waitState === 'poll-timeout-running', `waitState=${timedOut.waitState}`);
check('回复上限：超时不打空回复（text 为空）', timedOut.text === '', `text=${timedOut.text}`);
rtTimeout.stop();

// 行为验证：超时提示只发一次（同会话同轮去重），且文案为中文短句。
const sentTexts = [];
const noticeFetch = async (url, opts) => {
  try {
    const body = JSON.parse(String(opts.body === undefined ? '' : opts.body));
    const segments = Array.isArray(body.message) ? body.message : [];
    for (const seg of segments) {
      if (seg.type === 'text') sentTexts.push(String(seg.data.text));
    }
  } catch (error) {
    sentTexts.push('PARSE_ERROR');
  }
  return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0 }) };
};
const rtNotice = createQqBridgeRuntime({ log: () => {}, fetchImpl: noticeFetch, readReplyTimeoutMs: () => 1800000 });
const noticeResult = await rtNotice.notifyTimeoutOnce('private:10001', 'private', '10001', 'poll-timeout-running');
check('超时提示：首调发出（first=true）', noticeResult.first === true, `first=${noticeResult.first}`);
check('超时提示：同轮第二次不发（second=false）', noticeResult.second === false, `second=${noticeResult.second}`);
check('超时提示：QQ 实际只收到一条', sentTexts.length === 1, `条数=${sentTexts.length}`);
const noticeTextOk = sentTexts.length === 1;
let noticeTextMatches = false;
if (noticeTextOk === true) noticeTextMatches = sentTexts[0] === REPLY_TIMEOUT_NOTICE;
check('超时提示：文案为中文短提示', noticeTextMatches, `文案=${sentTexts[0]}`);
rtNotice.stop();

/* ── 10. 底层 HTTP 超时修复（2026-12-04）─────────────────────────────────
 *   ① ensureDsh 创建 client 显式传 timeoutMs=60000（两处分支都传）；
 *   ② pollReply 遇 timeout/abort 错误 continue 重试，最终拿到回复；
 *   ③ session-not-found 仍 throw；④ 未知错误仍 throw。
 * ------------------------------------------------------------------------- */

check('HTTP 超时：DSH_HTTP_TIMEOUT_MS 常量为 60000', DSH_HTTP_TIMEOUT_MS === 60000, `常量=${DSH_HTTP_TIMEOUT_MS}`);
const timeoutPassCount = qqBridgeSrc.split('timeoutMs: DSH_HTTP_TIMEOUT_MS').length - 1;
check('HTTP 超时：ensureDsh 两处 client 创建都传 timeoutMs（首次+漂移重建）', timeoutPassCount === 2, `出现次数=${timeoutPassCount}`);
const retryBranchHasRegex = qqBridgeSrc.includes('/timeout|aborted|abort|ECONNRESET|network/i.test(message)');
const retryBranchHasNote = qqBridgeSrc.includes('忽略重试');
let retryBranchOk = false;
if (retryBranchHasRegex === true) retryBranchOk = retryBranchHasNote;
check('HTTP 超时：pollReply 超时重试分支存在（continue + 正则）', retryBranchOk, '静态钉住重试分支');
check('HTTP 超时：重试日志有节流（最多 3 次）', qqBridgeSrc.includes('timeoutRetryNotes < 3') === true, '节流上限 3');

// ② 第一次抛 timeout、第二次给正常回复 → continue 重试后拿到文本，不 throw。
const retryLogs = [];
let retryCalls = 0;
const recoveryRecord = { event: { type: 'assistant/message', seq: 7, data: { message: { content: [{ type: 'text', text: '长任务终于做完了' }] } } } };
const rtRetry = createQqBridgeRuntime({
  log: (m) => retryLogs.push(String(m)),
  readReplyTimeoutMs: () => 1800000,
  readWaitValueImpl: async () => {
    retryCalls += 1;
    if (retryCalls === 1) throw new Error('The operation was aborted due to timeout');
    return { running: false, reason: 'idle', output: { records: [recoveryRecord] } };
  },
  pollStepMs: 1,
});
let retryResult = null;
let retryThrew = false;
try { retryResult = await rtRetry.pollReplyOnce('private:10001', Date.now() - 30000); } catch (error) {
  retryThrew = true;
}
check('HTTP 超时：pollReply 遇 timeout 不 throw', retryThrew === false, `threw=${retryThrew}`);
let retryTextOk = false;
if (retryResult !== null) retryTextOk = retryResult.text === '长任务终于做完了';
check('HTTP 超时：continue 重试后拿到回复文本', retryTextOk, retryResult === null ? 'null' : `text=${retryResult.text}`);
check('HTTP 超时：确实重试过（readWaitValue 被调用 2 次）', retryCalls === 2, `调用次数=${retryCalls}`);
check('HTTP 超时：重试日志记了一句（节流可见）', retryLogs.some((m) => m.includes('忽略重试')), retryLogs.filter((m) => m.includes('忽略重试')).join('；'));
rtRetry.stop();

// 节流：连续 5 次 timeout 后恢复 → 只记 3 次重试日志，之后仍继续重试拿到回复。
const throttleLogs = [];
let throttleCalls = 0;
const throttleRecord = { event: { type: 'assistant/message', seq: 9, data: { message: { content: [{ type: 'text', text: '抖动后恢复' }] } } } };
const rtThrottle = createQqBridgeRuntime({
  log: (m) => throttleLogs.push(String(m)),
  readReplyTimeoutMs: () => 1800000,
  readWaitValueImpl: async () => {
    throttleCalls += 1;
    if (throttleCalls <= 5) throw new Error('The operation was aborted due to timeout');
    return { running: false, reason: 'idle', output: { records: [throttleRecord] } };
  },
  pollStepMs: 1,
});
const throttleResult = await rtThrottle.pollReplyOnce('private:10001', Date.now() - 30000);
const throttleNoteCount = throttleLogs.filter((m) => m.includes('忽略重试')).length;
check('HTTP 超时：重试日志节流最多 3 次', throttleNoteCount === 3, `日志条数=${throttleNoteCount}`);
check('HTTP 超时：连续 5 次超时仍重试到第 6 次拿到回复', throttleCalls === 6, `调用次数=${throttleCalls}`);
check('HTTP 超时：节流不挡最终结果（text=抖动后恢复）', throttleResult.text === '抖动后恢复', `text=${throttleResult.text}`);
rtThrottle.stop();

// ③ session-not-found 仍 throw。
const rtNotFound = createQqBridgeRuntime({
  log: () => {},
  readReplyTimeoutMs: () => 1800000,
  readWaitValueImpl: async () => { throw new Error('session/not-found: unknown session'); },
  pollStepMs: 1,
});
let notFoundMsg = '';
try { await rtNotFound.pollReplyOnce('private:10001', Date.now() - 30000); } catch (error) {
  notFoundMsg = String(error.message ? error.message : error);
}
check('HTTP 超时：session-not-found 仍 throw（会话已消失）', notFoundMsg.includes('会话已消失'), `错误=${notFoundMsg}`);
rtNotFound.stop();

// ④ 未知错误仍 throw（不放宽到吞掉真错误）。
const rtUnknown = createQqBridgeRuntime({
  log: () => {},
  readReplyTimeoutMs: () => 1800000,
  readWaitValueImpl: async () => { throw new Error('permission denied: bad scope'); },
  pollStepMs: 1,
});
let unknownMsg = '';
try { await rtUnknown.pollReplyOnce('private:10001', Date.now() - 30000); } catch (error) {
  unknownMsg = String(error.message ? error.message : error);
}
check('HTTP 超时：未知错误仍 throw（不吞真错误）', unknownMsg.includes('permission denied'), `错误=${unknownMsg}`);
rtUnknown.stop();

/* ── 11. 快速回复窗口 + 待补发队列（2026-12-04）────────────────────────────
 *   ① normalizeQuickReply：默认 20 秒 / 越界夹 5~60 秒；
 *   ② simplifyForQQ：长文本+代码块 → 1~3 条 ≤40 字、无 Markdown、取末尾结论；
 *   ③ 快速窗口 pollReply：seq>基线的新回复立即返回，旧 seq 不冒充本轮回复；
 *   ④ 待补发：登记去重 / tick 补发后移除 / seq≤基线不补发 / running 保留 /
 *      网络抖动保留 / 60 分钟超期收尾 / 队列上限 50。
 * ------------------------------------------------------------------------- */

check('快速回复：默认 20 秒', normalizeQuickReply(undefined) === 20000, `默认=${normalizeQuickReply(undefined)}`);
check('快速回复：低于 5 秒夹回 5 秒', normalizeQuickReply(3000) === QUICK_REPLY_MIN_MS, `值=${normalizeQuickReply(3000)}`);
check('快速回复：高于 60 秒夹回 60 秒', normalizeQuickReply(120000) === QUICK_REPLY_MAX_MS, `值=${normalizeQuickReply(120000)}`);
check('快速回复：合法值原样保留', normalizeQuickReply(15000) === 15000, `值=${normalizeQuickReply(15000)}`);
check('快速回复：配置默认值含 quickReplyMs=20000', bridgeConfigDefaults().quickReplyMs === QUICK_REPLY_MS, `默认=${bridgeConfigDefaults().quickReplyMs}`);
check('快速回复：常量 QUICK_REPLY_MS=20000', QUICK_REPLY_MS === 20000, `常量=${QUICK_REPLY_MS}`);

// ② 简化：长文本 + 代码块 + Markdown → 1~3 条短句。
const longRaw = [
  '## 任务记录',
  '第一句话：开始扫描目录。',
  '第二句话：收集文件清单。',
  '```js',
  'const x = 1;',
  'console.log(x);',
  '```',
  '**第三句话**：打包压缩中。',
  '- 第四句话：上传到远端。',
  '最终结论：备份全部成功，文件都在。',
].join('\n');
const simplified = simplifyForQQ(longRaw);
const simplifiedCountOk = simplified.length >= 1 ? (simplified.length <= 3 ? true : false) : false;
check('简化：产出 1~3 条', simplifiedCountOk === true, `条数=${simplified.length}，内容=${simplified.join('｜')}`);
let simplifiedAllShort = true;
for (const piece of simplified) {
  if (piece.length > 40) simplifiedAllShort = false;
}
check('简化：每条不超过 40 字', simplifiedAllShort === true, simplified.join('｜'));
const simplifiedJoined = simplified.join('\n');
check('简化：无代码块残留', simplifiedJoined.includes('```') === false, simplifiedJoined.slice(0, 80));
check('简化：无代码内容残留', simplifiedJoined.includes('const x') === false, simplifiedJoined.slice(0, 80));
const noMarkdown = simplifiedJoined.includes('**') === false ? (simplifiedJoined.includes('##') === false) : false;
check('简化：无 Markdown 加粗/标题残留', noMarkdown === true, simplifiedJoined.slice(0, 80));
check('简化：保留末尾结论', simplifiedJoined.includes('最终结论') === true, simplifiedJoined);
// 2026-12-07 主人反馈「QQ 丢了一句话」：这段清洗后 72 字，在 3×40=120 字预算内，
// 契约从「只发末尾 3 句」改成「一句不丢」——所以开头过程句也必须还在。
check('简化：预算内一句不丢（2026-12-07 修丢句）', simplifiedJoined.includes('第一句话') === true ? (simplifiedJoined.includes('第二句话') === true) : false, simplifiedJoined);
const cleanedSource = '任务记录第一句话：开始扫描目录。第二句话：收集文件清单。第三句话：打包压缩中。第四句话：上传到远端。最终结论：备份全部成功，文件都在。';
check('简化：预算内实发字数=原文清洗后字数（一字不丢）', simplifiedJoined.replace(/\s+/g, '') === cleanedSource, `实发=${simplifiedJoined.replace(/\s+/g, '')}`);
// 真超预算（>120 字）的长任务报告才退化成「只发末尾结论」，且实发确实被裁剪。
const overBudget = simplifyForQQ(`${'过程记录一条。'.repeat(16)}最终结论：备份全部成功。`);
const overJoined = overBudget.join('');
check('简化：超预算仍压到 ≤3 条', overBudget.length <= 3, `条数=${overBudget.length}`);
check('简化：超预算时保留末尾结论', overJoined.includes('最终结论') === true, overJoined.slice(0, 80));
check('简化：超预算时确实裁剪（实发 < 原文，配差异告警）', overJoined.replace(/\s+/g, '').length < 124, `实发=${overJoined.replace(/\s+/g, '').length} 原文=124`);
const emptyOut = simplifyForQQ('   ');
check('简化：空输入给兜底句', emptyOut.length === 1 ? (emptyOut[0] === SIMPLIFY_FALLBACK) : false, emptyOut.join('｜'));
const trashOut = simplifyForQQ('```\nconst only = code;\n```');
check('简化：纯代码块输入给兜底句', trashOut.length === 1 ? (trashOut[0] === SIMPLIFY_FALLBACK) : false, trashOut.join('｜'));

// ③ 快速窗口 pollReply：seq 过滤路径。
const staleRecord = { event: { type: 'assistant/message', seq: 5, data: { message: { content: [{ type: 'text', text: '上一轮的旧回复' }] } } } };
const freshRecord = { event: { type: 'assistant/message', seq: 12, data: { message: { content: [{ type: 'text', text: '短任务秒回' }] } } } };
const rtFresh = createQqBridgeRuntime({
  log: () => {},
  readWaitValueImpl: async () => ({ running: false, reason: 'idle', output: { records: [freshRecord, staleRecord] } }),
  pollStepMs: 1,
});
const freshResult = await rtFresh.pollReplyOnce('private:10001', Date.now(), 5000, 10);
check('快速窗口：seq 大于基线的新回复立即返回', freshResult.text === '短任务秒回', `text=${freshResult.text}`);
check('快速窗口：不走 20 秒安定窗（waitState=idle）', freshResult.waitState === 'idle', `waitState=${freshResult.waitState}`);
check('快速窗口：返回本轮回复的 seq', freshResult.baselineSeq === 12, `seq=${freshResult.baselineSeq}`);
rtFresh.stop();

const rtStale = createQqBridgeRuntime({
  log: () => {},
  readWaitValueImpl: async () => ({ running: false, reason: 'idle', output: { records: [staleRecord] } }),
  pollStepMs: 1,
});
const staleResult = await rtStale.pollReplyOnce('private:10001', Date.now(), 300, 10);
check('快速窗口：旧 seq 不冒充本轮回复（text 空）', staleResult.text === '', `text=${staleResult.text}`);
check('快速窗口：等满窗口返回 poll-timeout-empty', staleResult.waitState === 'poll-timeout-empty', `waitState=${staleResult.waitState}`);
check('快速窗口：超窗返回当前基线 seq（=5）', staleResult.baselineSeq === 5, `baseline=${staleResult.baselineSeq}`);
rtStale.stop();

// ③a 语音漏尾复查（2026-12-09）：模型流式追加中途读到的是完整文本的前缀（停在逗号），
// 等短窗重读拿到追加完成的完整文本，QQ 才不会把结尾「陪你耗着。」念丢。
const voiceTailFull = '语音发了，听听看。嗯……你先说嘛，是想聊点轻松的，还是有心事？我今晚哪儿也不去，陪你耗着。';
const voiceTailPartial = '语音发了，听听看。嗯……你先说嘛，是想聊点轻松的，还是有心事？我今晚哪儿也不去，';
check('语音漏尾：续句标点识别（逗号结尾）', endsWithContinuationPunct(voiceTailPartial) === true, voiceTailPartial.slice(-12));
check('语音漏尾：完整句不触发复查（句号结尾）', endsWithContinuationPunct(voiceTailFull) === false, voiceTailFull.slice(-12));
check('语音漏尾：同 seq 延伸判定', voiceTailIsExtension(voiceTailPartial, voiceTailFull, 4347, 4347) === true, 'seq 4347');
check('语音漏尾：新 seq 延伸判定', voiceTailIsExtension(voiceTailPartial, voiceTailFull, 4347, 4348) === true, 'seq 4347→4348');
check('语音漏尾：非延伸文本不误判', voiceTailIsExtension(voiceTailPartial, '完全另一句话', 4347, 4348) === false, '另一句话');
const vtLogs = [];
let vtReads = 0;
const vtPartialRec = { event: { type: 'assistant/message', seq: 4347, data: { message: { content: [{ type: 'text', text: voiceTailPartial }] } } } };
const vtFullRec = { event: { type: 'assistant/message', seq: 4347, data: { message: { content: [{ type: 'text', text: voiceTailFull }] } } } };
const rtTail = createQqBridgeRuntime({
  log: (m) => vtLogs.push(String(m)),
  readWaitValueImpl: async () => {
    vtReads += 1;
    const records = vtReads === 1 ? [vtPartialRec] : [vtFullRec];
    return { running: false, reason: 'idle', output: { records } };
  },
  pollStepMs: 1,
  tailSettleMs: 1,
});
const tailResult = await rtTail.pollReplyOnce('private:10001', Date.now(), 5000, 4300);
check('语音漏尾：复查补全后文本与完整落盘一致', tailResult.text === voiceTailFull, `text=${tailResult.text}`);
check('语音漏尾：复查确实重读了（wait 2 次）', vtReads === 2, `reads=${vtReads}`);
check('语音漏尾：复查补全有日志（失败可见）', vtLogs.some((m) => m.includes('语音漏尾复查补全')) === true, vtLogs.join('｜'));
rtTail.stop();
// 复查重读失败（异常）时沿用原文本，不阻断回复。
const rtTailFail = createQqBridgeRuntime({
  log: () => {},
  readWaitValueImpl: (() => {
    let reads = 0;
    return async () => {
      reads += 1;
      if (reads === 1) return { running: false, reason: 'idle', output: { records: [vtPartialRec] } };
      throw new Error('网络抖动');
    };
  })(),
  pollStepMs: 1,
  tailSettleMs: 1,
});
const tailFailResult = await rtTailFail.pollReplyOnce('private:10001', Date.now(), 5000, 4300);
check('语音漏尾：复查重读失败沿用原文本不卡死', tailFailResult.text === voiceTailPartial, `text=${tailFailResult.text}`);
rtTailFail.stop();

// ③b 正文护栏（2026-12-07 主人反馈）：英文思考当正文输出时不发 QQ，能回退就回退，不能回退就不发。
const enguardRaw = 'User gave a task - referencing dsh-toutiao-finance plugin to learn from';
const enguardNormal = '我在这个传图坑里已经烧了太多轮，先歇一下，等会儿再试。';
const enguardRecord = (seq, text) => ({ event: { type: 'assistant/message', seq, data: { message: { content: [{ type: 'text', text }] } } } });
check('正文护栏：真实英文思考碎片被识别', looksLikeEnglishThinking(enguardRaw) === true, enguardRaw);
check('正文护栏：三条碎片形状全部识别', looksLikeEnglishThinking('User gave a task - referencing dsh-toutiao') === true ? (looksLikeEnglishThinking('ao-finance plugin to learn from') === true ? looksLikeEnglishThinking('ng the image publishing. This is clearly') === true : false) : false, '三条碎片');
check('正文护栏：正常中文回复不拦', looksLikeEnglishThinking(enguardNormal) === false, enguardNormal);
check('正文护栏：带英文词的正常短句不拦', looksLikeEnglishThinking('OK，今晚我发给你') === false, 'OK，今晚我发给你');
check('正文护栏：带链接的正常英文不拦', looksLikeEnglishThinking('Open https://example.com/abc then click the button') === false, '带链接');
const enguardLogs = [];
const rtGuard = createQqBridgeRuntime({
  log: (m) => enguardLogs.push(String(m)),
  readWaitValueImpl: async () => ({ running: false, reason: 'idle', output: { records: [enguardRecord(781, enguardRaw), enguardRecord(779, enguardNormal), staleRecord] } }),
  pollStepMs: 1,
});
const guardFallback = await rtGuard.pollReplyOnce('private:10001', Date.now(), 5000, 700);
check('正文护栏：快速窗口命中护栏回退到上一条正常回复', guardFallback.text === enguardNormal, `text=${guardFallback.text}`);
check('正文护栏：回退回复的 seq 是正确的上一条', guardFallback.baselineSeq === 779, `seq=${guardFallback.baselineSeq}`);
check('正文护栏：命中时日志可见（失败可见）', enguardLogs.some((m) => m.includes('正文护栏拦下英文思考碎片')) === true, enguardLogs.join('｜'));
rtGuard.stop();
const rtGuardEmptyLogs = [];
const rtGuardEmpty = createQqBridgeRuntime({
  log: (m) => rtGuardEmptyLogs.push(String(m)),
  readWaitValueImpl: async () => ({ running: false, reason: 'idle', output: { records: [enguardRecord(783, enguardRaw)] } }),
  pollStepMs: 1,
});
const guardEmpty = await rtGuardEmpty.pollReplyOnce('private:10001', Date.now(), 200, 700);
check('正文护栏：无正常回复可回退时不发英文碎片', guardEmpty.text === '', `text=${guardEmpty.text}`);
check('正文护栏：无回退时 waitState=guard-empty（不吞消息，本轮不回）', guardEmpty.waitState === 'guard-empty', `waitState=${guardEmpty.waitState}`);
rtGuardEmpty.stop();
const enguardSent = [];
const enguardFetch = async (url, opts) => {
  try {
    const body = JSON.parse(String(opts.body === undefined ? '' : opts.body));
    const segments = Array.isArray(body.message) ? body.message : [];
    for (const seg of segments) {
      if (seg.type === 'text') enguardSent.push(String(seg.data.text));
    }
  } catch (error) {
    enguardSent.push('PARSE_ERROR');
  }
  return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0 }) };
};
const rtGuardDispatch = createQqBridgeRuntime({
  log: () => {},
  fetchImpl: enguardFetch,
  readWaitValueImpl: (() => {
    let reads = 0;
    const old = { event: { type: 'assistant/message', seq: 5, data: { message: { content: [{ type: 'text', text: '上一轮旧回复' }] } } } };
    return async () => {
      reads += 1;
      const records = reads === 1 ? [old] : [enguardRecord(785, enguardRaw), old];
      return { running: false, reason: 'idle', output: { records } };
    };
  })(),
  pollStepMs: 1,
  readReplyTimeoutMs: () => 200,
  dshImpl: () => ({
    callUnary: async (method) => {
      if (method === 'session/list') throw new Error('冒烟：跳过清单');
      if (method === 'session/create') return { rpcId: 'x', result: { ok: true, value: { sessionId: 'sess-guard' } } };
      if (method === 'session/prompt') return { rpcId: 'x', result: { ok: true, value: { accepted: true } } };
      throw new Error(`冒烟未实现：${method}`);
    },
  }),
});
rtGuardDispatch.__forceEnabled();
const guardTurn = await rtGuardDispatch.dispatchTurn({ key: 'private:10001', kind: 'private', targetId: '10001', text: '在吗' });
check('正文护栏：命中护栏不吞消息（本轮返回 guarded，下一轮照常）', guardTurn.waitState === 'guard-empty' ? guardTurn.guarded === true : false, JSON.stringify(guardTurn));
check('正文护栏：命中护栏 QQ 一条都没收到', enguardSent.length === 0, `发出=${JSON.stringify(enguardSent)}`);
rtGuardDispatch.stop();
writeChannelsJson({ bridgePendingReplies: [] });

// ④ 待补发队列（2026-12-06 清队列修真因）：同 key 一条 / 成功即移除 / 跨 tick 去重 / 陈旧加载丢弃 / 上限。
const pendingSent = [];
const pendingCapture = async (url, opts) => {
  try {
    const body = JSON.parse(String(opts.body === undefined ? '' : opts.body));
    const segments = Array.isArray(body.message) ? body.message : [];
    for (const seg of segments) {
      if (seg.type === 'text') pendingSent.push(String(seg.data.text));
    }
  } catch (error) {
    pendingSent.push('PARSE_ERROR');
  }
  return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0 }) };
};
function writeChannelsJson(extra) {
  const current = JSON.parse(fs.readFileSync(CHANNELS_FILE_TMP, 'utf8'));
  fs.writeFileSync(CHANNELS_FILE_TMP, `${JSON.stringify({ ...current, ...extra }, null, 2)}\n`, 'utf8');
}
function readChannelsJson() {
  return JSON.parse(fs.readFileSync(CHANNELS_FILE_TMP, 'utf8'));
}
let pendingWaitValue = null;
const rtPending = createQqBridgeRuntime({
  log: () => {},
  fetchImpl: pendingCapture,
  readWaitValueImpl: async () => pendingWaitValue,
  pollStepMs: 1,
});

writeChannelsJson({ bridgePendingReplies: [] });
const enqFirst = await rtPending.enqueuePendingReplyOnce({ key: 'private:10001', kind: 'private', targetId: '10001', sessionId: 'sess-a', baselineSeq: 10 });
const enqDup = await rtPending.enqueuePendingReplyOnce({ key: 'private:10001', kind: 'private', targetId: '10001', sessionId: 'sess-a', baselineSeq: 10 });
check('待补发：登记成功', enqFirst === true, `first=${enqFirst}`);
check('待补发：同 key 重复登记返回 false（不新增）', enqDup === false, `dup=${enqDup}`);
check('待补发：同会话只挂一条 pending', readChannelsJson().bridgePendingReplies.length === 1, `条数=${readChannelsJson().bridgePendingReplies.length}`);
check('待补发：重复登记 baseline 被更新', numOrZero(readChannelsJson().bridgePendingReplies[0].baselineSeq) === 10, `baseline=${numOrZero(readChannelsJson().bridgePendingReplies[0].baselineSeq)}`);
const enqOther = await rtPending.enqueuePendingReplyOnce({ key: 'private:10001', kind: 'private', targetId: '10001', sessionId: 'sess-a', baselineSeq: 25 });
check('待补发：同 key 换基线仍只一条（更新不 push）', enqOther === false ? (readChannelsJson().bridgePendingReplies.length === 1) : false, `条数=${readChannelsJson().bridgePendingReplies.length}`);
check('待补发：换基线后 baseline 更新为 25', numOrZero(readChannelsJson().bridgePendingReplies[0].baselineSeq) === 25, `baseline=${numOrZero(readChannelsJson().bridgePendingReplies[0].baselineSeq)}`);

pendingWaitValue = { running: false, reason: 'idle', output: { records: [{ event: { type: 'assistant/message', seq: 30, data: { message: { content: [{ type: 'text', text: '长任务做完啦，备份全部成功。' }] } } } }] } };
await rtPending.runPendingReplyTick();
check('待补发：tick 检测到新回复并简化发出', pendingSent.includes('长任务做完啦，备份全部成功。') === true, pendingSent.join('｜'));
check('待补发：发送成功后 pending 立即移除', readChannelsJson().bridgePendingReplies.length === 0, `剩余=${readChannelsJson().bridgePendingReplies.length}`);

// 2026-12-07 紧急修（旁白闸误伤聊天）：待补发 tick 移除旁白闸——聊天 pending 该发就发。
// 铁律：拿不准就发出去，宁漏旁白不吞聊天；工作会话旁白仍被 dispatch 链路终态闸拦（见 test-dispatch-report-smoke）。
pendingWaitValue = { running: false, reason: 'idle', output: { records: [{ event: { type: 'assistant/message', seq: 35, data: { message: { content: [{ type: 'text', text: '正在洗头呢，等会儿回你，你说的那家店已加上收藏了。' }] } } } }] } };
writeChannelsJson({ bridgePendingReplies: [{ key: 'private:10001', kind: 'private', targetId: '10001', sessionId: 'sess-a', baselineSeq: 30, queuedAt: Date.now() }] });
const sentBeforeChat = pendingSent.length;
await rtPending.runPendingReplyTick();
const chatJoined = pendingSent.slice(sentBeforeChat).join('');
check('旁白闸不吞聊天：含正在/已加上 的正常聊天回复真实发出', pendingSent.length > sentBeforeChat, `前后差=${pendingSent.length - sentBeforeChat}`);
check('旁白闸不吞聊天：内容真实到达 OneBot（含关键词）', chatJoined.includes('收藏') === true, chatJoined.slice(0, 80));
check('旁白闸不吞聊天：发送成功后 pending 移除', readChannelsJson().bridgePendingReplies.length === 0, `剩余=${readChannelsJson().bridgePendingReplies.length}`);

// 聊天 pending 里带工作旁白文案也照发（宁漏旁白不吞聊天）。
pendingWaitValue = { running: false, reason: 'idle', output: { records: [{ event: { type: 'assistant/message', seq: 36, data: { message: { content: [{ type: 'text', text: '校验已加上，语法通过。现在建立图片星座登记表，再冒烟验证拦截效果。' }] } } } }] } };
writeChannelsJson({ bridgePendingReplies: [{ key: 'private:10001', kind: 'private', targetId: '10001', sessionId: 'sess-b', baselineSeq: 35, queuedAt: Date.now() }] });
const sentBeforeNarr = pendingSent.length;
await rtPending.runPendingReplyTick();
const narrJoined = pendingSent.slice(sentBeforeNarr).join('');
check('宁漏不吞：聊天 pending 的旁白文案也发出（pending tick 不再拦）', pendingSent.length > sentBeforeNarr, `前后差=${pendingSent.length - sentBeforeNarr}`);
check('宁漏不吞：旁白文案真实到达（含星座登记表）', narrJoined.includes('星座登记表') === true, narrJoined.slice(0, 80));
check('宁漏不吞：旁白文案 pending 也移除', readChannelsJson().bridgePendingReplies.length === 0, `剩余=${readChannelsJson().bridgePendingReplies.length}`);

// 2026-12-06 修真因：补发成功后不再跨小时盯最终结果——新 seq 不该再被旧 pending 补发。
pendingWaitValue = { running: false, reason: 'idle', output: { records: [{ event: { type: 'assistant/message', seq: 45, data: { message: { content: [{ type: 'text', text: '最终结果：两阶段都搬完，核实全绿。' }] } } } }] } };
const sentBeforeFinal = pendingSent.length;
await rtPending.runPendingReplyTick();
check('清队列：pending 移除后最终结果不再被旧记录补发', pendingSent.length === sentBeforeFinal, `前后差=${pendingSent.length - sentBeforeFinal}`);
check('清队列：补发上限常量为 1（成功即移除）', PENDING_REPLY_MAX_SENDS === 1, `上限=${PENDING_REPLY_MAX_SENDS}`);

// 跨 tick 内容去重：同一句隔几小时又被新 pending 抓到 → 5 分钟指纹窗拦住。
const crossTickText = '跨 tick 去重测试句：任务完成啦。';
pendingWaitValue = { running: false, reason: 'idle', output: { records: [{ event: { type: 'assistant/message', seq: 50, data: { message: { content: [{ type: 'text', text: crossTickText }] } } } }] } };
writeChannelsJson({ bridgePendingReplies: [{ key: 'private:10001', kind: 'private', targetId: '10001', sessionId: 'sess-c', baselineSeq: 40, queuedAt: Date.now() }] });
await rtPending.runPendingReplyTick();
check('跨 tick 去重：第一次照常发出', pendingSent.includes(crossTickText) === true, pendingSent.join('｜'));
check('跨 tick 去重：指纹窗为 5 分钟', PENDING_REPLY_FINGERPRINT_WINDOW_MS === 300000, `窗口=${PENDING_REPLY_FINGERPRINT_WINDOW_MS}`);
writeChannelsJson({ bridgePendingReplies: [{ key: 'private:10001', kind: 'private', targetId: '10001', sessionId: 'sess-x', baselineSeq: 40, queuedAt: Date.now() }] });
const sentBeforeCrossTick = pendingSent.length;
await rtPending.runPendingReplyTick();
check('跨 tick 去重：同一句再登记也不重发', pendingSent.length === sentBeforeCrossTick, `前后差=${pendingSent.length - sentBeforeCrossTick}`);
check('跨 tick 去重：命中后 pending 也移除', readChannelsJson().bridgePendingReplies.length === 0, `剩余=${readChannelsJson().bridgePendingReplies.length}`);

// 加载时丢弃陈旧 pending（> 2 小时）：未读队列的 readPendingReplies 顺手清掉并写回。
// running=true 让新鲜那条本轮不发送，专测「加载清理 + 保留」两件事。
const staleQueued = { key: 'private:old', kind: 'private', targetId: 'old', sessionId: 'sess-old-queued', baselineSeq: 1, queuedAt: Date.now() - PENDING_REPLY_STALE_LOAD_MS - 60000 };
const freshQueued = { key: 'private:fresh', kind: 'private', targetId: 'fresh', sessionId: 'sess-fresh', baselineSeq: 1, queuedAt: Date.now() };
writeChannelsJson({ bridgePendingReplies: [staleQueued, freshQueued] });
pendingWaitValue = { running: true, reason: 'timeout' };
const loadResult = await rtPending.runPendingReplyTick();
const afterLoad = readChannelsJson().bridgePendingReplies;
check('陈旧清理：加载时丢弃超过 2 小时的 pending', afterLoad.some((p) => p.key === 'private:old') === false, `剩余 key=${afterLoad.map((p) => p.key).join(',')}`);
check('陈旧清理：新鲜 pending 保留', afterLoad.some((p) => p.key === 'private:fresh') === true, `剩余 key=${afterLoad.map((p) => p.key).join(',')}`);
check('陈旧清理：常量为 2 小时', PENDING_REPLY_STALE_LOAD_MS === 7200000, `常量=${PENDING_REPLY_STALE_LOAD_MS}`);
check('陈旧清理：tick 已检查过保留的那条', loadResult !== null ? (loadResult.checked === 1) : false, `checked=${loadResult === null ? 'null' : loadResult.checked}`);
writeChannelsJson({ bridgePendingReplies: [] });

// seq <= baseline 不补发。
writeChannelsJson({ bridgePendingReplies: [{ key: 'private:10001', kind: 'private', targetId: '10001', sessionId: 'sess-a', baselineSeq: 30, queuedAt: Date.now() }] });
const sentBeforeStale = pendingSent.length;
await rtPending.runPendingReplyTick();
check('待补发：seq 不大于基线不补发', pendingSent.length === sentBeforeStale, `前后差=${pendingSent.length - sentBeforeStale}`);
check('待补发：未完成保留在队列', readChannelsJson().bridgePendingReplies.length === 1, `剩余=${readChannelsJson().bridgePendingReplies.length}`);

// running=true 保留不发送。
pendingWaitValue = { running: true, reason: 'timeout' };
await rtPending.runPendingReplyTick();
check('待补发：DSH 还在跑时保留且不发送', readChannelsJson().bridgePendingReplies.length === 1 ? (pendingSent.length === sentBeforeStale) : false, `剩余=${readChannelsJson().bridgePendingReplies.length}`);

// 网络抖动：查询失败保留，下轮重试。
pendingWaitValue = null;
const rtShaky = createQqBridgeRuntime({
  log: () => {},
  fetchImpl: pendingCapture,
  readWaitValueImpl: async () => { throw new Error('The operation was aborted due to timeout'); },
  pollStepMs: 1,
});
writeChannelsJson({ bridgePendingReplies: [{ key: 'private:10001', kind: 'private', targetId: '10001', sessionId: 'sess-a', baselineSeq: 30, queuedAt: Date.now() }] });
const sentBeforeShaky = pendingSent.length;
await rtShaky.runPendingReplyTick();
check('待补发：查询抖动时保留队列不误删', readChannelsJson().bridgePendingReplies.length === 1, `剩余=${readChannelsJson().bridgePendingReplies.length}`);
check('待补发：查询抖动时不误发消息', pendingSent.length === sentBeforeShaky, `前后差=${pendingSent.length - sentBeforeShaky}`);
rtShaky.stop();

// 60 分钟超期：发收尾提示并移除。
pendingWaitValue = { running: true, reason: 'timeout' };
writeChannelsJson({ bridgePendingReplies: [{ key: 'private:10001', kind: 'private', targetId: '10001', sessionId: 'sess-old', baselineSeq: 10, queuedAt: Date.now() - PENDING_REPLY_MAX_AGE_MS - 60000 }] });
await rtPending.runPendingReplyTick();
check('待补发：超期发收尾提示', pendingSent.includes(PENDING_REPLY_GIVEUP_NOTICE) === true, pendingSent.join('｜'));
check('待补发：超期后从队列移除', readChannelsJson().bridgePendingReplies.length === 0, `剩余=${readChannelsJson().bridgePendingReplies.length}`);
check('待补发：收尾文案为中文短句', PENDING_REPLY_GIVEUP_NOTICE.includes('忙完') === true, PENDING_REPLY_GIVEUP_NOTICE);

// 2026-12-08 QQ 三症状回归修复：待补发路径识别派发标记 —— 活儿照派、标记不发 QQ、不再敷衍。
{
  const pendingMarkerSent = [];
  const pendingMarkerCapture = async (url, opts) => {
    try {
      const body = JSON.parse(String(opts.body === undefined ? '' : opts.body));
      const segments = Array.isArray(body.message) ? body.message : [];
      for (const seg of segments) {
        if (seg.type === 'text') pendingMarkerSent.push(String(seg.data.text));
      }
    } catch (error) {
      pendingMarkerSent.push('PARSE_ERROR');
    }
    return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0 }) };
  };
  const markerText = '{"dispatch":true,"text":"帮我写一篇头条文章"}';
  const dispatchCalls = [];
  let markerWaitValue = { running: false, reason: 'idle', output: { records: [
    { event: { type: 'assistant/message', seq: 60, data: { message: { content: [{ type: 'text', text: markerText }] } } } },
  ] } };
  const rtMarker = createQqBridgeRuntime({
    log: () => {},
    fetchImpl: pendingMarkerCapture,
    readWaitValueImpl: async () => markerWaitValue,
    pollStepMs: 1,
    dispatchImpl: () => ({
      dispatcher: { list: () => ({ running: [] }) },
      tryDispatch: async (channel, text) => {
        dispatchCalls.push({ channel, text });
        return { dispatched: true, taskId: 'dt-pending-marker' };
      },
    }),
  });
  writeChannelsJson({ bridgePendingReplies: [
    { key: 'private:10001', kind: 'private', targetId: '10001', sessionId: 'sess-a', baselineSeq: 50, queuedAt: Date.now() },
  ] });
  await rtMarker.runPendingReplyTick();
  check('待补发派发补判：标记识别后真的派出去', dispatchCalls.length === 1 ? (dispatchCalls[0].channel === 'qq' ? dispatchCalls[0].text.includes('头条文章') : false) : false, JSON.stringify(dispatchCalls));
  check('待补发派发补判：标记 JSON 绝不发 QQ', pendingMarkerSent.every((t) => t.includes('dispatch') === false), JSON.stringify(pendingMarkerSent));
  check('待补发派发补判：只回一句短确认，不是敷衍兜底句', pendingMarkerSent.length === 1 ? (pendingMarkerSent[0].length <= 20 ? pendingMarkerSent[0].includes('细节在 DSH') === false : false) : false, JSON.stringify(pendingMarkerSent));
  check('待补发派发补判：pending 移除（结果走回报链路）', readChannelsJson().bridgePendingReplies.length === 0, `剩余=${readChannelsJson().bridgePendingReplies.length}`);
  // 派发没成：发兜底短句、绝不发标记原文。
  const failSent = [];
  const failCapture = async (url, opts) => {
    try {
      const body = JSON.parse(String(opts.body === undefined ? '' : opts.body));
      const segments = Array.isArray(body.message) ? body.message : [];
      for (const seg of segments) {
        if (seg.type === 'text') failSent.push(String(seg.data.text));
      }
    } catch (error) {
      failSent.push('PARSE_ERROR');
    }
    return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0 }) };
  };
  const rtMarkerFail = createQqBridgeRuntime({
    log: () => {},
    fetchImpl: failCapture,
    readWaitValueImpl: async () => markerWaitValue,
    pollStepMs: 1,
    dispatchImpl: () => ({
      dispatcher: { list: () => ({ running: [] }) },
      tryDispatch: async () => ({ dispatched: false, reason: 'disabled' }),
    }),
  });
  writeChannelsJson({ bridgePendingReplies: [
    { key: 'private:10001', kind: 'private', targetId: '10001', sessionId: 'sess-a', baselineSeq: 50, queuedAt: Date.now() },
  ] });
  await rtMarkerFail.runPendingReplyTick();
  check('待补发派发补判：派发没成发兜底短句', failSent.length === 1 ? (failSent[0].includes('先记下') === true) : false, JSON.stringify(failSent));
  check('待补发派发补判：派发没成也不发标记原文', failSent.every((t) => t.includes('dispatch') === false), JSON.stringify(failSent));
  rtMarker.stop();
  rtMarkerFail.stop();
  writeChannelsJson({ bridgePendingReplies: [] });
}

// 2026-12-06 修「两条一样的语音」：同一 tick 两条 pending（手工写入模拟旧数据）命中同样内容，
// 跨 tick 指纹闸 + 成功即移除 → 只发一条、两条都从队列清掉，不再各发一遍。
writeChannelsJson({ bridgePendingReplies: [] });
const dupeFlushText = '看完了，那个视频演示的就是备份流程，讲得挺清楚的。';
pendingWaitValue = { running: false, reason: 'idle', output: { records: [
  { event: { type: 'assistant/message', seq: 50, data: { message: { content: [{ type: 'text', text: dupeFlushText }] } } } },
  { event: { type: 'assistant/message', seq: 51, data: { message: { content: [{ type: 'text', text: dupeFlushText }] } } } },
] } };
writeChannelsJson({ bridgePendingReplies: [
  { key: 'private:10001', kind: 'private', targetId: '10001', sessionId: 'sess-a', baselineSeq: 40, queuedAt: Date.now() },
  { key: 'private:10001', kind: 'private', targetId: '10001', sessionId: 'sess-a', baselineSeq: 49, queuedAt: Date.now() },
] });
const sentBeforeFlushDupe = pendingSent.length;
await rtPending.runPendingReplyTick();
check('防重复语音：同一 tick 两条 pending 命中同样内容只发一条', pendingSent.length - sentBeforeFlushDupe === 1, `本 tick 发出 ${pendingSent.length - sentBeforeFlushDupe} 条`);
check('防重复语音：两条 pending 发完都移除', readChannelsJson().bridgePendingReplies.length === 0, `剩余=${readChannelsJson().bridgePendingReplies.length}`);
// 相似但不完全一样的内容（改两三个字）也拦：前 40 字指纹相似度 > 0.7。
// 注意：同一 session 的两条 pending 在同一 tick 永远命中同一条最新回复（latest-wins），
// 近重复闸只在「同 key 跨 session」时触发，所以用按 sid 分流的 readWaitValueImpl 注入。
const dupeFlushNear = '看完了，那个视频演示的就是备份流程，讲得挺明白呀。';
const dupeFlushDiffA = '备份做完啦，文件都在回收站旁边放着。';
const dupeFlushDiffB = '还原演练也过了，随时可以动手。';
let dupeWaitBySid = null;
const rtFlushDupe = createQqBridgeRuntime({
  log: () => {},
  fetchImpl: pendingCapture,
  readWaitValueImpl: async (sid) => {
    if (dupeWaitBySid !== null) {
      return String(sid).includes('sess-a') === true ? dupeWaitBySid.a : dupeWaitBySid.b;
    }
    return pendingWaitValue;
  },
  pollStepMs: 1,
});
dupeWaitBySid = {
  a: { running: false, reason: 'idle', output: { records: [{ event: { type: 'assistant/message', seq: 50, data: { message: { content: [{ type: 'text', text: dupeFlushText }] } } } }] } },
  b: { running: false, reason: 'idle', output: { records: [{ event: { type: 'assistant/message', seq: 90, data: { message: { content: [{ type: 'text', text: dupeFlushNear }] } } } }] } },
};
writeChannelsJson({ bridgePendingReplies: [
  { key: 'private:10001', kind: 'private', targetId: '10001', sessionId: 'sess-a', baselineSeq: 40, queuedAt: Date.now() },
  { key: 'private:10001', kind: 'private', targetId: '10001', sessionId: 'sess-b', baselineSeq: 88, queuedAt: Date.now() },
] });
const sentBeforeNearDupe = pendingSent.length;
await rtFlushDupe.runPendingReplyTick();
check('防重复语音：相似内容（>0.7）同一 tick 只发一条', pendingSent.length - sentBeforeNearDupe === 1, `本 tick 发出 ${pendingSent.length - sentBeforeNearDupe} 条`);
// 相似闸回归：同 key 两个 session 命中内容不同 → 各发一条。
dupeWaitBySid = {
  a: { running: false, reason: 'idle', output: { records: [{ event: { type: 'assistant/message', seq: 70, data: { message: { content: [{ type: 'text', text: dupeFlushDiffA }] } } } }] } },
  b: { running: false, reason: 'idle', output: { records: [{ event: { type: 'assistant/message', seq: 91, data: { message: { content: [{ type: 'text', text: dupeFlushDiffB }] } } } }] } },
};
writeChannelsJson({ bridgePendingReplies: [
  { key: 'private:10001', kind: 'private', targetId: '10001', sessionId: 'sess-a', baselineSeq: 65, queuedAt: Date.now() },
  { key: 'private:10001', kind: 'private', targetId: '10001', sessionId: 'sess-b', baselineSeq: 89, queuedAt: Date.now() },
] });
const sentBeforeDiffFlush = pendingSent.length;
await rtFlushDupe.runPendingReplyTick();
check('防重复语音回归：内容不同的两条照常各发一条', pendingSent.length - sentBeforeDiffFlush === 2, `本 tick 发出 ${pendingSent.length - sentBeforeDiffFlush} 条`);
check('防重复语音回归：两条发完都移除不残留', readChannelsJson().bridgePendingReplies.length === 0, `剩余=${readChannelsJson().bridgePendingReplies.length}`);
// 恢复后续用例依赖的状态：空队列 + 注入复位。
dupeWaitBySid = null;
rtFlushDupe.stop();
writeChannelsJson({ bridgePendingReplies: [] });

// 队列上限 50。
writeChannelsJson({ bridgePendingReplies: [] });
for (let i = 0; i < 60; i += 1) {
  await rtPending.enqueuePendingReplyOnce({ key: `private:${10000 + i}`, kind: 'private', targetId: String(10000 + i), sessionId: `sess-${i}`, baselineSeq: i });
}
check('待补发：队列上限 50（超出的丢最旧）', readChannelsJson().bridgePendingReplies.length === PENDING_REPLY_MAX, `条数=${readChannelsJson().bridgePendingReplies.length}`);
rtPending.stop();

// 静态接线断言。
check('快速回复：主轮次用 quickReplyMs 窗口 + 基线调用 pollReply', qqBridgeSrc.includes('await pollReply(sessionId, sentAt, quickMs, baselineSeq)') === true, 'dispatchTurn 接线');
check('快速回复：pollReply 支持 limitOverride 与基线过滤', qqBridgeSrc.includes('useSeqFilter') === true, 'seq 过滤路径存在');
check('待补发：主轮次超窗登记 pending（不再发超时提示）', qqBridgeSrc.includes('enqueuePendingReply({ key, kind, targetId, sessionId, baselineSeq: reply.baselineSeq })') === true, '登记接线');
check('待补发：后台 tick 定时器接线', qqBridgeSrc.includes('PENDING_REPLY_TICK_MS') === true, '间隔常量存在');
check('待补发：直发后清理更旧 pending', qqBridgeSrc.includes('dropPendingRepliesBefore') === true, '防重复补发');
check('设置端点：GET/POST 支持 quickReplyMs', clientApiSrc.includes('QQ_BRIDGE_QUICK_REPLY') === true, 'client-api 接线');
check('设置页：快速回复秒数输入存在', clientSrc.includes('快速回复等待（秒）') === true, 'client.js 接线');
check('设置页：quickReplyMs 保存接线', clientSrc.includes('quickReplyMs:') === true, 'client.js 保存字段');

/* ── 12. 拍板识别：要点走文字 + 收尾走语音（2026-12-04）─────────────────────
 *   ① detectDecisionReply：多行编号 / 单行原文 / 未命中三种形状；
 *   ② sendDecisionReplyOnce：要点分条文字、收尾一条语音、内容不重复；
 *   ③ 语音失败降级：收尾句改走文字，不静默丢；
 *   ④ tick 端到端：命中拍板 → 文字要点 + 收尾语音；未命中 → 原压缩逻辑。
 * ------------------------------------------------------------------------- */

// ① 多行编号原文（主人拍板的真实形状）。
const decisionMulti = [
  '要你点头的三件：',
  '一、备份工具修好、把记忆全纳入',
  '二、人格正文进 v2 当 long 条目',
  '三、心情定 channels 为唯一权威',
  '你拍板，我再往下走。',
].join('\n');
const dMulti = detectDecisionReply(decisionMulti);
check('拍板识别：多行原文命中', dMulti.hit === true, `hit=${dMulti.hit}`);
check('拍板识别：拆出 3 个要点', dMulti.points.length === 3, `points=${dMulti.points.length}，内容=${dMulti.points.join('｜')}`);
check('拍板识别：保留编号结构', dMulti.points[0].startsWith('一、') === true ? (dMulti.points[1].startsWith('二、') === true ? dMulti.points[2].startsWith('三、') : false) : false, dMulti.points.join('｜'));
check('拍板识别：收尾句单独抽出', dMulti.tail.includes('你拍板') === true, `tail=${dMulti.tail}`);
check('拍板识别：要点不含收尾句', dMulti.points.join('').includes('你拍板') === false, dMulti.points.join('｜'));
let dMultiShort = true;
for (const p of dMulti.points) { if (p.length > 40) dMultiShort = false; }
check('拍板识别：每条要点 <=40 字', dMultiShort === true, dMulti.points.map((p) => p.length).join(','));

// 单行原文（主人截图里那种一句话连写）。
const decisionInline = '要你点头的三件：一、备份先修。二、人格进 v2。三、心情定权威。你拍板，我再往下走。';
const dInline = detectDecisionReply(decisionInline);
check('拍板识别：单行连写也命中', dInline.hit === true, `hit=${dInline.hit}`);
check('拍板识别：单行拆出 3 要点', dInline.points.length === 3, `points=${dInline.points.length}，内容=${dInline.points.join('｜')}`);
check('拍板识别：单行收尾抽出', dInline.tail.includes('你拍板') === true, `tail=${dInline.tail}`);

// 未命中：普通长回复不让拍板逻辑误伤。
const dMiss = detectDecisionReply('今天扫描了目录，收集文件清单，最后备份全部成功，文件都在。');
check('拍板识别：普通回复不命中', dMiss.hit === false, `hit=${dMiss.hit}`);
check('拍板识别：未命中时 points 为空', dMiss.points.length === 0, `points=${dMiss.points.length}`);

// ② sendDecisionReplyOnce：注入语音出口，分离文字/语音两个通道。
const decisionTexts = [];
const decisionVoiceCalls = [];
const decisionCapture = async (url, opts) => {
  try {
    const body = JSON.parse(String(opts.body === undefined ? '' : opts.body));
    const segments = Array.isArray(body.message) ? body.message : [];
    for (const seg of segments) {
      if (seg.type === 'text') decisionTexts.push(String(seg.data.text));
    }
  } catch (error) {
    decisionTexts.push('PARSE_ERROR');
  }
  return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0 }) };
};
let voiceMode = 'sent';
const rtDecision = createQqBridgeRuntime({
  log: () => {},
  fetchImpl: decisionCapture,
  detectVoiceImpl: async (kind, targetId, text) => {
    decisionVoiceCalls.push(text);
    if (voiceMode === 'sent') return { attempted: true, sent: true, keepText: false, reason: 'sent' };
    return { attempted: true, sent: false, keepText: true, reason: 'tts-failed' };
  },
  pollStepMs: 1,
});
const dOutcome = await rtDecision.sendDecisionReplyOnce('private', '10001', dMulti);
check('拍板发送：报告至少发出一条', dOutcome.sentAny === true, `sentAny=${dOutcome.sentAny}`);
check('拍板发送：语音成功时 voiceSent=true', dOutcome.voiceSent === true, `voiceSent=${dOutcome.voiceSent}`);
check('拍板发送：文字恰好 3 条要点', decisionTexts.length === 3, `文字条数=${decisionTexts.length}，内容=${decisionTexts.join('｜')}`);
check('拍板发送：语音恰好 1 条收尾', decisionVoiceCalls.length === 1, `语音条数=${decisionVoiceCalls.length}，内容=${decisionVoiceCalls.join('｜')}`);
check('拍板发送：收尾语音内容正确', decisionVoiceCalls[0].includes('你拍板') === true, decisionVoiceCalls[0]);
check('拍板发送：要点文字与收尾不重复', decisionTexts.join('').includes('你拍板') === false, decisionTexts.join('｜'));

// ③ 语音失败降级：收尾句改走文字。
decisionTexts.length = 0;
decisionVoiceCalls.length = 0;
voiceMode = 'failed';
const dFallback = await rtDecision.sendDecisionReplyOnce('private', '10001', dMulti);
check('拍板降级：语音失败时 voiceSent=false', dFallback.voiceSent === false, `voiceSent=${dFallback.voiceSent}`);
check('拍板降级：语音仍尝试过一次', decisionVoiceCalls.length === 1, `语音条数=${decisionVoiceCalls.length}`);
check('拍板降级：收尾句降级为文字（共 4 条）', decisionTexts.length === 4, `文字条数=${decisionTexts.length}，内容=${decisionTexts.join('｜')}`);
check('拍板降级：收尾文字内容正确', decisionTexts[decisionTexts.length - 1].includes('你拍板') === true, decisionTexts[decisionTexts.length - 1]);
rtDecision.stop();

// ④ tick 端到端：命中拍板 → 文字要点 + 收尾语音；未命中 → 原压缩逻辑。
const tickTexts = [];
const tickVoices = [];
const tickCapture = async (url, opts) => {
  try {
    const body = JSON.parse(String(opts.body === undefined ? '' : opts.body));
    const segments = Array.isArray(body.message) ? body.message : [];
    for (const seg of segments) {
      if (seg.type === 'text') tickTexts.push(String(seg.data.text));
    }
  } catch (error) {
    tickTexts.push('PARSE_ERROR');
  }
  return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0 }) };
};
let tickWaitValue = null;
const rtDecisionTick = createQqBridgeRuntime({
  log: () => {},
  fetchImpl: tickCapture,
  readWaitValueImpl: async () => tickWaitValue,
  detectVoiceImpl: async (kind, targetId, text) => {
    tickVoices.push(text);
    return { attempted: true, sent: true, keepText: false, reason: 'sent' };
  },
  pollStepMs: 1,
});
const decisionRecord = { event: { type: 'assistant/message', seq: 88, data: { message: { content: [{ type: 'text', text: decisionMulti }] } } } };
writeChannelsJson({ bridgePendingReplies: [{ key: 'private:10001', kind: 'private', targetId: '10001', sessionId: 'sess-d', baselineSeq: 10, queuedAt: Date.now() }] });
tickWaitValue = { running: false, reason: 'idle', output: { records: [decisionRecord] } };
await rtDecisionTick.runPendingReplyTick();
check('拍板 tick：命中后要点走文字', tickTexts.length === 3, `文字条数=${tickTexts.length}，内容=${tickTexts.join('｜')}`);
check('拍板 tick：收尾走语音一次', tickVoices.length === 1, `语音条数=${tickVoices.length}，内容=${tickVoices.join('｜')}`);
check('拍板 tick：发完后 pending 也移除', readChannelsJson().bridgePendingReplies.length === 0, `剩余=${readChannelsJson().bridgePendingReplies.length}`);
writeChannelsJson({ bridgePendingReplies: [] });

// 未命中拍板：沿用原压缩逻辑（回归）。
tickTexts.length = 0;
tickVoices.length = 0;
const plainRecord = { event: { type: 'assistant/message', seq: 99, data: { message: { content: [{ type: 'text', text: '长任务做完啦，备份全部成功，文件都在，随时可以查。' }] } } } };
writeChannelsJson({ bridgePendingReplies: [{ key: 'private:10001', kind: 'private', targetId: '10001', sessionId: 'sess-p', baselineSeq: 10, queuedAt: Date.now() }] });
tickWaitValue = { running: false, reason: 'idle', output: { records: [plainRecord] } };
await rtDecisionTick.runPendingReplyTick();
check('回归：未命中拍板仍走压缩逻辑', tickTexts.length >= 1 ? (tickTexts.length <= 3 ? true : false) : false, `文字条数=${tickTexts.length}`);
check('回归：未命中拍板不触发收尾语音', tickVoices.length === 0, `语音条数=${tickVoices.length}`);
rtDecisionTick.stop();

// 静态接线断言。
check('拍板识别：simplifyForQQ 前置调用 detectDecisionReply', qqBridgeSrc.includes('if (decision.hit === true) return decision.points;') === true, '简化入口接线');
check('拍板识别：tick 命中走 sendDecisionReply', qqBridgeSrc.includes('const outcome = await sendDecisionReply(kind, targetId, decision);') === true, 'tick 接线');
check('拍板识别：收尾复用 trySendVoiceReply 通道', qqBridgeSrc.includes('voice = await trySendVoiceReply(kind, targetId, tail);') === true, '语音复用接线');
check('拍板识别：语音失败降级为文字', qqBridgeSrc.includes('已降级为文字') === true, '失败可见');
check('拍板识别：新行无 &&/||/?? 增量', qqOps.length === 0, `operators=${qqOps.join(',')}`);

/* ── chatfilter 架构（2026-12-06 深夜）：词表撤出 QQ 入口，标记协议接管派发判定 ── */

const { parseDispatchMarker, DISPATCH_MARKER_INSTRUCTION, DISPATCH_REF_LINE, DISPATCH_FALLBACK_LINE, DISPATCH_DEGRADE_NOTICE } = await import(modUrl('lib/qq-bridge.js'));
check('chatfilter：qq-bridge 不再 import judgeDispatch', qqBridgeSrc.includes("from './task-dispatch.js'") === false, '词表撤出');
check('chatfilter：composePrompt 挂派发口径短引用（2026-12-07 规则正文移入关键层）', qqBridgeSrc.includes('const personaLine = dispatchRuleAvailable === false ? DISPATCH_FALLBACK_LINE : DISPATCH_REF_LINE;') === true, '短引用接线 + 兜底分支');
check('chatfilter：composePrompt 不再整段贴规则正文', qqBridgeSrc.includes('personaLine: DISPATCH_MARKER_INSTRUCTION') === false, '正文已移出 prompt');
check('chatfilter：启动时探一次关键层（取不到切兜底）', qqBridgeSrc.includes('void probeDispatchRule();') === true, '回退保护接线');
check('chatfilter：规则正文常量存在且含派发标记示例', DISPATCH_MARKER_INSTRUCTION.includes('"dispatch":true') === true, `长度=${DISPATCH_MARKER_INSTRUCTION.length}`);
check('chatfilter：兜底句存在且不提 dispatch 协议', DISPATCH_FALLBACK_LINE.length > 0 ? (DISPATCH_FALLBACK_LINE.includes('dispatch') === false ? true : false) : false, DISPATCH_FALLBACK_LINE);
check('chatfilter：兜底短句存在且非空', DISPATCH_DEGRADE_NOTICE.length > 0, `长度=${DISPATCH_DEGRADE_NOTICE.length}`);
const pmOk1 = parseDispatchMarker('{"dispatch":true,"text":"帮我写一篇头条文章"}');
check('标记解析：标准标记命中', pmOk1 !== null ? pmOk1.text === '帮我写一篇头条文章' : false, JSON.stringify(pmOk1));
const pmFence = parseDispatchMarker('```json\n{"dispatch":true,"text":"帮我导出账单"}\n```');
check('标记解析：代码围栏也收', pmFence !== null ? pmFence.text === '帮我导出账单' : false, JSON.stringify(pmFence));
check('标记解析：普通聊天不命中', parseDispatchMarker('是我没说清，才刚搬到我们自己的插件还有很多需要磨合的地方，我们一起加油吧！') === null, '纯聊天 null');
check('标记解析：dispatch 非 true 不命中', parseDispatchMarker('{"dispatch":false,"text":"x"}') === null, 'false null');
check('标记解析：text 空不命中', parseDispatchMarker('{"dispatch":true,"text":""}') === null, '空 null');
check('标记解析：text 缺失不命中', parseDispatchMarker('{"dispatch":true}') === null, '缺字段 null');
check('标记解析：多余文字不命中', parseDispatchMarker('好嘞 {"dispatch":true,"text":"x"}') === null, '夹带 null');
check('标记解析：多行 JSON 不命中', parseDispatchMarker('{\n"dispatch":true,\n"text":"x"\n}') === null, '多行 null');
check('标记解析：非 JSON 不命中', parseDispatchMarker('我这就去弄') === null, '口语 null');
check('标记解析：非法 JSON 不命中', parseDispatchMarker('{"dispatch":true,"text":"x"') === null, '截断 null');
check('标记解析：text 截到 400 字', parseDispatchMarker(`{"dispatch":true,"text":"${'长'.repeat(500)}"}`) !== null ? parseDispatchMarker(`{"dispatch":true,"text":"${'长'.repeat(500)}"}`).text.length === 400 : false, '400 截断');
check('chatfilter：主回复出口先过标记解析', qqBridgeSrc.includes('const marker = parseDispatchMarker(reply.text);') === true, '出口接线');
check('chatfilter：标记原文绝不发 QQ（出口只回 DISPATCH_ACK / 兜底句）', qqBridgeSrc.includes('DISPATCH_DEGRADE_NOTICE)') === true, '防循环');
check('chatfilter：静态——词表闸行段已移除', qqBridgeSrc.includes("const verdict = judgeDispatch(incoming);") === false, 'judgeDispatch 调用已删');
check('chatfilter：每轮标记识别日志可见（失效可见）', qqBridgeSrc.includes('本轮标记识别：') === true, '失败可见');
check('chatfilter：规则正文含硬边界（碰工具/头条/写稿/发布/配图一律派发）', DISPATCH_MARKER_INSTRUCTION.includes('不许自己动手') === true && DISPATCH_MARKER_INSTRUCTION.includes('头条') === true && DISPATCH_MARKER_INSTRUCTION.includes('不许碰工具') === true && DISPATCH_MARKER_INSTRUCTION.includes('写稿') === true && DISPATCH_MARKER_INSTRUCTION.includes('配图') === true, '硬边界');
check('chatfilter：短引用自带规则（MINI 档不必查关键记忆）', DISPATCH_REF_LINE.includes('不必查记忆') === true && DISPATCH_REF_LINE.includes('头条') === true && DISPATCH_REF_LINE.includes('只回一行 JSON') === true, `长度=${DISPATCH_REF_LINE.length}`);

/* ── nowline 回归（2026-12-07 主人反馈：模型以为还是周日）──
 * composePrompt 昨天撤词表时漏传 nowLine，聊天 prompt 里没有【现在】行，
 * 模型不知道今天几号周几。修后：每轮 buildNowLine 现算 + 挂进 prompt。
 */

const { buildNowLine } = await import(modUrl('lib/qq-bridge.js'));
check('nowline：composePrompt 挂【现在】行（nowLine 接线）', qqBridgeSrc.includes('nowLine: buildNowLine(nowState)') === true, 'nowLine 接线');
check('nowline：turnStateOf 状态读取助手存在', qqBridgeSrc.includes('function turnStateOf(key) {') === true, 'readChannels 现读');

function withFakeDate(ts, fn) {
  const Real = globalThis.Date;
  class FakeDate extends Real {
    constructor(...args) {
      if (args.length === 0) {
        super(ts);
        return;
      }
      super(...args);
    }
    static now() {
      return ts;
    }
  }
  globalThis.Date = FakeDate;
  try {
    return fn();
  } finally {
    globalThis.Date = Real;
  }
}

const nlMon = withFakeDate(new Date('2026-12-07T09:41:00').getTime(), () => buildNowLine({}));
const nlSun = withFakeDate(new Date('2026-12-06T23:59:00').getTime(), () => buildNowLine({}));
const nlSat = withFakeDate(new Date('2026-12-12T08:00:00').getTime(), () => buildNowLine({}));
check('nowline：产物以【现在】开头且带星期', nlMon.startsWith('【现在】') === true ? nlMon.includes(' 周') === true : false, nlMon.split('\n')[0]);
check('nowline：周一映射（getDay 1=一）', nlMon.includes('2026年12月7日 周一 09:41') === true, nlMon.split('\n')[0]);
check('nowline：周日映射（getDay 0=日）', nlSun.includes('2026年12月6日 周日 23:59') === true, nlSun.split('\n')[0]);
check('nowline：周六映射（getDay 6=六）', nlSat.includes('2026年12月12日 周六 08:00') === true, nlSat.split('\n')[0]);
check('nowline：时间不缓存（不同注入时刻产物不同）', nlMon !== nlSun ? (nlSun !== nlSat ? true : false) : false, '每次调用现算');

/* ── 派发即回话（2026-12-06 主人铁律重写）：派了只回「在弄了」，本轮不投本体 ──
 *   ① 明确工作指令 → 派发 + 只回一句短确认（在弄了），聊天会话本轮不投递；
 *   ② 派发后不登记待补发（结果由派发回报链路直发 QQ）；
 *   ③ 抱怨/提问 → 不派发，仍走本体聊天回复（任何输入都不能无回复）；
 *   ④ 静态断言：派发确认走 DISPATCH_ACK 出口。
 * ------------------------------------------------------------------------- */

/** 文本段抓取器：把 OneBot send 请求里的 text 段收进数组（回执/聊天回复共用形状）。 */
function makeTextCapture(sink) {
  return async (url, opts) => {
    try {
      const body = JSON.parse(String(opts.body === undefined ? '' : opts.body));
      const segments = Array.isArray(body.message) ? body.message : [];
      for (const seg of segments) {
        if (seg.type === 'text') sink.push(String(seg.data.text));
      }
    } catch (error) {
      sink.push('PARSE_ERROR');
    }
    return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0 }) };
  };
}

{
  const sent = [];
  const dispatchCalls = [];
  const staleRecord = { event: { type: 'assistant/message', seq: 10, data: { message: { content: [{ type: 'text', text: '上一轮的旧回复' }] } } } };
  // chatfilter（2026-12-06 深夜）：每条消息先投对话会话；模型判为活儿时只回一行派发标记 JSON。
  const markerRecord = { event: { type: 'assistant/message', seq: 21, data: { message: { content: [{ type: 'text', text: '{"dispatch":true,"text":"帮我导出上个月的账单"}' }] } } } };
  let waitCalls = 0;
  const rt = createQqBridgeRuntime({
    log: () => {},
    fetchImpl: makeTextCapture(sent),
    readWaitValueImpl: async () => {
      waitCalls += 1;
      if (waitCalls === 1) return { running: false, reason: 'idle', output: { records: [staleRecord] } };
      return { running: false, reason: 'idle', output: { records: [markerRecord] } };
    },
    pollStepMs: 1,
    dispatchImpl: () => ({
      dispatcher: { list: () => ({ running: [] }) },
      tryDispatch: async (channel, text) => {
        dispatchCalls.push({ channel, text });
        return { dispatched: true, taskId: 'dt-smoke-ack' };
      },
    }),
    dshImpl: () => ({
      callUnary: async (method) => {
        if (method === 'session/list') throw new Error('冒烟：跳过清单，走新建');
        if (method === 'session/create') return { rpcId: 'x', result: { ok: true, value: { sessionId: 'sess-smoke-ack' } } };
        if (method === 'session/prompt') return { rpcId: 'x', result: { ok: true, value: { accepted: true } } };
        throw new Error(`冒烟未实现的 method：${method}`);
      },
    }),
  });
  rt.__forceEnabled();
  const turn = await rt.dispatchTurn({ key: 'private:10001', kind: 'private', targetId: '10001', text: '帮我导出上个月的账单' });
  check('派发即回话：明确指令真的派出去', turn.dispatched === true ? turn.taskId === 'dt-smoke-ack' : false, JSON.stringify({ dispatched: turn.dispatched, taskId: turn.taskId }));
  check('派发即回话：tryDispatch 恰好一次且收标记 text', dispatchCalls.length === 1 ? (dispatchCalls[0].channel === 'qq' ? dispatchCalls[0].text.includes('帮我导出上个月的账单') : false) : false, `次数=${dispatchCalls.length}`);
  check('派发即回话：本体只回一句短确认（无内部词）', sent.length === 1 ? (sent[0].length <= 20 ? INTERNAL_TERMS.every((w) => sent[0].includes(w) === false) : false) : false, JSON.stringify(sent));
  check('派发即回话：标记 JSON 绝不发 QQ', sent.every((t) => t.includes('dispatch') === false), JSON.stringify(sent));
  check('派发即回话：消息先进对话会话（wait 2 次：基线 + 本轮）', waitCalls === 2, `wait 调用=${waitCalls}`);
  rt.stop();
}

{
  // ② chatfilter：模型回标记但本轮回复延迟超窗 → 派发成功只回确认，不登记待补发
  //（结果由回报链路直发 QQ）。readWaitValueImpl 第一次基线返回 running:true 是基线读不到的回落路径。
  const sent = [];
  const markerRecord = { event: { type: 'assistant/message', seq: 30, data: { message: { content: [{ type: 'text', text: '{"dispatch":true,"text":"帮我修一下语音桥的过期逻辑"}' }] } } } };
  let waitCalls = 0;
  const rt = createQqBridgeRuntime({
    log: () => {},
    fetchImpl: makeTextCapture(sent),
    readWaitValueImpl: async () => {
      waitCalls += 1;
      if (waitCalls === 1) return { running: true, reason: 'timeout', output: { records: [] } };
      return { running: false, reason: 'idle', output: { records: [markerRecord] } };
    },
    pollStepMs: 1,
    dispatchImpl: () => ({
      dispatcher: { list: () => ({ running: [] }) },
      tryDispatch: async () => ({ dispatched: true, taskId: 'dt-smoke-slow' }),
    }),
    dshImpl: () => ({
      callUnary: async (method) => {
        if (method === 'session/list') throw new Error('冒烟：跳过清单，走新建');
        if (method === 'session/create') return { rpcId: 'x', result: { ok: true, value: { sessionId: 'sess-smoke-slow' } } };
        if (method === 'session/prompt') return { rpcId: 'x', result: { ok: true, value: { accepted: true } } };
        throw new Error(`冒烟未实现的 method：${method}`);
      },
    }),
  });
  rt.__forceEnabled();
  const turn = await rt.dispatchTurn({ key: 'private:10001', kind: 'private', targetId: '10001', text: '帮我修一下语音桥的过期逻辑' });
  check('派发即回话：派发轮次直接收口（waitState=dispatched）', turn.dispatched === true ? turn.waitState === 'dispatched' : false, JSON.stringify({ dispatched: turn.dispatched, waitState: turn.waitState }));
  check('派发即回话：确认恰好一条（不重复轰炸）', sent.length === 1, `确认条数=${sent.length}`);
  const fixWords = ['修', '毛病', '改'];
  check('派发即回话：修复类确认含修类措辞', sent.length === 1 ? fixWords.some((w) => sent[0].includes(w) === true) : false, JSON.stringify(sent));
  check('派发即回话：派发不登记待补发', turn.pending === undefined, `pending=${turn.pending === undefined ? '未登记' : turn.pending}`);
  check('派发即回话：标记原文不进 QQ', sent.every((t) => t.includes('dispatch') === false), JSON.stringify(sent));
  rt.stop();
}

{
  // ②b chatfilter 防循环：标记已识别但派发没成（开关关）→ 只发兜底短句，绝不把 JSON 发 QQ。
  const sent = [];
  const markerRecord = { event: { type: 'assistant/message', seq: 31, data: { message: { content: [{ type: 'text', text: '{"dispatch":true,"text":"帮我写一篇头条文章"}' }] } } } };
  let waitCalls = 0;
  const rt = createQqBridgeRuntime({
    log: () => {},
    fetchImpl: makeTextCapture(sent),
    readWaitValueImpl: async () => {
      waitCalls += 1;
      if (waitCalls === 1) return { running: false, reason: 'idle', output: { records: [{ event: { type: 'assistant/message', seq: 5, data: { message: { content: [{ type: 'text', text: '旧' }] } } } }] } };
      return { running: false, reason: 'idle', output: { records: [markerRecord] } };
    },
    pollStepMs: 1,
    dispatchImpl: () => ({
      dispatcher: { list: () => ({ running: [] }) },
      tryDispatch: async () => ({ dispatched: false, reason: 'disabled' }),
    }),
    dshImpl: () => ({
      callUnary: async (method) => {
        if (method === 'session/list') throw new Error('冒烟：跳过清单，走新建');
        if (method === 'session/create') return { rpcId: 'x', result: { ok: true, value: { sessionId: 'sess-smoke-degrade' } } };
        if (method === 'session/prompt') return { rpcId: 'x', result: { ok: true, value: { accepted: true } } };
        throw new Error(`冒烟未实现的 method：${method}`);
      },
    }),
  });
  rt.__forceEnabled();
  const turn = await rt.dispatchTurn({ key: 'private:10001', kind: 'private', targetId: '10001', text: '帮我写一篇头条文章' });
  check('标记降级：派发未成时发兜底短句', sent.length === 1 ? sent[0].includes('记下了') : false, JSON.stringify(sent));
  check('标记降级：JSON 标记绝不发 QQ', sent.every((t) => t.includes('dispatch') === false), JSON.stringify(sent));
  check('标记降级：不误报已派发', turn.dispatched === false, `dispatched=${turn.dispatched}`);
  rt.stop();
}

{
  // ②c chatfilter 不吞消息：模型回的是普通聊天（非标记）→ 原样发 QQ。
  const sent = [];
  const chatRecord = { event: { type: 'assistant/message', seq: 32, data: { message: { content: [{ type: 'text', text: '一起加油呀，磨合期都会有的。' }] } } } };
  let waitCalls = 0;
  const rt = createQqBridgeRuntime({
    log: () => {},
    fetchImpl: makeTextCapture(sent),
    readWaitValueImpl: async () => {
      waitCalls += 1;
      if (waitCalls === 1) return { running: false, reason: 'idle', output: { records: [{ event: { type: 'assistant/message', seq: 5, data: { message: { content: [{ type: 'text', text: '旧' }] } } } }] } };
      return { running: false, reason: 'idle', output: { records: [chatRecord] } };
    },
    pollStepMs: 1,
    dispatchImpl: () => ({
      dispatcher: { list: () => ({ running: [] }) },
      tryDispatch: async (channel, text) => {
        sent.push(`误派：${text}`);
        return { dispatched: true, taskId: 'dt-should-not-happen' };
      },
    }),
    dshImpl: () => ({
      callUnary: async (method) => {
        if (method === 'session/list') throw new Error('冒烟：跳过清单，走新建');
        if (method === 'session/create') return { rpcId: 'x', result: { ok: true, value: { sessionId: 'sess-smoke-chat' } } };
        if (method === 'session/prompt') return { rpcId: 'x', result: { ok: true, value: { accepted: true } } };
        throw new Error(`冒烟未实现的 method：${method}`);
      },
    }),
  });
  rt.__forceEnabled();
  await rt.dispatchTurn({ key: 'private:10001', kind: 'private', targetId: '10001', text: '是我没说清，才刚搬到我们自己的插件还有很多需要磨合的地方，我们一起加油吧！' });
  check('纯聊天回归：含插件磨合的聊天原样发 QQ 不误派', sent.length === 1 ? sent[0].includes('一起加油呀') : false, JSON.stringify(sent));
  rt.stop();
}

{
  // ③ 抱怨/提问 → 不派发，但必须有聊天回复。
  // 同时抓真实聊天路径投进 session/prompt 的文本（验证一体锚定真的注入了）。
  const sent = [];
  const chatPrompts = [];
  const dispatchCalls = [];
  const staleRecord = { event: { type: 'assistant/message', seq: 5, data: { message: { content: [{ type: 'text', text: '旧' }] } } } };
  const freshRecord = { event: { type: 'assistant/message', seq: 31, data: { message: { content: [{ type: 'text', text: '没丢啦，我看了下都在。' }] } } } };
  let waitCalls = 0;
  const rt = createQqBridgeRuntime({
    log: () => {},
    fetchImpl: makeTextCapture(sent),
    readWaitValueImpl: async () => {
      waitCalls += 1;
      if (waitCalls === 1) return { running: false, reason: 'idle', output: { records: [staleRecord] } };
      return { running: false, reason: 'idle', output: { records: [freshRecord] } };
    },
    pollStepMs: 1,
    dispatchImpl: () => ({
      dispatcher: { list: () => ({ running: [] }) },
      tryDispatch: async (channel, text) => {
        dispatchCalls.push(text);
        return { dispatched: true, taskId: 'dt-should-not-happen' };
      },
    }),
    dshImpl: () => ({
      callUnary: async (method, body) => {
        if (method === 'session/list') throw new Error('冒烟：跳过清单，走新建');
        if (method === 'session/create') return { rpcId: 'x', result: { ok: true, value: { sessionId: 'sess-smoke-ask' } } };
        if (method === 'session/prompt') {
          const content = isPlainBody(body) === true ? body.content : null;
          const first = Array.isArray(content) ? content[0] : null;
          chatPrompts.push(first !== null ? String(first.text === undefined ? '' : first.text) : '');
          return { rpcId: 'x', result: { ok: true, value: { accepted: true } } };
        }
        throw new Error(`冒烟未实现的 method：${method}`);
      },
    }),
  });
  rt.__forceEnabled();
  const askTurn = await rt.dispatchTurn({ key: 'private:10001', kind: 'private', targetId: '10001', text: '这个备份到底怎么弄？我昨天发的那条你怎么没回' });
  check('派发即回话：抱怨提问不派发', dispatchCalls.length === 0, `tryDispatch 调用=${dispatchCalls.length}`);
  check('派发即回话：抱怨提问仍有聊天回复', sent.length >= 1 ? sent[0].includes('没丢啦') : false, JSON.stringify(sent));
  check('派发即回话：提问不误报已派发', askTurn.dispatched === false, `dispatched=${askTurn.dispatched}`);
  const chatPrompt = chatPrompts.length >= 1 ? chatPrompts[0] : '';
  check('真实聊天路径：一体锚定走关键层引用（正文不整段贴）', chatPrompt.includes(ANCHOR_REF_LINE) === true && chatPrompt.includes(ONENESS_ANCHOR) === false, `prompt 长度=${chatPrompt.length}`);
  // chatfilter（2026-12-06）：筛选行挂在 personaLine 段，其中含标记示例词 dispatch，
  // 那是协议必须的词，不会让模型自称小工。内部机制词断言只查「一体锚定话术」那一段。
  const anchorPart = chatPrompt.split(CONTEXT_SEPARATOR)[1] === undefined ? '' : chatPrompt.split(CONTEXT_SEPARATOR)[1];
  const anchorOnly = anchorPart.split(DISPATCH_REF_LINE)[0];
  check('真实聊天路径：不含内部机制词（一体锚定段干净）', INTERNAL_TERMS.every((w) => anchorOnly.includes(w) === false), '锚定段 prompt 干净');
  check('真实聊天路径：原话仍在开头', chatPrompt.indexOf('这个备份到底怎么弄') === 0, '原话在前');
  rt.stop();
}

// ④ 静态断言：chatfilter 出口——标记只发一句分类确认，解析失败才发正文。
check('派发即回话：静态——派发确认走 pickDispatchAck 接线', qqBridgeSrc.includes('await sendReply(kind, targetId, pickDispatchAck(marker.text))') === true, 'pickDispatchAck');
check('派发即回话：静态——确认文案不超过 20 字', DISPATCH_ACK.length <= 20, `长度=${DISPATCH_ACK.length} 文案=${DISPATCH_ACK}`);
check('派发即回话：静态——标记识别但派发未成时发兜底短句不吞消息', qqBridgeSrc.includes('await sendReply(kind, targetId, DISPATCH_DEGRADE_NOTICE)') === true, '兜底短句');

/* ── ④b 派发确认按任务内容变化 + 同类轮换（2026-12-08 主人反馈） ────────── */
// 断言：头条/修复/查数据分类正确，含稿/修类措辞；同类连续派发不卡同一句；确认语无内部词且 ≤20 字。
check('确认语分类：头条/写稿/发布类落到 touTiao', classifyDispatchAck('帮我写一篇头条文章配图发布') === 'touTiao', classifyDispatchAck('帮我写一篇头条文章配图发布'));
check('确认语分类：修复/改代码类落到 fix', classifyDispatchAck('修一下这个 bug 改代码') === 'fix', classifyDispatchAck('修一下这个 bug 改代码'));
check('确认语分类：查/看数据类落到 query', classifyDispatchAck('帮我查一下数据') === 'query', classifyDispatchAck('帮我查一下数据'));
check('确认语分类：杂活兜底落 misc', classifyDispatchAck('倒杯水') === 'misc', classifyDispatchAck('倒杯水'));
{
  const tou = pickDispatchAck('头条写稿发布');
  const tou2 = pickDispatchAck('头条写稿发布');
  check('确认语轮换：同类连续派发不在同一句上卡死', tou !== tou2, `连续两句=${tou} / ${tou2}`);
  const fixAck = pickDispatchAck('修一下 bug');
  check('确认语措辞：头条类含头条/稿类措辞', ['头条', '稿'].some((w) => tou.includes(w) === true), tou);
  check('确认语措辞：修复类含修类措辞', ['修', '毛病', '改'].some((w) => fixAck.includes(w) === true), fixAck);
}
{
  const allAck = Object.values(DISPATCH_ACK_POOLS).flat();
  const tooLong = allAck.filter((t) => t.length > 20);
  const dirty = allAck.filter((t) => INTERNAL_TERMS.some((w) => t.includes(w) === true));
  check('确认语人格：全部 ≤20 字', tooLong.length === 0, `超长=${JSON.stringify(tooLong)}`);
  check('确认语人格：全部无内部词（小工/派发/工作会话/agent）', dirty.length === 0, `含词=${JSON.stringify(dirty)}`);
}

/* ── 忙时收件队列（2026-12-05 追加需求）：忙时排队、保序、不丢、落盘恢复 ────── */

// ⑤ 队列基础：入队保序 + 上限 30（超限丢最旧）+ 落盘可恢复（模拟重启）。
{
  writeChannelsJson({ bridgeInboxQueue: [] });
  const rt = createQqBridgeRuntime({ log: () => {}, pollStepMs: 1 });
  for (let i = 1; i <= 3; i += 1) {
    await rt.enqueueInboxOnce({ key: 'private:10001', kind: 'private', targetId: '10001', text: `排队第${i}条` });
  }
  const snap = rt.inboxQueueSnapshot();
  check('忙时队列：3 条按入队顺序排', snap.length === 3, `条数=${snap.length}`);
  check('忙时队列：顺序正确（第1条在最前）', snap.length === 3 ? (snap[0].text === '排队第1条' ? (snap[2].text === '排队第3条' ? true : false) : false) : false, snap.map((s) => s.text).join('｜'));
  // 上限：一个 key 塞 32 条，只留最新 30 条（丢最旧的 2 条）。
  for (let i = 4; i <= 32; i += 1) {
    await rt.enqueueInboxOnce({ key: 'private:10001', kind: 'private', targetId: '10001', text: `排队第${i}条` });
  }
  const after = rt.inboxQueueSnapshot().filter((s) => s.key === 'private:10001');
  check('忙时队列：上限 30（超限丢最旧）', after.length === INBOX_QUEUE_MAX, `条数=${after.length}`);
  check('忙时队列：丢的是最旧（第1条已不在）', after.length === 30 ? (after[0].text === '排队第3条' ? (after[29].text === '排队第32条' ? true : false) : false) : false, `首条=${after.length > 0 ? after[0].text : ''}`);
  // 落盘：模拟重启——新运行时从 channels.json 恢复。
  const rt2 = createQqBridgeRuntime({ log: () => {}, pollStepMs: 1 });
  const restored = rt2.inboxQueueSnapshot();
  check('忙时队列：重启后从落盘恢复（仍 30 条保序）', restored.length === 30, `恢复条数=${restored.length}`);
  check('忙时队列：恢复后顺序不变', restored.length === 30 ? (restored[0].text === '排队第3条' ? true : false) : false, `首条=${restored.length > 0 ? restored[0].text : ''}`);
  rt2.stop();
  rt.stop();
  writeChannelsJson({ bridgeInboxQueue: [] });
}

// ⑥ 忙时入口：dispatchTurn 在忙时收到消息 → 入队 + 立刻回一句；会话空闲后逐条、保序处理。
{
  writeChannelsJson({ bridgeInboxQueue: [] });
  const sent = [];
  const promptReplies = {
    '第一轮先跑起来': '好的第一轮说完了。',
    '忙时插话一': '回你第一条。',
    '忙时插话二': '回你第二条。',
    '忙时插话三': '回你第三条。',
  };
  // 收到 prompt 才把对应回复吐给 pollReply：基线/空闲检查读不到回复（走空 records），
  // 投完 prompt 的第一次轮询立刻拿到本条回复（seq 过滤基线为 -1 也能命中）。
  let lastPromptText = '';
  let pollSeqCounter = 100;
  const rt = createQqBridgeRuntime({
    log: () => {},
    fetchImpl: makeTextCapture(sent),
    readWaitValueImpl: async () => {
      if (lastPromptText !== '') {
        // 一体锚定接入后 prompt = 原话 + 分隔标记 + 锚定；回复表按原话（标记之前）查。
        const rawText = lastPromptText.split(CONTEXT_SEPARATOR)[0].trim();
        const text = promptReplies[rawText] === undefined ? '默认回复' : promptReplies[rawText];
        lastPromptText = '';
        pollSeqCounter += 1;
        return { running: false, reason: 'idle', output: { records: [{ event: { type: 'assistant/message', seq: pollSeqCounter, data: { message: { content: [{ type: 'text', text }] } } } }] } };
      }
      // 基线/空闲检查：给一条旧回复（seq 5），让轮次走 seq 过滤路径
      //（空 records 会让 baselineSeq=-1，pollReply 落回 20 秒安定窗，用例就假超时了）。
      return { running: false, reason: 'idle', output: { records: [{ event: { type: 'assistant/message', seq: 5, data: { message: { content: [{ type: 'text', text: '上一轮的旧回复' }] } } } }] } };
    },
    pollStepMs: 1,
    dshImpl: () => ({
      callUnary: async (method, body) => {
        if (method === 'session/list') throw new Error('冒烟：跳过清单');
        if (method === 'session/create') return { rpcId: 'x', result: { ok: true, value: { sessionId: 'sess-inbox' } } };
        if (method === 'session/prompt') {
          const content = isPlainBody(body) === true ? body.content : null;
          const first = Array.isArray(content) ? content[0] : null;
          lastPromptText = first !== null ? String(first.text === undefined ? '' : first.text) : '';
          return { rpcId: 'x', result: { ok: true, value: { accepted: true } } };
        }
        throw new Error(`冒烟未实现：${method}`);
      },
    }),
  });
  rt.__forceEnabled();
  // 第一轮占住 busy（用真实 dispatchTurn），趁它没结束连发 3 条。
  const turnPromise = rt.dispatchTurn({ key: 'private:10001', kind: 'private', targetId: '10001', text: '第一轮先跑起来' });
  await new Promise((r) => setTimeout(r, 30));
  const busyRes1 = await rt.dispatchTurn({ key: 'private:10001', kind: 'private', targetId: '10001', text: '忙时插话一' });
  const busyRes2 = await rt.dispatchTurn({ key: 'private:10001', kind: 'private', targetId: '10001', text: '忙时插话二' });
  const busyRes3 = await rt.dispatchTurn({ key: 'private:10001', kind: 'private', targetId: '10001', text: '忙时插话三' });
  const allQueued = busyRes1.queued === true ? (busyRes2.queued === true ? busyRes3.queued === true : false) : false;
  check('忙时队列：忙时 3 条全部入队（返回 queued）', allQueued, JSON.stringify({ q1: busyRes1.queued, q2: busyRes2.queued, q3: busyRes3.queued }));
  check('忙时队列：忙时不走合并窗口', busyRes1.reason === 'busy-queued', `reason=${busyRes1.reason}`);
  await turnPromise;
  // 第一轮结束后 finally 自动逐条拉队列；最多等 5 秒到队列清空。
  for (let i = 0; i < 200; i += 1) {
    if (rt.inboxQueueLength() === 0) break;
    await new Promise((r) => setTimeout(r, 25));
  }
  await new Promise((r) => setTimeout(r, 100));
  check('忙时队列：入队后立即回了一句提示（不沉默）', sent.includes(INBOX_QUEUE_NOTICE) === true, JSON.stringify(sent.slice(0, 3)));
  const noticeCount = sent.filter((t) => t === INBOX_QUEUE_NOTICE).length;
  check('忙时队列：提示只发一次（不刷屏）', noticeCount === 1, `提示条数=${noticeCount}`);
  check('忙时队列：3 条逐条处理完（一条不丢）', sent.includes('回你第一条。') === true ? (sent.includes('回你第二条。') === true ? sent.includes('回你第三条。') === true : false) : false, `全部=${JSON.stringify(sent)}`);
  const idx1 = sent.indexOf('回你第一条。');
  const idx2 = sent.indexOf('回你第二条。');
  const idx3 = sent.indexOf('回你第三条。');
  const inOrder = idx1 >= 0 ? (idx2 > idx1 ? (idx3 > idx2 ? true : false) : false) : false;
  check('忙时队列：顺序正确（先到先答）', inOrder, `索引=${idx1},${idx2},${idx3}`);
  check('忙时队列：逐条处理不走合并（各自单独回复）', idx1 >= 0 ? (idx2 === idx1 + 1 ? (idx3 === idx2 + 1 ? true : false) : false) : false, `相邻索引=${idx1},${idx2},${idx3}`);
  rt.stop();
  writeChannelsJson({ bridgeInboxQueue: [] });
}

function isPlainBody(v) {
  if (v === null) return false;
  if (typeof v !== 'object') return false;
  if (Array.isArray(v)) return false;
  return true;
}

// ⑦ 会话仍在跑（长任务未收尾）时：排队消息不抢先，避免被任务总结顶掉。
{
  writeChannelsJson({ bridgeInboxQueue: [] });
  let calls = 0;
  let stillRunning = true;
  const sent = [];
  const rt = createQqBridgeRuntime({
    log: () => {},
    fetchImpl: makeTextCapture(sent),
    readWaitValueImpl: async () => {
      calls += 1;
      if (stillRunning === true) return { running: true, reason: 'timeout', output: { records: [] } };
      return { running: false, reason: 'idle', output: { records: [{ event: { type: 'assistant/message', seq: 9, data: { message: { content: [{ type: 'text', text: '空闲了，回你。' }] } } } }] } };
    },
    pollStepMs: 1,
    dshImpl: () => ({
      callUnary: async (method) => {
        if (method === 'session/list') throw new Error('冒烟：跳过清单');
        if (method === 'session/create') return { rpcId: 'x', result: { ok: true, value: { sessionId: 'sess-hold' } } };
        if (method === 'session/prompt') return { rpcId: 'x', result: { ok: true, value: { accepted: true } } };
        throw new Error(`冒烟未实现：${method}`);
      },
    }),
  });
  rt.__forceEnabled();
  await rt.enqueueInboxOnce({ key: 'private:10001', kind: 'private', targetId: '10001', text: '趁忙说的话' });
  const drained = await rt.drainInboxQueueOnce('private:10001');
  check('忙时队列：会话还在跑时不出队（留到下轮）', drained === false, `drained=${drained}`);
  check('忙时队列：会话忙时消息仍在队列', rt.inboxQueueLength() === 1, `剩余=${rt.inboxQueueLength()}`);
  stillRunning = false;
  const drained2 = await rt.drainInboxQueueOnce('private:10001');
  check('忙时队列：会话空闲后出队处理', drained2 === true, `drained=${drained2}`);
  check('忙时队列：空闲处理时消息已出队', rt.inboxQueueLength() === 0, `剩余=${rt.inboxQueueLength()}`);
  rt.stop();
  writeChannelsJson({ bridgeInboxQueue: [] });
}

// ⑧ 过期清理：超过 24 小时的排队消息丢弃。
{
  writeChannelsJson({ bridgeInboxQueue: [{ key: 'private:10001', kind: 'private', targetId: '10001', text: '一天前的旧话', atMe: false, botId: '', queuedAt: Date.now() - INBOX_QUEUE_TTL_MS - 60000 }] });
  const rt = createQqBridgeRuntime({ log: () => {}, pollStepMs: 1 });
  const removed = rt.pruneInboxOnce();
  check('忙时队列：过期消息被清理', removed === 1, `清理=${removed}`);
  check('忙时队列：清理后队列为空', rt.inboxQueueLength() === 0, `剩余=${rt.inboxQueueLength()}`);
  rt.stop();
  writeChannelsJson({ bridgeInboxQueue: [] });
}

// ⑨ 回归：空闲时连发多条仍走合并窗口（不被队列抢走）。
{
  writeChannelsJson({ bridgeInboxQueue: [] });
  const rt = createQqBridgeRuntime({ log: () => {}, pollStepMs: 1, readWaitValueImpl: async () => ({ running: false, reason: 'idle', output: { records: [] } }) });
  rt.__forceEnabled();
  rt.handleIncoming({ post_type: 'message', message_type: 'private', user_id: '10001', self_id: '999', message: [{ type: 'text', data: { text: '空闲消息A' } }] });
  rt.handleIncoming({ post_type: 'message', message_type: 'private', user_id: '10001', self_id: '999', message: [{ type: 'text', data: { text: '空闲消息B' } }] });
  check('忙时队列回归：空闲时消息进合并窗口（不进队列）', rt.inboxQueueLength() === 0 ? (rt.pendingCount() === 1 ? true : false) : false, `队列=${rt.inboxQueueLength()}，窗口=${rt.pendingCount()}`);
  // tick 不抛错；窗口未静默满时不 flush（合并窗口语义未变，flush 细节由 test-merge-window-smoke 覆盖）。
  let tickOk = true;
  try { rt.tick(); } catch (error) { tickOk = false; }
  check('忙时队列回归：tick 正常且未误 flush', tickOk === true ? (rt.pendingCount() === 1 ? true : false) : false, `窗口=${rt.pendingCount()}`);
  rt.stop();
  writeChannelsJson({ bridgeInboxQueue: [] });
}

// ⑩ status 透出 + 静态接线。
writeChannelsJson({ bridgeInboxQueue: [] });
{
  const rt = createQqBridgeRuntime({ log: () => {}, pollStepMs: 1 });
  await rt.enqueueInboxOnce({ key: 'private:10001', kind: 'private', targetId: '10001', text: '状态可见性' });
  const st = rt.status();
  check('忙时队列：status 透出 inboxQueueLength', st.inboxQueueLength === 1, `inboxQueueLength=${st.inboxQueueLength}`);
  check('忙时队列：status 透出 busyBacklogCount（兼容旧字段）', st.busyBacklogCount === 1, `busyBacklogCount=${st.busyBacklogCount}`);
  rt.stop();
}
writeChannelsJson({ bridgeInboxQueue: [] });
check('忙时队列：入队/出队/剩余日志接线', qqBridgeSrc.includes('入队（队列剩余') === true ? (qqBridgeSrc.includes('出队（队列剩余') === true ? true : false) : false, '日志可见');
check('忙时队列：dispatchTurn 忙时走 queueWhileBusy', qqBridgeSrc.includes('queueWhileBusy({ key, kind, targetId, text, atMe, botId })') === true, '接线');
check('忙时队列：本轮结束自动拉下一条（finally 接线）', qqBridgeSrc.includes('void drainInboxQueue(key).catch') === true, 'finally 接线');
check('忙时队列：超限丢最旧并记日志', qqBridgeSrc.includes('丢弃最旧的一条（保新不保旧）') === true, '超限策略');
check('忙时队列：落盘字段 bridgeInboxQueue', qqBridgeSrc.includes('bridgeInboxQueue') === true, 'channels.json 顶层字段');
check('忙时队列：即时回执文案中文短句', INBOX_QUEUE_NOTICE.includes('记下了') === true, INBOX_QUEUE_NOTICE);

/* ── 13. 重启空窗补捞（2026-12-07）────────────────────────────────────────
 * 断言：① 启动接线调 scheduleReplay；② 已处理 id 不重复投递；③ 拉取失败有日志+水位不动；
 *       ④ 空窗消息按序回灌；⑤ 自己的消息不回灌；⑥ 水位落盘字段 bridgeReplaySeen。
 */
writeChannelsJson({
  bridgeReplaySeen: {},
  bridgeConversations: { 'private:10001': { lastIncomingAt: 0 } },
});
{
  // 静态接线：start() 调 scheduleReplay、tick() 有重试、stop() 清 timer。
  check('补捞：启动时调用 scheduleReplay（补捞接线）', qqBridgeSrc.includes('scheduleReplay();') === true, 'start 接线');
  check('补捞：tick 有失败重试', qqBridgeSrc.includes('runReplayOnce().catch') === true, 'retry 接线');
  check('补捞：stop 清补捞定时器', qqBridgeSrc.includes('clearTimeout(replayTimer)') === true, 'stop 接线');
  check('补捞：status 透出 replay', qqBridgeSrc.includes('replay: { ...replayLastResult }') === true, 'status 接线');
  // 纯函数：解码历史。
  const now = Math.floor(Date.now() / 1000);
  const history = { retcode: 0, data: { messages: [
    { time: now - 10, message_id: 9001, user_id: '10001', message: [{ type: 'text', data: { text: '空窗第一条' } }] },
    { time: now - 5, message_id: 9002, user_id: '10001', message: [{ type: 'text', data: { text: '空窗第二条' } }] },
    { time: now - 4, message_id: 9003, user_id: '999', message: [{ type: 'text', data: { text: '我自己发的' } }] },
  ] } };
  const decoded = decodeHistoryMessages(history, { selfId: '999', maxAgeMs: 3600000 });
  check('补捞：解码出两条别人的消息', decoded.ok === true ? (decoded.list.length === 2) : false, `count=${decoded.list.length}`);
  check('补捞：自己的消息不回灌', decoded.list.some((x) => x.id === '9003') === false, decoded.list.map((x) => x.id).join(','));
  check('补捞：按时间升序', decoded.list[0].id === '9001' ? (decoded.list[1].id === '9002') : false, decoded.list.map((x) => x.id).join(','));
  // 去重：已见 id 不再投。
  const picked = pickFreshMessages(decoded.list, ['9001']);
  check('补捞：已处理 seq 不重复投递', picked.fresh.length === 1 ? (picked.fresh[0].id === '9002') : false, picked.fresh.map((x) => x.id).join(','));
  check('补捞：去重后水位含新旧 id', picked.seen.includes('9001') === true ? (picked.seen.includes('9002') === true) : false, picked.seen.join(','));
  // 水位之前的旧消息静默跳过。
  const picked2 = pickFreshMessages(decoded.list, [], { skipBefore: (now - 6) * 1000 });
  check('补捞：水位前的旧话不回灌', picked2.fresh.length === 1 ? (picked2.fresh[0].id === '9002') : false, picked2.fresh.map((x) => x.id).join(','));
  // retcode 非 0：失败不做。
  const bad = decodeHistoryMessages({ retcode: 1400, data: null }, { selfId: '999' });
  check('补捞：retcode 非 0 判失败', bad.ok === false, bad.reason);
  // URL 构造 token 不进 URL。
  const url = historyUrl('http://127.0.0.1:3000', 'private', '10001', 20);
  check('补捞：历史 URL 走 get_friend_msg_history', url.includes('/get_friend_msg_history') === true, url);
  check('补捞：群历史 URL 走 get_group_msg_history', historyUrl('http://127.0.0.1:3000', 'group', '20002', 20).includes('/get_group_msg_history') === true, '群 URL');
  // 水位读写。
  writeChannelsJson({ bridgeReplaySeen: { 'private:10001': ['9001', '9002'] } });
  const seenMap = readReplaySeen(JSON.parse(fs.readFileSync(CHANNELS_FILE_TMP, 'utf8')));
  check('补捞：水位从 channels.json 读取', seenMap['private:10001'].length === 2, JSON.stringify(seenMap));
  check('补捞：落盘字段 bridgeReplaySeen', replaySeenPatch(seenMap).bridgeReplaySeen !== undefined, '字段');
  check('补捞：id 归一化 number→string', replayId(9001) === '9001', replayId(9001));
  // 运行态：注入 fetch 成功 → 回灌；失败 → 有日志 + 水位不动。
  writeChannelsJson({ bridgeReplaySeen: {}, bridgeConversations: { 'private:10001': { lastIncomingAt: 0 } } });
  const replayLogs = [];
  const rtReplay = createQqBridgeRuntime({ log: (m) => replayLogs.push(String(m)) });
  rtReplay.__forceEnabled();
  let fetchCount = 0;
  const fetchOk = async () => {
    fetchCount += 1;
    return { json: async () => history };
  };
  const r1 = await rtReplay.runReplayOnce({ fetchImpl: fetchOk, targets: [{ key: 'private:10001', kind: 'private', targetId: '10001' }] });
  check('补捞：成功回灌两条', r1.ok === true ? (r1.replayed === 2) : false, JSON.stringify(r1));
  check('补捞：回灌有日志', replayLogs.some((m) => m.includes('空窗消息')) === true, replayLogs.join('｜'));
  const r2 = await rtReplay.runReplayOnce({ fetchImpl: fetchOk, targets: [{ key: 'private:10001', kind: 'private', targetId: '10001' }] });
  check('补捞：第二遍零重复投递', r2.replayed === 0, JSON.stringify(r2));
  const fetchFail = async () => { throw new Error('fetch down'); };
  const r3 = await rtReplay.runReplayOnce({ fetchImpl: fetchFail, targets: [{ key: 'private:10002', kind: 'private', targetId: '10002' }] });
  check('补捞：拉取失败有日志', replayLogs.some((m) => m.includes('补捞拉取失败')) === true, replayLogs.join('｜'));
  check('补捞：拉取失败标记 ok:false（下轮重试）', r3.ok === false, JSON.stringify(r3));
  const statusReplay = rtReplay.status().replay;
  check('补捞：status 可见失败状态', statusReplay.ok === false, JSON.stringify(statusReplay));
  rtReplay.stop();
  writeChannelsJson({ bridgeReplaySeen: {}, bridgeConversations: {} });
}

/* ── 收尾 ─────────────────────────────────────────────────────────────────── */

runtime.stop();
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* 临时目录清不掉不影响结论 */ }

const total = RESULTS.length;
const passed = total - failures;
process.stdout.write(`\nqq-bridge smoke: ${passed}/${total} pass, ${failures} fail\n`);
process.exit(failures === 0 ? 0 : 1);
