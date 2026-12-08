#!/usr/bin/env node
/**
 * 派发完成回报冒烟（2026-12-05 扩展：回报先口语化，只发文字不发语音）。
 *
 * 覆盖：
 *   1. surfcore 端点 405 → 降级自发 QQ（兼容旧 sendReply mock 的兼容路径）
 *   2. surfcore 成功（ok:true）→ 不再自己发（去重）；探针带口语化后的 summary
 *   3. 长摘要 → humanizeReport 口语化成 ≤40 字短句；空 summary → 兜底句
 *   4. humanizeReport 单测：路径/文件名/驼峰字段/命令被清掉；正常中文保留核心；
 *      纯技术串 → HUMANIZE_FALLBACK 兜底；截图原文改前改后对比；残留判定直测
 *   5. 回报不发语音：桥有纯文字出口时只调 sendReportReply，sendReply 零调用
 *   6. 静态检查：回报器先口语化；sendReportReply 不进语音支线
 *   7. engine：同一 taskId 只回报一次（内存 Set + 任务表 reported 标记）
 *   8. 重启恢复：已完成未回报任务 → flushUnreported 补发
 *   9. dispatchReportTarget 从 channels.json owner.qq / qqBridge.owner 取目标
 *
 * 全程内存 mock：不碰真实端口、不读真实凭据、不发真 QQ。
 * 编码约定：不使用 && / || / ??，一律 if 分支或三元。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDispatchReporter, dispatchReportTarget, humanizeReport, reportResidueHit, isFinalReportText, isWorkNarration, HUMANIZE_FALLBACK } from '../lib/dispatch-service.js';
import { createTaskDispatcher } from '../lib/task-dispatch.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
let pass = 0;
let fail = 0;
function check(name, cond) {
  if (cond === true) {
    pass += 1;
    console.log(`PASS ${name}`);
  } else {
    fail += 1;
    console.log(`FAIL ${name}`);
  }
}

/* ── 1. reporter：405 → 降级自发 QQ（旧桥只有 sendReply 的兼容路径） ─────── */
{
  const sent = [];
  const cfg = { owner: { qq: '1427162657' }, dispatchReportSecret: 's' };
  const fetchImpl = async () => ({ ok: false, status: 405, body: { cancel: async () => {} } });
  const bridgeFactory = async () => () => ({
    sendReply: async (kind, target, text) => {
      sent.push({ kind, target, text });
      return true;
    },
  });
  const reporter = createDispatchReporter({
    readCfg: () => cfg,
    discover: async () => 'http://127.0.0.1:1',
    fetchImpl,
    bridgeFactory,
    log: () => {},
  });
  const r = await reporter({ taskId: 't1', channel: 'qq', ok: true, terminal: true, summary: '任务做完了' });
  check('405 降级：回报 ok', r.ok === true);
  check('405 降级：via=qq-bridge', r.via === 'qq-bridge');
  check('405 降级：发给主人 QQ（条数）', sent.length === 1);
  check('405 降级：发给主人 QQ（目标）', sent.length === 1 ? sent[0].target === '1427162657' : false);
  check('405 降级：私聊 kind=private', sent.length === 1 ? sent[0].kind === 'private' : false);
  check('405 降级：正文保留原意', sent.length === 1 ? sent[0].text === '任务做完了' : false);
}

/* ── 2. reporter：surfcore 成功 → 不再自发；探针带口语化后的 summary ─────── */
{
  let probeBody = null;
  let sentCount = 0;
  const cfg = { owner: { qq: '1427162657' } };
  const fetchImpl = async (url, init) => {
    try { probeBody = JSON.parse(String(init.body)); } catch { probeBody = null; }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };
  const bridgeFactory = async () => () => ({
    sendReply: async () => { sentCount += 1; return true; },
  });
  const reporter = createDispatchReporter({
    readCfg: () => cfg,
    discover: async () => 'http://127.0.0.1:1',
    fetchImpl,
    bridgeFactory,
    log: () => {},
  });
  const r = await reporter({ taskId: 't2', channel: 'bili', ok: true, terminal: true, summary: '好了' });
  check('surfcore 成功：回报 ok', r.ok === true);
  check('surfcore 成功：via=surfcore', r.via === 'surfcore');
  check('surfcore 成功：不自发（去重）', sentCount === 0);
  check('surfcore 成功：探针带 taskId', probeBody === null ? false : probeBody.taskId === 't2');
  // 2026-12-08 改：短摘要原样带过去（主人要的是具体结果，不再换兜底空话）。
  check('surfcore 成功：探针带口语化 summary', probeBody === null ? false : probeBody.summary === '好了');
}

