#!/usr/bin/env node
/**
 * 「任务派发」卡片冒烟脚本（scripts/test-dispatch-card-smoke.mjs）。
 *
 * 背景（2026-12-03）：全局绑定重构为**对话工作区（chat）与工作工作区（work）分离**——
 * 总览页一张全局卡，上下两个子区块各带工作区下拉 + 会话绑定下拉，顶部共用
 * 「启用全局绑定」开关；每个区块独立保存（set-binding / reset-binding 带 part）。
 * 三个通道页签仍挂各自的派发卡（scope='channel'，向后兼容）。
 * 引擎仍在 surfcore——QQ 消息是 surfcore 的 bridge 收的，派发钩子必须挂在那边；
 * 两个插件由同一个 DSH web server 提供、同源，前端直接 fetch /dsh-surfcore/api/dispatch，
 * 不产生跨包 import。
 *
 * 覆盖（纯静态断言，不需要跑着的 DSH、不碰任何配置）：
 *   1. DispatchCard（通道卡）与 GlobalBindingCard（全局卡）都在，全局挂载点分流
 *   2. 全局卡只在总览挂一次；三个通道页签不再挂全局
 *   3. fetch 路径是 /dsh-surfcore/api/dispatch，不是 /dsh-channels/api
 *   4. 新增/改动代码里没有 && / || / ?? 残留
 *   5. surfcore 侧已无 DispatchCard（搬干净了）
 *   6. 接口动作齐全：set-binding / reset-binding 带 part，缺 part 有结构化 400
 *   7. 绑定只回显已知字段（不回显 token / cookie）；全局绑定归一成 { enabled, chat, work }
 *   8. 引擎（src/task-dispatch.js + src/bridge.js）没被搬走，派发只读 work 段
 *   9. 两个子区块各有工作区下拉 + 会话下拉（可选，而不是只读显示）
 *  10. set-binding 允许写 workspaceId / sessionId / enabled；旧格式迁移在服务端归一
 *  11. GET 额外返回 workspaces / sessions / global
 *  12. 引擎侧对齐：按 cwd 建会话 + chat 段接线（目录覆盖 + 主人私聊复用）
 *  13. GET 失败有友好降级提示（不白屏）
 *
 * 用法：node scripts/test-dispatch-card-smoke.mjs
 * 退出码：0 = 全过；1 = 有失败。
 *
 * ## 编码约定
 *
 * 本文件不使用逻辑与/或运算符（&& / || / ??），一律 if 分支或三元。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(HERE, '..');
const REPO_ROOT = path.resolve(PLUGIN_ROOT, '..', '..');
const CHANNELS_CLIENT = path.join(PLUGIN_ROOT, 'lib', 'client.js');
const SURFCORE_INDEX = path.join(PLUGIN_ROOT, '..', 'surfcore', 'lib', 'index.js');
const SURFCORE_CLIENT = path.join(PLUGIN_ROOT, '..', 'surfcore', 'lib', 'client.js');
const ENGINE_BRIDGE = path.join(REPO_ROOT, 'src', 'bridge.js');
const ENGINE_DISPATCH = path.join(REPO_ROOT, 'src', 'task-dispatch.js');
const ENGINE_CLIENT = path.join(REPO_ROOT, 'src', 'dsh-client.js');

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: ok === true, detail: detail ? String(detail) : '' });
  process.stdout.write(`${ok === true ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}\n`);
}

function read(file) {
  return fs.readFileSync(file, 'utf8');
}

/** 取两个标记之间的代码块；标记缺失返回空串。 */
function region(text, begin, end) {
  const i = text.indexOf(begin);
  if (i < 0) return '';
  const j = text.indexOf(end, i + begin.length);
  if (j < 0) return '';
  return text.slice(i, j + end.length);
}

function countOf(text, needle) {
  let n = 0;
  let idx = text.indexOf(needle);
  while (idx >= 0) {
    n += 1;
    idx = text.indexOf(needle, idx + needle.length);
  }
  return n;
}

/** 去掉注释再扫逻辑与/或：注释里提一句「不用 &&」不算残留。 */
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

