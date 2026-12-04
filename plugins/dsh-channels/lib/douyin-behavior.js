/**
 * 抖音行为（独立精简版，2026-12-03 架构独立化 Phase E）。
 *
 * 职责（任务书精简版主链，不做自动发帖）：
 *   · 运行时探测 dsh-douyin-watch 安装路径（~/.dsh/profiles/desktop/node_modules/
 *     dsh-douyin-watch）：缺失 → effectiveEnabled 强制 false + 状态提示；
 *   · 每小时 tick：投一条「整理刷到内容摘要」的 prompt 给抖音绑定会话（aiRound），
 *     AI 回复经 memoryWrite（memory-v2-link 的 write）落 memory-v2，
 *     source 标 'douyin-follow'；
 *   · 私信收发复用本包内置 lib/douyin-send/im-send.mjs（douyin.js 已独立化，
 *     不依赖 dsh-douyin-watch 的运行）——本模块只管「跟随记忆」这一件事。
 *
 * 依赖注入：aiRound(prompt, kind) / memoryWrite(entry) / getConfig()，测试可全 fake。
 *
 * 编码约定：本文件不使用逻辑与/或运算符（&& / || / ??），一律 if 分支或三元。
 *
 * 长任务派发（2026-12-04）：新增 handleInbound(text) 作为一条 inbound 私信的入口；
 * inbound 原文经 aiRound 第三参交给派发闸门。命中派发时 aiRound 返回派发标记，
 * 本轮不写记忆/不回本体；未命中照旧走本体。定时 follow 的 tick 不传 inbound，行为不变。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDispatchedMarker } from './dispatch-marker.js';

const HOME = process.env.USERPROFILE ? process.env.USERPROFILE : os.homedir();
const DSH_HOME = process.env.DSH_HOME ? process.env.DSH_HOME : path.join(HOME, '.dsh');
const DEFAULT_PLUGIN_PATH = path.join(DSH_HOME, 'profiles', 'desktop', 'node_modules', 'dsh-douyin-watch');

export function douyinBehaviorDefaults() {
  return { enabled: false, intervalMinutes: 60 };
}

function isPlainObject(v) {
  if (!v) return false;
  if (typeof v !== 'object') return false;
  if (Array.isArray(v)) return false;
  return true;
}

function defaultLog(msg) {
  try { console.log(`[dsh-channels] ${msg}`); } catch { /* 日志失败不影响主链路 */ }
}

function normalizeConfig(raw) {
  const src = isPlainObject(raw) ? raw : {};
  const out = douyinBehaviorDefaults();
  if (typeof src.enabled === 'boolean') out.enabled = src.enabled;
  const n = Math.round(Number(src.intervalMinutes));
  if (Number.isFinite(n)) out.intervalMinutes = Math.max(15, Math.min(240, n));
  return out;
}

/** 运行时探测 dsh-douyin-watch 安装位（只查目录存在，不 import）。 */
export function probeDouyinPlugin(pluginPath) {
  const dir = String(pluginPath ? pluginPath : DEFAULT_PLUGIN_PATH);
  try {
    const pkg = path.join(dir, 'package.json');
    const dirOk = fs.existsSync(dir) === true;
    const pkgOk = fs.existsSync(pkg) === true;
    if (dirOk) {
      if (pkgOk) {
        return { available: true, path: dir };
      }
    }
  } catch { /* 探测失败按缺失 */ }
  return { available: false, path: dir };
}

/** 每小时跟随记忆的提示词（AI 回复正文直接作为 memory-v2 的一条记录）。 */
export function buildFollowPrompt(now) {
  return [
    '【抖音跟随·整理】请你把最近刷到的抖音内容整理成一条记忆摘要（60~120 字）：',
    '像「刷到了什么类型的内容、哪类看完了、哪类划走了」，用你自己的口吻，写成一段话；',
    '不要提任何私人信息、不要罗列链接、不要 JSON、不要解释 —— 只输出摘要正文。',
  ].join('\n');
}

/**
 * @param {{
 *   aiRound?: (prompt: string, kind: string) => Promise<string>,
 *   memoryWrite?: (entry: { text: string, source: string, mood?: string }) => Promise<object|void>,
 *   getConfig?: () => object,
 *   pluginPath?: string,
 *   log?: (msg: string) => void,
 *   now?: () => number,
 * }} options
 */
