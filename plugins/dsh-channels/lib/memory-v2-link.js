/**
 * dsh-channels ⇄ dsh-memory-v2 关联层（2026-12-03，架构独立化 Phase A：借鉴重写自
 * surfcore src/memory-v2-bridge.js，逻辑等价、代码归属本插件）。
 *
 * 链路（Phase A+B 之后）：
 *   surfcore 桥接（消息壳）--HTTP 回调--> client-api.js 的 /memory-v2/context 与
 *   /memory-v2/remember --> 本文件 --> dsh-memory-v2 工厂 API（recall/write/writeMood/keyPut）。
 *   人格稳定事实由 ensurePersonaKeys 写进 DPAPI 加密关键层（只回键名，不回明文）；
 *   开启开关时（POST /memory-v2 action=set enabled=true）与宿主重启后的首次 context
 *   调用各补跑一次（keyGet 判重，重复调用无副作用）。
 *
 * 设计约束：
 *   1. 默认关闭，channels.json 顶层 memoryV2Enabled === true 才生效；
 *      可选 memoryV2.{v2ModulePath, v2DataDir} 覆盖模块与数据目录（缺省即官方安装位）；
 *   2. 只用工厂 API，不改 v2 插件、不碰它的 jsonl/vault 文件；
 *   3. ESM 动态 import 必须走绝对路径 file URL（插件在 profile 的 node_modules）；
 *      这是**数据面的模块装载**，不是跨包代码依赖（surfcore 的代码一行都不 import）；
 *   4. 任何失败都吞掉并返回空，绝不影响调用方（桥接主链路 / 设置页）；
 *   5. 本文件不新增 && / || / ??（仓库铁律）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { currentEmotion } from './emotion-state.js';
import { STATE_DIR } from './store.js';

const HOME = process.env.USERPROFILE ? process.env.USERPROFILE : os.homedir();
const DSH_HOME = process.env.DSH_HOME ? process.env.DSH_HOME : path.join(HOME, '.dsh');
const DEFAULT_MODULE_PATH = path.join(DSH_HOME, 'profiles', 'desktop', 'node_modules', 'dsh-memory-v2', 'v2.mjs');
const DEFAULT_DATA_DIR = path.join(DSH_HOME, 'memory-v2');

/**
 * 召回放宽（2026-12-06）：此前每层 2 条 / 总共 3 条 / 每条 80 字，
 * 2000+ 条记忆每次只喂 3 条，模型侧表现为「记不清」。人格修复已单独完成，
 * 这里放宽到每层 3 条 / 总共 10 条 / 每条 140 字，并设总量硬预算 1500 字，
 * 不再挤掉人格提示词。防污染标注（非主人发言 / 当前心情 / 旧记忆不代表现在）全部保留。
 */
export const CONTEXT_TOP_N = 10;
export const CONTEXT_PER_TIER = 3;
export const CONTEXT_ITEM_CHARS = 140;
export const CONTEXT_TOTAL_BUDGET = 1500;

/** 默认 v2 模块路径（端点显示用；真实装载以 memoryV2.v2ModulePath 覆盖优先）。 */
export function defaultV2ModulePath() {
  return DEFAULT_MODULE_PATH;
}

/** 只匹配明确的凭据/路径特征；人格里的自然语言一律放行。 */
const SENSITIVE_RE = /(?:[A-Za-z0-9+/]{24,}={0,2})|(?:sk-[A-Za-z0-9_-]{16,})|(?:ghp_[A-Za-z0-9]{20,})|(?:[A-Za-z]:[\\/][^\s]{3,})|(?:\/Users\/[^\s]+)|(?:~\/\.dsh)|(?:密码|口令|api[_-]?key|token|secret|凭据|cookie)\s*[:：=]/i;
const PERSONA_HINT_RE = /名字|称呼|说话风格|性格|关系|伴侣|红线|不可|不能|不许|禁止|别|主人|对外|能力边界/;

function asText(value) {
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return String(value);
  return '';
}

function clip(text, max) {
  const s = asText(text).replace(/\s+/g, ' ').trim();
  if (s.length <= max) return s;
  return s.slice(0, max) + '…';
}

function isPlainObject(v) {
  if (v === null) return false;
  if (typeof v !== 'object') return false;
  if (Array.isArray(v)) return false;
  return true;
}