const channelsClient = read(CHANNELS_CLIENT);
const surfcoreIndex = read(SURFCORE_INDEX);
const surfcoreClient = read(SURFCORE_CLIENT);
const cardRegion = region(channelsClient, '// dispatch-card:begin', '// dispatch-card:end');
const handlerRegion = region(surfcoreIndex, '// dispatch-handler:begin', '// dispatch-handler:end');

// ── 1. 组件存在（通道卡 + 全局卡）─────────────────────────────────────────
check('DispatchCard 组件存在（带 scope 参数）', channelsClient.includes('function DispatchCard({ channel, scope })'), 'lib/client.js');
check('GlobalBindingCard 组件存在', channelsClient.includes('function GlobalBindingCard()'), 'lib/client.js');
check('全局卡经 DispatchCard 分流', cardRegion.includes('if (isGlobal) return h(GlobalBindingCard);'), '总览挂载点不变');
check('卡片代码块标记完整', cardRegion !== '', 'dispatch-card:begin / :end');

// ── 2. 全局卡挂载：总览一次；通道页签不再挂 ─────────────────────────────
{
  const globalHits = countOf(channelsClient, 'scope: "global"');
  check('总览页挂载全局派发卡（>=1 处）', globalHits >= 1, `命中 ${globalHits} 次`);
  const channelCardCount = countOf(channelsClient, 'h(DispatchCard, { channel: "qq" })')
    + countOf(channelsClient, 'h(DispatchCard, { channel: "bili" })')
    + countOf(channelsClient, 'h(DispatchCard, { channel: "douyin" })');
  check('三个通道页签不再挂 DispatchCard', channelCardCount === 0, `残留 ${channelCardCount} 处`);
  const gbcHits = countOf(channelsClient, 'h(GlobalBindingCard)');
  check('GlobalBindingCard 只经分流渲染（一次）', gbcHits === 1, `命中 ${gbcHits} 次`);
}