export function createDouyinBehavior({ aiRound, memoryWrite, getConfig, pluginPath, log, now } = {}) {
  const note = typeof log === 'function' ? log : defaultLog;
  const clockNow = typeof now === 'function' ? now : (() => Date.now());
  const readCfg = typeof getConfig === 'function' ? getConfig : (() => douyinBehaviorDefaults());
  const callAi = typeof aiRound === 'function' ? aiRound : (async () => '');
  const writeMem = typeof memoryWrite === 'function' ? memoryWrite : (async () => null);

  let timer = null;
  let running = false;
  let lastRunAt = 0;
  const state = { lastRun: '', lastError: '', wroteCount: 0 };

  function effective(cfg) {
    const probe = probeDouyinPlugin(pluginPath);
    if (cfg.enabled !== true) return { on: false, reason: 'disabled', probe };
    if (probe.available !== true) {
      return { on: false, reason: 'plugin-missing', probe };
    }
    return { on: true, reason: '', probe };
  }

  /** 一轮跟随记忆（每小时）；失败只记日志。 */
  async function tick() {
    const cfg = normalizeConfig(readCfg());
    const gate = effective(cfg);
    if (gate.on !== true) {
      if (cfg.enabled === true) note(`[douyin-behavior] 开关开着但不可用（${gate.reason}），本轮跳过`);
      return { skipped: true, reason: gate.reason };
    }
    if (running) return { skipped: true, reason: 'running' };
    running = true;
    try {
      const atMs = clockNow();
      const text = String(await callAi(buildFollowPrompt(atMs), 'douyin:follow')).trim();
      if (text === '') {
        note('[douyin-behavior] AI 没有给出摘要正文，本轮跳过');
        state.lastError = 'empty-summary';
        return { ok: false, why: 'empty-summary' };
      }
      await writeMem({ text: text.slice(0, 300), source: 'douyin-follow', mood: '' });
      state.wroteCount += 1;
      state.lastRun = new Date(atMs).toISOString();
      state.lastError = '';
      note('[douyin-behavior] 跟随摘要已写进 memory-v2（douyin-follow）');
      return { ok: true };
    } catch (error) {
      state.lastError = error ? String(error.message ? error.message : error) : String(error);
      note(`[douyin-behavior] tick 异常：${state.lastError}`);
      return { ok: false, why: 'throw' };
    } finally {
      running = false;
    }
  }

  /** 一条 inbound 私信：inbound 原文交给 aiRound 第三参走派发闸门；命中则本轮不写记忆。 */
  async function handleInbound(text) {
    const inbound = String(text === undefined ? '' : text).trim();
    if (inbound === '') return { skipped: true, reason: 'empty' };
    const prompt = [
      '【抖音私信·口头回复】对方说：' + inbound.slice(0, 200),
      '用你自己的口吻，只输出一句 20~60 字的回复正文；不要 JSON、不要解释、不要提私人信息。',
    ].join('\n');
    try {
      const replyText = String(await callAi(prompt, 'douyin:inbound', inbound)).trim();
      if (isDispatchedMarker(replyText)) {
        note('[douyin-behavior] inbound 长任务已转派发，本轮不写记忆/不回本体');
        return { ok: true, why: 'dispatched' };
      }
      if (replyText === '') return { ok: false, why: 'empty-reply' };
      await writeMem({ text: replyText.slice(0, 300), source: 'douyin-follow', mood: '' });
      state.wroteCount += 1;
      state.lastRun = new Date(clockNow()).toISOString();
      state.lastError = '';
      return { ok: true, why: 'replied' };
    } catch (error) {
      state.lastError = error ? String(error.message ? error.message : error) : String(error);
      note(`[douyin-behavior] handleInbound 异常：${state.lastError}`);
      return { ok: false, why: 'throw' };
    }
  }

  function start() {
    if (timer) return { ok: true, already: true };
    const cfg = normalizeConfig(readCfg());
    const intervalMs = Math.max(1, cfg.intervalMinutes) * 60 * 1000;
    timer = setInterval(() => { void tick(); }, intervalMs);
    if (typeof timer.unref === 'function') timer.unref();
    note(`[douyin-behavior] 已启动（每 ${Math.max(1, cfg.intervalMinutes)} 分钟一轮；插件缺失时自动跳过）`);
    return { ok: true, already: false, intervalMs };
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
    return { ok: true };
  }

  function status() {
    const cfg = normalizeConfig(readCfg());
    const gate = effective(cfg);
    return {
      enabled: cfg.enabled === true,
      effectiveEnabled: gate.on === true,
      available: gate.probe.available === true,
      pluginPath: gate.probe.path,
      reason: gate.reason,
      intervalMinutes: cfg.intervalMinutes,
      lastRun: state.lastRun,
      wroteCount: state.wroteCount,
      lastError: state.lastError,
      running,
      started: timer !== null,
      note: gate.probe.available !== true
        ? '没探测到 dsh-douyin-watch 插件（安装位缺失）：开关开着也不会跑；装好插件后重启 DSH 再打开开关'
        : (cfg.enabled !== true ? '开关未开启；开启前先在 SurfCore 设置里关掉它的抖音行为，避免重复' : '就绪：每小时整理一次刷到内容进 memory-v2'),
    };
  }

  return { tick, handleInbound, status, start, stop, effectiveEnabled: effective };
}

export default createDouyinBehavior;
