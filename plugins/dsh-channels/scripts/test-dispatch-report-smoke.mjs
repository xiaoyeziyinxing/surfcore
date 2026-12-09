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
  const cfg = { owner: { qq: '1427162657' }, dispatchReportSecret: 's', qqBridge: { reportVoiceBroadcast: false } };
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
  const cfg = { owner: { qq: '1427162657' }, qqBridge: { reportVoiceBroadcast: false } };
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
  const cfg = { owner: { qq: '1427162657' }, qqBridge: { reportVoiceBroadcast: false } };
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

/* ── 4. humanizeReport 单测（2026-12-09 简短情况说明口径）：
 *      结论保留、文件名清单/数字明细/路径被精简掉、总量 ≤120 字 ─────────────── */
{
  // 4a. 2026-12-09 改：文件名清单不再进 QQ（工作过程细节），纯罗列句整句丢弃。
  const a = humanizeReport('文件都在，原始的配置文件、channels.json 和 config.json 都在。');
  check('文件名清单被精简掉', a.join(' ').includes('channels.json') === false, JSON.stringify(a));
  check('纯罗列句不出门（给兜底或空）', a[0] === HUMANIZE_FALLBACK ? true : a.join('').trim() === '', JSON.stringify(a));

  // 4b. 驼峰字段名被清掉，但「缺字段、迁移没带过来」这个结论语义留下。
  const b = humanizeReport('配置文件里缺了 dispatchReportSecret 字段，迁移时没带过来…');
  check('驼峰字段名被清掉', b.join(' ').includes('dispatchReportSecret') === false, JSON.stringify(b));
  check('遗留结论语义保留', b.join(' ').includes('没带过来') ? b.join(' ').includes('字段') : false, JSON.stringify(b));

  // 4c. 命令名被清掉，验证结论（全部通过）保留。
  const c = humanizeReport('跑了 node --check 和 npm test，全部通过。');
  check('命令名被清掉', c.join(' ').includes('--check') === false ? c.join(' ').includes('npm') === false : false, JSON.stringify(c));
  check('命令用例：保留结果', c.join(' ').includes('全部通过'), JSON.stringify(c));

  // 4d. 正常中文 → 保留结论性信息、1~3 句、每句 ≤40
  const d = humanizeReport('第一步把队列补完了，第二步把测试修好了，全部通过，没有遗留问题。');
  let dLong = false;
  for (const piece of d) {
    if (piece.length > 40) dLong = true;
  }
  check('正常中文：1~3 条', d.length >= 1 ? d.length <= 3 : false);
  check('正常中文：每条 ≤40 字', dLong === false);
  check('正常中文：保留核心信息', d.join(' ').includes('全部通过') ? d.join(' ').includes('没有遗留问题') : false);

  // 4e. 纯技术串：路径/文件名被清掉，结论（全绿）留下，不甩兜底空话。
  const e = humanizeReport('C:\\Users\\18109\\app\\channels.json 和 node --check 全绿');
  check('纯技术串：发结论不甩兜底', e.join('').includes('全绿') === true ? e[0] !== HUMANIZE_FALLBACK : false, JSON.stringify(e));
  check('纯技术串：路径/文件名被清掉', e.join('').includes('channels.json') === false, JSON.stringify(e));

  // 4e2. 连字符工具名被清掉，结论（桥接全绿）留下。
  const e2 = humanizeReport('qq-bridge 桥接全绿，队列逻辑没动。');
  check('连字符名被清掉', e2.join('').includes('qq-bridge') === false, JSON.stringify(e2));
  check('连字符用例：保留结果', e2.join(' ').includes('桥接全绿'), JSON.stringify(e2));

  // 4f. 截图原文（2026-12-05 主人收到的语音转写）：结论语义留下，技术串清干净。
  const f = humanizeReport('文件都在，原始的配置文件、channels.json 和 config.json 都在。现在复查发现一个严重问题：配置文件里缺了 dispatchReportSecret 字段，迁移时没带过来…');
  let fLong = false;
  for (const piece of f) {
    if (piece.length > 40) fLong = true;
  }
  check('截图原文：文件名被清掉', f.join(' ').includes('channels.json') === false, JSON.stringify(f));
  check('截图原文：每条 ≤40 字', fLong === false);
  check('截图原文：保留遗留问题语义', f.join(' ').includes('没带过来'), JSON.stringify(f));

  // 4g. 残留判定直测（出门闸门）
  check('残留判定：文件名算残留', reportResidueHit('channels.json 都在') === true);
  check('残留判定：命令算残留', reportResidueHit('node --check 通过') === true);
  check('残留判定：驼峰算残留', reportResidueHit('缺了 dispatchReportSecret') === true);
  check('残留判定：路径算残留', reportResidueHit('配置在 C:\\app\\x.json 里') === true);
  check('残留判定：兜底句不算残留', reportResidueHit(HUMANIZE_FALLBACK) === false);
  check('残留判定：正常中文不算残留', reportResidueHit('都弄好了，测试全部通过，没有遗留问题。') === false);

  // 4h. 2026-12-09 主人铁律：QQ 收到的是简短情况说明——
  //     纯过程叙述句全部精简掉、总量 ≤120 字、绝不甩「细节在 DSH 里」。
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
  check('结论式：总量 ≤120 字', hTotal <= 120, `总量=${hTotal}`);
  check('结论式：超长不再甩细节在 DSH', h.join('').includes('细节在 DSH 里') === false, JSON.stringify(h));

  // 4h2. 结论性关键词（修好/完成/失败）必须保留；过程句被精简掉。
  const kw = humanizeReport('把语音链路修好了，回归也跑完，剩下的都是收尾记录。');
  check('结论关键词：修好保留', kw.join('').includes('修好') === true, JSON.stringify(kw));
  const narrationOnly = humanizeReport('先把素材库重新整理了一遍，把过期的一批清理出去了。第二步又补齐了封面模板。');
  check('纯过程叙述：不进 QQ', narrationOnly[0] === HUMANIZE_FALLBACK ? true : narrationOnly.join('').trim() === '', JSON.stringify(narrationOnly));
  const failedCase = humanizeReport('改到一半卡住了，等确认后再继续。');
  check('结论关键词：失败语义保留', failedCase.join('').includes('卡住') === true, JSON.stringify(failedCase));

  // 4i. 短总结原样给 QQ，不加尾巴。
  const shortZh = '都弄好了，全部测试通过，没有遗留问题。';
  const i = humanizeReport(shortZh);
  check('结论式：短总结原样给 QQ', i.join('').includes('全部测试通过'), JSON.stringify(i));
  check('结论式：短总结不加尾巴', i.join('').includes('细节在 DSH 里') === false, JSON.stringify(i));

  // 4j. 带文件名的长句：技术串被清掉，结论留下（路径不外流）。
  const concrete = '先把草稿写了一遍。改好的文件在 C:\\Users\\18109\\Documents\\report.md，改了 3 处，测试通过。';
  const ci = humanizeReport(concrete);
  check('结果句：路径被清掉', ci.join('').includes('report.md') === false, JSON.stringify(ci));
  check('结果句：结论保留', ci.join('').includes('测试通过') === true ? ci.join('').includes('改了') : false, JSON.stringify(ci));

  // 4j2. 长路径整段被清掉（不再为路径做保留切割）。
  const longPath = '产物在 C:\\Users\\18109\\Documents\\deepseek-harness\\default-workspace\\surfcore\\plugins\\dsh-channels\\lib 下，测试通过。';
  const lp = humanizeReport(longPath);
  check('长路径被清掉', lp.join('').includes('default-workspace') === false ? lp.join('').includes('dsh-channels') === false : false, JSON.stringify(lp));
  check('兜底有内容：空文本不甩 DSH', humanizeReport('')[0].includes('细节在 DSH 里') === false ? humanizeReport('')[0].includes('没') : false, humanizeReport('')[0]);

  // 4k. 2026-12-09 主人点名：工作会话提出的问题/异常必须带进 QQ，不再只剩「核查完成」。
  const realReport = '核查完成。清理我开的可见终端，再回报。\n\n模拟基金跑通了、授权有效能查询（但它是按需命令不是常驻进程）；模拟量化没成，缺同花顺模拟账户密钥和接口文件、脚本也不在，无法启动。\n需要你定：要不要补齐凭据把模拟量化搭起来？';
  const rr = humanizeReport(realReport);
  check('问题句保真：QQ 收到没成/缺的实质句', rr.join('').includes('模拟量化没成') === true, JSON.stringify(rr));
  check('问题句保真：QQ 收到要主人拍板的问句', rr.join('').includes('要不要补齐凭据') === true, JSON.stringify(rr));
  check('问题句保真：不再只回空壳', rr.join('').includes('核查完成') === false, JSON.stringify(rr));
  let rrTotal = 0;
  let rrLong = false;
  for (const piece of rr) { rrTotal += piece.length; if (piece.length > 40) rrLong = true; }
  check('问题句保真：总长 ≤120 字', rrTotal <= 120, `总量=${rrTotal}`);
  check('问题句保真：每条 ≤40 字', rrLong === false, JSON.stringify(rr));

  // 4k2. 只有「完成 + 问题句」时问题句必须留下。
  const onlyQ = humanizeReport('核查完成。\n有两个问题需要你确认：缺同花顺模拟账户密钥，要不要补齐？');
  check('完成+问题句：问题句保留', onlyQ.join('').includes('需要你确认') === true, JSON.stringify(onlyQ));
  check('完成+问题句：空壳被丢', onlyQ.join('').includes('核查完成') === false, JSON.stringify(onlyQ));

  // 4k3. 空壳 + 一句长实质句：回退到最长的实质句，不发空壳。
  const shellPlus = humanizeReport('核查完成。\n模拟量化的同花顺接口卡在缺账号密钥、沪深300脚本已不在，都没有正常运行；需要你定要不要补齐凭据。');
  check('空壳+实质句：不发空壳', shellPlus.join('').includes('核查完成') === false, JSON.stringify(shellPlus));
  check('空壳+实质句：带出实质结论', shellPlus.join('').includes('缺账号密钥') === true, JSON.stringify(shellPlus));
  check('空壳+实质句：截到 120 字内', shellPlus.join('').length <= 120, `总量=${shellPlus.join('').length}`);
}

/* ── 5. 回报不发语音：有纯文字出口就绝不调 sendReply ────────────────────── */
{
  const calls = { text: 0, voicePathReply: 0 };
  const textChunks = [];
  const cfg = { owner: { qq: '1427162657' }, qqBridge: { reportVoiceBroadcast: false } };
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
    readCfg: () => ({ owner: { qq: '1427162657' }, qqBridge: { reportVoiceBroadcast: false } }),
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