/* ── 3. 长摘要口语化 + 空兜底 ───────────────────────────────────────────── */
{
  const longText = '```js\nconst x = 1;\n```\n第一步做了很多事情，写了很长的代码，跑了测试，全部通过了。' +
    '第二步又做了很多事情，改了好几个文件，也全部通过了。最后结论：都弄好了，没有问题，你可以放心。';
  const chunks = humanizeReport(longText);
  let allShort = true;
  let hasJunk = false;
  for (const c of chunks) {
    if (c.length > 40) allShort = false;
    if (c.includes('```') || c.includes('const') || c.includes('**')) hasJunk = true;
  }
  check('口语化：1~3 条', chunks.length >= 1 ? chunks.length <= 3 : false);
  check('口语化：每条 ≤40 字', allShort);
  check('口语化：无代码/Markdown 碎片', hasJunk === false);
  check('口语化：保留结论', chunks.join(' ').includes('都弄好了'));

  // 空摘要兜底（自发路径）
  const sent = [];
  const cfg = { owner: { qq: '1427162657' } };
  const reporter = createDispatchReporter({
    readCfg: () => cfg,
    discover: async () => '',
    fetchImpl: async () => ({ ok: false, status: 405, body: { cancel: async () => {} } }),
    bridgeFactory: async () => () => ({
      sendReply: async (kind, target, text) => { sent.push(text); return true; },
    }),
    log: () => {},
  });
  // discover 返回空 → postSurfcore 失败 → 走自发；空 summary 用兜底句
  // （2026-12-08：这个用例模拟的是无终态信号的中间回报，terminal:false 走老兜底路径）
  await reporter({ taskId: 't3', channel: 'qq', ok: true, terminal: false, summary: '' });
  check('空 summary：兜底句', sent.length === 1 ? sent[0] === HUMANIZE_FALLBACK : false);
}

