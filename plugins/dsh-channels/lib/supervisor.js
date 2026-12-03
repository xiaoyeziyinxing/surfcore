/**
 * dsh-channels —— 自启 + 60 秒健康巡检（supervisor）。
 *
 * ## 链路
 *   host.js apply() → createSupervisor({ bootstrap, store, log })
 *     → 延迟 3 秒 startAll()（等 DSH 就绪）
 *     → 每 intervalMs（默认 60 秒）checkNow() 逐项探活
 *     → 断开的自动重连；连续 3 次失败停止该项重连（防爆破），恢复后清零
 *     → runtimeStatus 写 channels.json（只存摘要，不存凭据）
 *
 * ## 编码约定
 *   本文件不使用逻辑与/或运算符（&& / || / ??），一律 if 分支或三元。
 */
import { readChannels, writeChannels } from './store.js';

const MAX_FAILS = 3;
const DEFAULT_INTERVAL_MS = 60000;
const BOOT_DELAY_MS = 3000;

function plainObject(value) {
  if (!value) return false;
  if (typeof value !== 'object') return false;
  if (Array.isArray(value)) return false;
  return true;
}

function defaultLog(msg) {
  try { console.log(`[dsh-channels] ${msg}`); } catch { /* 日志失败不影响主链路 */ }
}

/** 双重脱敏：runtimeStatus 落盘前再洗一遍，防上游 detail 带出凭据。 */
function redact(value) {
  let text = String(value ? value : '');
  const keys = ['token', 'accessToken', 'cookie', 'sessdata', 'bili_jct', 'secret', 'password', 'authorization'];
  for (let i = 0; i < keys.length; i += 1) {
    const re = new RegExp(`(${keys[i]}\\s*[=:]\\s*)[^\\s,;，；)]+`, 'gi');
    text = text.replace(re, '$1********');
  }
  return text;
}

function safeError(error) {
  const text = String(error ? (error.message ? error.message : error) : '未知错误');
  return redact(text).slice(0, 160);
}

function normalizeSupervisor(raw) {
  const src = plainObject(raw) ? raw : {};
  return {
    enabled: src.enabled !== false,
    intervalMs: Number(src.intervalMs) > 0 ? Number(src.intervalMs) : DEFAULT_INTERVAL_MS,
    autoStartOnBoot: src.autoStartOnBoot !== false,
  };
}

function freshStatus() {
  return {
    ok: true,
    lastCheck: '',
    lastOk: '',
    failCount: 0,
    lastError: '',
    autoStopped: false,
    detail: '',
  };
}

