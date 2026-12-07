/**
 * dsh-channels —— 一键启动编排器（bootstrap）。
 *
 * ## 链路
 *   设置页 POST /bootstrap { action: start-all }
 *     → createBootstrap().startAll()
 *     → 按依赖顺序逐项拉起：DSH 连接 → SnowLuma/QQ 桥 → memory-v2 → 派发 → B站 → 抖音
 *
 * ## 设计要点
 * - 单项失败不影响其他项：每项单独 try/catch，汇总 { name, ok, detail }。
 * - 凭据永不进入 detail：detail 只写「有/无」「已连/未连」这类状态词。
 * - modules 可注入（冒烟测试用假实现）；不传则用本包自己的运行时单例。
 * - 本文件不使用逻辑与/或运算符（&& / || / ??），一律 if 分支或三元。
 */
import fs from 'node:fs';
import { readChannels, expandPathIn } from './store.js';

export const BOOTSTRAP_ORDER = [
  'dsh',
  'qq-bridge',
  'memory-v2',
  'dispatch',
  'bili-scheduler',
  'douyin-behavior',
];

function plainObject(value) {
  if (!value) return false;
  if (typeof value !== 'object') return false;
  if (Array.isArray(value)) return false;
  return true;
}

function defaultLog(msg) {
  try { console.log(`[dsh-channels] ${msg}`); } catch { /* 日志失败不影响主链路 */ }
}

function shortError(error) {
  const text = String(error ? (error.message ? error.message : error) : '未知错误');
  return text.slice(0, 160);
}

/** detail 脱敏：任何 key=value 形态的凭据只留键名，绝不回明文。 */
function redact(value) {
  let text = String(value ? value : '');
  const keys = ['token', 'accessToken', 'cookie', 'sessdata', 'bili_jct', 'secret', 'password', 'authorization'];
  for (let i = 0; i < keys.length; i += 1) {
    const re = new RegExp(`(${keys[i]}\\s*[=:]\\s*)[^\\s,;，；)]+`, 'gi');
    text = text.replace(re, '$1********');
  }
  return text;
}

function safeText(text, fallback) {
  const value = String(text ? text : '').trim();
  if (!value) return fallback;
  return redact(value).slice(0, 160);
}

/** 判定派发是否需要启动：bindings 里任一通道开了 dispatchEnabled，或 global.enabled。 */
export function dispatchWanted(cfg) {
  const c = plainObject(cfg) ? cfg : {};
  const global = plainObject(c.global) ? c.global : {};
  if (global.enabled === true) return true;
  const names = ['qq', 'bili', 'douyin'];
  for (let i = 0; i < names.length; i += 1) {
    const one = plainObject(c[names[i]]) ? c[names[i]] : {};
    if (one.dispatchEnabled === true) return true;
  }
  return false;
}

/** 判定 B站 调度是否具备启动条件：开关 + cookie 文件存在。
 *  2026-12-06：credFile 可能是 `$DSH_HOME\...` 占位串，必须展开后再判存在，
 *  否则 existsSync 恒为 false → 调度器被判「cookie 文件不存在」永远不启动。 */
export function biliWanted(cfg, credFile) {
  const c = plainObject(cfg) ? cfg : {};
  const bili = plainObject(c.biliScheduler) ? c.biliScheduler : {};
  if (bili.enabled !== true) return { ok: false, detail: 'B站 调度器未开启' };
  const file = expandPathIn(String(credFile ? credFile : ''));
  if (!file) return { ok: false, detail: 'B站 cookie 未配置' };
  try {
    if (!fs.existsSync(file)) return { ok: false, detail: 'B站 cookie 文件不存在' };
  } catch {
    return { ok: false, detail: 'B站 cookie 文件读不到' };
  }
  return { ok: true, detail: 'cookie 已就位' };
}