/* ── 4. humanizeReport 单测：技术串清干净、人话留下来 ────────────────────── */
{
  // 4a. 2026-12-08 改：文件名/路径名要留着，主人靠它找到产物（原「清掉」断言作废）。
  const a = humanizeReport('文件都在，原始的配置文件、channels.json 和 config.json 都在。');
  check('文件名保留：主人能看到产物', a.join(' ').includes('channels.json') === true);
  check('文件名用例：保留结果', a.join(' ').includes('配置文件'));

  // 4b. 驼峰字段名保留（主人要看到「缺了什么字段」），语义照留。
  const b = humanizeReport('配置文件里缺了 dispatchReportSecret 字段，迁移时没带过来…');
  check('驼峰字段保留：主人能看到缺什么', b.join(' ').includes('dispatchReportSecret') === true);
  check('驼峰用例：保留遗留问题', b.join(' ').includes('迁移时没带过来'));

  // 4c. 命令/验证结果保留（主人要看到跑了什么、过没过）。
  const c = humanizeReport('跑了 node --check 和 npm test，全部通过。');
  check('命令用例：保留做了什么', c.join(' ').includes('--check') === true);
  check('命令用例：保留结果', c.join(' ').includes('全部通过'));

  // 4d. 正常中文 → 保留核心信息、1~3 句、每句 ≤40
  const d = humanizeReport('第一步把队列补完了，第二步把测试修好了，全部通过，没有遗留问题。');
  let dLong = false;
  for (const piece of d) {
    if (piece.length > 40) dLong = true;
  }
  check('正常中文：1~3 条', d.length >= 1 ? d.length <= 3 : false);
  check('正常中文：每条 ≤40 字', dLong === false);
  check('正常中文：保留核心信息', d.join(' ').includes('全部通过') ? d.join(' ').includes('没有遗留问题') : false);

  // 4e. 纯技术串也照发（主人要具体结果）：路径与验证结论都在，不再甩兜底空话。
  const e = humanizeReport('C:\\Users\\18109\\app\\channels.json 和 node --check 全绿');
  check('纯技术串：发具体结果不甩兜底', e.join('').includes('全绿') === true ? e[0] !== HUMANIZE_FALLBACK : false);
  check('纯技术串：路径/文件名保留', e.join('').includes('channels.json') === true);

  // 4e2. 连字符工具名保留（qq-bridge 是什么，主人要看得见）。
  const e2 = humanizeReport('qq-bridge 桥接全绿，队列逻辑没动。');
  check('连字符名保留', e2.join('').includes('qq-bridge') === true);
  check('连字符用例：保留结果', e2.join(' ').includes('桥接全绿'));

  // 4f. 截图原文（2026-12-05 主人收到的语音转写）：结果/遗留/文件名都要看得见。
  const f = humanizeReport('文件都在，原始的配置文件、channels.json 和 config.json 都在。现在复查发现一个严重问题：配置文件里缺了 dispatchReportSecret 字段，迁移时没带过来…');
  let fLong = false;
  for (const piece of f) {
    if (piece.length > 40) fLong = true;
  }
  check('截图原文：文件名保留', f.join(' ').includes('channels.json') === true);
  check('截图原文：每条 ≤40 字', fLong === false);
  check('截图原文：保留遗留问题', f.join(' ').includes('迁移时没带过来'));
  check('截图原文：保留缺字段结论', f.join(' ').includes('dispatchReportSecret'));

  // 4g. 残留判定直测（出门闸门）
  check('残留判定：文件名算残留', reportResidueHit('channels.json 都在') === true);
  check('残留判定：命令算残留', reportResidueHit('node --check 通过') === true);
  check('残留判定：驼峰算残留', reportResidueHit('缺了 dispatchReportSecret') === true);
  check('残留判定：路径算残留', reportResidueHit('配置在 C:\\app\\x.json 里') === true);
  check('残留判定：兜底句不算残留', reportResidueHit(HUMANIZE_FALLBACK) === false);
  check('残留判定：正常中文不算残留', reportResidueHit('都弄好了，测试全部通过，没有遗留问题。') === false);

  // 4h. 2026-12-08 主人铁律：QQ 里直接看到具体结果，不许甩「细节在 DSH 里」。
  //     超长回报保留结果句、每条 ≤40 字、总量 ≤600 字。
  const longZh = '第一步把素材库重新整理了一遍，把过期的一批清理出去了。' +
    '第二步把新的封面模板补齐了，尺寸都按最新规范调好了。' +
    '第三步把标题库扩充了一倍，全部按热度重新排了顺序。' +
    '第四步把数据报表重新生成了一遍，数字都对上了。' +
    '第五步把待办清单收拢了一遍，剩下的都是要等你确认的。' +
    '第六步把回访提醒排上了，时间都错开了不会扎堆。';
  const h = humanizeReport(longZh);
  let hLong = false;
  let hTotal = 0;
  for (const piece of h) {
    if (piece.length > 40) hLong = true;
    hTotal += piece.length;
  }
  check('结论式：每条 ≤40 字', hLong === false, JSON.stringify(h));
  check('结论式：总量 ≤600 字', hTotal <= 600, `总量=${hTotal}`);
  check('结论式：超长不再甩细节在 DSH', h.join('').includes('细节在 DSH 里') === false, JSON.stringify(h));
  let hasConcrete = h.join('').includes('标题库扩充了一倍');
  if (h.join('').includes('数字都对上了')) hasConcrete = true;
  check('结论式：超长保留具体结果句', hasConcrete, JSON.stringify(h));

  // 4i. 短总结原样给 QQ，不加尾巴。
  const shortZh = '都弄好了，全部测试通过，没有遗留问题。';
  const i = humanizeReport(shortZh);
  check('结论式：短总结原样给 QQ', i.join('').includes('全部测试通过'), JSON.stringify(i));
  check('结论式：短总结不加尾巴', i.join('').includes('细节在 DSH 里') === false, JSON.stringify(i));

  // 4j. 结果、数字、文件名排前面；空文本兜底不是「细节在 DSH 里」。
  const concrete = '先把草稿写了一遍。改好的文件在 C:\\Users\\18109\\Documents\\report.md，改了 3 处，测试通过。';
  const ci = humanizeReport(concrete);
  const front = ci.slice(0, 2).join('');
  check('结果优先：数字与文件路径排前面', front.includes('report.md') === true ? front.includes('3 处') : false, JSON.stringify(ci));

  // 4j2. 长路径不被劈开（主人要能照着路径找到产物）。
  const longPath = '产物在 C:\\Users\\18109\\Documents\\deepseek-harness\\default-workspace\\surfcore\\plugins\\dsh-channels\\lib 下，测试通过。';
  const lp = humanizeReport(longPath);
  let pathIntact = false;
  for (const piece of lp) {
    if (piece.includes('default-workspace\\surfcore\\plugins\\dsh-channels\\lib')) pathIntact = true;
  }
  check('长路径不被劈开', pathIntact === true, JSON.stringify(lp));
  check('兜底有内容：空文本不甩 DSH', humanizeReport('')[0].includes('细节在 DSH 里') === false ? humanizeReport('')[0].includes('没') : false, humanizeReport('')[0]);
}

