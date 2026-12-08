/**
 * 日记自动提炼（2026-12-08）。
 *
 * 问题：日记此前只能靠手动调工具写，实际 0 条真日记；历史 21 条全是旧迁移的
 * "干活过程"垃圾（英文思考碎片、工具旁白）。
 *
 * 本模块：每天到点（默认 23:30，可配），从当天对话里提炼一条日记写进 memory-v2。
 *   · 只记人事：聊了什么、主人的状态、我们之间发生了什么；
 *   · 不记技术过程：英文思考、工具调用、路径/字段名、进度旁白一律滤掉；
 *   · 一天一条，已存在则跳过（不覆盖手写的）。
 *
 * 编码约定：不使用 && / || / ??。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { STATE_DIR, readChannels } from './store.js';
import { writeExcerpt } from './soul-diary.js';

const HOME = process.env.USERPROFILE ? process.env.USERPROFILE : os.homedir();
const DSH_HOME = process.env.DSH_HOME ? process.env.DSH_HOME : path.join(HOME, '.dsh');

/** 日记默认触发时刻（分钟）。 */
const DEFAULT_AT_MIN = 23 * 60 + 30;

/** 判断是否技术过程文本（要滤掉）。 */
function isNoise(text) {
  const t = String(text || '').trim();
  if (t.length < 4) return true;
  // 英文思考碎片
  if (/^(let me|now let|i'll|i need to|user gave|this is clearly|wait,)/i.test(t)) return true;
  // 技术痕迹
  if (/[\\/]|[A-Za-z]:|node_modules|\.mjs\b|\.js\b|\.json\b|setInterval|node --check|端口\s*\d+|git |npm |pnpm |&&|\|\||\$\{/.test(t)) return true;
  if (/^(重启|已重启|全部上线|回归全绿|冒烟|测试通过|修好|改好|完成|搞定)[。！!，,]?$/.test(t)) return true;
  return false;
}

/** 当天起点毫秒。 */
function dayStart(at) {
  const d = new Date(at);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

/** 日期 key（YYYY-MM-DD）。 */
function dateKey(at) {
  const d = new Date(at);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

/** 读当天对话条目（memory-v2 各层按 createdAt 过滤）。 */
function readDayConversations(at) {
  const start = dayStart(at);
  const end = start + 24 * 3600 * 1000;
  const out = [];
  for (const dom of ['emotional', 'work']) {
    for (const tier of ['shallow', 'surface']) {
      const p = path.join(DSH_HOME, 'memory-v2', dom, tier + '.jsonl');
      if (!fs.existsSync(p)) continue;
      for (const line of fs.readFileSync(p, 'utf8').split('\n').filter(Boolean)) {
        try {
          const o = JSON.parse(line);
          const src = String(o.source || '');
          if (!/^session\//.test(src)) continue;
          const at2 = Number(o.createdAt) || 0;
          if (at2 < start || at2 >= end) continue;
          out.push({ text: String(o.text || ''), dom, src, at: at2 });
        } catch (e) { /* 坏行跳过 */ }
      }
    }
  }
  out.sort((a, b) => a.at - b.at);
  return out;
}

/** 技术指令特征：纯干活的话不进日记。 */
function isWorkInstruction(text) {
  const t = String(text || '');
  if (/加|改|删|做|弄|修|写|装|换|调|优化|集成|对接|检查|测试|重启|配置|页面|页签|入口|按钮|功能|插件|代码|接口|文件|路径/.test(t) === false) return false;
  // 短的技术指令
  if (t.length <= 40) return true;
  // 长句里技术词密集
  const techHits = (t.match(/插件|代码|接口|配置|页签|入口|功能|页面|按钮|文件|路径|接口|模块|函数|数据|系统|程序|安装|重启|优化|集成/g) || []).length;
  return techHits >= 3;
}

/** 生活/情绪特征：这些才是日记该记的。 */
function isLifeText(text) {
  return /累|困|睡|吃|饭|饿|饱|上班|下班|值班|回家|出门|天气|冷|热|雨|雪|开心|难过|生气|委屈|想|喜欢|讨厌|怕|担心|惦记|陪|抱|亲|晚安|早安|梦|生日|纪念|朋友|家|妈妈|爸爸|身体|病|疼|医院|休息|放假|周末|玩|看(了|到)|听(了|到)|感觉|心情|情绪/.test(String(text || ''));
}

/** 从当天对话提炼日记条目（纯规则，无网络）。 */
export function distillDiary(items) {
  const life = [];
  const work = [];
  const seen = new Set();
  for (const it of items) {
    const t = String(it.text || '').trim();
    if (isNoise(t)) continue;
    const one = t.replace(/\s+/g, ' ').slice(0, 100);
    if (seen.has(one)) continue;
    seen.add(one);
    const isUser = /session\/event/.test(it.src);
    if (isLifeText(t)) {
      life.push((isUser ? '对方：' : '我：') + one);
    } else if (!isWorkInstruction(t)) {
      work.push((isUser ? '对方：' : '我：') + one);
    }
  }
  // 优先生活内容；一条都没有就记一句概括（不列技术清单）
  if (life.length > 0) return life.slice(0, 10);
  if (work.length > 0) return work.slice(0, 6);
  return [];
}

/** 跑一次日记检查（幂等：当天已有就跳过）。 */
export async function runDiaryTick(opts = {}) {
  const now = typeof opts.now === 'number' ? opts.now : Date.now();
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const cfg = readChannels() || {};
  const block = (cfg.soul && typeof cfg.soul === 'object') ? cfg.soul : {};
  const diaryCfg = (block.diary && typeof block.diary === 'object') ? block.diary : {};
  if (diaryCfg.enabled === false) return { ok: true, skipped: 'disabled' };
  const atMin = Number.isFinite(Number(diaryCfg.atMin)) ? Number(diaryCfg.atMin) : DEFAULT_AT_MIN;
  const d = new Date(now);
  const nowMin = d.getHours() * 60 + d.getMinutes();
  if (nowMin < atMin) return { ok: true, skipped: 'too-early' };
  const key = dateKey(now);
  // 当天已有真日记 → 跳过（不覆盖手写）
  const existing = await readExisting(key, opts);
  if (existing === true) return { ok: true, skipped: 'already-written' };
  const items = readDayConversations(now);
  if (items.length === 0) return { ok: true, skipped: 'no-conversation' };
  const lines = distillDiary(items);
  if (lines.length === 0) return { ok: true, skipped: 'no-usable-line' };
  try {
    const r = await writeExcerpt({ date: key, content: lines.join('\n'), overwrite: false, sessionId: '' }, opts);
    if (r.ok !== true) {
      log('[日记] 写入失败：' + String(r.reason || ''));
      return { ok: false, reason: r.reason };
    }
    log('[日记] 已自动写入 ' + key + '：' + lines.length + ' 条');
    return { ok: true, date: key, count: lines.length };
  } catch (error) {
    log('[日记] 自动写入异常：' + String(error && error.message ? error.message : error));
    return { ok: false, error: String(error && error.message ? error.message : error) };
  }
}

/** 当天是否已有日记（读 v2）。 */
async function readExisting(key, opts) {
  try {
    const p = path.join(DSH_HOME, 'memory-v2', 'emotional', 'long.jsonl');
    if (!fs.existsSync(p)) return false;
    for (const line of fs.readFileSync(p, 'utf8').split('\n').filter(Boolean)) {
      try {
        const o = JSON.parse(line);
        if (String(o.source || '') === 'soul:diary:' + key) return true;
      } catch (e) { /* 坏行跳过 */ }
    }
    return false;
  } catch (e) { return false; }
}

/** 启动定时器（每小时检查一次；已写过就跳过）。 */
export function startDiaryScheduler(log) {
  const note = typeof log === 'function' ? log : () => {};
  let timer = null;
  const tick = () => { void runDiaryTick({ log: note }); };
  timer = setInterval(tick, 60 * 60 * 1000);
  if (timer.unref) timer.unref();
  note('[日记] 自动提炼已挂载（每小时检查；默认 23:30 后写当天日记）');
  return () => { if (timer) clearInterval(timer); };
}

export default { distillDiary, runDiaryTick, startDiaryScheduler };