function defaultModules() {
  return {
    async dsh() {
      const { getDispatchService } = await import('./dispatch-service.js');
      const svc = await getDispatchService();
      if (!svc) return { ok: false, detail: '派发服务不可用' };
      const r = await svc.listSessions();
      if (r.ok !== true) return { ok: false, detail: `DSH session/list 不可读：${r.error}` };
      return { ok: true, detail: `DSH 已连接（会话 ${r.items.length} 个）` };
    },
    async qqBridge() {
      const { getQqBridge } = await import('./qq-bridge.js');
      const bridge = getQqBridge();
      const cfg = bridge.config();
      if (cfg.enabled !== true) return { ok: true, detail: 'QQ 桥未开启（跳过）', skipped: true };
      if (String(cfg.accessToken ? cfg.accessToken : '').trim() === '') {
        return { ok: false, detail: 'SnowLuma token 缺失' };
      }
      const status = bridge.status();
      if (status.connected !== true) {
        const started = await bridge.start();
        if (started.started !== true) return { ok: false, detail: `QQ 桥启动失败：${started.reason}` };
      }
      const probe = await bridge.probe();
      if (probe.ok !== true) return { ok: false, detail: `QQ 网关探活失败：${safeText(probe.http, probe.error)}` };
      return { ok: true, detail: 'QQ 桥已连接（WS + HTTP 探活通过）' };
    },
    async memoryV2() {
      const { createMemoryV2Link, defaultV2ModulePath } = await import('./memory-v2-link.js');
      const cfg = readChannels();
      if (cfg.memoryV2Enabled !== true) return { ok: true, detail: 'memory-v2 未开启（跳过）', skipped: true };
      const link = createMemoryV2Link({ config: cfg, log: defaultLog });
      if (link.enabled !== true) return { ok: false, detail: 'memory-v2 模块未生效' };
      const stat = await link.v2Stats();
      if (stat === null) {
        return { ok: false, detail: `memory-v2 模块读不到（${defaultV2ModulePath()}）` };
      }
      if (typeof stat !== 'object') {
        return { ok: false, detail: `memory-v2 模块读不到（${defaultV2ModulePath()}）` };
      }
      try {
        const { ONENESS_ANCHOR, DISPATCH_MARKER_INSTRUCTION } = await import('./qq-bridge.js');
        const wrote = await link.ensurePersonaKeysOnce({ anchorText: ONENESS_ANCHOR, dispatchRuleText: DISPATCH_MARKER_INSTRUCTION });
        // 2026-12-07：派发口径规则正文进关键层 persona:dispatch-rule；写不进去要可见（AGENTS 1.7），
        // 但不阻断 bootstrap——prompt 里的短引用自带「取不到就当聊天回」兜底。
        if (typeof wrote === 'object') {
          if (wrote !== null) {
            if (wrote.dispatchRuleFailed === true) {
              return { ok: true, detail: 'memory-v2 已加载（persona:anchor 已尝试写入；persona:dispatch-rule 写入失败，派发降级为当聊天回）' };
            }
          }
        }
      } catch { /* 关键层失败不阻断 */ }
      return { ok: true, detail: 'memory-v2 已加载（persona:anchor / persona:dispatch-rule 关键层已尝试写入）' };
    },
    async dispatch() {
      const { getDispatchService } = await import('./dispatch-service.js');
      const cfg = readChannels();
      if (!dispatchWanted(cfg.bindings)) return { ok: true, detail: '派发未开启（跳过）', skipped: true };
      const svc = await getDispatchService();
      if (!svc) return { ok: false, detail: '派发服务不可用' };
      svc.start();
      return { ok: true, detail: '派发服务已拉起（60 秒 poll）' };
    },
    async biliScheduler() {
      const { getBiliScheduler, biliCredFile } = await import('./behavior-runtime.js');
      const cfg = readChannels();
      // 2026-12-06：这里以前传的是 cfg.biliScheduler，而 biliWanted 的签名要整个 cfg
      // （它自己取 cfg.biliScheduler）。参数错位导致 c.biliScheduler 恒为 undefined，
      // 于是永远返回「B站 调度器未开启」——即使配置里 enabled=true。
      const wanted = biliWanted(cfg, biliCredFile());
      if (!wanted.ok) return { ok: true, detail: `${wanted.detail}（跳过）`, skipped: true };
      const scheduler = getBiliScheduler();
      scheduler.start();
      const status = typeof scheduler.status === 'function' ? scheduler.status() : {};
      // 2026-12-06：这里以前判的是 status.running，但 running 表示「此刻有一轮 tick 正在执行」，
      // 定时器空闲时恒为 false。于是 start() 明明成功、timer 也建好了，bootstrap 却永远报
      // 「定时器未启动」。真正的启动标志是 status.started（timer !== null）。
      const timerUp = status.started === true;
      if (timerUp !== true) return { ok: false, detail: 'B站 调度器定时器未启动' };
      return { ok: true, detail: `B站 调度器已拉起（60 秒 tick；${wanted.detail}）` };
    },
    async douyinBehavior() {
      const { getDouyinBehavior } = await import('./behavior-runtime.js');
      const cfg = readChannels();
      const block = plainObject(cfg.douyinBehavior) ? cfg.douyinBehavior : {};
      if (block.enabled !== true) return { ok: true, detail: '抖音行为未开启（跳过）', skipped: true };
      const behavior = getDouyinBehavior();
      const status = behavior.status();
      if (status.available !== true) return { ok: false, detail: 'dsh-douyin-watch 插件未探测到' };
      behavior.start();
      return { ok: true, detail: '抖音行为已拉起（跟随记忆）' };
    },
  };
}