/* ── 5. 回报不发语音：有纯文字出口就绝不调 sendReply ────────────────────── */
{
  const calls = { text: 0, voicePathReply: 0 };
  const textChunks = [];
  const cfg = { owner: { qq: '1427162657' } };
  const reporter = createDispatchReporter({
    readCfg: () => cfg,
    discover: async () => '',
    fetchImpl: async () => ({ ok: false, status: 405, body: { cancel: async () => {} } }),
    bridgeFactory: async () => () => ({
      sendReply: async () => { calls.voicePathReply += 1; return true; },
      sendReportReply: async (kind, target, chunks) => {
        calls.text += 1;
        for (const one of chunks) textChunks.push(one);
        return true;
      },
    }),
    log: () => {},
  });
  const r = await reporter({ taskId: 't-voice', channel: 'qq', ok: true, terminal: true, summary: '修好了备份链路，测试全部通过，没有遗留问题。' });
  check('回报纯文字：回报 ok', r.ok === true);
  check('回报纯文字：via=qq-bridge', r.via === 'qq-bridge');
  check('回报纯文字：走 sendReportReply', calls.text === 1);
  check('回报纯文字：sendReply 零调用（不进语音优先）', calls.voicePathReply === 0);
  check('回报纯文字：内容口语化', textChunks.join(' ').includes('备份链路'));
}