/**
 * 开关：channels.json 顶层 memoryV2Enabled === true。
 * （沿用旧 socialV2.memoryV2.enabled 的语义，落点改到本插件自己的 channels.json。）
 */
function enabledFlag(config) {
  if (!isPlainObject(config)) return false;
  return config.memoryV2Enabled === true;
}

/** 可选覆盖段：memoryV2.{v2ModulePath, v2DataDir}；没有就给空对象。 */
function overrideBlock(config) {
  if (!isPlainObject(config)) return {};
  if (!isPlainObject(config.memoryV2)) return {};
  return config.memoryV2;
}

function configuredPath(value, fallback) {
  let chosen = fallback;
  const s = asText(value).trim();
  if (s) chosen = s;
  return chosen;
}

function moduleUrlOf(value) {
  const raw = configuredPath(value, DEFAULT_MODULE_PATH);
  if (raw.startsWith('file:')) return raw;
  if (raw.startsWith('http:')) return raw;
  if (raw.startsWith('https:')) return raw;
  try {
    return pathToFileURL(path.resolve(raw)).href;
  } catch {
    return pathToFileURL(DEFAULT_MODULE_PATH).href;
  }
}

function moodInfo(value) {
  let name = '平静';
  let intensity = 0.5;
  if (typeof value === 'string') {
    if (value.trim()) name = value.trim();
  }
  if (typeof value === 'object') {
    if (value !== null) {
      if (asText(value.mood).trim()) name = asText(value.mood).trim();
      const n = Number(value.intensity);
      if (Number.isFinite(n)) intensity = n;
    }
  }
  if (intensity < 0) intensity = 0;
  if (intensity > 1) intensity = 1;
  return { mood: name.slice(0, 24), intensity: Math.round(intensity * 100) / 100 };
}

/**
 * 读当前角色的人格核心层（数据文件按路径读，不 import surfcore 任何模块）。
 * 落点与 surfcore 的 character-persona.js 同一份布局：
 *   ~/.dsh/surfcore/characters/current.json → { id } → characters/<id>/persona.md
 * 读不到（没有角色系统 / 文件缺失）返回空串——ensurePersonaKeys 对空文本直接跳过。
 */
function readPersonaCoreText() {
  try {
    const currentFile = path.join(STATE_DIR, 'characters', 'current.json');
    let raw = fs.readFileSync(currentFile, 'utf8');
    if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
    const parsed = JSON.parse(raw);
    const id = asText(isPlainObject(parsed) ? parsed.id : '').trim();
    if (!id) return '';
    const personaFile = path.join(STATE_DIR, 'characters', id.replace(/[^A-Za-z0-9_-]/g, ''), 'persona.md');
    const text = fs.readFileSync(personaFile, 'utf8');
    return asText(text);
  } catch {
    return '';
  }
}

/**
 * @param {{ config?: object, log?: (msg: string) => void }} opts
 *   config：channels.json 的完整配置对象（client-api 用 readChannels() 传入）。
 * @returns {{ enabled: boolean, buildContext: Function, rememberChat: Function,
 *             ensurePersonaKeys: Function, ensurePersonaKeysOnce: Function, v2Stats: Function }}
 */