// ── 3. fetch 路径 ────────────────────────────────────────────────────────
const cardCode = stripComments(cardRegion);
check('fetch 指向 surfcore 接口', cardCode.includes('"/dsh-surfcore/api/dispatch"'), '/dsh-surfcore/api/dispatch');
check('fetch 用的是常量而不是拼路径', cardCode.includes('fetch(DISPATCH_API'), 'fetch(DISPATCH_API, init)');
check('卡片代码没有 /dsh-channels/api 前缀', !cardCode.includes('/dsh-channels/api'), '代码里未出现');
check('dsh-channels 仍零跨包依赖', !/from\s+['"][^'"]*surfcore/.test(channelsClient), '未 import surfcore');
check('全局卡标题文案（对话 / 工作分离）', cardCode.includes('全局绑定（对话工作区 / 工作工作区）'), '标题');
check('两个子区块标题', cardCode.includes('"对话工作区"') ? cardCode.includes('"工作工作区"') : false, 'chat + work');
check('全局开关文案', cardCode.includes('启用全局绑定'), '开关标签');
check('chat 说明写明会话归属变化且聊天不受影响', cardCode.includes('聊天本身不受影响，只是会话归属变了'), '对话工作区说明');
check('work 说明写明聊天不受影响', cardCode.includes('聊天消息不受影响，照常由当前对话处理'), '工作工作区说明');
check('全局说明写明优先级高于通道绑定', cardCode.includes('全局绑定的优先级高于各通道页签里的单独绑定'), '优先级文案');
check('全局卡读写 socialV2.globalBinding（接口返回 global）', cardCode.includes('dispatchGlobalBinding(r.global)'), 'scope=global 读取');
check('全局开关只带 enabled（不带 part）', cardCode.includes('scope: "global", enabled: value'), 'toggleEnabled patch');
check('子区块保存带 part', cardCode.includes('scope: "global", part, patch'), 'set-binding part');
check('子区块重置带 part', cardCode.includes('scope: "global", part }'), 'reset-binding part');
check('通道卡 scope 固定为 channel', cardCode.includes('scope: "channel"'), '向后兼容');

// ── 4. 逻辑与/或残留 ─────────────────────────────────────────────────────
const cardHits = findLogicalOps(stripComments(cardRegion));
check('新增卡片代码无 && / || / ??', cardHits.length === 0, cardHits.length === 0 ? '0 处' : cardHits.join('、'));
const handlerHits = findLogicalOps(stripComments(handlerRegion));
check('新增接口代码无 && / || / ??', handlerHits.length === 0, handlerHits.length === 0 ? '0 处' : handlerHits.join('、'));

// ── 5. surfcore 侧已清理 ────────────────────────────────────────────────
check('surfcore 侧已移除 DispatchCard', !surfcoreClient.includes('DispatchCard'), 'plugins/surfcore/lib/client.js');

// ── 6. 接口动作齐全（part 协议）──────────────────────────────────────────
check('dispatch 端点支持 GET 读绑定', handlerRegion.includes("req.method === 'GET'"), 'GET');
check('dispatch 端点支持 set-binding', handlerRegion.includes("'set-binding'"), 'set-binding');
check('dispatch 端点保留 reset-binding', handlerRegion.includes("'reset-binding'"), 'reset-binding');
check('set-binding 读 part 参数', handlerRegion.includes('typeof bodyObj.part === \'string\'') ? handlerRegion.includes('bodyObj.part') : false, 'part 解析');
check('set-binding 缺 part 有结构化 400（code）', handlerRegion.includes("code: 'DISPATCH_PART'"), 'DISPATCH_PART');
check('set-binding 缺 part 的 400 带 hint', handlerRegion.includes('part: chat|work') ? handlerRegion.includes('只改开关时 patch 里带 enabled 即可不带 part') : false, 'hint 非空');
check('reset-binding 带 part 清该段', handlerRegion.includes("writeGlobalBinding({ workspaceId: '', sessionId: '' }, knownPart)"), '清该段 sessionId');
check('reset-binding 缺 part 清两段', handlerRegion.includes("writeGlobalBinding({ workspaceId: '', sessionId: '' }, 'both')"), 'both 重置');
const patchHasPath = handlerRegion.includes('patchObj.workspacePath');
const patchHasEnabled = handlerRegion.includes('patchObj.dispatchEnabled');
const patchHasId = handlerRegion.includes('patchObj.workspaceId');
const patchHasSession = handlerRegion.includes('patchObj.sessionId');
check('set-binding 认 workspacePath / dispatchEnabled', patchHasPath ? patchHasEnabled : false, '两个字段');
check('set-binding 也认 workspaceId / sessionId', patchHasId ? (patchHasSession ? true : false) : false, 'workspaceId + sessionId');

// ── 7. 不回显凭据 + 全局绑定拆段归一 ─────────────────────────────────────
const normRegion = region(handlerRegion, 'function normalizeChannelBindings', 'return out;');
const wantFields = ['workspacePath', 'workspaceId', 'sessionId', 'dispatchEnabled'];
const missingFields = wantFields.filter((field) => !normRegion.includes(field));
check('绑定字段齐全', missingFields.length === 0, missingFields.length === 0 ? wantFields.join(' / ') : `缺 ${missingFields.join('、')}`);
const secretWords = ['token', 'cookie', 'secret', 'password', 'sessdata'];
const secretHits = secretWords.filter((word) => normRegion.toLowerCase().includes(word));
check('GET 绑定不回显凭据', secretHits.length === 0, secretHits.length === 0 ? '无 token/cookie 字段' : secretHits.join('、'));
// 全局绑定归一：{ enabled, chat:{…}, work:{…} } + 旧格式迁移（顶层字段当 work 读）
const globalNormRegion = region(handlerRegion, 'function normalizeGlobalBinding', 'function writeGlobalBinding');
{
  const gFields = ['workspacePath', 'workspaceId', 'sessionId', 'enabled', 'chat:', 'work:'];
  const gMissing = gFields.filter((field) => !globalNormRegion.includes(field));
  check('全局绑定归一函数存在且拆段字段齐全', globalNormRegion !== '' ? gMissing.length === 0 : false, gMissing.length === 0 ? gFields.join(' / ') : `缺 ${gMissing.join('、')}`);
  check('归一含旧格式迁移（顶层当 work）', globalNormRegion.includes('legacy') ? globalNormRegion.includes('workPart = safe') : false, 'normalizeGlobalBinding');
  check('写全局绑定函数存在（带 part 参数）', handlerRegion.includes('function writeGlobalBinding(patch, part, setEnabled)'), 'writeGlobalBinding');
  check('写全局绑定默认并进 work 段', handlerRegion.includes("if (part !== 'chat') next.work = { ...next.work, ...patchObj }"), '引擎回写只碰 work');
  check('写全局绑定支持 both', handlerRegion.includes("part === 'both' ? true : false"), '重置两段用');
}

// ── 8. 引擎没被搬走 + 全局绑定优先级（work 段）────────────────────────────
const engineBridge = read(ENGINE_BRIDGE);
const engineDispatch = read(ENGINE_DISPATCH);
const bridgeIntact = engineBridge.includes('maybeDispatch') ? engineBridge.includes('channelBindings') : false;
const dispatchIntact = engineDispatch.includes('dispatchEnabled') ? engineDispatch.includes('readBinding') : false;
check('派发引擎仍在 src/bridge.js', bridgeIntact === true, 'src/bridge.js');
check('派发引擎仍在 src/task-dispatch.js', dispatchIntact === true, 'src/task-dispatch.js');
check('引擎读全局绑定（socialV2.globalBinding）', engineDispatch.includes('globalBinding'), 'readGlobalBinding');
check('派发读 work 段（旧格式顶层兜底）', engineDispatch.includes('raw.work') ? engineDispatch.includes('let work = raw.work') : false, 'readGlobalBinding');
check('全局生效时所有通道共用（globalActive）', engineDispatch.includes('globalActive'), 'globalActive()');
check('globalActive 注明不读 chat 段', engineDispatch.includes('chat 段（对话工作区）不参与这个判定'), 'chat/work 分离');
check('全局绑定落默认值（bridge.js 启动归一）', engineBridge.includes('globalBinding'), 'cfg.socialV2.globalBinding');
check('桥接按 target 分流写配置（global/通道）', engineBridge.includes("target === 'global'"), 'writeDispatchConfig');
check('聊天保证：maybeDispatch 先查开关再查长任务', engineBridge.includes('if (binding.dispatchEnabled !== true) return false;') ? engineBridge.includes('if (!isLongTask(body)) return false;') : false, '开关 + isLongTask 双闸门');

// ── 8b. 桥接侧 chat 段接线（对话工作区）──────────────────────────────────
check('桥接有对话工作区读取函数', engineBridge.includes('function readChatBinding()'), 'readChatBinding');
check('聊天会话目录跟随 chat.workspacePath', engineBridge.includes('chatB.workspacePath.trim()'), 'ensureSession 目录覆盖');
check('chat 段为空时聊天维持现状', engineBridge.includes('chat 段为空时目录行为与从前完全一致'), '聊天保证');
check('绑定的聊天会话只在主人私聊复用（防提权）', engineBridge.includes('private:') ? engineBridge.includes('key === ownerKey') : false, 'owner-only 复用');
check('绑定会话失效时在绑定工作区重建', engineBridge.includes('已失效，将在绑定工作区里重建'), 'session/not-found 兜底');
check('旧格式 globalBinding 启动迁移写盘', engineBridge.includes('旧格式已迁移为 chat/work 两段'), 'loadConfig 迁移一次');

// ── 9. 卡片有工作区下拉 + 会话下拉（两个子区块 + 通道卡）──────────────────
const selectCount = countOf(cardCode, 'h("select"');
check('卡片有下拉框（工作区 + 会话）', selectCount >= 2, `h("select") 命中 ${selectCount} 次`);
check('工作区下拉选项来自服务端清单', cardCode.includes('workspaceOptions') ? cardCode.includes('dispatchWorkspaces(r.workspaces)') : false, 'workspaces');
check('会话下拉选项来自服务端清单', cardCode.includes('sessionOptions') ? cardCode.includes('dispatchSessions(r.sessions)') : false, 'sessions');
check('工作区下拉含「自动创建」项', cardCode.includes('自动创建（state/dispatch/'), '第一项');
check('chat 区块第一项是「不绑定（聊天维持现状）」', cardCode.includes('不绑定（聊天维持现状）'), 'chat 首项');
check('工作区下拉含「手动填写路径」项', cardCode.includes('手动填写路径'), '最后一项');
check('会话下拉含「自动新建会话」项', cardCode.includes('自动新建会话'), '第一项');
check('会话下拉含「不绑定会话」项', cardCode.includes('不绑定会话'), '第二项');
check('会话按当前工作区过滤（宽松路径比较）', cardCode.includes('dispatchPathKey(one.cwd) === dispatchPathKey(currentPath)'), 'cwd 匹配');
check('会话项显示 标题·时间·短码', cardCode.includes('one.title + " · " + dispatchTimeLabel(one.updatedAt) + " · " + one.sessionId.slice(-8)'), '标签格式');
check('选中会话会写 sessionId + 工作区', cardCode.includes('const patch = { sessionId: value };') ? cardCode.includes('patch.workspacePath = picked.cwd') : false, 'set-binding');

// ── 10. set-binding 允许写 workspaceId / sessionId / enabled ─────────────
check('写 sessionId 会把工作区对齐到该会话目录', handlerRegion.includes('dispatchSessionCwdOf(next.sessionId)'), 'cwd 回填');
check('清空 sessionId 只清这一个字段', handlerRegion.includes("next.sessionId = patchObj.sessionId.trim()"), "写 '' 即清空");
check('set-binding 接受 enabled（全局开关字段）', handlerRegion.includes('patchObj.enabled'), 'enabled');
check('set-binding 保留 dispatchEnabled（通道开关字段）', handlerRegion.includes('patchObj.dispatchEnabled'), 'dispatchEnabled');
check('POST 支持 scope: global', handlerRegion.includes("bodyObj.scope === 'string'") ? handlerRegion.includes("'global' ? 'global' : 'channel'") : false, 'scope 解析');
check('scope=global 时忽略通道校验', handlerRegion.includes("if (scope !== 'global')"), 'channel 仅 scope=channel 校验');
check('GET 返回 global', handlerRegion.includes('global: normalizeGlobalBinding(social.globalBinding)'), 'global 字段');

// ── 11. GET 返回 workspaces / sessions ──────────────────────────────────
check('GET 返回 workspaces', handlerRegion.includes('workspaces: dispatchWorkspacesFrom(items)'), 'workspaces');
check('GET 返回 sessions', handlerRegion.includes('sessions: dispatchSessionsFrom(items)'), 'sessions');
check('清单来自 session/list', handlerRegion.includes("'session/list'"), 'session/list');
check('工作区由会话 cwd 去重聚合', handlerRegion.includes('dispatchSessionCwd(item)') ? handlerRegion.includes('sessionCount') : false, 'cwd 去重');
check('会话按 updatedAt 倒序且限量', handlerRegion.includes('out.sort((a, b) => b.updatedAt - a.updatedAt)') ? handlerRegion.includes('DISPATCH_SESSION_LIMIT') : false, '倒序 + 300 条上限');
check('清单读不到时不炸（回空数组 + listError）', handlerRegion.includes('listError'), 'listError');

// ── 12. 引擎侧对齐 ──────────────────────────────────────────────────────
check('引擎按 cwd 建会话（主人挑的工作区）', engineDispatch.includes('cwd: workspacePath'), 'sessions.create({ cwd })');
check('引擎能分辨「路径型 workspaceId」', engineDispatch.includes('looksLikePath'), 'looksLikePath');
check('引擎复用已绑定的会话', engineDispatch.includes('api.events.follow(binding.sessionId)'), '复用');
const clientFile = read(ENGINE_CLIENT);
check('session/state 用 request 包装', clientFile.includes("'session/state': 'request'"), "src/dsh-client.js");
check('session/wait 用 request 包装', clientFile.includes("'session/wait': 'request'"), "src/dsh-client.js");
check('session/wait 不再用 timeoutMs=0', !engineDispatch.includes('timeoutMs: 0'), '正数 timeoutMs');

// ── 13. 降级提示 ────────────────────────────────────────────────────────
check('GET 失败有友好提示', cardCode.includes('未检测到 SurfCore 控制台，任务派发不可用'), '降级文案');
check('卡片不会因为非 JSON 白屏', cardCode.includes('DISPATCH_UNAVAILABLE'), '非 JSON → 降级');

const failed = results.filter((row) => !row.ok);
process.stdout.write(`\n${results.length - failed.length}/${results.length} 通过\n`);
if (failed.length > 0) {
  process.stdout.write(`失败 ${failed.length} 项：\n`);
  for (const row of failed) process.stdout.write(`  - ${row.name}${row.detail ? `（${row.detail}）` : ''}\n`);
  process.exit(1);
}
process.exit(0);