/* ── 5.5 只报终态闸（2026-12-08 重定义：状态优先，终态必报）────────────────
 *  2026-12-07 的文本特征闸误吞了真收尾（dt-mxeit52m：任务成功但 QQ 没收到总结）。
 *  新铁律：终态（terminal:true）+ 文本非空 → 必发；终态 + 空文本 → 记日志不发；
 *  非终态 + 旁白 → 静默；失败 → 照发。
 */
{
  check('终态闸：纯文本兜底（非终态无旁白）放行', isFinalReportText('素材已经整理妥当，结论是这一批都能用') === true);
  check('终态闸：非终态旁白拦截（纯文本判定）', isFinalReportText('校验已加上，语法通过。现在建立图片星座登记表，再冒烟验证拦截效果。') === false);
  check('终态闸：空摘要放行（保持兜底句行为）', isFinalReportText('') === true);
  check('终态闸：兜底句放行', isFinalReportText(HUMANIZE_FALLBACK) === true);
  check('终态闸：旁白直测', isWorkNarration('正在重发一下交接稿那条') === true);

  let gateSent = 0;
  let gateProbe = 0;
  const gateLogs = [];
  const gateReporter = createDispatchReporter({
    readCfg: () => ({ owner: { qq: '1427162657' } }),
    discover: async () => 'http://127.0.0.1:1',
    fetchImpl: async () => { gateProbe += 1; return { ok: false, status: 405, body: { cancel: async () => {} } }; },
    bridgeFactory: async () => () => ({
      sendReply: async () => { gateSent += 1; return true; },
      sendReportReply: async () => { gateSent += 1; return true; },
    }),
    log: (m) => { gateLogs.push(String(m)); },
  });

  // ① 终态任务 + 正常总结文本 → 必发 QQ（2026-12-08 dt-mxeit52m 真实用例：
  //    任务成功 + 工作会话收尾总结，含「现在/继续」等词也照发，不再被文本特征猜吞掉）。
  const gt1 = await gateReporter({ taskId: 'dt-mxeit52m', channel: 'qq', ok: true, terminal: true, summary: '头条文章已经发布完成。回归测试也全部跑完，没有遗留问题。现在这条会话已经收尾，后续随时可以继续找我。' });
  check('终态必报：真实场景（成功+收尾总结）发出 QQ', gateSent >= 1 ? (gt1.via === 'qq-bridge') : false, `sent=${gateSent} via=${gt1.via}`);
  check('终态必报：回报 ok 且不带静默标记', gt1.ok === true ? (gt1.via !== 'final-gate-silent') : false);

  // ② 终态 + 旁白特征文本（如「校验已加上…再冒烟验证」）也必发——状态说了算。
  const gt2 = await gateReporter({ taskId: 't-term-narr', channel: 'qq', ok: true, terminal: true, summary: '校验已加上，语法通过。现在建立图片星座登记表，再冒烟验证拦截效果。' });
  check('终态必报：旁白特征文本不拦终态任务', gateSent >= 2 ? (gt2.via === 'qq-bridge') : false, `sent=${gateSent} via=${gt2.via}`);

  // ③ 终态 + 空文本 → 记日志不发。
  const sentBeforeEmpty = gateSent;
  const ge = await gateReporter({ taskId: 't-term-empty', channel: 'qq', ok: true, terminal: true, summary: '' });
  check('终态空文本：不发 QQ', gateSent === sentBeforeEmpty);
  check('终态空文本：静默且有标记', ge.ok === true ? (ge.via === 'terminal-empty-silent') : false);
  check('终态空文本：日志可见', gateLogs.some((m) => m.includes('t-term-empty')) ? gateLogs.some((m) => m.includes('终态空文本')) : false);

  // ④ 非终态 + 旁白 → 静默（文本特征闸只管这种中间回报场景）。
  const sentBeforeNarr = gateSent;
  const probeBeforeNarr = gateProbe;
  const gn = await gateReporter({ taskId: 't-narr', channel: 'qq', ok: true, terminal: false, summary: '校验已加上，语法通过。现在建立图片星座登记表，再冒烟验证拦截效果。' });
  check('非终态旁白：探针与 QQ 都不发', (gateSent === sentBeforeNarr) ? (gateProbe === probeBeforeNarr) : false, `sent=${gateSent} probe=${gateProbe}`);
  check('非终态旁白：静默标记 final-gate-silent', gn.ok === true ? (gn.via === 'final-gate-silent') : false);
  check('非终态旁白：日志写明已静默', gateLogs.some((m) => m.includes('t-narr')) ? gateLogs.some((m) => m.includes('已静默')) : false);

  // ⑤ 失败任务 → 照发（哪怕文本像旁白）。
  const sentBeforeFail = gateSent;
  const gfail = await gateReporter({ taskId: 't-fail', channel: 'qq', ok: false, terminal: true, summary: '任务停下来在等人确认，本次派发不再继续监控' });
  check('失败任务：照发 QQ', gateSent === sentBeforeFail + 1 ? (gfail.via === 'qq-bridge') : false, `sent=${gateSent} via=${gfail.via}`);
}

/* ── 6. 静态检查：回报链路先口语化；纯文字出口不进语音支线 ───────────────── */
{
  const dsSrc = fs.readFileSync(path.join(HERE, '../lib/dispatch-service.js'), 'utf8');
  const bridgeSrc = fs.readFileSync(path.join(HERE, '../lib/qq-bridge.js'), 'utf8');
  check('静态：回报器先过 humanizeReport', dsSrc.includes('const chunks = humanizeReport(report.summary)'));
  check('静态：探针带口语化 summary', dsSrc.includes('summary: chunks.join'));
  check('静态：自发路径优先纯文字出口', dsSrc.includes("typeof bridge.sendReportReply === 'function'"));
  check('静态：simplifyFactory 已退役', dsSrc.includes('simplifyFactory') === false);
  check('静态：桥有 sendReportReply 纯文字出口', bridgeSrc.includes('async function sendReportReply'));
  const fnIdx = bridgeSrc.indexOf('async function sendReportReply');
  const fnBody = fnIdx < 0 ? '' : bridgeSrc.slice(fnIdx, fnIdx + 1400);
  check('静态：sendReportReply 不调 trySendVoiceReply', fnBody.includes('trySendVoiceReply') === false);
  check('静态：sendReportReply 不调 onebotSendVoice', fnBody.includes('onebotSendVoice') === false);
  check('静态：sendReportReply 复用 sendTextChunks', fnBody.includes('sendTextChunks'));
}