export function createMemoryV2Link(opts = {}) {
  const config = opts.config ? opts.config : {};
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const enabled = enabledFlag(config);
  const block = overrideBlock(config);
  const moduleUrl = moduleUrlOf(block.v2ModulePath);
  const dataDir = configuredPath(block.v2DataDir, DEFAULT_DATA_DIR);
  let loadedPromise = null;
  const lastWriteAt = new Map();
  let personaEnsured = false;

  function loadV2() {
    if (loadedPromise) return loadedPromise;
    loadedPromise = import(moduleUrl).then((mod) => {
      if (typeof mod.createV2Memory !== 'function') {
        throw new Error('模块未导出 createV2Memory');
      }
      const instance = mod.createV2Memory({ dir: dataDir });
      return { mod, instance };
    }).catch((error) => {
      log(`⚠️ memory-v2 关联不可用，已降级：${asText(error?.message ? error.message : error).slice(0, 160)}`);
      return null;
    });
    return loadedPromise;
  }

  async function buildContext(input = {}) {
    if (!enabled) return '';
    try {
      const loaded = await loadV2();
      if (!loaded) return '';
      const text = asText(input.text);
      const emotion = currentEmotion();
      const mood = emotion ? emotion.mood : '平静';
      const intensity = emotion ? emotion.intensity : 0;
      const keywords = typeof loaded.mod.extractKeywords === 'function'
        ? loaded.mod.extractKeywords(text).slice(0, 12)
        : [];
      const result = await Promise.resolve(loaded.instance.recall(text, {
        currentMood: mood,
        keywords,
        domain: 'emotional',
        perTier: CONTEXT_PER_TIER,
        topN: CONTEXT_TOP_N,
      }));
      const candidates = Array.isArray(result?.candidates) ? result.candidates.slice(0, CONTEXT_TOP_N) : [];
      if (candidates.length === 0) {
        if (result?.keyUsed === true) {
          const hint = clip(result?.memory?.text, CONTEXT_ITEM_CHARS);
          return `――― 记忆关联（自动召回，非主人发言）―――\n当前心情：${mood}（${intensity}）\n相关记忆：\n（另有关键记忆命中：${hint}，如需明文请用 v2_key_get）`;
        }
        return '';
      }
      const lines = [];
      lines.push('――― 记忆关联（自动召回，非主人发言）―――');
      lines.push(`当前心情：${mood}（${intensity}）`);
      lines.push('相关记忆：');
      let used = 0;
      for (const one of lines) used += one.length + 1;
      for (const one of candidates) {
        const line = `- ${clip(one?.text, CONTEXT_ITEM_CHARS)}（${asText(one?.domain)}/${asText(one?.tier)}）`;
        if (used + line.length + 1 > CONTEXT_TOTAL_BUDGET) break;
        lines.push(line);
        used += line.length + 1;
      }
      if (result?.keyUsed === true) {
        const keyLine = `（另有关键记忆命中：${clip(result?.memory?.text, CONTEXT_ITEM_CHARS)}，如需明文请用 v2_key_get）`;
        if (used + keyLine.length + 1 <= CONTEXT_TOTAL_BUDGET) lines.push(keyLine);
      }
      return lines.join('\n');
    } catch (error) {
      log(`⚠️ memory-v2 召回失败，已降级：${asText(error?.message ? error.message : error).slice(0, 160)}`);
      return '';
    }
  }

  async function rememberChat(input = {}) {
    if (!enabled) return false;
    const sid = asText(input.sessionId).trim();
    const throttleKey = sid ? sid : 'default';
    const now = Date.now();
    const previous = lastWriteAt.has(throttleKey) ? lastWriteAt.get(throttleKey) : 0;
    if (now - previous < 60000) return false;
    try {
      const loaded = await loadV2();
      if (!loaded) return false;
      const text = asText(input.text).replace(/\s+/g, ' ').trim().slice(0, 200);
      if (!text) return false;
      if (SENSITIVE_RE.test(text)) return false;
      const info = moodInfo(input.mood);
      lastWriteAt.set(throttleKey, now);
      await Promise.resolve(loaded.instance.write({
        domain: 'emotional',
        tier: 'shallow',
        text,
        source: 'channels-link',
        sessionId: sid,
        mood: info.mood,
      }));
      await Promise.resolve(loaded.instance.writeMood({
        mood: info.mood,
        intensity: info.intensity,
        text: clip(text, 60),
        source: 'channels-link',
        sessionId: sid,
      }));
      return true;
    } catch (error) {
      log(`⚠️ memory-v2 写入失败，已降级：${asText(error?.message ? error.message : error).slice(0, 160)}`);
      return false;
    }
  }

  async function ensurePersonaKeys(input = {}) {
    const result = { written: 0, skipped: 0 };
    if (!enabled) return result;
    try {
      const loaded = await loadV2();
      if (!loaded) return result;
      let personaText = asText(input.personaText).trim();
      if (!personaText) personaText = readPersonaCoreText().trim();
      if (!personaText) return result;
      const rawLines = personaText.split(/\r?\n/);
      const lines = [];
      for (const raw of rawLines) {
        const one = raw.replace(/^\s*(?:[-*•]|\d+[.、])\s*/, '').trim();
        if (one.length >= 4) lines.push(one.slice(0, 200));
      }
      const preferred = [];
      const rest = [];
      for (const one of lines) {
        if (PERSONA_HINT_RE.test(one)) preferred.push(one);
        else rest.push(one);
      }
      const picked = preferred.concat(rest).slice(0, 8);
      const id = asText(input.characterId).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24);
      const who = id ? id : 'default';
      for (const one of picked) {
        if (SENSITIVE_RE.test(one)) {
          result.skipped += 1;
          continue;
        }
        const digest = crypto.createHash('sha256').update(one, 'utf8').digest('hex').slice(0, 10);
        const key = `persona:${who}:${digest}`;
        const existing = await Promise.resolve(loaded.instance.keyGet(key, 'emotional'));
        if (existing) continue;
        await Promise.resolve(loaded.instance.keyPut(key, one, 'emotional'));
        result.written += 1;
      }
      // 2026-12-07 主人拍板：一体锚定正文进关键层固定键 persona:anchor，
      // 聊天 prompt 只留「用时读取调用」的短指引（见 qq-bridge 的 ANCHOR_REF_LINE）。
      const anchorText = asText(input.anchorText).trim();
      if (anchorText !== '') {
        const anchorExisting = await Promise.resolve(loaded.instance.keyGet('persona:anchor', 'emotional'));
        if (anchorExisting) {
          result.skipped += 1;
        } else {
          await Promise.resolve(loaded.instance.keyPut('persona:anchor', anchorText, 'emotional'));
          result.written += 1;
        }
      }
      // 2026-12-07 主人拍板（同一套做法）：派发口径规则正文也进关键层固定键
      // persona:dispatch-rule，每轮 prompt 只留 DISPATCH_REF_LINE 短引用。
      // 写入失败只告警不抛错——prompt 里的短引用自带「取不到就当聊天回」兜底。
      const dispatchRuleText = asText(input.dispatchRuleText).trim();
      if (dispatchRuleText !== '') {
        try {
          const ruleExisting = await Promise.resolve(loaded.instance.keyGet('persona:dispatch-rule', 'emotional'));
          if (ruleExisting) {
            result.skipped += 1;
          } else {
            await Promise.resolve(loaded.instance.keyPut('persona:dispatch-rule', dispatchRuleText, 'emotional'));
            result.written += 1;
          }
        } catch (error) {
          result.dispatchRuleFailed = true;
          log(`⚠️ persona:dispatch-rule 写入失败（派发口径降级为「当聊天回」）：${asText(error?.message ? error.message : error).slice(0, 160)}`);
        }
      }
      return result;
    } catch (error) {
      log(`⚠️ memory-v2 人格关键层写入失败，已降级：${asText(error?.message ? error.message : error).slice(0, 160)}`);
      return result;
    }
  }

  /** 宿主进程内只跑一次的便捷包装（keyGet 判重，重复跑也无副作用；这里省往返）。 */
  async function ensurePersonaKeysOnce(input = {}) {
    if (personaEnsured) return { written: 0, skipped: 0, once: true };
    personaEnsured = true;
    return ensurePersonaKeys(input ? input : {});
  }

  /** 读一个关键层固定键的明文（2026-12-07：给 qq-bridge 校验 persona:dispatch-rule 用）。
   *  读不到 / 未开启 / 抛错一律返回空串，调用方按「取不到」降级。 */
  async function readPersonaKey(name) {
    if (!enabled) return '';
    try {
      const loaded = await loadV2();
      if (!loaded) return '';
      const hit = await Promise.resolve(loaded.instance.keyGet(String(name === undefined ? '' : name), 'emotional'));
      if (hit === null) return '';
      if (typeof hit === 'string') return hit;
      return asText(hit.text);
    } catch {
      return '';
    }
  }

  /** v2 统计（若模块加载成功且实现导出 stats）；失败返回 null（端点按「不可读」处理）。 */
  async function v2Stats() {
    if (!enabled) return null;
    try {
      const loaded = await loadV2();
      if (!loaded) return null;
      if (typeof loaded.instance.stats !== 'function') return null;
      const stats = await Promise.resolve(loaded.instance.stats());
      return isPlainObject(stats) ? stats : null;
    } catch {
      return null;
    }
  }

  /** 原始内核访问器（2026-12-08 迁移）：供 channel 注册 v2_* 工具用。返回 { mod, instance } 或 null。 */
  async function rawV2() {
    const loaded = await loadV2();
    return loaded;
  }
    return { enabled, buildContext, rememberChat, ensurePersonaKeys, ensurePersonaKeysOnce, readPersonaKey, v2Stats, rawV2 };
}

export default createMemoryV2Link;