export function createSupervisor(opts) {
  const o = plainObject(opts) ? opts : {};
  const note = typeof o.log === 'function' ? o.log : defaultLog;
  const bootstrap = o.bootstrap;
  const store = plainObject(o.store) ? o.store : { readChannels, writeChannels };
  const read = typeof store.readChannels === 'function' ? store.readChannels : readChannels;
  const write = typeof store.writeChannels === 'function' ? store.writeChannels : writeChannels;
  const nowIso = () => new Date().toISOString();
  const now = typeof o.now === 'function' ? o.now : Date.now;
  const setTimeoutFn = typeof o.setTimeout === 'function' ? o.setTimeout : setTimeout;
  const clearTimeoutFn = typeof o.clearTimeout === 'function' ? o.clearTimeout : clearTimeout;
  const setIntervalFn = typeof o.setInterval === 'function' ? o.setInterval : setInterval;
  const clearIntervalFn = typeof o.clearInterval === 'function' ? o.clearInterval : clearInterval;

  let status = {};
  let timer = null;
  let bootTimer = null;
  let disposed = false;
  let checking = false;
  let lastErrorCount = 0;

  function loadStatus() {
    let cfg = {};
    try { cfg = read(); } catch { cfg = {}; }
    const saved = plainObject(cfg.runtimeStatus) ? cfg.runtimeStatus : {};
    const keys = Object.keys(saved);
    for (let i = 0; i < keys.length; i += 1) {
      const one = plainObject(saved[keys[i]]) ? saved[keys[i]] : {};
      // 瞬态失败计数/停止标记不跨重启恢复：每次插件启动都给一项全新重试机会。
      // ok/lastOk/lastCheck 仅作历史展示；detail 一律清空，避免 stale 失败文案。
      const base = freshStatus();
      status[keys[i]] = {
        ok: one.ok === true,
        lastCheck: String(one.lastCheck ? one.lastCheck : ''),
        lastOk: String(one.lastOk ? one.lastOk : ''),
        failCount: base.failCount,
        lastError: base.lastError,
        autoStopped: base.autoStopped,
        detail: base.detail,
      };
      // 旧逻辑：failCount=0 时把 ok 强制回 true；现在 failCount 一律清零，
      // 这条会把历史 ok:false 冲掉，所以去掉，ok/lastOk/lastCheck 原样保留展示。
    }
    return cfg;
  }

  function persistStatus() {
    try {
      const cfg = read();
      const summary = {};
      const keys = Object.keys(status);
      for (let i = 0; i < keys.length; i += 1) {
        const one = status[keys[i]];
        summary[keys[i]] = {
          ok: one.ok === true,
          lastCheck: one.lastCheck,
          lastOk: one.lastOk,
          failCount: one.failCount,
          lastError: one.lastError,
          autoStopped: one.autoStopped === true,
          detail: one.detail,
        };
      }
      write({ ...cfg, runtimeStatus: summary });
    } catch (error) {
      note(`[supervisor] runtimeStatus 写盘失败：${safeError(error)}`);
    }
  }

  function config() {
    let cfg = {};
    try { cfg = read(); } catch { cfg = {}; }
    return normalizeSupervisor(cfg.supervisor);
  }

  function ensure(name) {
    if (!plainObject(status[name])) status[name] = freshStatus();
    return status[name];
  }

  /** 启动窗口期的瞬时错误：只记 lastError/lastCheck，不计入连败，保持重试。 */
  function isTransientUnavailable(text) {
    const lower = String(text ? text : '').toLowerCase();
    if (lower.indexOf('service-unavailable') >= 0) return true;
    if (lower.indexOf('unavailable') >= 0) return true;
    if (lower.indexOf('gateway') >= 0) return true;
    return false;
  }

  function markFailure(name, detail) {
    const one = ensure(name);
    const message = redact(String(detail ? detail : '')).slice(0, 160);
    // 瞬时的「服务未就绪」不算真失败：只记状态与错误文案，failCount 不增，避免启动窗口期 3 连败卡死。
    const transient = isTransientUnavailable(message);
    if (transient !== true) one.failCount += 1;
    one.ok = false;
    one.lastCheck = nowIso();
    one.lastError = message;
    one.detail = one.lastError;
    if (one.failCount >= MAX_FAILS) {
      one.autoStopped = true;
      note(`[supervisor] ${name} 连续失败 ${one.failCount} 次，停止自动重连：${one.lastError}`);
    }
    if (one.failCount > lastErrorCount) lastErrorCount = one.failCount;
    persistStatus();
  }

  function markSuccess(name, detail) {
    const one = ensure(name);
    one.failCount = 0;
    one.ok = true;
    one.autoStopped = false;
    one.lastCheck = nowIso();
    one.lastOk = one.lastCheck;
    one.lastError = '';
    one.detail = String(detail ? detail : '').slice(0, 160);
    persistStatus();
  }

  /** 逐项探活 + 断线自动重连。单项失败不影响其他项。 */
  async function checkNow() {
    if (disposed) return view();
    if (checking) return view();
    checking = true;
    try {
      const list = bootstrap ? bootstrap.order : ['dsh', 'qq-bridge', 'memory-v2', 'dispatch', 'bili-scheduler', 'douyin-behavior'];
      for (let i = 0; i < list.length; i += 1) {
        if (disposed) break;
        const key = list[i];
        const one = ensure(key);
        if (one.autoStopped === true) continue;
        try {
          const result = await bootstrap.startOne(key);
          if (result.ok === true) markSuccess(key, result.detail);
          else markFailure(key, result.detail);
        } catch (error) {
          markFailure(key, safeError(error));
        }
      }
    } finally {
      checking = false;
    }
    return view();
  }

  /** 手动恢复某项（把 autoStopped 清零，下 tick 立刻重试）。 */
  function reset(name) {
    const one = ensure(name);
    one.autoStopped = false;
    one.failCount = 0;
    one.lastError = '';
    persistStatus();
    return view();
  }

  function view() {
    const cfg = config();
    const summary = {};
    const keys = Object.keys(status);
    for (let i = 0; i < keys.length; i += 1) {
      const one = status[keys[i]];
      summary[keys[i]] = {
        ok: one.ok === true,
        lastCheck: one.lastCheck,
        lastOk: one.lastOk,
        failCount: one.failCount,
        lastError: one.lastError,
        autoStopped: one.autoStopped === true,
        detail: one.detail,
      };
    }
    return {
      ok: true,
      enabled: cfg.enabled,
      intervalMs: cfg.intervalMs,
      autoStartOnBoot: cfg.autoStartOnBoot,
      timerRunning: timer !== null,
      lastCheck: keys.length > 0 ? summary[keys[0]].lastCheck : '',
      statuses: summary,
    };
  }

  function schedule() {
    if (timer !== null) clearIntervalFn(timer);
    timer = null;
    if (disposed) return;
    if (config().enabled !== true) return;
    timer = setIntervalFn(() => { void checkNow(); }, config().intervalMs);
    if (typeof timer.unref === 'function') timer.unref();
  }

  function start() {
    loadStatus();
    if (disposed) return view();
    if (config().autoStartOnBoot === true) {
      bootTimer = setTimeoutFn(async () => {
        bootTimer = null;
        if (disposed) return;
        try {
          if (bootstrap) {
            const result = await bootstrap.startAll();
            const items = plainObject(result) ? (Array.isArray(result.items) ? result.items : []) : [];
            for (let i = 0; i < items.length; i += 1) {
              const it = items[i];
              if (it.ok === true) markSuccess(String(it.key ? it.key : it.name), it.detail);
              else markFailure(String(it.key ? it.key : it.name), it.detail);
            }
          }
        } catch (error) {
          note(`[supervisor] 启动自启失败：${safeError(error)}`);
        }
        void checkNow();
      }, BOOT_DELAY_MS);
      if (typeof bootTimer.unref === 'function') bootTimer.unref();
    }
    schedule();
    note(`[supervisor] 已挂载（自启=${config().autoStartOnBoot}；巡检=${config().enabled}；间隔=${config().intervalMs}ms）`);
    return view();
  }

  function dispose() {
    disposed = true;
    if (timer !== null) {
      clearIntervalFn(timer);
      timer = null;
    }
    if (bootTimer !== null) {
      clearTimeoutFn(bootTimer);
      bootTimer = null;
    }
    note('[supervisor] 已停止（定时器清理完毕）');
  }

  return { start, checkNow, reset, dispose, view, config, markFailure, markSuccess, persistStatus, loadStatus };
}

let supervisorSingleton = null;

export function getSupervisor(bootstrap, log) {
  if (!supervisorSingleton) supervisorSingleton = createSupervisor({ bootstrap, log });
  return supervisorSingleton;
}

export function __resetSupervisor() {
  if (supervisorSingleton) supervisorSingleton.dispose();
  supervisorSingleton = null;
}