/* ── 7. engine：同一 taskId 只回报一次 + reported 标记落盘 ──────────────── */
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-report-test-'));
  const alive = new Map();
  const api = {
    callUnary: async (method, payload) => {
      const state = alive.get(payload.sessionId);
      return { result: { ok: true, value: { running: state ? state.running : false, cursor: 1 } } };
    },
    workspace: { create: async () => ({ result: { ok: true, value: { workspace: {} } } }), rename: async () => ({ result: { ok: true, value: {} } }) },
    sessions: {
      create: async () => { const sid = `s-${Math.random()}`; alive.set(sid, { running: false }); return { result: { ok: true, value: { sessionId: sid } } }; },
      prompt: async ({ sessionId }) => { alive.set(sessionId, { running: true }); return { result: { ok: true, value: {} } }; },
    },
    events: { follow: () => {} },
  };
  const unwrap = (res) => res.result.value;
  const reports = [];
  const d = createTaskDispatcher({
    api, log: () => {}, unwrap, stateDir: tmp,
    readCfg: () => ({ socialV2: { channelBindings: { qq: { workspacePath: tmp, dispatchEnabled: true } } } }),
    writeCfg: () => {},
    onReport: async (r) => { reports.push(r); return { ok: true }; },
  });
  const r = await d.dispatch({ channel: 'qq', task: '帮我做一个很长的任务，整理一堆东西并写好报告' });
  await new Promise((res) => setTimeout(res, 150));
  await d.poll();
  const sess = d.list().running[0];
  if (sess) alive.set(sess.sessionId, { running: false });
  await new Promise((res) => setTimeout(res, 50));
  await d.poll();
  check('去重：完成回报 1 次', reports.length === 1);
  // 任务表 reported 标记
  const disk = JSON.parse(fs.readFileSync(path.join(tmp, 'dispatch-tasks.json'), 'utf8'));
  const settled = disk.recent.find((x) => x.taskId === r.taskId);
  check('reported 标记落盘', settled ? settled.reported === true : false);
  // 再 flush 一次不重复
  const extra = await d.flushUnreported();
  check('去重：flush 不再重发', extra === 0 ? reports.length === 1 : false);
  fs.rmSync(tmp, { recursive: true, force: true });
}

/* ── 8. 重启恢复：已完成未回报任务 → flushUnreported 补发 ───────────────── */
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-restart-test-'));
  const taskId = 'dt-done-unreported';
  fs.writeFileSync(path.join(tmp, 'dispatch-tasks.json'), JSON.stringify({
    version: 1,
    updatedAt: Date.now(),
    tasks: [],
    recent: [{
      taskId, channel: 'qq', ok: true, reason: 'idle', summary: '重启前就做完了',
      startedAt: Date.now() - 10000, finishedAt: Date.now() - 5000, reported: false,
    }],
  }, null, 2), 'utf8');
  const reports = [];
  const api = { callUnary: async () => ({ result: { ok: true, value: {} } }), workspace: { create: async () => ({ result: { ok: true, value: {} } }), rename: async () => ({ result: { ok: true, value: {} } }) }, sessions: { create: async () => ({ result: { ok: true, value: {} } }), prompt: async () => ({ result: { ok: true, value: {} } }) }, events: { follow: () => {} } };
  const d = createTaskDispatcher({
    api, log: () => {}, unwrap: (res) => res.result.value, stateDir: tmp,
    readCfg: () => ({ socialV2: { channelBindings: {} } }), writeCfg: () => {},
    onReport: async (r) => { reports.push(r); return { ok: true }; },
  });
  const sent = await d.flushUnreported();
  check('重启补发：补发 1 条', sent === 1);
  check('重启补发：内容是历史任务', reports.length === 1 ? reports[0].taskId === taskId : false);
  const disk = JSON.parse(fs.readFileSync(path.join(tmp, 'dispatch-tasks.json'), 'utf8'));
  check('重启补发：标记 reported', disk.recent[0].reported === true);
  fs.rmSync(tmp, { recursive: true, force: true });
}

/* ── 9. dispatchReportTarget ────────────────────────────────────────────── */
check('目标：owner.qq 优先', dispatchReportTarget({ owner: { qq: '111' }, qqBridge: { owner: '222' } }) === '111');
check('目标：回落 qqBridge.owner', dispatchReportTarget({ owner: {}, qqBridge: { owner: '222' } }) === '222');
check('目标：都没有给空', dispatchReportTarget({}) === '');

console.log(`\n${fail === 0 ? 'ALL PASS' : 'SOME FAILED'} (${pass}/${pass + fail})`);
process.exit(fail === 0 ? 0 : 1);
