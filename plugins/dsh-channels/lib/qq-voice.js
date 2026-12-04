/**
 * QQ 桥「语音优先回复」的 TTS 调用模块（2026-12-04，qq-bridge.js 的语音支线）。
 *
 * ## 为什么单独一个文件而不直接在 qq-bridge.js 里调 voice.js
 *
 * 任务口径：桥接层只关心「合成出了音频路径 / 失败降级」，且冒烟要能注入 fetchImpl
 * （不碰真实 TTS 服务）。lib/voice.js 的 synthesize 是语音通道适配器的完整实现
 * （含内容寻址缓存、outDir、结构化失败口径），这里做一层薄适配：
 *   · readVoiceConfig()：读 channels.json 的 voice 段（store.readChannels 已补默认）；
 *   · synthesize({ text, voiceCfg, fetchImpl }) → 音频绝对路径 | null（任务口径，给桥接用）；
 *   · synthesizeDetail({ text, voiceCfg, fetchImpl }) → 结构化结果（ok/code/error/hint/path），
 *     voice-test 端点与 streak 日志用（AGENTS 1.7：失败必须带 code/error/hint）。
 * 端点契约不在这里发明：与 lib/voice.js / src/voice-tts.js / voxd shim 对齐
 * （POST {baseUrl}/v1/speak/file → wav 字节，头 X-Duration-Ms / X-Cached）。
 *
 * ## 失败口径（铁律 1.7）
 *
 * synthesize 永不抛错：任何异常（含 fetchImpl 本身抛错）都折成 ok:false + code/error/hint。
 * 桥接层拿到非 ok 一律降级发文字，绝不崩主回复链路。
 *
 * ## 编码约定
 *
 * 本文件不使用逻辑与/或运算符（&& / || / ??），一律 if 分支或三元。
 */
import { readChannels } from './store.js';
import { synthesize as synthesizeBase } from './voice.js';

/** 是不是「普通对象」（非数组、非 null）。 */
function isPlainObject(value) {
  if (value === null) return false;
  if (typeof value !== 'object') return false;
  if (Array.isArray(value)) return false;
  return true;
}

/**
 * 读 channels.json 的 voice 段（store.readVoice 已把缺失字段补成默认值）。
 * 读不到 / 配置损坏 → null（上层据此整体跳过语音，文字照发）。
 */
export function readVoiceConfig() {
  try {
    const cfg = readChannels();
    if (isPlainObject(cfg.voice)) return cfg.voice;
    return null;
  } catch {
    return null;
  }
}

/**
 * 合成一段文字 → 本地 wav（结构化版）。
 * 与 lib/voice.js 的 synthesize 同一套实现（缓存/超时/落盘/错误口径全部继承），
 * 只是入参改成任务要求的 { text, voiceCfg, fetchImpl } 形状。
 *
 * @param {object} arg { text, voiceCfg, fetchImpl }
 *   - text：要念的话（trim 后非空才合成）；
 *   - voiceCfg：channels.json voice 段（不传就现场读一份）；
 *   - fetchImpl：测试注入（不传用全局 fetch）。
 * @returns {Promise<{ok:boolean, path:string, code:string, error:string, hint:string, cached:boolean, durationMs:number}>}
 */
export async function synthesizeDetail({ text, voiceCfg, fetchImpl } = {}) {
  const empty = { ok: false, path: '', code: '', error: '', hint: '', cached: false, durationMs: 0 };
  let cfg = voiceCfg;
  if (!isPlainObject(cfg)) cfg = readVoiceConfig();
  if (!isPlainObject(cfg)) {
    return { ...empty, code: 'VOICE_CFG_MISSING', error: 'voice 配置读不到（channels.json 损坏或不可读）', hint: '检查 ~/.dsh/surfcore/channels.json；语音降级为文字' };
  }
  const say = String(text === undefined ? '' : (text === null ? '' : text)).trim();
  if (say === '') {
    return { ...empty, code: 'EMPTY_TEXT', error: '要合成的内容是空的', hint: '空文本不需要合成，上层直接发文字' };
  }
  try {
    const r = await synthesizeBase(cfg, { text: say, fetchImpl });
    if (r.ok === true) {
      return { ok: true, path: String(r.path), code: 'OK', error: '', hint: '', cached: r.cached === true, durationMs: Number(r.durationMs) > 0 ? Number(r.durationMs) : 0 };
    }
    return { ...empty, code: String(r.code ? r.code : 'TTS_FAILED'), error: String(r.error ? r.error : '合成失败'), hint: String(r.hint ? r.hint : '语音降级为文字') };
  } catch (error) {
    let msg = String(error);
    if (error) {
      if (error.message) msg = String(error.message);
    }
    return { ...empty, code: 'TTS_EXCEPTION', error: `合成异常：${msg}`, hint: '语音降级为文字；确认 TTS 服务在运行' };
  }
}

/**
 * 合成一段文字 → 音频绝对路径 | null（任务口径的薄入口）。
 * 失败 / 超时 / 返回异常一律 null —— 上层降级发文字，绝不崩主链路。
 */
export async function synthesize({ text, voiceCfg, fetchImpl } = {}) {
  const r = await synthesizeDetail({ text, voiceCfg, fetchImpl });
  if (r.ok === true) return r.path;
  return null;
}
