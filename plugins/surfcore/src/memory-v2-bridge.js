/**
 * SurfCore QQ 桥接 ⇄ dsh-memory-v2 关联层（2026-12-03）。
 *
 * 链路：src/bridge.js 唤醒时调用 buildContext()，把自动召回的上下文作为
 * withSlangContext 的第三个参数塞进「――― 以下为系统上下文（非主人发言）―――」之后；
 * 回合结束时调用 rememberChat() 写 emotional/shallow + 心境层。人格稳定事实由
 * ensurePersonaKeys() 在启动时写进 DPAPI 加密关键层（只回键名，不回明文）。
 *
 * 设计约束：
 *   1. 默认关闭，config.socialV2.memoryV2.enabled === true 才生效；
 *   2. 只用工厂 API，不改 v2 插件、不碰它的 jsonl/vault 文件；
 *   3. ESM 动态 import 必须走绝对路径 file URL（插件在 profile 的 node_modules）；
 *   4. 任何失败都吞掉并返回空，绝不影响 QQ 主链路；
 *   5. 本文件不新增 && / || / ??（仓库铁律）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { currentEmotion } from './emotion-state.js';
import { readPersonaLayerText } from './character-persona.js';

const HOME = process.env.USERPROFILE ? process.env.USERPROFILE : os.homedir();
const DSH_HOME = process.env.DSH_HOME ? process.env.DSH_HOME : path.join(HOME, '.dsh');
const DEFAULT_MODULE_PATH = path.join(DSH_HOME, 'profiles', 'desktop', 'node_modules', 'dsh-memory-v2', 'v2.mjs');
const DEFAULT_DATA_DIR = path.join(DSH_HOME, 'memory-v2');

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

function booleanFlag(config) {
  let social = null;
  let block = null;
  if (typeof config === 'object') {
    if (config !== null) social = config.socialV2;
  }
  if (typeof social === 'object') {
    if (social !== null) block = social.memoryV2;
  }
  if (typeof block === 'object') {
    if (block !== null) return block.enabled === true;
  }
  return false;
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
 * @param {{ config?: object, log?: (msg: string) => void }} opts
 * @returns {{ enabled: boolean, buildContext: Function, rememberChat: Function, ensurePersonaKeys: Function }}
 */
export function createMemoryV2Bridge(opts = {}) {
  const config = opts.config ? opts.config : {};
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const enabled = booleanFlag(config);
  const v2Block = (() => {
    let social = null;
    if (typeof config.socialV2 === 'object') {
      if (config.socialV2 !== null) social = config.socialV2.memoryV2;
    }
    if (typeof social === 'object') {
      if (social !== null) return social;
    }
    return {};
  })();
  const moduleUrl = moduleUrlOf(v2Block.v2ModulePath);
  const dataDir = configuredPath(v2Block.v2DataDir, DEFAULT_DATA_DIR);
  let loadedPromise = null;
  const lastWriteAt = new Map();

  function loadV2() {
    if (loadedPromise) return loadedPromise;
    loadedPromise = import(moduleUrl).then((mod) => {
      if (typeof mod.createV2Memory !== 'function') {
        throw new Error('模块未导出 createV2Memory');
      }
      const instance = mod.createV2Memory({ dir: dataDir });
      return { mod, instance };
    }).catch((error) => {
      log(`⚠️ memory-v2 桥接不可用，已降级：${asText(error?.message ? error.message : error).slice(0, 160)}`);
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
        perTier: 2,
        topN: 3,
      }));
      const candidates = Array.isArray(result?.candidates) ? result.candidates.slice(0, 3) : [];
      if (candidates.length === 0) {
        if (result?.keyUsed === true) {
          const hint = clip(result?.memory?.text, 80);
          return `――― 记忆关联（自动召回，非主人发言）―――\n当前心情：${mood}（${intensity}）\n相关记忆：\n（另有关键记忆命中：${hint}，如需明文请用 v2_key_get）`;
        }
        return '';
      }
      const lines = [];
      lines.push('――― 记忆关联（自动召回，非主人发言）―――');
      lines.push(`当前心情：${mood}（${intensity}）`);
      lines.push('相关记忆：');
      for (const one of candidates) {
        lines.push(`- ${clip(one?.text, 80)}（${asText(one?.domain)}/${asText(one?.tier)}）`);
      }
      if (result?.keyUsed === true) {
        lines.push(`（另有关键记忆命中：${clip(result?.memory?.text, 80)}，如需明文请用 v2_key_get）`);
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
        source: 'qq-bridge',
        sessionId: sid,
        mood: info.mood,
      }));
      await Promise.resolve(loaded.instance.writeMood({
        mood: info.mood,
        intensity: info.intensity,
        text: clip(text, 60),
        source: 'qq-bridge',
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
      if (!personaText) {
        try { personaText = asText(readPersonaLayerText('core')).trim(); } catch {}
      }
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
      return result;
    } catch (error) {
      log(`⚠️ memory-v2 人格关键层写入失败，已降级：${asText(error?.message ? error.message : error).slice(0, 160)}`);
      return result;
    }
  }

  return { enabled, buildContext, rememberChat, ensurePersonaKeys };
}

export default createMemoryV2Bridge;
