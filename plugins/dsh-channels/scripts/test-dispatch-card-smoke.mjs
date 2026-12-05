#!/usr/bin/env node
/**
 * 「任务派发」卡片冒烟脚本（plugins/dsh-channels/scripts/test-dispatch-card-smoke.mjs）。
 *
 * Phase C（2026-12-03 架构独立化）更新：引擎（lib/task-dispatch.js）与运行时
 * （lib/dispatch-service.js）都在本插件，绑定落在 channels.json 顶层 bindings，
 * 前端两张卡（DispatchCard / GlobalBindingCard）fetch /dsh-channels/api/dispatch；
 * surfcore 侧旧 /dispatch 端点已删，只剩 /dispatch-report 回报中转（回环+共享密钥
 * → 桥接 /api/dispatch-report 发 QQ）。surfcore 桥接的 maybeDispatch 走 try-dispatch
 * 回调；绑定开关缓存每 60 秒从 GET /dispatch 刷新。
 *
 * 覆盖（纯静态断言，不需要跑着的 DSH、不碰任何配置）：
 *   1. DispatchCard（通道卡）与 GlobalBindingCard（全局卡）都在，全局挂载点分流
 *   2. 全局卡只在总览挂一次；三个通道页签不再挂全局
 *   3. fetch 路径是 /dsh-channels/api/dispatch，不再指向 /dsh-surfcore/api
 *   4. 新增/改动代码里没有 && / || / ?? 残留
 *   5. surfcore 侧已删旧 dispatch 端点（只剩 dispatch-report 中转）；引擎已搬走
 *   6. 接口动作齐全：set-binding / reset-binding 带 part，try-dispatch / poll
 *   7. 绑定只回显已知字段；全局绑定归一成 { enabled, chat, work }（normalizeBindings）
 *   8. 引擎已在 lib/task-dispatch.js：readBinding / globalActive 只读 work 段
 *   9. 两个子区块各有工作区下拉 + 会话下拉
 *  10. set-binding 允许写 workspaceId / sessionId / enabled；cwd 回填用 sessionCwdOf
 *  11. GET 额外返回 workspaces / sessions / global / tasks
 *  12. 引擎侧对齐：按 cwd 建会话 + { args } 包装协议（dispatch-service）
 *  13. GET 失败有友好降级提示（不白屏）
 *
 * 用法：node plugins/dsh-channels/scripts/test-dispatch-card-smoke.mjs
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
const CHANNELS_API = path.join(PLUGIN_ROOT, 'lib', 'client-api.js');
const DISPATCH_SERVICE = path.join(PLUGIN_ROOT, 'lib', 'dispatch-service.js');
const ENGINE_DISPATCH = path.join(PLUGIN_ROOT, 'lib', 'task-dispatch.js');
const ENGINE_HOST = path.join(PLUGIN_ROOT, 'lib', 'host.js');
const SURFCORE_INDEX = path.join(PLUGIN_ROOT, '..', 'surfcore', 'lib', 'index.js');
const SURFCORE_CLIENT = path.join(PLUGIN_ROOT, '..', 'surfcore', 'lib', 'client.js');
const BRIDGE = path.join(REPO_ROOT, 'src', 'bridge.js');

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
const channelsApi = read(CHANNELS_API);
const dispatchService = read(DISPATCH_SERVICE);
const engineDispatch = read(ENGINE_DISPATCH);
const engineHost = read(ENGINE_HOST);
const surfcoreIndex = read(SURFCORE_INDEX);
const surfcoreClient = read(SURFCORE_CLIENT);
const bridgeSrc = read(BRIDGE);
const cardRegion = region(channelsClient, '// dispatch-card:begin', '// dispatch-card:end');
// client-api 的派发端点区域：任务派发注释块 → 总路由注释块
const handlerRegion = region(channelsApi, '/* ── 任务派发（2026-12-03 架构独立化 Phase C）', '/* ── 总路由');
// dispatch-service 的绑定归一区域（normalizeBindings → 迁移注释之前）
const serviceRegion = region(dispatchService, 'export function normalizeBindings(raw)', '/* ── 迁移与共享密钥');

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

// ── 3. fetch 路径（Phase C：本插件端点）──────────────────────────────────
const cardCode = stripComments(cardRegion);
check('DISPATCH_API 指向 /dsh-channels/api/dispatch', cardCode.includes('const DISPATCH_API = "/dsh-channels/api/dispatch"'), 'Phase C 改点');
check('卡片代码不再出现 /dsh-surfcore/api', cardCode.indexOf('/dsh-surfcore/api') < 0, '旧端点已迁');
check('fetch 用的是常量而不是拼路径', cardCode.includes('fetch(DISPATCH_API'), 'fetch(DISPATCH_API, init)');
check('dsh-channels 仍零跨包依赖', !/from\s+['"][^'"]*surfcore/.test(channelsClient), '未 import surfcore');
check('全局卡标题文案（对话 / 工作分离）', cardCode.includes('全局绑定（对话工作区 / 工作工作区）'), '标题');
check('两个子区块标题', cardCode.includes('"对话工作区"') ? cardCode.includes('"工作工作区"') : false, 'chat + work');
check('全局开关文案', cardCode.includes('启用全局绑定'), '开关标签');
check('全局卡读写 bindings.global（接口返回 global）', cardCode.includes('dispatchGlobalBinding(r.global)'), 'scope=global 读取');
check('全局开关只带 enabled（不带 part）', cardCode.includes('scope: "global", enabled: value'), 'toggleEnabled patch');
check('子区块保存带 part', cardCode.includes('scope: "global", part, patch'), 'set-binding part');
check('子区块重置带 part', cardCode.includes('scope: "global", part }'), 'reset-binding part');
check('通道卡 scope 固定为 channel', cardCode.includes('scope: "channel"'), '向后兼容');

// ── 4. 逻辑与/或残留 ─────────────────────────────────────────────────────
const cardHits = findLogicalOps(stripComments(cardRegion));
check('新增卡片代码无 && / || / ??', cardHits.length === 0, cardHits.length === 0 ? '0 处' : cardHits.join('、'));
const handlerHits = findLogicalOps(stripComments(handlerRegion));
check('新增端点代码无 && / || / ??', handlerHits.length === 0, handlerHits.length === 0 ? '0 处' : handlerHits.join('、'));
const serviceHits = findLogicalOps(stripComments(serviceRegion));
check('dispatch-service 绑定段无 && / || / ??', serviceHits.length === 0, serviceHits.length === 0 ? '0 处' : serviceHits.join('、'));

// ── 5. surfcore 侧已清理（Phase C）──────────────────────────────────────
check('surfcore 已删旧 /dispatch 端点', surfcoreIndex.indexOf('`${API_PREFIX}/dispatch`') < 0, '路由已迁走');
check('surfcore 已删 handleDispatch', !surfcoreIndex.includes('function handleDispatch(req, res)'), 'handler 已删');
check('surfcore 已删派发引擎接线', !surfcoreClient.includes('DispatchCard'), '前端卡在 dsh-channels');
check('surfcore 有 /dispatch-report 回报中转', surfcoreIndex.includes('handleDispatchReport') ? surfcoreIndex.includes('dispatch-report-handler:begin') : false, '回报链路在 surfcore 插件');
check('surfcore 不再 import task-dispatch', !bridgeSrc.includes("from './task-dispatch.js'"), 'src/task-dispatch.js 已隔离删除');
check('桥接不再有 createTaskDispatcher 实例', !bridgeSrc.includes('createTaskDispatcher'), '引擎主权已移交');

// ── 6. 接口动作齐全（client-api /dispatch 端点）─────────────────────────
check('dispatch 端点支持 GET 读绑定', handlerRegion.includes("req.method === 'GET'"), 'GET');
check('dispatch 端点支持 set-binding', handlerRegion.includes("'set-binding'"), 'set-binding');
check('dispatch 端点保留 reset-binding', handlerRegion.includes("'reset-binding'"), 'reset-binding');
check('dispatch 端点支持 try-dispatch（surfcore 判定回调）', handlerRegion.includes("'try-dispatch'"), 'try-dispatch');
check('dispatch 端点支持 poll（手动触发，调试用）', handlerRegion.includes("'poll'"), 'poll');
check('set-binding 读 part 参数', handlerRegion.includes("typeof bodyObj.part === 'string'") ? handlerRegion.includes('bodyObj.part') : false, 'part 解析');
check('set-binding 缺 part 有结构化 400（code）', handlerRegion.includes("code: 'DISPATCH_PART'"), 'DISPATCH_PART');
check('set-binding 缺 part 的 400 带 hint', handlerRegion.includes('part: chat|work') ? handlerRegion.includes('只改开关时 patch 里带 enabled 即可不带 part') : false, 'hint 非空');
check('reset-binding 带 part 清该段', handlerRegion.includes("writeDispatchBindingPatch({ scope, channel, part: knownPart, patch: { workspaceId: '', sessionId: '' } })"), '清该段 sessionId');
check('reset-binding 缺 part 清两段', handlerRegion.includes("part: 'both'"), 'both 重置');
const patchHasPath = handlerRegion.includes('patchObj.workspacePath');
const patchHasEnabled = handlerRegion.includes('patchObj.dispatchEnabled');
const patchHasId = handlerRegion.includes('patchObj.workspaceId');
const patchHasSession = handlerRegion.includes('patchObj.sessionId');
check('set-binding 认 workspacePath / dispatchEnabled', patchHasPath ? patchHasEnabled : false, '两个字段');
check('set-binding 也认 workspaceId / sessionId', patchHasId ? (patchHasSession ? true : false) : false, 'workspaceId + sessionId');
check('写绑定落 channels.json（writeDispatchBindingPatch）', handlerRegion.includes('function writeDispatchBindingPatch'), 'Phase C 数据源');
check('写 sessionId 会把工作区对齐到该会话目录', handlerRegion.includes('svc.sessionCwdOf('), 'cwd 回填');
check('清空 sessionId 只清这一个字段', handlerRegion.includes("next.sessionId = patchObj.sessionId.trim()"), "写 '' 即清空");
check('POST 支持 scope: global', handlerRegion.includes("rawScope === 'global' ? 'global' : 'channel'"), 'scope 解析');
check('scope=global 时忽略通道校验', handlerRegion.includes("if (scope !== 'global')"), 'channel 仅 scope=channel 校验');

// ── 7. 不回显凭据 + 全局绑定拆段归一（dispatch-service.normalizeBindings）──
{
  const wantFields = ['workspacePath', 'workspaceId', 'sessionId', 'dispatchEnabled'];
  const missingFields = wantFields.filter((field) => !serviceRegion.includes(field));
  check('绑定字段齐全', missingFields.length === 0, missingFields.length === 0 ? wantFields.join(' / ') : `缺 ${missingFields.join('、')}`);
  const secretWords = ['token', 'cookie', 'password', 'sessdata'];
  const secretHits = secretWords.filter((word) => serviceRegion.toLowerCase().includes(word));
  check('GET 绑定不回显凭据', secretHits.length === 0, secretHits.length === 0 ? '无 token/cookie 字段' : secretHits.join('、'));
  const gFields = ['workspacePath', 'workspaceId', 'sessionId', 'enabled', 'chat:', 'work:'];
  const gMissing = gFields.filter((field) => !serviceRegion.includes(field));
  check('全局绑定归一函数存在且拆段字段齐全', gMissing.length === 0, gMissing.length === 0 ? gFields.join(' / ') : `缺 ${gMissing.join('、')}`);
  check('归一含旧格式迁移（顶层当 work）', serviceRegion.includes('旧格式（顶层直接是绑定字段）按 work 段读'), 'normalizeBindings');
}

// ── 8. 引擎已在 dsh-channels（lib/task-dispatch.js）+ work 段优先级 ────────
const engineIntact = engineDispatch.includes('dispatchEnabled') ? engineDispatch.includes('readBinding') : false;
check('派发引擎已在 lib/task-dispatch.js', engineIntact === true, 'Phase C 新家');
check('引擎读全局绑定（globalBinding）', engineDispatch.includes('globalBinding'), 'readGlobalBinding');
check('派发读 work 段（旧格式顶层兜底）', engineDispatch.includes('raw.work') ? engineDispatch.includes('let work = raw.work') : false, 'readGlobalBinding');
check('全局生效时所有通道共用（globalActive）', engineDispatch.includes('globalActive'), 'globalActive()');
check('globalActive 注明不读 chat 段', engineDispatch.includes('chat 段（对话工作区）不参与这个判定'), 'chat/work 分离');
check('聊天保证：try-dispatch 先查开关再查判定（dispatch-service）', dispatchService.includes('if (binding.dispatchEnabled !== true) return { dispatched: false, reason: ')
  ? dispatchService.includes('const verdict = judgeDispatch(body);') : false, '开关 + judgeDispatch 双闸门');
check('聊天保证：不派发时记一行理由（可观测）', dispatchService.includes('不派发：${why} → 走正常聊天') === true, '判定日志');
check('绑定开关缓存（bridge 60 秒刷新）', bridgeSrc.includes('refreshBindingsCache') ? bridgeSrc.includes('bindingsCache.flags') : false, '高频判定走缓存');
check('桥接 maybeDispatch 走 try-dispatch 回调', bridgeSrc.includes("callChannelsApi('/dispatch', { action: 'try-dispatch'") ? bridgeSrc.includes('r.dispatched !== true') : false, 'Phase C 改点');
check('桥接 readChatBinding 缓存优先（chat 段数据源随迁）', bridgeSrc.includes('function readChatBinding()') ? bridgeSrc.includes('const cached = bindingsCache.chat;') : false, '缓存优先 + config 兜底');
check('桥接有 /api/dispatch-report 回报端点', bridgeSrc.includes("'/api/dispatch-report'"), 'sendToQQ 只在桥接进程');
check('派发运行时由 host.js 启动', engineHost.includes('getDispatchService(plog)') ? engineHost.includes('svc.start()') : false, '宿主进程内 60 秒 poll');

// ── 9. 卡片有工作区下拉 + 会话下拉（2026-12-03 级联下拉改造）───────────────
// 说明：级联改造后，清单数据源从 GET /dispatch 的 r.sessions 改为独立只读端点
// GET /sessions-list 的 r.items（对应断言「会话下拉选项来自服务端清单」）；会话项
// 只带 sessionId/title/cwd，没有 updatedAt，标签去掉时间（对应「会话项显示」断言）；
// 选中会话时 cwd 由共用组件 WorkspaceSessionPicker 查清单后回传，卡片不再自己
// 遍历 sessions 找 picked，故 patch.workspacePath = cwd（对应「选中会话会写」断言）。
// 这三条旧断言钉住的是被替换的实现结构，按新口径同步更新，行为契约不变。
const selectCount = countOf(cardCode, 'h("select"');
check('卡片有下拉框（工作区 + 会话）', selectCount >= 2, `h("select") 命中 ${selectCount} 次`);
check('共用级联组件 WorkspaceSessionPicker 存在', cardCode.includes('function WorkspaceSessionPicker('), '两张卡共用一个组件');
check('两张卡都挂了级联组件（>=2 处）', countOf(cardCode, 'h(WorkspaceSessionPicker,') >= 2, '全局卡两段 + 通道卡');
check('工作区下拉选项来自服务端清单', cardCode.includes('workspaceOptions') ? cardCode.includes('dispatchWorkspaces(r.workspaces)') : false, 'workspaces');
check('会话下拉选项来自只读清单端点（r.items）', cardCode.includes('sessionOptions') ? cardCode.includes('dispatchSessions(r.items)') : false, 'sessions-list');
check('会话清单端点路径正确', cardCode.includes('const SESSIONS_LIST_API = "/dsh-channels/api/sessions-list"'), '只读 GET');
check('未选工作区时不渲染会话区块', cardCode.includes('const sessionVisible = currentPath !== ""') ? cardCode.includes('sessionVisible ? h(Field, { label: "绑定会话"') : false, '级联隐藏');
check('有「刷新列表」按钮重拉清单', cardCode.includes('刷新列表'), 'DSH 刚起清单为空时用');
check('工作区下拉含「自动创建」项', cardCode.includes('自动创建（state/dispatch/'), '第一项');
check('chat 区块第一项是「不绑定（聊天维持现状）」', cardCode.includes('不绑定（聊天维持现状）'), 'chat 首项');
check('工作区下拉含「手动填写路径」项', cardCode.includes('手动填写路径'), '最后一项');
check('会话下拉含「自动新建会话」项', cardCode.includes('自动新建会话'), '第一项');
check('会话下拉含「不绑定会话」项', cardCode.includes('不绑定会话'), '第二项');
check('会话按当前工作区过滤（宽松路径比较）', cardCode.includes('dispatchPathKey(one.cwd) === dispatchPathKey(currentPath)'), 'cwd 匹配');
check('会话项显示 标题·短码（新端点无 updatedAt）', cardCode.includes('one.title + " · " + one.sessionId.slice(-8)'), '标签格式');
check('选中会话会写 sessionId + 工作区（cwd 由级联组件回传）', cardCode.includes('const patch = { sessionId: value };') ? cardCode.includes('patch.workspacePath = cwd') : false, 'set-binding');

// ── 10. GET 返回 workspaces / sessions / tasks ───────────────────────────
check('GET 返回 workspaces', handlerRegion.includes('workspaces: dispatchWorkspacesFrom(items)'), 'workspaces');
check('GET 返回 sessions', handlerRegion.includes('sessions: dispatchSessionsFrom(items)'), 'sessions');
check('GET 返回 tasks（在跑任务列表）', handlerRegion.includes('tasks: svc.dispatcher.list()'), '诊断可见');
check('GET 返回 global', handlerRegion.includes('global: view.global'), 'global 字段');
check('清单来自 session/list（dispatch-service）', dispatchService.includes("'session/list'"), 'session/list');
check('工作区由会话 cwd 去重聚合', handlerRegion.includes('dispatchSessionCwd(item)') ? handlerRegion.includes('sessionCount') : false, 'cwd 去重');
check('会话按 updatedAt 倒序且限量', handlerRegion.includes('out.sort((a, b) => b.updatedAt - a.updatedAt)') ? handlerRegion.includes('DISPATCH_SESSION_LIMIT') : false, '倒序 + 300 条上限');
check('清单读不到时不炸（回空数组 + listError）', handlerRegion.includes('listError'), 'listError');

// ── 10b. 新增只读端点 GET /sessions-list（2026-12-03 级联下拉）────────────
check('注册 /sessions-list 路由', channelsApi.includes("pathname === '/sessions-list'"), 'GET 只读端点');
check('新端点复用 dispatch-service 的 listSessions（只调用不改）', channelsApi.includes('const listed = await svc.listSessions();'), 'listSessions');
check('新端点回 ok/items/workspaces', channelsApi.includes('json(res, 200, { ok: true, items, workspaces });'), '约定响应体');
check('DSH 不可用时回 ok:false + error + hint（不崩）', channelsApi.includes("code: 'SESSIONS_LIST_DSH'") ? channelsApi.includes('SESSIONS_LIST_FAILED') : false, '结构化降级');
check('新端点 GET 不过写闸门（无 guard）', region(channelsApi, 'async function onSessionsList', '/* ── 总路由').includes('guard(') === false, '口径同 /bootstrap、/supervisor');
check('工作区 title 取最后一个路径段', region(channelsApi, 'async function onSessionsList', '/* ── 总路由').includes('const parts = one.path.split(/[\\\\/]+/)'), '短标签');
check('新端点不回显凭据', ['accessToken', 'cookie', 'password'].every((w) => region(channelsApi, 'async function onSessionsList', '/* ── 总路由').toLowerCase().includes(w) === false), '无 token/cookie');

// ── 11. 引擎侧对齐 ──────────────────────────────────────────────────────
check('引擎按 cwd 建会话（主人挑的工作区）', engineDispatch.includes('cwd: workspacePath'), 'sessions.create({ cwd })');
check('引擎能分辨「路径型 workspaceId」', engineDispatch.includes('looksLikePath'), 'looksLikePath');
check('引擎复用已绑定的会话', engineDispatch.includes('api.events.follow(binding.sessionId)'), '复用');
check('session/state 用 request 包装（dispatch-service）', dispatchService.includes("'session/state': 'request'"), "lib/dispatch-service.js");
check('session/wait 用 request 包装（dispatch-service）', dispatchService.includes("'session/wait': 'request'"), "lib/dispatch-service.js");
check('session/wait 不再用 timeoutMs=0', !engineDispatch.includes('timeoutMs: 0'), '正数 timeoutMs');
check('回报走共享密钥（x-dispatch-secret）', dispatchService.includes('x-dispatch-secret'), 'surfcore 插件闸门');

// ── 12. 降级提示 ────────────────────────────────────────────────────────
check('GET 失败有友好提示', cardCode.includes('任务派发接口不可用'), '降级文案');
check('卡片不会因为非 JSON 白屏', cardCode.includes('DISPATCH_UNAVAILABLE'), '非 JSON → 降级');
check('try-dispatch 回调失败时桥接安全降级', bridgeSrc.includes('try-dispatch 回调失败，走正常 AI 回合'), '失败可见且不丢消息');

const failed = results.filter((row) => !row.ok);
process.stdout.write(`\n${results.length - failed.length}/${results.length} 通过\n`);
if (failed.length > 0) {
  process.stdout.write(`失败 ${failed.length} 项：\n`);
  for (const row of failed) process.stdout.write(`  - ${row.name}${row.detail ? `（${row.detail}）` : ''}\n`);
  process.exit(1);
}
process.exit(0);