/**
 * 创建一键启动器。
 * @param {object} opts { store?, modules?, log? }
 */
export function createBootstrap(opts) {
  const o = plainObject(opts) ? opts : {};
  const note = typeof o.log === 'function' ? o.log : defaultLog;
  const store = plainObject(o.store) ? o.store : { readChannels };
  const read = typeof store.readChannels === 'function' ? store.readChannels : readChannels;
  const modules = Object.assign(defaultModules(), plainObject(o.modules) ? o.modules : {});
  let lastRun = '';
  let items = [];

  function readCfg() {
    try { return read(); } catch { return {}; }
  }

  /** 每项统一入口：try/catch 兜底，单项失败不冒泡。 */
  async function runOne(name) {
    const entry = {
      dsh: modules.dsh,
      'qq-bridge': modules.qqBridge,
      'memory-v2': modules.memoryV2,
      dispatch: modules.dispatch,
      'bili-scheduler': modules.biliScheduler,
      'douyin-behavior': modules.douyinBehavior,
    }[name];
    if (typeof entry !== 'function') return { name, ok: false, detail: '未注册该能力' };
    try {
      const result = await entry();
      const ok = plainObject(result) ? result.ok === true : false;
      return {
        name,
        ok,
        detail: safeText(plainObject(result) ? result.detail : '', ok ? '已就绪' : '启动失败'),
      };
    } catch (error) {
      return { name, ok: false, detail: `异常：${shortError(error)}` };
    }
  }

  const NAMES = {
    dsh: 'DSH 连接',
    'qq-bridge': 'SnowLuma / QQ 桥',
    'memory-v2': 'memory-v2 记忆',
    dispatch: '派发服务',
    'bili-scheduler': 'B站 调度器',
    'douyin-behavior': '抖音行为',
  };

  async function startAll() {
    const next = [];
    for (let i = 0; i < BOOTSTRAP_ORDER.length; i += 1) {
      const name = BOOTSTRAP_ORDER[i];
      const one = await runOne(name);
      one.name = NAMES[name] ? NAMES[name] : name;
      one.key = name;
      next.push(one);
      note(`[bootstrap] ${one.name}：${one.ok === true ? '✓' : '✗'} ${one.detail}`);
    }
    items = next;
    lastRun = new Date().toISOString();
    return snapshot();
  }

  /** 只跑一项目（巡检重连用）：返回原始项，名字用显示名。 */
  async function startOne(key) {
    const one = await runOne(key);
    one.name = NAMES[key] ? NAMES[key] : key;
    one.key = key;
    return one;
  }

  function snapshot() {
    return {
      ok: true,
      items: items.map((it) => ({ name: it.name, key: it.key, ok: it.ok, detail: it.detail })),
      allOk: items.length === BOOTSTRAP_ORDER.length ? items.every((it) => it.ok === true) : false,
      lastRun,
      config: {
        qqBridge: readCfg().qqBridge ? readCfg().qqBridge.enabled === true : false,
        memoryV2: readCfg().memoryV2Enabled === true,
      },
    };
  }

  return { startAll, startOne, snapshot, order: BOOTSTRAP_ORDER, config: readCfg };
}

let bootstrapSingleton = null;

/** host.js / client-api.js 共用的进程内单例。 */
export function getBootstrap(log) {
  if (!bootstrapSingleton) bootstrapSingleton = createBootstrap({ log });
  return bootstrapSingleton;
}

/** 测试钩子：重置单例。 */
export function __resetBootstrap() {
  bootstrapSingleton = null;
}
