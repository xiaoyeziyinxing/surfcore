/**
 * dsh-channels 设置页 HTTP API（client 半边的宿主侧）。
 *
 * ## 链路
 *
 *   浏览器 lib/client.js ⇄ fetch /dsh-channels/api/* ⇄ 本文件 ⇄ store.js（唯一写路径）
 *
 * 不制造第二份配置：所有写操作最终都走 store.js 的 writeChannels（写前自动备份）。
 *
 * ## 路由（与 lib/client.js 的调用面逐条对齐）
 *
 *   GET  /config          配置安全视图（凭据只给掩码；ownerQQ 在顶层）
 *   PUT  /config          保存配置（accessToken 是掩码 = 未改动，保留真实值）
 *   POST /doctor          三通道 + 语音状态（复用 index.js doctor，同一口径）
 *   POST /setup           运行 setup 向导（report 字段给界面渲染）
 *   POST /test-send       QQ 发消息测试（强制发主人）
 *   GET  /voice           语音设置视图
 *   PUT  /voice           保存语音设置（body.voice 包装，与 client.js saveVoice 对齐）
 *   POST /voice/test-tts  TTS 连通测试（只合成不发送）
 *   POST /voice/test-send 合成一句话经 QQ 语音发给主人
 *   GET  /env-check       环境体检（只读探测，六项依赖分级报告）
 *   POST /env-install     一键安装（dry=true 默认预览；dry=false 且 confirm=true 才真执行；主人闸门）
 *   POST /bili/qr/start   开 B站 扫码会话 → {id, image(base64 png)}（主人闸门）
 *   GET  /bili/qr/poll?id=xxx  轮询扫码状态 pending/scanned/expired/success（主人闸门）
 *   POST /bili/qr/cancel  取消扫码会话（主人闸门）
 *   GET  /memory-v2       记忆关联状态（enabled + v2 统计，若可读）
 *   POST /memory-v2       写记忆关联开关（action:set + enabled，存本插件 channels.json）
 *   POST /memory-v2/context    surfcore 桥接运行时回调：{ text, key, sessionId } → { context }
 *   POST /memory-v2/remember   surfcore 桥接运行时回调：{ text, mood, intensity, sessionId } → 写 shallow + 心境
 *   GET  /emotion         当前情绪（读本插件自己的 channels-emotion.json）
 *   POST /emotion         set/clear（沿用旧 /dsh-surfcore/api/emotion 语义；source 可选 auto-turn）
 *   GET  /qq-bridge       独立 QQ 桥状态（config 掩码 + 运行时状态 + bridgeSessions 键 + voiceReply 三开关）
 *   POST /qq-bridge       set（含语音优先三字段）/ set-token（凭据单独写，只回掩码）/ status（WS+HTTP 探活）
 *
 * ## 安全
 *
 * · guard：回环 Host + 写操作同源 + application/json + DSH 会话闸门（fail-closed）；
 * · qrGate：扫码三端点专用主人闸门（回环 + 同源 + 会话闸门，不要求 content-type，便于 GET poll）；
 * · 凭据永不回明文：GET 只回掩码；PUT 里掩码原样提交一律视为「未改动」；
 * · 扫码只回 mid/昵称/时间，SESSDATA 只写本地凭据文件（mode 0o600），绝不回显。
 *
 * ## 编码约定
 *
 * 本文件不使用逻辑与/或运算符（&& / || / ??），一律 if 分支或三元。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readChannels, writeChannels, publicView, voiceView, maskPathIn, maskSecret } from './store.js';
import { doctor, send } from './index.js';
import { setup, formatSetup } from './setup.js';
import * as voice from './voice.js';
import { envCheck, formatEnvCheck } from './env-check.mjs';
import { envInstall, formatInstall } from './env-install.mjs';
import { json, readBody } from './http-guard-lite.js';
// 情绪状态（2026-12-03 架构独立化 Phase A）：本插件自己的 lib/emotion-state.js，
// 落盘 ~/.dsh/surfcore/channels-emotion.json（channels.json 同级）。 surfcore 桥接的
// auto-turn 情绪经 POST /emotion 推进来；语音风格映射与 lib/voice.js 同一套 id。
// memory-v2 关联（Phase A）：本插件自己的 lib/memory-v2-link.js（借鉴重写，零跨包 import）。
// B站 扫码：本包内独立模块（lib/ 零跨包 import），与 surfcore 共用同一份凭据文件。
import { startQrLogin, pollQrLogin, cancelQrLogin, expectedAccount } from './bili-qr-login.mjs';
import { currentEmotion, recordEmotion, clearEmotion, emotionHistory, moodToStyleId, knownMoods, EMOTION_FILE } from './emotion-state.js';
import { createMemoryV2Link, defaultV2ModulePath } from './memory-v2-link.js';
// 任务派发（2026-12-03 架构独立化 Phase C）：引擎在本插件 lib/task-dispatch.js，
// 运行时服务在 lib/dispatch-service.js（宿主进程内 poll + DSH 宿主调用 + 回报回调）。
import { getDispatchService, normalizeBindings, mintSessionCookie, readSessionSecret } from './dispatch-service.js';
// 独立 QQ 桥（2026-12-03 架构独立化 Phase D）：bridge-lite 运行时在 lib/qq-bridge.js，
// 开关/端点/白名单存 channels.json 顶层 qqBridge 段；本文件只做读写 + 探活的薄壳。
import { getQqBridge, bridgeStatusView, readBridgeConfig, readProactiveConfig, normalizeWhitelist, DISPATCH_MARKER_INSTRUCTION } from './qq-bridge.js';
import { normalizeProactive } from './qq-proactive.js';
// B站 行为调度器 + 抖音行为（2026-12-03 架构独立化 Phase E）：运行时单例在
// lib/behavior-runtime.js；本文件只做配置读写 + run-once 的薄壳（凭据永不回显）。
import { getBiliScheduler, getDouyinBehavior, buildBiliApiFactory, biliCredFile } from './behavior-runtime.js';
import { DYNAMIC_KINDS } from './bili/scheduler.js';
// 一键启动 + 自启巡检（bootstrap/supervisor）：总览页两张新卡的数据面。
import { getBootstrap } from './bootstrap.js';
import { getSupervisor } from './supervisor.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/**
 * 创建 API handler（host.js 的 webServer.register 直接用）。
 *
 * @param {object} guards { isLoopback, sameOrigin, requestRejection }
 * @returns {(req, res) => Promise<void>}
 */
export function createChannelsApiHandler(guards) {
  const g = guards ? guards : {};
  const isLoopback = typeof g.isLoopback === 'function' ? g.isLoopback : null;
  const sameOriginFn = typeof g.sameOrigin === 'function' ? g.sameOrigin : null;
  const rejectFn = typeof g.requestRejection === 'function' ? g.requestRejection : null;

  /** 写操作的准入四道：回环 / 同源 / JSON / 会话闸门。拒绝时已回响应。
   *  requireJson=false 时跳过 content-type 检查（给 GET 只读端点复用同一套闸门，如 /voice/options）。 */
  async function guard(req, res, requireJson) {
    if (isLoopback) {
      if (isLoopback(req) !== true) {
        json(res, 403, { ok: false, code: 'NOT_LOOPBACK', error: '只接受本机回环访问', hint: '别把设置页 API 暴露到局域网' });
        return false;
      }
    } else {
      // 没有护栏注入 = 环境异常。fail-closed：写操作一律拒绝。
      json(res, 500, { ok: false, code: 'NO_GUARD', error: '护栏未注入，拒绝写操作', hint: 'host.js 装配问题，看 DSH 日志 [dsh-channels] 行' });
      return false;
    }
    if (sameOriginFn) {
      if (sameOriginFn(req) !== true) {
        json(res, 403, { ok: false, code: 'CROSS_SITE', error: '跨站请求被拒绝', hint: '写操作必须从本机页面发起' });
        return false;
      }
    }
    const ct = String(req.headers ? req.headers['content-type'] : '').toLowerCase();
    if (requireJson !== false) {
      if (ct.indexOf('application/json') < 0) {
        json(res, 415, { ok: false, code: 'NOT_JSON', error: '写操作必须是 application/json', hint: 'fetch 带 content-type: application/json' });
        return false;
      }
    }
    if (rejectFn) {
      const code = rejectFn(req);
      if (code !== undefined) {
        if (code !== null) {
          if (code !== false) {
            json(res, typeof code === 'number' ? code : 403, {
              ok: false,
              code: 'SESSION_DENIED',
              error: '这个设置页只允许主人的会话修改（会话闸门拒绝）',
              hint: '用主人账号打开 DSH 设置再操作',
            });
            return false;
          }
        }
      }
    }
    return true;
  }

  /**
   * 扫码三端点专用主人闸门：回环 + 同源 + DSH 会话闸门。
   * 与 guard 的差别：不要求 content-type application/json —— GET /bili/qr/poll 没有 body。
   * 拒绝时已回响应，返回 false。
   */
  async function qrGate(req, res) {
    if (isLoopback) {
      if (isLoopback(req) !== true) {
        json(res, 403, { ok: false, code: 'NOT_LOOPBACK', error: '只接受本机回环访问', hint: '扫码只能在主人本机设置页操作' });
        return false;
      }
    } else {
      json(res, 500, { ok: false, code: 'NO_GUARD', error: '护栏未注入，拒绝扫码', hint: 'host.js 装配问题，看 DSH 日志 [dsh-channels] 行' });
      return false;
    }
    if (sameOriginFn) {
      if (sameOriginFn(req) !== true) {
        json(res, 403, { ok: false, code: 'CROSS_SITE', error: '跨站请求被拒绝', hint: '扫码必须从本机设置页发起' });
        return false;
      }
    }
    if (rejectFn) {
      const code = rejectFn(req);
      if (code !== undefined) {
        if (code !== null) {
          if (code !== false) {
            json(res, typeof code === 'number' ? code : 403, {
              ok: false,
              code: 'SESSION_DENIED',
              error: '扫码绑定只允许主人的会话操作（会话闸门拒绝）',
              hint: '用主人账号打开 DSH 设置再扫码',
            });
            return false;
          }
        }
      }
    }
    return true;
  }

  function readJsonBody(raw) {
    if (!raw) return {};
    try {
      const parsed = JSON.parse(raw);
      if (parsed === null) return {};
      if (typeof parsed !== 'object') return {};
      return parsed;
    } catch {
      return {};
    }
  }

  /* ── 掩码判定：store.maskSecret 的两种输出都算「没改」 ── */
  function isMasked(value) {
    const s = String(value === undefined ? '' : value);
    if (s.indexOf('********') >= 0) return true;
    return false;
  }

  /** 配置 PUT 归一化：白名单字段；掩码 token 不覆盖。 */
  function normalizeConfigPut(body) {
    const out = {};
    const ownerQQ = body.ownerQQ !== undefined ? body.ownerQQ : (body.owner ? body.owner.qq : undefined);
    if (ownerQQ !== undefined) {
      const qq = String(ownerQQ).trim();
      if (qq) {
        if (!/^\d{5,12}$/.test(qq)) {
          return { ok: false, code: 'BAD_OWNER_QQ', error: `主人 QQ 号不合法：${qq}`, hint: '只接受 5~12 位数字' };
        }
        out.ownerQQ = qq;
      }
    }
    const ch = body.channels;
    if (ch) {
      if (typeof ch === 'object') {
        out.channels = normalizeChannelsPut(ch);
      }
    }
    if (!Object.keys(out).length) {
      return { ok: false, code: 'NOTHING_TO_SAVE', error: '没有可保存的字段', hint: '至少改动一项再点保存' };
    }
    return { ok: true, patch: out };
  }

  function normalizeChannelsPut(ch) {
    const next = {};
    const qq = ch.qq;
    if (qq) {
      if (typeof qq === 'object') {
        const item = {};
        if (qq.enabled !== undefined) item.enabled = qq.enabled === true;
        if (qq.httpUrl !== undefined) item.httpUrl = String(qq.httpUrl).trim();
        if (qq.wsUrl !== undefined) item.wsUrl = String(qq.wsUrl).trim();
        if (qq.accessToken !== undefined) {
          const s = String(qq.accessToken);
          // 掩码原样提交 = 没改，不覆盖真实凭据；空串视为想清空（允许）。
          if (!isMasked(s)) item.accessToken = s;
        }
        next.qq = item;
      }
    }
    const bili = ch.bili;
    if (bili) {
      if (typeof bili === 'object') {
        const item = {};
        if (bili.enabled !== undefined) item.enabled = bili.enabled === true;
        if (bili.credFile !== undefined) item.credFile = String(bili.credFile).trim();
        if (bili.biliTools !== undefined) item.biliTools = String(bili.biliTools).trim();
        next.bili = item;
      }
    }
    const douyin = ch.douyin;
    if (douyin) {
      if (typeof douyin === 'object') {
        const item = {};
        if (douyin.enabled !== undefined) item.enabled = douyin.enabled === true;
        if (douyin.homeDir !== undefined) item.homeDir = String(douyin.homeDir).trim();
        if (douyin.imSend !== undefined) item.imSend = String(douyin.imSend).trim();
        if (douyin.browser !== undefined) item.browser = String(douyin.browser).trim();
        next.douyin = item;
      }
    }
    return next;
  }

  function normalizeVoicePut(v) {
    const item = {};
    if (v.enabled !== undefined) item.enabled = v.enabled === true;
    if (v.route !== undefined) {
      const r = String(v.route).toLowerCase();
      if (r !== 'local') {
        if (r !== 'cloud') {
          return { ok: false, code: 'BAD_ROUTE', error: `route 只认 local / cloud，收到：${r}`, hint: '改成 local 或 cloud 再保存' };
        }
      }
      item.route = r;
    }
    if (v.localUrl !== undefined) item.localUrl = String(v.localUrl).trim();
    if (v.cloudUrl !== undefined) item.cloudUrl = String(v.cloudUrl).trim();
    if (v.timeoutMs !== undefined) {
      const n = Number(v.timeoutMs);
      if (!Number.isFinite(n)) {
        return { ok: false, code: 'BAD_TIMEOUT', error: `timeoutMs 应是数字，收到：${v.timeoutMs}`, hint: '单位毫秒，默认 60000' };
      }
      if (n < 1000) {
        return { ok: false, code: 'BAD_TIMEOUT', error: `timeoutMs 至少 1000，收到：${v.timeoutMs}`, hint: '单位毫秒，默认 60000' };
      }
      if (n > 600000) {
        return { ok: false, code: 'BAD_TIMEOUT', error: `timeoutMs 最多 600000，收到：${v.timeoutMs}`, hint: '单位毫秒，默认 60000' };
      }
      item.timeoutMs = Math.round(n);
    }
    if (v.maxChars !== undefined) {
      const n = Number(v.maxChars);
      if (!Number.isFinite(n)) {
        return { ok: false, code: 'BAD_MAXCHARS', error: `maxChars 应是数字，收到：${v.maxChars}`, hint: 'QQ 语音条一般不超过 120 字' };
      }
      if (n < 10) {
        return { ok: false, code: 'BAD_MAXCHARS', error: `maxChars 至少 10，收到：${v.maxChars}`, hint: 'QQ 语音条一般不超过 120 字' };
      }
      if (n > 500) {
        return { ok: false, code: 'BAD_MAXCHARS', error: `maxChars 最多 500，收到：${v.maxChars}`, hint: 'QQ 语音条一般不超过 120 字' };
      }
      item.maxChars = Math.round(n);
    }
    if (v.character !== undefined) item.character = String(v.character).trim();
    if (v.outDir !== undefined) item.outDir = String(v.outDir).trim();
    if (v.styleId !== undefined) item.styleId = String(v.styleId).trim();
    if (v.styleInstructions !== undefined) item.styleInstructions = String(v.styleInstructions).trim();
    if (v.emotionFollow !== undefined) item.emotionFollow = v.emotionFollow === true;
    if (v.voicesDir !== undefined) item.voicesDir = String(v.voicesDir).trim();
    return { ok: true, patch: item };
  }

  function applyVoicePatch(patch) {
    const current = readChannels();
    const next = JSON.parse(JSON.stringify(current));
    const keys = Object.keys(patch);
    for (let i = 0; i < keys.length; i += 1) next.voice[keys[i]] = patch[keys[i]];
    return writeChannels(next);
  }

  function applyConfigPatch(patch) {
    const current = readChannels();
    const next = JSON.parse(JSON.stringify(current));
    if (patch.ownerQQ) next.owner.qq = patch.ownerQQ;
    if (patch.channels) {
      const names = Object.keys(patch.channels);
      for (let i = 0; i < names.length; i += 1) {
        const name = names[i];
        if (!next.channels[name]) next.channels[name] = {};
        const keys = Object.keys(patch.channels[name]);
        for (let j = 0; j < keys.length; j += 1) {
          next.channels[name][keys[j]] = patch.channels[name][keys[j]];
        }
      }
    }
    return writeChannels(next);
  }

  /* ── 各端点 ─────────────────────────────────────────────────── */

  async function onConfig(req, res) {
    if (req.method === 'GET') {
      const cfg = readChannels();
      json(res, 200, { ok: true, ...publicView(cfg), voice: voiceView(cfg) });
      return;
    }
    if (req.method === 'PUT') {
      const g = await guard(req, res);
      if (!g) return;
      const body = readJsonBody(await readBody(req));
      const norm = normalizeConfigPut(body);
      if (norm.ok !== true) {
        json(res, 400, { ok: false, code: norm.code, error: norm.error, hint: norm.hint });
        return;
      }
      const w = applyConfigPatch(norm.patch);
      if (w.ok !== true) {
        json(res, 500, { ok: false, code: w.code, error: w.error, hint: w.hint });
        return;
      }
      json(res, 200, { ok: true, ...publicView(w.config), voice: voiceView(w.config), note: '已保存（掩码字段没变就不覆盖真实凭据；写前已备份）' });
      return;
    }
    json(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', error: '只支持 GET / PUT', hint: '' });
  }

  async function onDoctor(req, res) {
    if (req.method !== 'POST') {
      json(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', error: '只支持 POST', hint: '' });
      return;
    }
    try {
      const r = await doctor({});
      // 语音状态并入同一份报告（界面顶部状态点用）。
      try {
        const cfg = readChannels();
        r.voice = await voice.status(cfg.voice);
      } catch {
        r.voice = { channel: 'voice', ready: false, detail: '语音状态读取失败', fix: '' };
      }
      json(res, 200, r);
    } catch (error) {
      json(res, 500, { ok: false, code: 'DOCTOR_FAILED', error: `诊断失败：${String(error ? error.message : error)}`, hint: '看 DSH 日志里 [dsh-channels] 行' });
    }
  }

  async function onSetup(req, res) {
    if (req.method !== 'POST') {
      json(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', error: '只支持 POST', hint: '' });
      return;
    }
    const g = await guard(req, res);
    if (!g) return;
    const body = readJsonBody(await readBody(req));
    try {
      const report = await setup({ only: body.only ? body.only : '' });
      json(res, 200, { ok: report.summary.ok === true, report, text: formatSetup(report) });
    } catch (error) {
      json(res, 500, { ok: false, code: 'SETUP_FAILED', error: `向导失败：${String(error ? error.message : error)}`, hint: '可改用 CLI：node tools/channels.mjs setup' });
    }
  }

  async function onTestSend(req, res) {
    if (req.method !== 'POST') {
      json(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', error: '只支持 POST', hint: '' });
      return;
    }
    const g = await guard(req, res);
    if (!g) return;
    const body = readJsonBody(await readBody(req));
    const text = String(body.text === undefined ? '' : body.text);
    if (!text.trim()) {
      json(res, 400, { ok: false, code: 'EMPTY_TEXT', error: '测试正文是空的', hint: '填一句要发给自己看的话' });
      return;
    }
    const cfg = readChannels();
    // 测试发送一律发主人（HTTP 面不开放 allowOther）。
    const result = await send({ channel: 'qq', text, target: String(cfg.owner.qq), allowOther: false });
    json(res, 200, result);
  }

  async function onVoice(req, res) {
    if (req.method === 'GET') {
      json(res, 200, { ok: true, voice: voiceView(readChannels()) });
      return;
    }
    if (req.method === 'PUT') {
      const g = await guard(req, res);
      if (!g) return;
      const body = readJsonBody(await readBody(req));
      let v = body;
      if (body.voice) {
        if (typeof body.voice === 'object') v = body.voice;
      }
      const norm = normalizeVoicePut(v);
      if (norm.ok !== true) {
        json(res, 400, { ok: false, code: norm.code, error: norm.error, hint: norm.hint });
        return;
      }
      const w = applyVoicePatch(norm.patch);
      if (w.ok !== true) {
        json(res, 500, { ok: false, code: w.code, error: w.error, hint: w.hint });
        return;
      }
      json(res, 200, { ok: true, voice: voiceView(w.config), note: '已保存（写前已备份）' });
      return;
    }
    json(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', error: '只支持 GET / PUT', hint: '' });
  }

  async function onVoiceTestTts(req, res) {
    if (req.method !== 'POST') {
      json(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', error: '只支持 POST', hint: '' });
      return;
    }
    const g = await guard(req, res);
    if (!g) return;
    const body = readJsonBody(await readBody(req));
    const cfg = readChannels();
    const say = String(body.text === undefined ? '' : body.text).trim();
    const text = say ? say : '通道层语音测试，这是一句话。';
    // 情绪（2026-12-03）：styleId/styleInstructions 都为空且 emotionFollow 开启时，
    // 用当前情绪（state/emotion.json）映射风格注入；有用户配置就走用户配置（优先级见 resolveInstructionsWithEmotion）。
    let emo = null;
    let emoStyleId = '';
    if (!String(cfg.voice.styleInstructions ? cfg.voice.styleInstructions : '').trim()) {
      const fixed = voice.findStyle(cfg.voice.styleId);
      if (!fixed) {
        if (cfg.voice.emotionFollow !== false) {
          try { emo = voice.currentEmotion(); } catch { emo = null; }
          if (emo) emoStyleId = voice.moodToStyleId(emo.mood);
        }
      }
    }
    const r = await voice.synthesize(cfg.voice, { text, instructions: emo ? voice.resolveInstructionsWithEmotion(cfg.voice, emo, emoStyleId) : '' });
    if (!r.ok) {
      json(res, 200, { ok: false, code: r.code, error: r.error, hint: r.hint });
      return;
    }
    const st = voice.findStyle(cfg.voice.styleId);
    const emoTag = st ? `（情绪：${st.emoji} ${st.name}）` : (emo ? `（当前心情：${emo.mood}）` : '');
    json(res, 200, { ok: true, code: 'SYNTHESIZED', detail: `合成成功${emoTag}：${Math.round(r.durationMs / 100) / 10}s（${r.cached ? '缓存命中' : '新合成'}）`, durationMs: r.durationMs });
  }

  async function onVoiceTestSend(req, res) {
    if (req.method !== 'POST') {
      json(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', error: '只支持 POST', hint: '' });
      return;
    }
    const g = await guard(req, res);
    if (!g) return;
    const body = readJsonBody(await readBody(req));
    const cfg = readChannels();
    const say = String(body.text === undefined ? '' : body.text).trim();
    const text = say ? say : '通道层语音发送测试，能听到这条说明语音链路是通的。';
    const r = await voice.sendVoice(cfg, { text, target: String(cfg.owner.qq), ownerQQ: String(cfg.owner.qq) });
    json(res, 200, r);
  }

  /** GET /voice/options → 音色包清单 + 18 种情绪风格 + 当前选中值（只读，主人闸门）。 */
  async function onVoiceOptions(req, res) {
    if (req.method !== 'GET') {
      json(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', error: '只支持 GET', hint: '' });
      return;
    }
    // GET 只读端点：走同一套回环/同源/会话闸门，只是不要求 JSON body。
    const g = await guard(req, res, false);
    if (!g) return;
    try {
      const cfg = readChannels();
      const v = cfg.voice;
      const listed = voice.listVoices(v);
      const currentVoice = String(v.character ? v.character : '');
      const styles = voice.VOICE_STYLES.map((s) => ({ id: s.id, name: s.name, emoji: s.emoji, guidance: s.guidance, instructions: s.instructions }));
      // 当前情绪（2026-12-03）：surfcore 的 state/emotion.json；读不到就给 null（前端显示「无记录」）。
      let curEmotion = null;
      try { curEmotion = voice.currentEmotion(); } catch { curEmotion = null; }
      let emotionStyleNote = '';
      if (curEmotion) emotionStyleNote = voice.moodStyleNoteOf(curEmotion.mood);
      json(res, 200, {
        ok: true,
        voices: listed.voices,
        voicesDir: maskPathIn(listed.dir),
        styles,
        currentVoice,
        currentStyleId: String(v.styleId ? v.styleId : ''),
        currentStyleInstructions: String(v.styleInstructions ? v.styleInstructions : ''),
        emotionFollow: v.emotionFollow !== false,
        emotion: curEmotion,
        emotionStyleNote,
        knownMoods: voice.knownMoods(),
        emotionFile: maskPathIn(voice.emotionStateFile()),
      });
    } catch (error) {
      json(res, 500, { ok: false, code: 'VOICE_OPTIONS_FAILED', error: `读音色/情绪清单失败：${String(error ? error.message : error)}`, hint: '看 DSH 日志里 [dsh-channels] 行；音色下拉会退化显示当前音色' });
    }
  }

  /* ── 环境体检 / 一键安装（第三棒新增） ─────────────────────── */

  async function onEnvCheck(req, res) {
    if (req.method !== 'GET') {
      json(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', error: '只支持 GET', hint: '' });
      return;
    }
    try {
      const r = await envCheck();
      json(res, 200, { ok: r.summary.ok, ...r, text: formatEnvCheck(r) });
    } catch (error) {
      json(res, 500, { ok: false, code: 'ENV_CHECK_FAILED', error: `环境检测失败：${String(error ? error.message : error)}`, hint: '看 DSH 日志里 [dsh-channels] 行' });
    }
  }

  async function onEnvInstall(req, res) {
    if (req.method !== 'POST') {
      json(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', error: '只支持 POST', hint: '' });
      return;
    }
    // 主人闸门（写操作必须过 guard；GET /env-check 只读不过）。
    const g = await guard(req, res);
    if (!g) return;
    const body = readJsonBody(await readBody(req));
    const dry = body.dry !== false;
    const confirm = body.confirm === true;
    // 安全双保险：真执行必须显式 dry:false + confirm:true；缺任何一样都退回 dry-run。
    if (dry !== true) {
      if (!confirm) {
        json(res, 400, {
          ok: false,
          code: 'CONFIRM_REQUIRED',
          error: '真执行安装需要 confirm=true（防止误点）',
          hint: '界面流程：先 dry=true 预览步骤清单，确认后再带 confirm:true 重发',
        });
        return;
      }
    }
    try {
      const r = await envInstall({ dry, confirm });
      json(res, 200, r);
    } catch (error) {
      json(res, 500, { ok: false, code: 'ENV_INSTALL_FAILED', error: `安装失败：${String(error ? error.message : error)}`, hint: '看 DSH 日志里 [dsh-channels] 行；可用 CLI：node tools/env-install.mjs --dry' });
    }
  }

  /* ── B站 扫码绑定（三端点，主人闸门） ────────────────────────── */

  /** POST /bili/qr/start → {id, image(base64 png), expected}；只回 mid/昵称，不回 cookie。 */
  async function onBiliQrStart(req, res) {
    if (req.method !== 'POST') {
      json(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', error: '扫码开始只支持 POST', hint: '' });
      return;
    }
    const g = await qrGate(req, res);
    if (!g) return;
    const body = readJsonBody(await readBody(req));
    const target = body.target === 'fish' ? 'fish' : 'owner';
    const expected = expectedAccount(target);
    try {
      const result = await startQrLogin({
        target,
        expectedMid: expected.mid,
        expectedName: expected.name,
        allowSameAsOwner: body.allowSameAsOwner === true,
      });
      // image 是 B站 登录页里的 data:image/png，白底二维码；不回显任何 cookie。
      json(res, 200, {
        ok: true,
        id: result.id,
        image: result.image,
        expiresAt: result.expiresAt,
        target: result.target,
        expected: result.expected,
      });
    } catch (error) {
      json(res, 503, {
        ok: false,
        code: 'bili.qr-start-failed',
        error: String(error ? error.message : error),
        hint: '确认本机有 Edge（扫码用 headless Edge 打开 B站 登录页）；再试一次或重启 DSH 后重试',
      });
    }
  }

  /** GET /bili/qr/poll?id=xxx → 扫码状态。坏 id 400；状态用 200 让前端按 status 分支。 */
  async function onBiliQrPoll(req, res) {
    if (req.method !== 'GET') {
      json(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', error: '扫码轮询只支持 GET', hint: '' });
      return;
    }
    const g = await qrGate(req, res);
    if (!g) return;
    let url;
    try {
      url = new URL(req.url, 'http://127.0.0.1');
    } catch {
      json(res, 400, { ok: false, code: 'BAD_URL', error: '请求 URL 解析失败', hint: '' });
      return;
    }
    let id = '';
    try {
      id = String(url.searchParams.get('id') ? url.searchParams.get('id') : '').trim();
    } catch {
      id = '';
    }
    if (!/^qr_[0-9a-f-]{36}$/i.test(id)) {
      json(res, 400, {
        ok: false,
        code: 'BAD_QR_ID',
        error: `id 不合法：${id}`,
        hint: 'id 必须是 qr_ 开头的会话号；重新点「扫码绑定」生成新的二维码',
      });
      return;
    }
    try {
      const result = await pollQrLogin(id);
      // ok:false 也是有效状态（wrong-account/failed），用 200 让前端按 status 处理。
      json(res, 200, result);
    } catch (error) {
      json(res, 200, { ok: false, status: 'failed', error: String(error ? error.message : error) });
    }
  }

  /** POST /bili/qr/cancel → 取消会话；坏 id 也回 ok:true（幂等）。 */
  async function onBiliQrCancel(req, res) {
    if (req.method !== 'POST') {
      json(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', error: '扫码取消只支持 POST', hint: '' });
      return;
    }
    const g = await qrGate(req, res);
    if (!g) return;
    const body = readJsonBody(await readBody(req));
    const id = String(body.id ? body.id : '').trim();
    if (/^qr_[0-9a-f-]{36}$/i.test(id)) cancelQrLogin(id);
    json(res, 200, { ok: true, code: 'CANCELLED', id });
  }

  /* ── 抖音：本号识别 / 认领主人（主人闸门；子进程跑本包内置脚本） ── */

  function resolveDouyinHome(cfg) {
    const configured = String(cfg.channels.douyin.homeDir ? cfg.channels.douyin.homeDir : '').trim();
    if (configured) return path.resolve(configured);
    const dshHome = process.env.DSH_HOME ? process.env.DSH_HOME : path.join(process.env.USERPROFILE ? process.env.USERPROFILE : '', '.dsh');
    return path.join(dshHome, 'douyin-duty');
  }

  function runDouyinScript(script, homeDir, timeoutMs) {
    return new Promise((resolve) => {
      const env = {};
      const keys = Object.keys(process.env);
      for (let i = 0; i < keys.length; i += 1) env[keys[i]] = process.env[keys[i]];
      env.DOUYIN_HOME = homeDir;
      let child = null;
      try {
        child = spawn(process.execPath, [script], {
          cwd: HERE,
          env,
          windowsHide: true,
        });
      } catch (error) {
        resolve({ ok: false, code: 'SPAWN_FAILED', error: String(error ? error.message : error) });
        return;
      }
      let stdout = '';
      let stderr = '';
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { child.kill(); } catch { /* 忽略 */ }
        resolve({
          ok: false,
          code: 'TIMEOUT',
          error: `脚本超过 ${Math.round((timeoutMs ? timeoutMs : 60000) / 1000)} 秒没返回`,
          stdout: stdout.slice(0, 600),
          stderr: stderr.slice(0, 600),
        });
      }, timeoutMs ? timeoutMs : 60000);
      child.stdout.on('data', (chunk) => { stdout += String(chunk); });
      child.stderr.on('data', (chunk) => { stderr += String(chunk); });
      child.on('error', (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ ok: false, code: 'SPAWN_FAILED', error: String(error ? error.message : error) });
      });
      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const first = stdout.indexOf('{');
        const last = stdout.lastIndexOf('}');
        let parsed = null;
        if (first >= 0) {
          if (last > first) {
            try { parsed = JSON.parse(stdout.slice(first, last + 1)); } catch { parsed = null; }
          }
        }
        resolve({
          ok: parsed !== null,
          code: parsed !== null ? 'PARSED' : 'NO_JSON',
          exitCode: code,
          json: parsed,
          stdout: stdout.slice(0, 800),
          stderr: stderr.slice(0, 800),
        });
      });
    });
  }

  function douyinErrorText(raw, fallback) {
    if (raw) {
      if (raw.why) return String(raw.why);
      if (raw.error) return String(raw.error);
    }
    return String(fallback ? fallback : '抖音操作失败');
  }

  /** GET /douyin/whoami → 当前 Chrome profile 里登录的抖音号（昵称 + sec_uid）。 */
  async function onDouyinWhoami(req, res) {
    if (req.method !== 'GET') {
      json(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', error: '本号识别只支持 GET', hint: '' });
      return;
    }
    const g = await qrGate(req, res);
    if (!g) return;
    const cfg = readChannels();
    const script = path.join(HERE, 'douyin-send', 'whoami-self.mjs');
    if (!fs.existsSync(script)) {
      json(res, 500, { ok: false, code: 'NO_WHOAMI_SCRIPT', error: '包内置识别脚本缺失', hint: '重新安装 dsh-channels 插件' });
      return;
    }
    const r = await runDouyinScript(script, resolveDouyinHome(cfg), 90000);
    if (!r.ok) {
      json(res, 200, {
        ok: false,
        code: 'WHOAMI_FAILED',
        error: douyinErrorText(r.json, r.error ? r.error : '识别脚本没有返回可解析的 JSON'),
        hint: '在抖音设置里确认 profile 已登录；浏览器起不来就先浏览器检查；仍失败重启 DSH 再试',
      });
      return;
    }
    const j = r.json;
    if (j.ok !== true) {
      json(res, 200, {
        ok: false,
        code: 'NOT_LOGGED_IN',
        error: douyinErrorText(j, '没识别到登录号'),
        hint: '在当前 Chrome profile 里登录抖音，再点「检测当前登录号」',
      });
      return;
    }
    json(res, 200, {
      ok: true,
      code: 'OK',
      nick: String(j.nick ? j.nick : ''),
      sec_uid: String(j.sec_uid ? j.sec_uid : ''),
      uid: String(j.uid ? j.uid : ''),
    });
  }

  /** POST /douyin/bind-self → 把本机登录的这个抖音号记为「紫轩自己」（self.json）。 */
  async function onDouyinBindSelf(req, res) {
    if (req.method !== 'POST') {
      json(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', error: '绑定紫轩账号只支持 POST', hint: '' });
      return;
    }
    const g = await qrGate(req, res);
    if (!g) return;
    const cfg = readChannels();
    const script = path.join(HERE, 'douyin-send', 'bind-self.mjs');
    if (!fs.existsSync(script)) {
      json(res, 500, { ok: false, code: 'NO_BIND_SELF_SCRIPT', error: '包内置绑定脚本缺失', hint: '重新安装 dsh-channels 插件' });
      return;
    }
    const r = await runDouyinScript(script, resolveDouyinHome(cfg), 90000);
    if (!r.ok) {
      json(res, 200, {
        ok: false,
        code: 'BIND_SELF_FAILED',
        error: douyinErrorText(r.json, r.error ? r.error : '绑定脚本没有返回可解析的 JSON'),
        hint: '在抖音设置里确认 profile 已登录；浏览器起不来就先浏览器检查；仍失败重启 DSH 再试',
      });
      return;
    }
    const j = r.json;
    if (j.ok !== true) {
      json(res, 200, {
        ok: false,
        code: 'NOT_LOGGED_IN',
        error: douyinErrorText(j, '没识别到登录号'),
        hint: '在当前 Chrome profile 里登录抖音，再点「绑定紫轩账号」',
      });
      return;
    }
    json(res, 200, {
      ok: true,
      code: 'OK',
      nick: String(j.nick ? j.nick : ''),
      sec_uid: String(j.sec_uid ? j.sec_uid : ''),
      uid: String(j.uid ? j.uid : ''),
      written: j.written === true,
    });
  }
    /** POST /qq/snowluma-download-page —— 用浏览器打开 SnowLuma 官方下载页（URL 存 channels.json，可不改代码更新）。 */
  async function onQqSnowlumaDownloadPage(req, res) {
    if (req.method !== 'POST') {
      json(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', error: '只支持 POST', hint: '' });
      return;
    }
    const g = await guard(req, res);
    if (!g) return;
    const cfg = readChannels();
    const url = String((cfg.channels && cfg.channels.qq && cfg.channels.qq.downloadPageUrl) ? cfg.channels.qq.downloadPageUrl : '');
    if (!url) {
      json(res, 200, { ok: false, code: 'NO_URL', error: '还没配置官方下载页地址', hint: '在 channels.json 的 channels.qq.downloadPageUrl 里填官网地址' });
      return;
    }
    try {
      const cp = await import('node:child_process');
      const child = cp.spawn('cmd.exe', ['/c', 'start', '""', url], { detached: true, stdio: 'ignore', windowsHide: true });
      child.unref();
      json(res, 200, { ok: true, url });
    } catch (error) {
      json(res, 500, { ok: false, code: 'OPEN_FAILED', error: String(error ? error.message : error), hint: '' });
    }
  }

/** POST /qq/snowluma-login → 一键启动 SnowLuma，等扫码登录，自动读配置并绑定 QQ。 */
  async function onQqSnowlumaLogin(req, res) {
    if (req.method !== 'POST') {
      json(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', error: '只支持 POST', hint: '' });
      return;
    }
    const g = await guard(req, res);
    if (!g) return;
    const script = path.join(HERE, 'douyin-send', 'snowluma-login.mjs');
    if (!fs.existsSync(script)) {
      json(res, 500, { ok: false, code: 'NO_LOGIN_SCRIPT', error: '包内置登录脚本缺失', hint: '重新安装 dsh-channels 插件' });
      return;
    }
    const r = await runDouyinScript(script, '', 360000);
    if (!r.ok) {
      json(res, 200, {
        ok: false,
        code: 'LOGIN_FAILED',
        error: douyinErrorText(r.json, r.error ? r.error : '登录脚本没有返回可解析的 JSON'),
        hint: '确认 C:\\SnowLuma\\launcher.bat 存在；在窗口里扫码登录 QQ',
      });
      return;
    }
    const j = r.json;
    json(res, 200, {
      ok: j.ok === true,
      code: j.ok === true ? 'OK' : 'LOGIN_NOT_DONE',
      uin: String(j.uin ? j.uin : ''),
      httpUrl: String(j.httpUrl ? j.httpUrl : ''),
      wsUrl: String(j.wsUrl ? j.wsUrl : ''),
      written: j.written === true,
      error: j.why ? String(j.why) : '',
      hint: j.ok !== true ? '在 SnowLuma 窗口里扫码登录 QQ；登录后自动生成配置' : '',
    });
  }
  /** POST /douyin/login → 打开可见浏览器让主人登录抖音号，登录完存 cookie 并绑定。 */
  async function onDouyinLogin(req, res) {
    if (req.method !== 'POST') {
      json(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', error: '登录抖音只支持 POST', hint: '' });
      return;
    }
    const g = await qrGate(req, res);
    if (!g) return;
    const cfg = readChannels();
    const script = path.join(HERE, 'douyin-send', 'login-account.mjs');
    if (!fs.existsSync(script)) {
      json(res, 500, { ok: false, code: 'NO_LOGIN_SCRIPT', error: '包内置登录脚本缺失', hint: '重新安装 dsh-channels 插件' });
      return;
    }
    // 这个脚本要等人手动登录，最多等 5 分钟
    const r = await runDouyinScript(script, resolveDouyinHome(cfg), 360000);
    if (!r.ok) {
      json(res, 200, {
        ok: false,
        code: 'LOGIN_FAILED',
        error: douyinErrorText(r.json, r.error ? r.error : '登录脚本没有返回可解析的 JSON'),
        hint: '确认浏览器窗口弹出来了；在窗口里登录抖音后等它自己结束',
      });
      return;
    }
    const j = r.json;
    if (j.ok !== true) {
      json(res, 200, {
        ok: false,
        code: 'LOGIN_NOT_DONE',
        error: douyinErrorText(j, '没等到登录完成'),
        hint: '在弹出的浏览器窗口里登录抖音；登录后脚本会自动存下来并绑定',
      });
      return;
    }
    json(res, 200, {
      ok: true,
      code: 'OK',
      nick: String(j.nick ? j.nick : ''),
      sec_uid: String(j.sec_uid ? j.sec_uid : ''),
      uid: String(j.uid ? j.uid : ''),
      written: j.written === true,
      cookie_saved: j.cookie_saved === true,
    });
  }
  /** POST /douyin/claim → 把当前打开的抖音私信会话对端记为 owner.json。 */
  async function onDouyinClaim(req, res) {
    if (req.method !== 'POST') {
      json(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', error: '认领主人只支持 POST', hint: '' });
      return;
    }
    const g = await qrGate(req, res);
    if (!g) return;
    const body = readJsonBody(await readBody(req));
    if (body.dry === true) {
      json(res, 400, { ok: false, code: 'BAD_ARGUMENT', error: '认领是写操作，不支持 dry 参数', hint: '去掉 dry 再点认领' });
      return;
    }
    const cfg = readChannels();
    const script = path.join(HERE, 'douyin-send', 'claim-owner.mjs');
    if (!fs.existsSync(script)) {
      json(res, 500, { ok: false, code: 'NO_CLAIM_SCRIPT', error: '包内置认领脚本缺失', hint: '重新安装 dsh-channels 插件' });
      return;
    }
    const r = await runDouyinScript(script, resolveDouyinHome(cfg), 90000);
    if (!r.ok) {
      json(res, 200, {
        ok: false,
        code: 'CLAIM_FAILED',
        error: douyinErrorText(r.json, r.error ? r.error : '认领脚本没有返回可解析的 JSON'),
        hint: '先在抖音里点开对方的私信会话，再点「认领当前会话为主人」',
      });
      return;
    }
    const j = r.json;
    if (j.ok !== true) {
      json(res, 200, {
        ok: false,
        code: 'CLAIM_REJECTED',
        error: douyinErrorText(j, '认领失败'),
        hint: '打开要认领的那个人的私信聊天，停在会话页再点一次；认错人会写 owner.json',
      });
      return;
    }
    const ownerFile = path.join(resolveDouyinHome(cfg), 'owner.json');
    let saved = null;
    try { saved = JSON.parse(fs.readFileSync(ownerFile, 'utf8')); } catch { saved = null; }
    json(res, 200, {
      ok: true,
      code: 'CLAIMED',
      nick: String(j.nick ? j.nick : ''),
      sec_uid: String(j.sec_uid ? j.sec_uid : ''),
      savedAt: saved ? String(saved.verified_at ? saved.verified_at : (saved.claimed_at ? saved.claimed_at : '')) : '',
    });
  }

  /* ── 记忆关联 + 情绪（2026-12-03 架构独立化 Phase A）───────────────────── */

  /** 降级日志（进 DSH 日志 [dsh-channels] 行，失败可见）。 */
  function linkLog(msg) {
    try { console.log(`[dsh-channels] ${msg}`); } catch { /* 日志失败不影响主链路 */ }
  }

  /** 关联层实例：开关变化（channels.json 的 memoryV2Enabled）时重建，其余复用。 */
  let memoryV2Instance = null;
  let memoryV2EnabledSeen = null;
  function memV2() {
    const cfg = readChannels();
    const flag = cfg.memoryV2Enabled === true;
    if (memoryV2Instance === null) {
      memoryV2EnabledSeen = flag;
      memoryV2Instance = createMemoryV2Link({ config: cfg, log: linkLog });
      return memoryV2Instance;
    }
    if (flag !== memoryV2EnabledSeen) {
      memoryV2EnabledSeen = flag;
      memoryV2Instance = createMemoryV2Link({ config: cfg, log: linkLog });
    }
    return memoryV2Instance;
  }

  /** GET/POST /memory-v2 —— 「记忆关联」卡的读写端点。开关存本插件 channels.json
   *  顶层 memoryV2Enabled（沿用旧 socialV2.memoryV2.enabled 的语义）。 */
  async function onMemoryV2(req, res) {
    if (req.method === 'GET') {
      if ((await guard(req, res, false)) === false) return;
      try {
        const cfg = readChannels();
        const block = (cfg && typeof cfg.memoryV2 === 'object' && cfg.memoryV2 !== null && !Array.isArray(cfg.memoryV2)) ? cfg.memoryV2 : {};
        const customPath = typeof block.v2ModulePath === 'string' ? block.v2ModulePath.trim() : '';
        const modulePath = customPath ? customPath : defaultV2ModulePath();
        let moduleFound = false;
        try { moduleFound = fs.existsSync(modulePath); } catch { moduleFound = false; }
        let stats = null;
        if (cfg.memoryV2Enabled === true) {
          try { stats = await memV2().v2Stats(); } catch { stats = null; }
        }
        json(res, 200, {
          ok: true,
          enabled: cfg.memoryV2Enabled === true,
          module: maskPathIn(modulePath),
          moduleFound,
          v2Stats: stats,
          note: cfg.memoryV2Enabled === true
            ? '已开启：宿主重启后桥接回调即可拿到记忆上下文'
            : '已关闭：开启后聊天会按关键词自动召回 memory-v2 相关记忆',
        });
        return;
      } catch (error) {
        json(res, 500, { ok: false, code: 'MEMORY_V2_READ', error: `读 memory-v2 配置失败：${String(error ? error.message : error)}`, hint: '检查 channels.json 是否可读，然后重试' });
        return;
      }
    }
    if (req.method !== 'POST') {
      json(res, 405, { ok: false, code: 'MEMORY_V2_METHOD', error: '只支持 GET / POST', hint: 'GET 读状态；POST 传 { action: set, enabled: true|false }' });
      return;
    }
    if ((await guard(req, res)) === false) return;
    let body = {};
    try {
      body = JSON.parse((await readBody(req)) || '{}');
    } catch {
      json(res, 400, { ok: false, code: 'MEMORY_V2_BODY', error: '请求体不是合法 JSON', hint: 'POST /memory-v2 传 JSON：{ action: set, enabled: true }' });
      return;
    }
    const bodyObj = (body && typeof body === 'object' && !Array.isArray(body)) ? body : {};
    const action = typeof bodyObj.action === 'string' ? bodyObj.action : '';
    if (action !== 'set') {
      json(res, 400, { ok: false, code: 'MEMORY_V2_ACTION', error: `不支持的动作：${action === '' ? '（空）' : action}`, hint: '可用动作：set（传 enabled 布尔）' });
      return;
    }
    if (typeof bodyObj.enabled !== 'boolean') {
      json(res, 400, { ok: false, code: 'MEMORY_V2_ENABLED', error: 'enabled 必须是布尔', hint: '传 { action: set, enabled: true } 或 false' });
      return;
    }
    try {
      const current = readChannels();
      const saved = writeChannels({ ...current, memoryV2Enabled: bodyObj.enabled });
      if (!saved.ok) {
        json(res, 500, { ok: false, code: saved.code ? saved.code : 'MEMORY_V2_SET', error: `保存 memory-v2 开关失败：${saved.error ? saved.error : '写 channels.json 失败'}`, hint: saved.hint ? saved.hint : '检查 ~/.dsh/surfcore 目录权限' });
        return;
      }
      // 开启时补跑人格关键层写入（keyGet 判重；失败只进日志，不拦开关保存）。
      // 2026-12-07：同时把派发口径规则正文写进 persona:dispatch-rule（prompt 只挂短引用）。
      let persona = null;
      if (bodyObj.enabled === true) {
        try { persona = await memV2().ensurePersonaKeysOnce({ dispatchRuleText: DISPATCH_MARKER_INSTRUCTION }); } catch { persona = null; }
      }
      json(res, 200, {
        ok: true,
        enabled: bodyObj.enabled,
        persona,
        note: bodyObj.enabled
          ? '已开启：宿主重启后桥接回调即可拿到记忆上下文；人格稳定内容已尝试写入加密关键层'
          : '已关闭：桥接回调拿不到记忆上下文（安全降级，不影响正常聊天）',
      });
      return;
    } catch (error) {
      json(res, 500, { ok: false, code: 'MEMORY_V2_SET', error: `保存 memory-v2 开关失败：${String(error ? error.message : error)}`, hint: '检查 ~/.dsh/surfcore 目录权限，然后重试' });
      return;
    }
  }

  /**
   * GET /mood-dist —— 心情分布（心情页签用，2026-12-08）。
   * 聚合 memory-v2 心境层：各心情出现次数、平均强度、最近若干条。
   */
  async function onMoodDist(req, res) {
    if (req.method !== 'GET') { json(res, 405, { ok: false, code: 'MOODDIST_METHOD', error: '只支持 GET' }); return; }
    if ((await guard(req, res, false)) === false) return;
    try {
      const fsMod = await import('node:fs');
      const pathMod = await import('node:path');
      const osMod = await import('node:os');
      const dshHome = process.env.DSH_HOME || pathMod.join(osMod.homedir(), '.dsh');
      const mp = pathMod.join(dshHome, 'memory-v2', 'mood.jsonl');
      if (!fsMod.existsSync(mp)) { json(res, 200, { ok: true, total: 0, dist: [], recent: [] }); return; }
      const rows = fsMod.readFileSync(mp, 'utf8').split('\n').filter(Boolean);
      const agg = new Map();
      const all = [];
      for (const line of rows) {
        try {
          const o = JSON.parse(line);
          const m = String(o.mood || '').trim();
          if (m === '') continue;
          const it = Number(o.intensity);
          const one = { mood: m, intensity: Number.isFinite(it) ? it : null, createdAt: o.createdAt || 0, text: String(o.text || '').slice(0, 120) };
          all.push(one);
          const cur = agg.get(m) || { mood: m, count: 0, sum: 0, n: 0 };
          cur.count += 1;
          if (Number.isFinite(it)) { cur.sum += it; cur.n += 1; }
          agg.set(m, cur);
        } catch {}
      }
      const dist = Array.from(agg.values()).map((x) => ({ mood: x.mood, count: x.count, avgIntensity: x.n > 0 ? Math.round((x.sum / x.n) * 100) / 100 : null })).sort((a, b) => b.count - a.count);
      all.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
      // 当前心情 = 心境层最新一条（2026-12-08：channel 的 emotion 状态可能为空，以记忆里的实际心情为准）
      const latest = all.length ? all[0] : null;
      json(res, 200, { ok: true, total: all.length, dist: dist.slice(0, 30), recent: all.slice(0, 15), latest });
    } catch (error) {
      json(res, 500, { ok: false, code: 'MOODDIST_READ', error: '读心情分布失败：' + String(error && error.message ? error.message : error) });
    }
  }

  /**
   * GET /memory-stats —— 记忆分布（记忆页签用）。
   */
  async function onMemoryStats(req, res) {
    if (req.method !== 'GET') { json(res, 405, { ok: false, code: 'MEMSTAT_METHOD', error: '只支持 GET' }); return; }
    if ((await guard(req, res, false)) === false) return;
    try {
      const inst = await memV2();
      const raw = await inst.rawV2();
      if (!raw || !raw.instance) { json(res, 500, { ok: false, code: 'MEMSTAT_UNAVAILABLE', error: '记忆内核不可用' }); return; }
      const s = raw.instance.stats();
      json(res, 200, { ok: true, count: s.count, mood: s.mood, dir: maskPathIn(String(s.dir || '')) });
    } catch (error) {
      json(res, 500, { ok: false, code: 'MEMSTAT_READ', error: '读记忆分布失败：' + String(error && error.message ? error.message : error) });
    }
  }

  /**
   * GET /memory-search?q= —— 记忆检索（记忆页签用）。
   */
  async function onMemorySearch(req, res) {
    if (req.method !== 'GET') { json(res, 405, { ok: false, code: 'MEMSEARCH_METHOD', error: '只支持 GET' }); return; }
    if ((await guard(req, res, false)) === false) return;
    try {
      const u = new URL(req.url, 'http://127.0.0.1');
      const q = String(u.searchParams.get('q') || '').trim();
      if (q === '') { json(res, 400, { ok: false, code: 'MEMSEARCH_Q', error: '缺少查询词 q' }); return; }
      const inst = await memV2();
      const raw = await inst.rawV2();
      if (!raw || !raw.instance) { json(res, 500, { ok: false, code: 'MEMSEARCH_UNAVAILABLE', error: '记忆内核不可用' }); return; }
      const r = raw.instance.recall(q, { topN: 8 });
      const hits = (r.candidates || []).filter((x) => x && !x.encrypted).slice(0, 8).map((c) => ({ domain: c.domain, tier: c.tier, score: c.score, text: c.text }));
      json(res, 200, { ok: true, hits });
    } catch (error) {
      json(res, 500, { ok: false, code: 'MEMSEARCH_READ', error: '检索失败：' + String(error && error.message ? error.message : error) });
    }
  }

  /**
   * POST /diary/run —— 立即跑一次日记提炼（2026-12-08，测试/手动补写用）。
   */
  async function onDiaryRun(req, res) {
    if (req.method !== 'POST') { json(res, 405, { ok: false, code: 'DIARYRUN_METHOD', error: '只支持 POST' }); return; }
    if ((await guard(req, res)) === false) return;
    try {
      const mod = await import('./diary-auto.js');
      const r = await mod.runDiaryTick({ log: (m) => { try { linkLog(m); } catch (e) {} } });
      json(res, 200, { ok: r.ok === true, result: r });
    } catch (error) {
      json(res, 500, { ok: false, code: 'DIARYRUN', error: '日记提炼失败：' + String(error && error.message ? error.message : error) });
    }
  }

  /**
   * POST /tts/synthesize —— 语音合成直通（2026-12-08，绕宿主网关 /api/* 保留）。
   * shim（voxd-bridge-shim）调它拿 wav；鉴权同其他端点。
   */
  async function onTtsSynthesize(req, res) {
    if (req.method !== 'POST') { json(res, 405, { ok: false, code: 'TTS_METHOD', error: '只支持 POST' }); return; }
    // 合成是只读操作（不改配置/不外发），走回环+同源即可，不要求主人会话闸门——shim 也要调它。
    if (isLoopback && isLoopback(req) !== true) { json(res, 403, { ok: false, code: 'NOT_LOOPBACK', error: '只接受本机回环访问' }); return; }
    if (sameOriginFn && sameOriginFn(req) !== true) { json(res, 403, { ok: false, code: 'CROSS_SITE', error: '跨站请求被拒绝' }); return; }
    let body = {};
    try { body = JSON.parse((await readBody(req)) || '{}'); } catch {
      json(res, 400, { ok: false, code: 'TTS_BODY', error: '请求体不是合法 JSON' });
      return;
    }
    const text = String(body.text === undefined ? '' : body.text).trim();
    if (text === '') { json(res, 400, { ok: false, code: 'TTS_EMPTY', error: 'text 不能为空' }); return; }
    try {
      const cfg = readChannels();
      const voiceCfg = (cfg && typeof cfg.voice === 'object' && cfg.voice !== null) ? cfg.voice : {};
      const character = String(body.character || voiceCfg.character || '');
      const instructions = String(body.instructions || '');
      // 2026-12-09 修死循环：shim(8765) → 本端点 → voice.synthesize(localUrl=8765) → shim → …
      // 本端点是 shim 的后端，绝不能再走 voice.synthesize（local 路由就是 shim）。
      // 真引擎是 dsh-voice-say 插件（Breeze TTS 2 exe 直跑），挂在宿主 /api/voice-say/render；
      // 用会话 cookie 转调它（同宿主内环，合法凭证链与 shim→这里完全一致）。
      const dshBase = String(process.env.DSH_WEB_URL ? process.env.DSH_WEB_URL : '').replace(/\/+$/, '');
      if (!dshBase) {
        json(res, 500, { ok: false, code: 'TTS_NO_DSH', error: '拿不到宿主地址（DSH_WEB_URL 未注入）', hint: '重启 DSH 后再试' });
        return;
      }
      let authCookie = '';
      try { authCookie = mintSessionCookie(dshBase, readSessionSecret()); } catch {}
      const renderRes = await fetch(dshBase + '/api/voice-say/render', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(authCookie ? { cookie: authCookie } : {}) },
        // 2026-12-09 修：QQ 语音必须原样念主会话的话，不让「读音导演」另起会话改写。
        body: JSON.stringify({ text, character, instructions, direct: false }),
        signal: AbortSignal.timeout(Number(voiceCfg.timeoutMs) > 0 ? Number(voiceCfg.timeoutMs) : 60000),
      });
      // 引擎返回 JSON {ok,file,url}（文件在引擎侧缓存），再用 cookie 取 /audio 音频字节。
      const rj = await renderRes.json().catch(() => null);
      if (renderRes.ok !== true || !rj || rj.ok !== true || !rj.file) {
        const detail = rj && (rj.error || rj.detail) ? String(rj.error || rj.detail) : ('HTTP ' + renderRes.status);
        json(res, 502, { ok: false, code: 'TTS_FAILED', error: '引擎合成失败：' + detail.slice(0, 200) });
        return;
      }
      const audioUrl = dshBase + '/api/voice-say/audio?name=' + encodeURIComponent(String(rj.file).replace(/\\/g, '/').split('/').pop());
      const audioRes = await fetch(audioUrl, { headers: authCookie ? { cookie: authCookie } : {}, signal: AbortSignal.timeout(30000) });
      const ct2 = String(audioRes.headers.get('content-type') || '');
      if (audioRes.ok !== true) {
        json(res, 502, { ok: false, code: 'TTS_FAILED', error: '取音频失败：HTTP ' + audioRes.status });
        return;
      }
      const buf = Buffer.from(await audioRes.arrayBuffer());
      if (buf.length <= 44) {
        json(res, 502, { ok: false, code: 'TTS_EMPTY_AUDIO', error: '引擎返回了空音频' });
        return;
      }
      res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': buf.length });
      res.end(buf);
    } catch (error) {
      json(res, 500, { ok: false, code: 'TTS_ERROR', error: '合成异常：' + String(error && error.message ? error.message : error) });
    }
  }

  /**
   * GET /diary —— 日记列表（2026-12-08 加页签用）。
   * 从 memory-v2 emotional 各层读 source 含 soul:diary / soul-migrate:diary 的条目，按日期倒序。
   */
  async function onDiary(req, res) {
    if (req.method !== 'GET') { json(res, 405, { ok: false, code: 'DIARY_METHOD', error: '只支持 GET' }); return; }
    if ((await guard(req, res, false)) === false) return;
    try {
      const fsMod = await import('node:fs');
      const pathMod = await import('node:path');
      const osMod = await import('node:os');
      const dshHome = process.env.DSH_HOME || pathMod.join(osMod.homedir(), '.dsh');
      const md = pathMod.join(dshHome, 'memory-v2', 'emotional');
      const items = [];
      const tiers = ['long', 'surface', 'shallow', 'short', 'deep'];
      for (const t of tiers) {
        const p = pathMod.join(md, t + '.jsonl');
        if (!fsMod.existsSync(p)) continue;
        const rows = fsMod.readFileSync(p, 'utf8').split('\n').filter(Boolean);
        for (const line of rows) {
          try {
            const o = JSON.parse(line);
            const s = String(o.source || '');
            if (!/soul(-migrate)?:diary:/.test(s)) continue;
            const date = s.replace(/^soul(-migrate)?:diary:/, '').replace(/#.*$/, '');
            items.push({ date, tier: t, text: String(o.text || '').slice(0, 4000), createdAt: o.createdAt });
          } catch {}
        }
      }
      items.sort((a, b) => String(b.date).localeCompare(String(a.date)));
      json(res, 200, { ok: true, count: items.length, items: items.slice(0, 60) });
    } catch (error) {
      json(res, 500, { ok: false, code: 'DIARY_READ', error: '读日记失败：' + String(error && error.message ? error.message : error) });
    }
  }

  /**
   * GET/POST /memory-v2/aiscope —— 记忆筛选模型配置（2026-12-08 从 V2 星图页搬来）。
   * 读写 ~/.dsh/memory-tiers/config.json 的 aiScope 段，与 V2 内核共用同一份配置；
   * 关掉 V2 插件后由本端点提供设置能力。
   */
  async function onMemoryV2AiScope(req, res) {
    if ((await guard(req, res, req.method === 'GET')) === false) return;
    const cfgPath = path.join(DSH_HOME, 'memory-tiers', 'config.json');
    const defaults = { enabled: false, mode: 'session', apis: [], selectedApi: '', fallbackKeyword: true, confidence: 0.6 };
    const readScope = () => {
      try {
        const c = JSON.parse(fs.readFileSync(cfgPath, 'utf8').replace(/^\uFEFF/, ''));
        const s = (c && typeof c.aiScope === 'object' && c.aiScope !== null) ? c.aiScope : {};
        const out = { ...defaults, ...s };
        out.apis = Array.isArray(s.apis) ? s.apis : [];
        // 脱敏 key 只回是否已填
        out.apis = out.apis.map((a) => ({ name: a.name, base: a.base, model: a.model, hasKey: !!a.key }));
        return out;
      } catch { return { ...defaults }; }
    };
    if (req.method === 'GET') {
      json(res, 200, { ok: true, scope: readScope() });
      return;
    }
    if (req.method !== 'POST') {
      json(res, 405, { ok: false, code: 'AISCOPE_METHOD', error: '只支持 GET / POST' });
      return;
    }
    let body = {};
    try { body = JSON.parse((await readBody(req)) || '{}'); } catch {
      json(res, 400, { ok: false, code: 'AISCOPE_BODY', error: '请求体不是合法 JSON' });
      return;
    }
    try {
      const raw = fs.readFileSync(cfgPath, 'utf8');
      const hasBom = raw.charCodeAt(0) === 0xFEFF;
      const cfg = JSON.parse(raw.replace(/^\uFEFF/, ''));
      const cur = { ...defaults, ...(cfg.aiScope || {}) };
      const next = { ...cur };
      for (const k of ['enabled', 'mode', 'selectedApi', 'fallbackKeyword', 'confidence']) {
        if (body[k] !== undefined) next[k] = body[k];
      }
      if (Array.isArray(body.apis)) {
        next.apis = body.apis.map((a) => {
          const item = { name: String(a.name || ''), base: String(a.base || ''), model: String(a.model || '') };
          // hasKey 且未传新 key → 保留旧 key
          const old = (cur.apis || []).find((x) => x && x.name === item.name);
          if (a.key) item.key = String(a.key);
          else if (old && old.key) item.key = old.key;
          return item;
        }).filter((a) => a.name && a.base);
      }
      cfg.aiScope = next;
      fs.writeFileSync(cfgPath, (hasBom ? '\uFEFF' : '') + JSON.stringify(cfg, null, 2), 'utf8');
      json(res, 200, { ok: true, scope: readScope(), note: '记忆筛选模型配置已保存' });
    } catch (error) {
      json(res, 500, { ok: false, code: 'AISCOPE_SAVE', error: '保存失败：' + String(error && error.message ? error.message : error) });
    }
  }

  /** POST /memory-v2/context —— surfcore 桥接运行时回调（鉴权同其他端点）。
   *  返回 { ok, context }：context 为要注入的上下文块字符串；关闭/空文本/召回空都给 ''。 */
  async function onMemoryV2Context(req, res) {
    if (req.method !== 'POST') {
      json(res, 405, { ok: false, code: 'MEMORY_V2_CONTEXT_METHOD', error: '只支持 POST', hint: 'POST /memory-v2/context 传 JSON：{ text, key, sessionId }' });
      return;
    }
    if ((await guard(req, res)) === false) return;
    let body = {};
    try {
      body = JSON.parse((await readBody(req)) || '{}');
    } catch {
      json(res, 400, { ok: false, code: 'MEMORY_V2_CONTEXT_BODY', error: '请求体不是合法 JSON', hint: 'POST /memory-v2/context 传 JSON：{ text, key, sessionId }' });
      return;
    }
    const text = typeof body.text === 'string' ? body.text : '';
    if (!text.trim()) {
      json(res, 200, { ok: true, context: '', reason: 'empty-text' });
      return;
    }
    const inst = memV2();
    if (inst.enabled !== true) {
      json(res, 200, { ok: true, context: '', enabled: false, reason: 'disabled' });
      return;
    }
    try {
      // 人格关键层：宿主进程内只补跑一次（keyGet 判重）；失败不影响本次上下文。
      // 2026-12-07：派发口径规则正文一并写入 persona:dispatch-rule（谁先跑到谁写）。
      try { await inst.ensurePersonaKeysOnce({ dispatchRuleText: DISPATCH_MARKER_INSTRUCTION }); } catch { /* 降级不拦上下文 */ }
      const context = await inst.buildContext({ text, key: typeof body.key === 'string' ? body.key : '', sessionId: typeof body.sessionId === 'string' ? body.sessionId : '' });
      json(res, 200, { ok: true, context, enabled: true });
      return;
    } catch (error) {
      // 召回失败对桥接表现为「无上下文」，但日志要留下原因（失败可见）。
      linkLog(`⚠️ /memory-v2/context 召回失败，返回空上下文：${String(error ? error.message : error).slice(0, 160)}`);
      json(res, 200, { ok: true, context: '', enabled: true, reason: 'recall-failed' });
      return;
    }
  }

  /** POST /memory-v2/remember —— surfcore 桥接运行时回调：写 emotional/shallow + 心境层。
   *  返回 { ok, saved }：节流 / 关闭 / 敏感词 / 空文本都是 saved=false（不是错误）。 */
  async function onMemoryV2Remember(req, res) {
    if (req.method !== 'POST') {
      json(res, 405, { ok: false, code: 'MEMORY_V2_REMEMBER_METHOD', error: '只支持 POST', hint: 'POST /memory-v2/remember 传 JSON：{ text, mood, intensity, sessionId }' });
      return;
    }
    if ((await guard(req, res)) === false) return;
    let body = {};
    try {
      body = JSON.parse((await readBody(req)) || '{}');
    } catch {
      json(res, 400, { ok: false, code: 'MEMORY_V2_REMEMBER_BODY', error: '请求体不是合法 JSON', hint: 'POST /memory-v2/remember 传 JSON：{ text, mood, intensity, sessionId }' });
      return;
    }
    const text = typeof body.text === 'string' ? body.text : '';
    if (!text.trim()) {
      json(res, 200, { ok: true, saved: false, reason: 'empty-text' });
      return;
    }
    const inst = memV2();
    if (inst.enabled !== true) {
      json(res, 200, { ok: true, saved: false, reason: 'disabled' });
      return;
    }
    try {
      const saved = await inst.rememberChat({
        text,
        mood: body.mood,
        intensity: body.intensity,
        sessionId: typeof body.sessionId === 'string' ? body.sessionId : '',
      });
      json(res, 200, { ok: true, saved: saved === true });
      return;
    } catch (error) {
      linkLog(`⚠️ /memory-v2/remember 写入失败：${String(error ? error.message : error).slice(0, 160)}`);
      json(res, 200, { ok: true, saved: false, reason: 'write-failed' });
      return;
    }
  }

  /** GET/POST /emotion —— 「当前情绪」卡的读写端点（数据在本插件 channels-emotion.json）。
   *  POST 语义沿用旧 /dsh-surfcore/api/emotion：action set / clear；额外接受 source
   *  （桥接 auto-turn 推送传 source: auto-turn，设置页不传按 manual 处理）。 */
  async function onEmotion(req, res) {
    if (req.method === 'GET') {
      if ((await guard(req, res, false)) === false) return;
      try {
        const cur = currentEmotion();
        // 只回 styleId（不返回 instructions 文案）：风格表在本包 lib/voice.js，前端自己查文案。
        const styleId = cur ? moodToStyleId(cur.mood) : '';
        json(res, 200, {
          ok: true,
          current: cur,
          history: emotionHistory(10),
          knownMoods: knownMoods(),
          styleId,
          file: maskPathIn(EMOTION_FILE),
        });
        return;
      } catch (error) {
        json(res, 500, { ok: false, code: 'EMOTION_READ', error: `读情绪状态失败：${String(error ? error.message : error)}`, hint: '看 DSH 日志 [dsh-channels] 行；不影响语音功能本体' });
        return;
      }
    }
    if (req.method !== 'POST') {
      json(res, 405, { ok: false, code: 'EMOTION_METHOD', error: '只支持 GET / POST', hint: 'GET 读当前情绪；POST set/clear' });
      return;
    }
    if ((await guard(req, res)) === false) return;
    let body = {};
    try {
      body = JSON.parse((await readBody(req)) || '{}');
    } catch {
      json(res, 400, { ok: false, code: 'EMOTION_BODY', error: '请求体不是合法 JSON', hint: 'POST /emotion 传 JSON：{ action: set, mood } 或 { action: clear }' });
      return;
    }
    const action = typeof body.action === 'string' ? body.action : '';
    if (action === 'clear') {
      try {
        clearEmotion();
        json(res, 200, { ok: true, action, note: '已清空当前情绪，恢复自动跟随（下次 AI 回复结束会重新推断）' });
        return;
      } catch (error) {
        json(res, 500, { ok: false, code: 'EMOTION_CLEAR', error: `清空失败：${String(error ? error.message : error)}`, hint: '检查 channels-emotion.json 所在目录的写权限' });
        return;
      }
    }
    if (action !== 'set') {
      json(res, 400, { ok: false, code: 'EMOTION_ACTION', error: `不支持的动作：${action === '' ? '（空）' : action}`, hint: '可用动作：set / clear' });
      return;
    }
    try {
      const r = recordEmotion({
        mood: body.mood,
        intensity: body.intensity,
        text: body.text,
        source: body.source === 'auto-turn' ? 'auto-turn' : 'manual',
      });
      json(res, 200, { ok: true, action, current: r.entry });
      return;
    } catch (error) {
      json(res, 400, { ok: false, code: error && error.code ? error.code : 'EMOTION_SET', error: `设置失败：${String(error ? error.message : error)}`, hint: 'mood 是中文情绪词（如 开心 / 疲惫 / 傲娇）；intensity 0~1 可选' });
      return;
    }
  }

  /* ── 任务派发（2026-12-03 架构独立化 Phase C）────────────────────────────
   * 引擎与绑定数据都在本插件（lib/task-dispatch.js + lib/dispatch-service.js，
   * 绑定落在 channels.json 顶层 bindings）。surfcore 桥接经 POST try-dispatch
   * 走判定链；设置页两张卡（通道卡 / 全局卡）读写这里的绑定。 */

  /** 会话清单 → 工作区清单（按目录去重，附该目录下的会话数，按路径排序）。 */
  function dispatchPathKey(value) {
    return String(value === undefined ? '' : value).trim().toLowerCase().replace(/\\/g, '/').replace(/\/+$/, '');
  }

  function dispatchSessionCwd(item) {
    const fromCwd = typeof item?.cwd === 'string' ? item.cwd.trim() : '';
    if (fromCwd !== '') return fromCwd;
    const values = plainObjectOf(item?.projections) ? (plainObjectOf(item.projections.values) ? item.projections.values : {}) : {};
    return typeof values.workingDirectory === 'string' ? values.workingDirectory.trim() : '';
  }

  function dispatchWorkspacesFrom(items) {
    const byKey = new Map();
    for (const item of items) {
      const cwd = dispatchSessionCwd(item);
      if (cwd === '') continue;
      const key = dispatchPathKey(cwd);
      if (key === '') continue;
      const hit = byKey.get(key);
      if (hit === undefined) byKey.set(key, { path: cwd, sessionCount: 1 });
      else hit.sessionCount += 1;
    }
    const out = Array.from(byKey.values());
    out.sort((a, b) => {
      const left = dispatchPathKey(a.path);
      const right = dispatchPathKey(b.path);
      if (left < right) return -1;
      if (left > right) return 1;
      return 0;
    });
    return out;
  }

  const DISPATCH_SESSION_LIMIT = 300;

  function dispatchSessionTitle(item) {
    const values = plainObjectOf(item?.projections) ? (plainObjectOf(item.projections.values) ? item.projections.values : {}) : {};
    const title = typeof values.title === 'string' ? values.title.trim() : '';
    if (title !== '') return title.slice(0, 120);
    return '未命名会话';
  }

  function dispatchSessionsFrom(items) {
    const out = [];
    for (const item of items) {
      const sessionId = typeof item?.sessionId === 'string' ? item.sessionId.trim() : '';
      if (sessionId === '') continue;
      const updatedAt = Number(item?.updatedAt);
      out.push({
        sessionId,
        title: dispatchSessionTitle(item),
        cwd: dispatchSessionCwd(item),
        updatedAt: Number.isFinite(updatedAt) ? updatedAt : 0,
        running: item?.running === true,
      });
    }
    out.sort((a, b) => b.updatedAt - a.updatedAt);
    return out.slice(0, DISPATCH_SESSION_LIMIT);
  }

  function plainObjectOf(value) {
    if (value === null) return false;
    if (typeof value !== 'object') return false;
    if (Array.isArray(value)) return false;
    return true;
  }

  /** 绑定 patch 写盘（scope=channel / global，part 语义与旧 surfcore 端点一致）。
   *  返回落盘后的那一项；失败抛错（调用方包 500）。 */
  function writeDispatchBindingPatch({ scope, channel, part, patch, setEnabled }) {
    const current = readChannels();
    const bindings = normalizeBindings(current.bindings);
    const patchObj = plainObjectOf(patch) ? patch : {};
    if (scope === 'global') {
      const knownPart = part === 'chat' ? 'chat' : (part === 'work' ? 'work' : (part === 'both' ? 'both' : ''));
      const scopePatch = {};
      if (typeof patchObj.workspacePath === 'string') scopePatch.workspacePath = patchObj.workspacePath.trim();
      if (typeof patchObj.workspaceId === 'string') scopePatch.workspaceId = patchObj.workspaceId.trim();
      if (typeof patchObj.sessionId === 'string') scopePatch.sessionId = patchObj.sessionId.trim();
      // 会话复用策略（2026-12-04）：'always-new' = 每次派发都新建；'reuse' = 优先复用最近会话。
      if (typeof patchObj.sessionReuse === 'string') scopePatch.sessionReuse = patchObj.sessionReuse.trim();
      const touchChat = knownPart === 'chat' ? true : (knownPart === 'both' ? true : false);
      const touchWork = knownPart === 'work' ? true : (knownPart === 'both' ? true : (knownPart === '' ? true : false));
      if (knownPart !== 'both') {
        if (touchChat === true) bindings.global.chat = { ...bindings.global.chat, ...scopePatch };
        if (touchWork === true) bindings.global.work = { ...bindings.global.work, ...scopePatch };
      } else {
        bindings.global.chat = { ...bindings.global.chat, ...scopePatch };
        bindings.global.work = { ...bindings.global.work, ...scopePatch };
      }
      if (typeof setEnabled === 'boolean') bindings.global.enabled = setEnabled;
    } else {
      const one = plainObjectOf(bindings[channel]) ? bindings[channel] : {};
      const next = { ...one };
      if (typeof patchObj.workspacePath === 'string') next.workspacePath = patchObj.workspacePath.trim();
      if (typeof patchObj.workspaceId === 'string') next.workspaceId = patchObj.workspaceId.trim();
      if (typeof patchObj.sessionId === 'string') next.sessionId = patchObj.sessionId.trim();
      if (typeof patchObj.sessionReuse === 'string') next.sessionReuse = patchObj.sessionReuse.trim();
      if (typeof patchObj.dispatchEnabled === 'boolean') next.dispatchEnabled = patchObj.dispatchEnabled;
      bindings[channel] = next;
    }
    const saved = writeChannels({ ...current, bindings });
    if (saved.ok !== true) {
      throw new Error(String(saved.error === undefined ? '写 channels.json 失败' : saved.error));
    }
    const after = normalizeBindings(readChannels().bindings);
    if (scope === 'global') return after.global;
    return after[channel];
  }

  async function onDispatch(req, res) {
    if (req.method === 'GET') {
      if ((await guard(req, res, false)) === false) return;
      const svc = await getDispatchService(linkLog);
      if (!svc) {
        json(res, 500, { ok: false, code: 'DISPATCH_SERVICE', error: '派发服务还没就绪', hint: '看 DSH 日志 [dsh-channels] 行，稍后刷新本页重试' });
        return;
      }
      const view = svc.bindingsView();
      const listed = await svc.listSessions();
      const items = listed.ok === true ? listed.items : [];
      const payload = {
        ok: true,
        bindings: { qq: view.qq, bili: view.bili, douyin: view.douyin },
        global: view.global,
        tasks: svc.dispatcher.list(),
        workspaces: dispatchWorkspacesFrom(items),
        sessions: dispatchSessionsFrom(items),
      };
      if (listed.ok !== true) {
        payload.listError = {
          code: 'DISPATCH_LIST',
          error: '读不到 DSH 会话清单，工作区/会话下拉暂时是空的',
          hint: listed.error,
        };
      }
      json(res, 200, payload);
      return;
    }
    if (req.method !== 'POST') {
      json(res, 405, { ok: false, code: 'DISPATCH_METHOD', error: '只支持 GET / POST', hint: 'GET 读绑定与可选清单；POST 传 { action: set-binding | reset-binding | try-dispatch | poll }' });
      return;
    }
    if ((await guard(req, res)) === false) return;
    let body = {};
    try {
      const rawBody = await readBody(req);
      body = JSON.parse(rawBody === '' ? '{}' : rawBody);
    } catch {
      json(res, 400, { ok: false, code: 'DISPATCH_BODY', error: '请求体不是合法 JSON', hint: 'POST /dispatch 传 JSON：{ action, ... }' });
      return;
    }
    const bodyObj = plainObjectOf(body) ? body : {};
    const action = typeof bodyObj.action === 'string' ? bodyObj.action : '';
    const channel = typeof bodyObj.channel === 'string' ? bodyObj.channel : '';
    const rawScope = typeof bodyObj.scope === 'string' ? bodyObj.scope : '';
    const scope = rawScope === 'global' ? 'global' : 'channel';
    if (scope !== 'global') {
      if (['qq', 'bili', 'douyin'].includes(channel) === false) {
        json(res, 400, { ok: false, code: 'DISPATCH_CHANNEL', error: `不支持的通道：${channel === '' ? '（空）' : channel}`, hint: '可用通道：qq / bili / douyin；或传 scope: global 绑定全局' });
        return;
      }
    }
    const svc = await getDispatchService(linkLog);
    if (!svc) {
      json(res, 500, { ok: false, code: 'DISPATCH_SERVICE', error: '派发服务还没就绪', hint: '看 DSH 日志 [dsh-channels] 行，稍后重试' });
      return;
    }
    if (action === 'reset-binding') {
      const part = typeof bodyObj.part === 'string' ? bodyObj.part : '';
      try {
        if (scope === 'global') {
          const knownPart = part === 'chat' ? 'chat' : (part === 'work' ? 'work' : '');
          if (knownPart === '') {
            // 不带 part：两段会话都清（保留工作区路径 + enabled）。
            const binding = writeDispatchBindingPatch({ scope, channel, part: 'both', patch: { workspaceId: '', sessionId: '' } });
            json(res, 200, { ok: true, scope, channel, part: 'both', binding });
            return;
          }
          const binding = writeDispatchBindingPatch({ scope, channel, part: knownPart, patch: { workspaceId: '', sessionId: '' } });
          json(res, 200, { ok: true, scope, channel, part: knownPart, binding });
          return;
        }
        const binding = writeDispatchBindingPatch({ scope, channel, part: '', patch: { workspaceId: '', sessionId: '' } });
        json(res, 200, { ok: true, scope, channel, binding });
        return;
      } catch (error) {
        json(res, 500, { ok: false, code: 'DISPATCH_RESET', error: `重置绑定失败：${String(error === undefined ? '' : (error.message === undefined ? error : error.message))}`, hint: '检查 channels.json 是否可写，然后重试' });
        return;
      }
    }
    if (action === 'set-binding') {
      const patchObj = plainObjectOf(bodyObj.patch) ? bodyObj.patch : {};
      const part = typeof bodyObj.part === 'string' ? bodyObj.part : '';
      let writable = false;
      if (typeof patchObj.workspacePath === 'string') writable = true;
      if (typeof patchObj.workspaceId === 'string') writable = true;
      if (typeof patchObj.sessionId === 'string') writable = true;
      if (typeof patchObj.sessionReuse === 'string') writable = true;
      if (typeof patchObj.dispatchEnabled === 'boolean') writable = true;
      if (typeof patchObj.enabled === 'boolean') writable = true;
      if (writable === false) {
        json(res, 400, { ok: false, code: 'DISPATCH_PATCH', error: 'patch 里没有可写的字段', hint: '可写字段：workspacePath / workspaceId / sessionId / sessionReuse（字符串）、dispatchEnabled（布尔，通道）/ enabled（布尔，全局）' });
        return;
      }
      if (scope === 'global') {
        const hasEnabled = typeof patchObj.enabled === 'boolean';
        const knownPart = part === 'chat' ? 'chat' : (part === 'work' ? 'work' : '');
        if (knownPart === '') {
          if (hasEnabled === false) {
            json(res, 400, { ok: false, code: 'DISPATCH_PART', error: '全局绑定必须指定 part：chat（对话工作区）或 work（工作工作区）', hint: 'body 传 { action: set-binding, scope: global, part: chat|work, patch: {…} }；只改开关时 patch 里带 enabled 即可不带 part' });
            return;
          }
        }
        // 指定会话时把工作区对齐到该会话所在目录（patch 里没显式给 workspacePath 才补）。
        const sessionValue = typeof patchObj.sessionId === 'string' ? patchObj.sessionId.trim() : '';
        if (sessionValue !== '') {
          if (typeof patchObj.workspacePath !== 'string') {
            const cwd = svc.sessionCwdOf(sessionValue);
            if (cwd !== '') patchObj.workspacePath = cwd;
          }
        }
        try {
          const binding = writeDispatchBindingPatch({ scope, channel, part: knownPart, patch: patchObj, setEnabled: hasEnabled ? patchObj.enabled : undefined });
          json(res, 200, { ok: true, scope: 'global', channel, part: knownPart, binding });
          return;
        } catch (error) {
          json(res, 500, { ok: false, code: 'DISPATCH_SET', error: `保存绑定失败：${String(error === undefined ? '' : (error.message === undefined ? error : error.message))}`, hint: '检查 channels.json 是否可写，然后重试' });
          return;
        }
      }
      // 指定会话时把工作区对齐到该会话所在目录（patch 里没显式给 workspacePath 才补）。
      const channelSessionValue = typeof patchObj.sessionId === 'string' ? patchObj.sessionId.trim() : '';
      if (channelSessionValue !== '') {
        if (typeof patchObj.workspacePath !== 'string') {
          const cwd = svc.sessionCwdOf(channelSessionValue);
          if (cwd !== '') patchObj.workspacePath = cwd;
        }
      }
      try {
        const binding = writeDispatchBindingPatch({ scope, channel, part: '', patch: patchObj });
        json(res, 200, { ok: true, scope: 'channel', channel, binding });
        return;
      } catch (error) {
        json(res, 500, { ok: false, code: 'DISPATCH_SET', error: `保存绑定失败：${String(error === undefined ? '' : (error.message === undefined ? error : error.message))}`, hint: '检查 channels.json 是否可写，然后重试' });
        return;
      }
    }
    if (action === 'try-dispatch') {
      const text = typeof bodyObj.text === 'string' ? bodyObj.text : '';
      try {
        const r = await svc.tryDispatch(channel, text);
        json(res, 200, { ok: true, dispatched: r.dispatched === true, taskId: typeof r.taskId === 'string' ? r.taskId : '', reason: typeof r.reason === 'string' ? r.reason : '' });
        return;
      } catch (error) {
        json(res, 500, { ok: false, code: 'DISPATCH_TRY', error: `派发判定失败：${String(error === undefined ? '' : (error.message === undefined ? error : error.message))}`, hint: '看 DSH 日志 [dsh-channels] 行；surfcore 侧会安全降级走正常 AI 回合' });
        return;
      }
    }
    if (action === 'poll') {
      try {
        const checked = await svc.pollOnce();
        const checkedNum = Number(checked);
        json(res, 200, { ok: true, checked: Number.isFinite(checkedNum) ? checkedNum : 0 });
        return;
      } catch (error) {
        json(res, 500, { ok: false, code: 'DISPATCH_POLL', error: `手动轮询失败：${String(error === undefined ? '' : (error.message === undefined ? error : error.message))}`, hint: '看 DSH 日志 [dsh-channels] 行' });
        return;
      }
    }
    json(res, 400, { ok: false, code: 'DISPATCH_ACTION', error: `不支持的动作：${action === '' ? '（空）' : action}`, hint: '可用动作：set-binding / reset-binding / try-dispatch / poll' });
  }

  /* ── 独立 QQ 桥 bridge-lite（2026-12-03 架构独立化 Phase D）─────────────────
   * GET  /qq-bridge   状态视图（config 掩码 accessToken + 运行时状态 + bridgeSessions 键）
   * POST /qq-bridge   action: set（开关/wsUrl/httpUrl/whitelist/owner）|
   *                          set-token（单独写 accessToken，回执只带掩码）|
   *                          status（实时探活：WS readyState + OneBot get_login_info）
   * 走同一套主人闸门（guard）；凭据永不回显。 */

  /** qqBridge 段写盘（只动列出的字段；accessToken 只经 set-token 写）。 */
  function writeQqBridgePatch(patch) {
    const current = readChannels();
    const block = plainObjectOf(current.qqBridge) ? { ...current.qqBridge } : {};
    for (const k of Object.keys(patch)) block[k] = patch[k];
    const saved = writeChannels({ ...current, qqBridge: block });
    if (saved.ok !== true) {
      throw new Error(String(saved.error === undefined ? '写 channels.json 失败' : saved.error));
    }
    return readBridgeConfig();
  }

  async function onQqBridge(req, res) {
    if (req.method === 'GET') {
      if ((await guard(req, res, false)) === false) return;
      try {
        const cfg = readBridgeConfig();
        const status = bridgeStatusView();
        json(res, 200, {
          ok: true,
          enabled: cfg.enabled,
          wsUrl: cfg.wsUrl,
          httpUrl: cfg.httpUrl,
          owner: cfg.owner,
          whitelist: cfg.whitelist,
          accessTokenMasked: maskSecret(cfg.accessToken),
          tokenPresent: cfg.accessToken !== '',
          connected: status.connected === true,
          sdkLoaded: status.sdkLoaded === true,
          lastError: status.lastError,
          turns: status.turns,
          merged: status.merged,
          // 多条消息合并窗口（2026-12-04）：当前生效值 + 待合并条数（设置页回显与排障）。
          mergeWindowMs: cfg.mergeWindowMs,
          mergeMaxWaitMs: cfg.mergeMaxWaitMs,
          // 回复等待上限（2026-12-04）：回显当前生效毫秒数（1~60 分钟），设置页填分钟。
          replyTimeoutMs: cfg.replyTimeoutMs,
          // 快速回复等待窗口（2026-12-04）：回显当前生效毫秒数（5~60 秒），设置页填秒。
          quickReplyMs: cfg.quickReplyMs,
          pendingCount: status.pendingCount === undefined ? 0 : status.pendingCount,
          sessions: status.sessions,
          proactive: readProactiveConfig(),
          // 语音优先回复（2026-12-04）：三个开关的当前值（设置页回显用）。
          voiceReply: {
            enabled: cfg.voiceReplyEnabled === true,
            maxChars: cfg.voiceReplyMaxChars,
            keepText: cfg.voiceReplyKeepText === true,
          },
          note: cfg.enabled === true
            ? '独立桥已开启：确认 SurfCore 桥接已关闭（两个桥同时连会重复回复）'
            : '独立桥未开启：开启前先在 SurfCore 设置里关掉它的桥接（两个桥同时连会重复回复）',
        });
        return;
      } catch (error) {
        json(res, 500, { ok: false, code: 'QQ_BRIDGE_READ', error: `读独立桥状态失败：${String(error ? error.message : error)}`, hint: '检查 channels.json 是否可读，然后刷新本页' });
        return;
      }
    }
    if (req.method !== 'POST') {
      json(res, 405, { ok: false, code: 'QQ_BRIDGE_METHOD', error: '只支持 GET / POST', hint: 'GET 读状态；POST 传 { action: set | set-token | status }' });
      return;
    }
    if ((await guard(req, res)) === false) return;
    let body = {};
    try {
      const rawBody = await readBody(req);
      body = JSON.parse(rawBody === '' ? '{}' : rawBody);
    } catch {
      json(res, 400, { ok: false, code: 'QQ_BRIDGE_BODY', error: '请求体不是合法 JSON', hint: 'POST /qq-bridge 传 JSON：{ action, ... }' });
      return;
    }
    const bodyObj = plainObjectOf(body) ? body : {};
    const action = typeof bodyObj.action === 'string' ? bodyObj.action : '';
    if (action === 'set') {
      const patch = {};
      if (typeof bodyObj.enabled === 'boolean') patch.enabled = bodyObj.enabled;
      if (typeof bodyObj.wsUrl === 'string') patch.wsUrl = bodyObj.wsUrl.trim();
      if (typeof bodyObj.httpUrl === 'string') patch.httpUrl = bodyObj.httpUrl.trim();
      if (typeof bodyObj.owner === 'string') patch.owner = bodyObj.owner.trim();
      if (bodyObj.whitelist !== undefined) patch.whitelist = normalizeWhitelist(bodyObj.whitelist);
      // 主动开口（2026-12-04）：整体覆盖 proactive 段，字段由 normalizeProactive 兜底归一。
      if (bodyObj.proactive !== undefined) {
        if (plainObjectOf(bodyObj.proactive) !== true) {
          json(res, 400, { ok: false, code: 'QQ_BRIDGE_PROACTIVE', error: 'proactive 必须是一个对象', hint: '传 { proactive: { enabled, idleHours, cooldownHours, quietStart, quietEnd, maxPerDay } }' });
          return;
        }
        patch.proactive = normalizeProactive(bodyObj.proactive);
      }
      // 语音优先回复（2026-12-04）：布尔严格判型；字数归一交给 readBridgeConfig 的有界兜底（10~600）。
      if (bodyObj.voiceReplyEnabled !== undefined) {
        if (typeof bodyObj.voiceReplyEnabled !== 'boolean') {
          json(res, 400, { ok: false, code: 'QQ_BRIDGE_VOICE_REPLY', error: 'voiceReplyEnabled 必须是布尔', hint: '传 true / false' });
          return;
        }
        patch.voiceReplyEnabled = bodyObj.voiceReplyEnabled;
      }
      if (bodyObj.voiceReplyKeepText !== undefined) {
        if (typeof bodyObj.voiceReplyKeepText !== 'boolean') {
          json(res, 400, { ok: false, code: 'QQ_BRIDGE_VOICE_REPLY', error: 'voiceReplyKeepText 必须是布尔', hint: '传 true / false' });
          return;
        }
        patch.voiceReplyKeepText = bodyObj.voiceReplyKeepText;
      }
      if (bodyObj.voiceReplyMaxChars !== undefined) {
        const n = Number(bodyObj.voiceReplyMaxChars);
        if (Number.isFinite(n) === false) {
          json(res, 400, { ok: false, code: 'QQ_BRIDGE_VOICE_REPLY', error: 'voiceReplyMaxChars 必须是数字', hint: '传 10~600 之间的数字，默认 80' });
          return;
        }
        patch.voiceReplyMaxChars = n;
      }
      // 多条消息合并窗口（2026-12-04）：毫秒数；范围与「上限不小于窗口」的归一交给 readBridgeConfig。
      if (bodyObj.mergeWindowMs !== undefined) {
        const n = Number(bodyObj.mergeWindowMs);
        if (Number.isFinite(n) === false) {
          json(res, 400, { ok: false, code: 'QQ_BRIDGE_MERGE', error: 'mergeWindowMs 必须是数字', hint: '传 1000~30000 的毫秒数（设置页填秒，保存时自动换算）' });
          return;
        }
        patch.mergeWindowMs = n;
      }
      if (bodyObj.mergeMaxWaitMs !== undefined) {
        const n = Number(bodyObj.mergeMaxWaitMs);
        if (Number.isFinite(n) === false) {
          json(res, 400, { ok: false, code: 'QQ_BRIDGE_MERGE', error: 'mergeMaxWaitMs 必须是数字', hint: '传 3000~120000 的毫秒数（设置页填秒，保存时自动换算）' });
          return;
        }
        patch.mergeMaxWaitMs = n;
      }
      // 回复等待上限（2026-12-04）：毫秒数；范围夹到 1~60 分钟交给 readBridgeConfig。
      if (bodyObj.replyTimeoutMs !== undefined) {
        const n = Number(bodyObj.replyTimeoutMs);
        if (Number.isFinite(n) === false) {
          json(res, 400, { ok: false, code: 'QQ_BRIDGE_REPLY_TIMEOUT', error: 'replyTimeoutMs 必须是数字', hint: '传 60000~3600000 的毫秒数（设置页填分钟，保存时自动换算）' });
          return;
        }
        patch.replyTimeoutMs = n;
      }
      // 快速回复等待窗口（2026-12-04）：毫秒数；范围夹到 5~60 秒交给 readBridgeConfig。
      if (bodyObj.quickReplyMs !== undefined) {
        const n = Number(bodyObj.quickReplyMs);
        if (Number.isFinite(n) === false) {
          json(res, 400, { ok: false, code: 'QQ_BRIDGE_QUICK_REPLY', error: 'quickReplyMs 必须是数字', hint: '传 5000~60000 的毫秒数（设置页填秒，保存时自动换算）' });
          return;
        }
        patch.quickReplyMs = n;
      }
      if (Object.keys(patch).length === 0) {
        json(res, 400, { ok: false, code: 'QQ_BRIDGE_NOTHING', error: '没有可保存的字段', hint: '可写：enabled（布尔）、wsUrl / httpUrl / owner（字符串）、whitelist（数组或逗号分隔字符串）、proactive（对象）、voiceReplyEnabled / voiceReplyKeepText（布尔）、voiceReplyMaxChars / mergeWindowMs / mergeMaxWaitMs / replyTimeoutMs / quickReplyMs（数字）；accessToken 走 set-token' });
        return;
      }
      try {
        const after = writeQqBridgePatch(patch);
        // 语音优先字段是桥每条回复现读的（readBridgeConfig），保存即生效，不用重启。
        const voiceKeys = ['voiceReplyEnabled', 'voiceReplyMaxChars', 'voiceReplyKeepText'];
        let touchesVoice = false;
        for (const vk of voiceKeys) {
          if (Object.prototype.hasOwnProperty.call(patch, vk) === true) touchesVoice = true;
        }
        // 合并窗口（2026-12-04）：桥的 tick 有积压时现读配置，保存即生效，不用重启。
        const mergeKeys = ['mergeWindowMs', 'mergeMaxWaitMs'];
        let touchesMerge = false;
        for (const mk of mergeKeys) {
          if (Object.prototype.hasOwnProperty.call(patch, mk) === true) touchesMerge = true;
        }
        let noteText = after.enabled === true
          ? '已保存并开启：重启 DSH 后 bridge-lite 生效（运行中改动下次启动生效）'
          : '已保存：独立桥保持关闭';
        if (touchesVoice === true) noteText = `${noteText}；语音优先改动即时生效（桥每条回复现读配置，无需重启）`;
        if (touchesMerge === true) noteText = `${noteText}；合并等待改动即时生效（桥有待合并消息时每轮现读配置，无需重启）`;
        if (Object.prototype.hasOwnProperty.call(patch, 'replyTimeoutMs') === true) noteText = `${noteText}；回复等待上限改动即时生效（桥每次轮询现读配置，无需重启）`;
        if (Object.prototype.hasOwnProperty.call(patch, 'quickReplyMs') === true) noteText = `${noteText}；快速回复窗口改动即时生效（桥每次轮询现读配置，无需重启）`;
        json(res, 200, {
          ok: true,
          config: {
            enabled: after.enabled,
            wsUrl: after.wsUrl,
            httpUrl: after.httpUrl,
            owner: after.owner,
            whitelist: after.whitelist,
            accessTokenMasked: maskSecret(after.accessToken),
            tokenPresent: after.accessToken !== '',
            proactive: readProactiveConfig(),
            voiceReply: {
              enabled: after.voiceReplyEnabled === true,
              maxChars: after.voiceReplyMaxChars,
              keepText: after.voiceReplyKeepText === true,
            },
            merge: {
              windowMs: after.mergeWindowMs,
              maxWaitMs: after.mergeMaxWaitMs,
            },
            replyTimeoutMs: after.replyTimeoutMs,
            quickReplyMs: after.quickReplyMs,
          },
          note: noteText,
        });
        return;
      } catch (error) {
        json(res, 500, { ok: false, code: 'QQ_BRIDGE_SET', error: `保存独立桥配置失败：${String(error ? error.message : error)}`, hint: '检查 ~/.dsh/surfcore 目录权限，然后重试' });
        return;
      }
    }
    if (action === 'set-token') {
      const token = typeof bodyObj.token === 'string' ? bodyObj.token.trim() : '';
      if (isMasked(token)) {
        json(res, 200, { ok: true, unchanged: true, accessTokenMasked: maskSecret(readBridgeConfig().accessToken), note: '提交的是掩码占位，凭据未改动' });
        return;
      }
      try {
        const after = writeQqBridgePatch({ accessToken: token });
        json(res, 200, {
          ok: true,
          accessTokenMasked: maskSecret(after.accessToken),
          tokenPresent: after.accessToken !== '',
          note: token === '' ? '已清空 accessToken（桥会保持关闭直到重新填写）' : 'accessToken 已保存（只回掩码，不回显明文）',
        });
        return;
      } catch (error) {
        json(res, 500, { ok: false, code: 'QQ_BRIDGE_TOKEN', error: `保存 accessToken 失败：${String(error ? error.message : error)}`, hint: '检查 ~/.dsh/surfcore 目录权限，然后重试' });
        return;
      }
    }
    if (action === 'status') {
      try {
        const bridge = getQqBridge(linkLog);
        const probe = await bridge.probe();
        json(res, 200, { ok: true, probe, runtime: bridge.status() });
        return;
      } catch (error) {
        json(res, 200, { ok: false, code: 'QQ_BRIDGE_PROBE', error: `探活失败：${String(error ? error.message : error)}`, hint: '确认 SnowLuma 网关在跑、wsUrl/httpUrl/accessToken 填对，再点探活' });
        return;
      }
    }
    json(res, 400, { ok: false, code: 'QQ_BRIDGE_ACTION', error: `不支持的动作：${action === '' ? '（空）' : action}`, hint: '可用动作：set / set-token / status' });
  }

  /* ── 主动开口（自动聊天）手动测试入口（2026-12-04）─────────────────────────
   * POST /qq-proactive  action: status（只读状态）| trigger-now（忽略时间条件立即跑一轮）
   *   trigger-now 撞上进行中的定时 tick 时返回 reason='tick-in-progress'（不排队、不等待）
   *   voice-test（2026-12-04）：跑一遍 TTS 合成（不真发 QQ 消息），验「语音优先」通路
   * 走同一套主人闸门（guard）；返回触发了哪些 key、是否发出、内容预览（截断）。
   * 凭据永不回显 —— 这里根本不读 token。 */

  async function onQqProactive(req, res) {
    if (req.method === 'GET') {
      if ((await guard(req, res, false)) === false) return;
      try {
        const bridge = getQqBridge(linkLog);
        json(res, 200, { ok: true, proactive: bridge.proactiveStatus(), hint: 'POST { action: "trigger-now" } 可立即触发一次（忽略时间条件）' });
        return;
      } catch (error) {
        json(res, 500, { ok: false, code: 'QQ_PROACTIVE_READ', error: `读主动开口状态失败：${String(error ? error.message : error)}`, hint: '检查 channels.json 是否可读，然后刷新本页' });
        return;
      }
    }
    if (req.method !== 'POST') {
      json(res, 405, { ok: false, code: 'QQ_PROACTIVE_METHOD', error: '只支持 GET / POST', hint: 'GET 读状态；POST 传 { action: status | trigger-now }' });
      return;
    }
    if ((await guard(req, res)) === false) return;
    let body = {};
    try {
      const rawBody = await readBody(req);
      body = JSON.parse(rawBody === '' ? '{}' : rawBody);
    } catch {
      json(res, 400, { ok: false, code: 'QQ_PROACTIVE_BODY', error: '请求体不是合法 JSON', hint: 'POST /qq-proactive 传 JSON：{ action: "status" }' });
      return;
    }
    const bodyObj = plainObjectOf(body) ? body : {};
    const action = typeof bodyObj.action === 'string' ? bodyObj.action : 'status';
    if (action === 'status') {
      try {
        const bridge = getQqBridge(linkLog);
        json(res, 200, { ok: true, proactive: bridge.proactiveStatus() });
        return;
      } catch (error) {
        json(res, 500, { ok: false, code: 'QQ_PROACTIVE_STATUS', error: `读主动开口状态失败：${String(error ? error.message : error)}`, hint: '看 DSH 日志 [dsh-channels] 行' });
        return;
      }
    }
    if (action === 'trigger-now') {
      try {
        const bridge = getQqBridge(linkLog);
        const report = await bridge.triggerProactiveNow();
        const reportObj = plainObjectOf(report) ? report : {};
        const tickInProgress = reportObj.reason === 'tick-in-progress';
        const triggered = Array.isArray(reportObj.triggered) ? reportObj.triggered : [];
        const sentList = [];
        for (const one of triggered) {
          sentList.push({
            key: typeof one.key === 'string' ? one.key : '',
            sent: one.sent === true,
            reason: typeof one.reason === 'string' ? one.reason : '',
            preview: typeof one.preview === 'string' ? one.preview : '',
          });
        }
        let anySent = false;
        for (const one of sentList) {
          if (one.sent === true) anySent = true;
        }
        json(res, 200, {
          ok: true,
          triggered: sentList,
          sent: Number(reportObj.sent === undefined ? 0 : reportObj.sent),
          failed: Number(reportObj.failed === undefined ? 0 : reportObj.failed),
          skipped: Array.isArray(reportObj.skipped) ? reportObj.skipped : [],
          reason: typeof reportObj.reason === 'string' ? reportObj.reason : '',
          note: anySent
            ? '已主动发出（内容预览见 triggered[].preview，已截断）'
            : (tickInProgress
              ? '上一轮主动开口检查还在进行中，本次手动触发已跳过（不排队、不等待），稍后再试'
              : '本轮没有发出去：看 skipped 的原因（无历史会话 / 会话正在忙 / 生成不出内容 / 发送失败）'),
        });
        return;
      } catch (error) {
        json(res, 500, { ok: false, code: 'QQ_PROACTIVE_TRIGGER', error: `手动触发失败：${String(error ? error.message : error)}`, hint: '确认 DSH 在线、独立 QQ 桥已开启、会话已存在，然后重试' });
        return;
      }
    }
    if (action === 'recall-now') {
      // 聊天中联想：立即对该会话跑一次（忽略概率与间隔轮数；仍要求召回非空）。
      const key = typeof bodyObj.key === 'string' ? bodyObj.key.trim() : '';
      if (key === '') {
        json(res, 400, { ok: false, code: 'QQ_CHAT_RECALL_KEY_MISSING', error: '没传会话 key', hint: 'POST { action: "recall-now", key: "private:1427162657" }（key 见 /qq-bridge 的 sessions）' });
        return;
      }
      try {
        const bridge = getQqBridge(linkLog);
        const report = await bridge.triggerChatRecallNow({ key });
        const reportObj = plainObjectOf(report) ? report : {};
        if (reportObj.ok === false) {
          json(res, 400, { ok: false, code: String(reportObj.code ? reportObj.code : 'QQ_CHAT_RECALL_KEY'), error: String(reportObj.error ? reportObj.error : '会话 key 认不出'), hint: String(reportObj.hint ? reportObj.hint : 'key 形如 private:1427162657 或 group:123456') });
          return;
        }
        const sent = reportObj.sent === true;
        json(res, 200, {
          ok: true,
          key,
          sent,
          reason: typeof reportObj.reason === 'string' ? reportObj.reason : '',
          preview: typeof reportObj.preview === 'string' ? reportObj.preview : '',
          note: sent
            ? '已追加一条联想消息（预览已截断；这是独立的一条，不混进正常回复）'
            : '这轮没发出去：看 reason（no-memory 表示没有可用的记忆召回，不会硬编话题；in-flight 表示会话还在忙）',
        });
        return;
      } catch (error) {
        json(res, 500, { ok: false, code: 'QQ_CHAT_RECALL_TRIGGER', error: `联想失败：${String(error ? error.message : error)}`, hint: '确认 DSH 在线、独立 QQ 桥已开启、该会话已存在，然后重试' });
        return;
      }
    }
    if (action === 'voice-test') {
      // 语音优先（2026-12-04）：TTS 通路测试 —— 只合成、不发送、不写 streak（手动测试不该让桥停用语音）。
      try {
        const bridge = getQqBridge(linkLog);
        const r = await bridge.voiceTest();
        const rObj = plainObjectOf(r) ? r : {};
        const ok = rObj.ok === true;
        json(res, 200, {
          ok,
          code: String(rObj.code ? rObj.code : 'VOICE_TEST'),
          error: String(rObj.error ? rObj.error : ''),
          hint: String(rObj.hint ? rObj.hint : ''),
          text: String(rObj.text ? rObj.text : ''),
          path: String(rObj.path ? rObj.path : ''),
          exists: rObj.exists === true,
          note: ok === true
            ? 'TTS 通路正常：测试音频已合成并落盘（未发任何 QQ 消息）；聊天回复会按「语音优先」配置先发这条音色'
            : 'TTS 通路测试失败：按 error / hint 处理后再试；聊天回复不受影响（会自动降级为文字）',
        });
        return;
      } catch (error) {
        json(res, 500, { ok: false, code: 'QQ_VOICE_TEST', error: `语音测试失败：${String(error ? error.message : error)}`, hint: '确认本地 TTS 服务（8765）在跑，然后重试' });
        return;
      }
    }
    json(res, 400, { ok: false, code: 'QQ_PROACTIVE_ACTION', error: `不支持的动作：${action === '' ? '（空）' : action}`, hint: '可用动作：status / trigger-now / recall-now / voice-test' });
  }

  /* ── B站 行为调度器 + 抖音行为（2026-12-03 架构独立化 Phase E）──────────────
   * GET  /bili-scheduler  { enabled, dynamics, todaySent, quota, dueNow, lastRun, lastError, credPresent }
   * POST /bili-scheduler  action: set（enabled/dynamics/commentQuotaPerHour/graceMinutes/dmPollMinutes）
   *                              | run-once（手动触发一轮，调试；不重试轰炸）
   * GET  /douyin-behavior { enabled, available, effectiveEnabled, lastRun, note }
   * POST /douyin-behavior action: set（enabled/intervalMinutes）
   * 走同一套主人闸门（guard）；凭据（cookie/csrf）永不回显。 */

  function writeBehaviorPatch(key, patch) {
    const current = readChannels();
    const block = plainObjectOf(current[key]) ? { ...current[key] } : {};
    for (const k of Object.keys(patch)) block[k] = patch[k];
    const saved = writeChannels({ ...current, [key]: block });
    if (saved.ok !== true) {
      throw new Error(String(saved.error === undefined ? '写 channels.json 失败' : saved.error));
    }
    return readChannels();
  }

  async function onBiliScheduler(req, res) {
    if (req.method === 'GET') {
      if ((await guard(req, res, false)) === false) return;
      try {
        const scheduler = getBiliScheduler(linkLog);
        const status = scheduler.status();
        const cred = buildBiliApiFactory(biliCredFile()).credView();
        json(res, 200, {
          ok: true,
          ...status,
          credPresent: cred.present === true,
          credName: cred.present === true ? String(cred.name ? cred.name : '') : '',
          note: status.enabled !== true
            ? '调度器未开启；开启前先在 SurfCore 设置里关掉它的 B站 调度（两套同跑会重复发动态/超频）'
            : '调度器已开启：四类动态到点自动发； SurfCore 的 B站 调度必须已关闭',
        });
        return;
      } catch (error) {
        json(res, 500, { ok: false, code: 'BILI_SCHEDULER_READ', error: `读调度器状态失败：${String(error ? error.message : error)}`, hint: '检查 channels.json 是否可读，然后刷新本页' });
        return;
      }
    }
    if (req.method !== 'POST') {
      json(res, 405, { ok: false, code: 'BILI_SCHEDULER_METHOD', error: '只支持 GET / POST', hint: 'GET 读状态；POST 传 { action: set | run-once }' });
      return;
    }
    if ((await guard(req, res)) === false) return;
    let body = {};
    try {
      const rawBody = await readBody(req);
      body = JSON.parse(rawBody === '' ? '{}' : rawBody);
    } catch {
      json(res, 400, { ok: false, code: 'BILI_SCHEDULER_BODY', error: '请求体不是合法 JSON', hint: 'POST /bili-scheduler 传 JSON：{ action, ... }' });
      return;
    }
    const bodyObj = plainObjectOf(body) ? body : {};
    const action = typeof bodyObj.action === 'string' ? bodyObj.action : '';
    if (action === 'set') {
      const patch = {};
      if (typeof bodyObj.enabled === 'boolean') patch.enabled = bodyObj.enabled;
      if (plainObjectOf(bodyObj.dynamics)) {
        const dyn = {};
        for (const kind of DYNAMIC_KINDS) {
          if (typeof bodyObj.dynamics[kind] === 'string') dyn[kind] = bodyObj.dynamics[kind].trim();
        }
        if (Object.keys(dyn).length > 0) patch.dynamics = dyn;
      }
      if (bodyObj.commentQuotaPerHour !== undefined) patch.commentQuotaPerHour = bodyObj.commentQuotaPerHour;
      if (bodyObj.graceMinutes !== undefined) patch.graceMinutes = bodyObj.graceMinutes;
      if (bodyObj.dmPollMinutes !== undefined) patch.dmPollMinutes = bodyObj.dmPollMinutes;
      if (Object.keys(patch).length === 0) {
        json(res, 400, { ok: false, code: 'BILI_SCHEDULER_NOTHING', error: '没有可保存的字段', hint: '可写：enabled（布尔）、dynamics（四类时段）、commentQuotaPerHour / graceMinutes / dmPollMinutes（数字）' });
        return;
      }
      try {
        writeBehaviorPatch('biliScheduler', patch);
        const scheduler = getBiliScheduler(linkLog);
        json(res, 200, { ok: true, status: scheduler.status(), note: '已保存（tick 每分钟重读配置，运行中改动即时生效；重启后 start 常驻）' });
        return;
      } catch (error) {
        json(res, 500, { ok: false, code: 'BILI_SCHEDULER_SET', error: `保存调度器配置失败：${String(error ? error.message : error)}`, hint: '检查 ~/.dsh/surfcore 目录权限，然后重试' });
        return;
      }
    }
    if (action === 'run-once') {
      try {
        const scheduler = getBiliScheduler(linkLog);
        const kind = typeof bodyObj.kind === 'string' ? bodyObj.kind : '';
        if (kind !== '') {
          if (DYNAMIC_KINDS.indexOf(kind) < 0) {
            json(res, 400, { ok: false, code: 'BILI_SCHEDULER_KIND', error: `不认识的动态类：${kind}`, hint: `可选：${DYNAMIC_KINDS.join(' / ')}` });
            return;
          }
          const cfg = scheduler.status();
          const result = await scheduler.runAwaken(kind, { enabled: true, dynamics: cfg.dynamics, commentQuotaPerHour: cfg.commentQuotaPerHour, graceMinutes: cfg.graceMinutes, dmPollMinutes: cfg.dmPollMinutes });
          json(res, 200, { ok: result.ok === true, result });
          return;
        }
        const result = await scheduler.tick();
        json(res, 200, { ok: true, result });
        return;
      } catch (error) {
        json(res, 200, { ok: false, code: 'BILI_SCHEDULER_RUN', error: `手动触发失败：${String(error ? error.message : error)}`, hint: '确认 B站 绑定会话存在、DSH 在线、cookie 有效，再重试一次' });
        return;
      }
    }
    json(res, 400, { ok: false, code: 'BILI_SCHEDULER_ACTION', error: `不支持的动作：${action === '' ? '（空）' : action}`, hint: '可用动作：set / run-once' });
  }

  async function onDouyinBehavior(req, res) {
    if (req.method === 'GET') {
      if ((await guard(req, res, false)) === false) return;
      try {
        const behavior = getDouyinBehavior(linkLog);
        json(res, 200, { ok: true, ...behavior.status() });
        return;
      } catch (error) {
        json(res, 500, { ok: false, code: 'DOUYIN_BEHAVIOR_READ', error: `读抖音行为状态失败：${String(error ? error.message : error)}`, hint: '检查 channels.json 是否可读，然后刷新本页' });
        return;
      }
    }
    if (req.method !== 'POST') {
      json(res, 405, { ok: false, code: 'DOUYIN_BEHAVIOR_METHOD', error: '只支持 GET / POST', hint: 'GET 读状态；POST 传 { action: set }' });
      return;
    }
    if ((await guard(req, res)) === false) return;
    let body = {};
    try {
      const rawBody = await readBody(req);
      body = JSON.parse(rawBody === '' ? '{}' : rawBody);
    } catch {
      json(res, 400, { ok: false, code: 'DOUYIN_BEHAVIOR_BODY', error: '请求体不是合法 JSON', hint: 'POST /douyin-behavior 传 JSON：{ action, ... }' });
      return;
    }
    const bodyObj = plainObjectOf(body) ? body : {};
    const action = typeof bodyObj.action === 'string' ? bodyObj.action : '';
    if (action === 'set') {
      const patch = {};
      if (typeof bodyObj.enabled === 'boolean') patch.enabled = bodyObj.enabled;
      if (bodyObj.intervalMinutes !== undefined) patch.intervalMinutes = bodyObj.intervalMinutes;
      if (Object.keys(patch).length === 0) {
        json(res, 400, { ok: false, code: 'DOUYIN_BEHAVIOR_NOTHING', error: '没有可保存的字段', hint: '可写：enabled（布尔）、intervalMinutes（数字，15~240）' });
        return;
      }
      try {
        writeBehaviorPatch('douyinBehavior', patch);
        const behavior = getDouyinBehavior(linkLog);
        json(res, 200, { ok: true, status: behavior.status(), note: '已保存（重启 DSH 后 start 常驻；插件缺失时开关开着也不会跑）' });
        return;
      } catch (error) {
        json(res, 500, { ok: false, code: 'DOUYIN_BEHAVIOR_SET', error: `保存抖音行为配置失败：${String(error ? error.message : error)}`, hint: '检查 ~/.dsh/surfcore 目录权限，然后重试' });
        return;
      }
    }
    if (action === 'inbound') {
      // 一条抖音 inbound 私信：长任务经派发闸门转工作区，短任务走本体（handleInbound 内部判定）。
      const text = typeof bodyObj.text === 'string' ? bodyObj.text : '';
      if (text.trim() === '') {
        json(res, 400, { ok: false, code: 'DOUYIN_INBOUND_EMPTY', error: '没有 inbound 正文', hint: 'POST /douyin-behavior 传 { action: "inbound", text: "对方说的话" }' });
        return;
      }
      try {
        const behavior = getDouyinBehavior(linkLog);
        const result = typeof behavior.handleInbound === 'function'
          ? await behavior.handleInbound(text)
          : { ok: false, why: 'no-handler' };
        const okFlag = result.ok === true ? true : (result.why === 'dispatched' ? true : false);
        json(res, 200, { ok: okFlag, result });
        return;
      } catch (error) {
        json(res, 200, { ok: false, code: 'DOUYIN_INBOUND', error: `inbound 处理失败：${String(error ? error.message : error)}`, hint: '降级：确认抖音绑定会话存在、DSH 在线，再重试一次' });
        return;
      }
    }
    json(res, 400, { ok: false, code: 'DOUYIN_BEHAVIOR_ACTION', error: `不支持的动作：${action === '' ? '（空）' : action}`, hint: '可用动作：set / inbound' });
  }

  /** GET /bootstrap → 运行时状态；POST /bootstrap → start-all / status（主人闸门） */
  async function onBootstrap(req, res) {
    if (req.method === 'GET') {
      // GET 实时重探：每次打开设置页/刷新状态都看到当前真实状态，而非启动早期的旧失败。
      // startAll 逐项重跑、单项失败不影响其他、detail 不泄密；只读语义不变（探测不写配置）。
      const fresh = await getBootstrap(linkLog).startAll();
      json(res, 200, fresh);
      return;
    }
    if (req.method !== 'POST') {
      json(res, 405, { ok: false, code: 'BOOTSTRAP_METHOD', error: '只支持 GET / POST', hint: 'POST { action: start-all | status }' });
      return;
    }
    const g = await guard(req, res);
    if (!g) return;
    const body = readJsonBody(await readBody(req));
    let action = '';
    if (typeof body.action === 'string') action = body.action;
    const allowedActions = ['start-all', 'status'];
    if (allowedActions.indexOf(action) < 0) {
      json(res, 400, { ok: false, code: 'BOOTSTRAP_ACTION', error: `不支持的动作：${action === '' ? '（空）' : action}`, hint: '可用动作：start-all / status' });
      return;
    }
    try {
      const bootstrap = getBootstrap(linkLog);
      const result = action === 'start-all' ? await bootstrap.startAll() : bootstrap.snapshot();
      json(res, 200, { ok: true, action, result });
    } catch (error) {
      json(res, 500, { ok: false, code: 'BOOTSTRAP_FAILED', error: `一键启动失败：${String(error ? error.message : error)}`, hint: '看 DSH 日志 [dsh-channels] [bootstrap] 行' });
    }
  }

  /** GET /supervisor → 巡检状态；POST → check-now / set / reset（主人闸门）。 */
  async function onSupervisor(req, res) {
    if (req.method === 'GET') {
      const sup = getSupervisor(getBootstrap(linkLog), linkLog);
      json(res, 200, sup.view());
      return;
    }
    if (req.method !== 'POST') {
      json(res, 405, { ok: false, code: 'SUPERVISOR_METHOD', error: '只支持 GET / POST', hint: 'POST { action: check-now | set | reset }' });
      return;
    }
    const g = await guard(req, res);
    if (!g) return;
    const body = readJsonBody(await readBody(req));
    let action = '';
    if (typeof body.action === 'string') action = body.action;
    const allowedActions = ['set', 'check-now', 'reset'];
    if (allowedActions.indexOf(action) < 0) {
      json(res, 400, { ok: false, code: 'SUPERVISOR_ACTION', error: `不支持的动作：${action === '' ? '（空）' : action}`, hint: '可用动作：set / check-now / reset' });
      return;
    }
    const sup = getSupervisor(getBootstrap(linkLog), linkLog);
    if (action === 'set') {
      const cfg = readChannels();
      let src = {};
      if (typeof body.supervisor === 'object') src = body.supervisor;
      const next = {
        enabled: typeof src.enabled === 'boolean' ? src.enabled : true,
        intervalMs: Number(src.intervalMs) > 0 ? Number(src.intervalMs) : 60000,
        autoStartOnBoot: typeof src.autoStartOnBoot === 'boolean' ? src.autoStartOnBoot : true,
      };
      const saved = writeChannels({ ...cfg, supervisor: next });
      if (saved.ok !== true) {
        json(res, 500, { ok: false, code: saved.code ? saved.code : 'SUPERVISOR_SET', error: `保存巡检配置失败：${saved.error}`, hint: '检查 ~/.dsh/surfcore 权限' });
        return;
      }
      json(res, 200, { ok: true, action, supervisor: next, note: '间隔改动需重启 DSH 生效；开关下次 tick 生效' });
      return;
    }
    if (action === 'check-now') {
      const view = await sup.checkNow();
      json(res, 200, { ok: true, action, view });
      return;
    }
    const name = typeof body.name === 'string' ? body.name : '';
    if (!name) {
      json(res, 400, { ok: false, code: 'SUPERVISOR_NAME', error: 'reset 需要 name', hint: '传 { action: reset, name: "qq-bridge" }' });
      return;
    }
    json(res, 200, { ok: true, action, view: sup.reset(name) });
  }

  /** GET /sessions-list —— 设置页「工作区 → 会话」级联下拉的只读清单（2026-12-03）。
   *  口径同 GET /bootstrap、GET /supervisor：只读不过写闸门；复用 dispatch-service 的
   *  listSessions（只 import 调用，不改 dispatch-service.js）。DSH 不可用时回 ok:false
   *  + code + error + hint，不抛异常；不回显任何凭据。 */
  async function onSessionsList(req, res) {
    if (req.method !== 'GET') {
      json(res, 405, { ok: false, code: 'SESSIONS_LIST_METHOD', error: '只支持 GET', hint: 'GET /sessions-list 读工作区与会话清单' });
      return;
    }
    try {
      const svc = await getDispatchService(linkLog);
      if (!svc) {
        json(res, 200, { ok: false, code: 'SESSIONS_LIST_SERVICE', error: '派发服务还没就绪', hint: '看 DSH 日志 [dsh-channels] 行，稍后点「刷新列表」重试' });
        return;
      }
      const listed = await svc.listSessions();
      if (listed.ok !== true) {
        json(res, 200, { ok: false, code: 'SESSIONS_LIST_DSH', error: '读不到 DSH 会话清单', hint: typeof listed.error === 'string' ? listed.error : '确认 DSH 在线后点「刷新列表」重试' });
        return;
      }
      const items = [];
      const rawItems = Array.isArray(listed.items) ? listed.items : [];
      for (const item of rawItems) {
        const sessionId = typeof item?.sessionId === 'string' ? item.sessionId.trim() : '';
        if (sessionId === '') continue;
        const cwd = dispatchSessionCwd(item);
        let title = dispatchSessionTitle(item);
        if (title === '未命名会话') {
          const parts = cwd.split(/[\\/]+/);
          let last = '';
          for (const part of parts) {
            if (part !== '') last = part;
          }
          title = last === '' ? cwd : last;
        }
        items.push({ sessionId, title, cwd });
      }
      const workspaces = [];
      const grouped = dispatchWorkspacesFrom(items);
      for (const one of grouped) {
        const parts = one.path.split(/[\\/]+/);
        let last = '';
        for (const part of parts) {
          if (part !== '') last = part;
        }
        workspaces.push({ path: one.path, sessionCount: one.sessionCount, title: last === '' ? one.path : last });
      }
      json(res, 200, { ok: true, items, workspaces });
    } catch (error) {
      json(res, 200, { ok: false, code: 'SESSIONS_LIST_FAILED', error: '会话清单读取失败', hint: String(error ? error.message : error) });
    }
  }

  /* ── 总路由 ─────────────────────────────────────────────────── */
  return async function handler(req, res) {
    let url;
    try {
      url = new URL(req.url, 'http://127.0.0.1');
    } catch {
      json(res, 400, { ok: false, code: 'BAD_URL', error: '请求 URL 解析失败', hint: '' });
      return;
    }
    const stripped = url.pathname.replace(/\/+$/, '');
    let pathname = stripped ? stripped : '/';
    // 宿主可能把完整前缀传进来，也可能只传相对路径 —— 两种都归一到 '/xxx'
    const prefix = '/dsh-channels/api';
    if (pathname.indexOf(prefix) === 0) {
      const rest = pathname.slice(prefix.length);
      pathname = rest ? rest : '/';
    }
    try {
      if (pathname === '/bili/qr/start') { await onBiliQrStart(req, res); return; }
      if (pathname === '/bili/qr/poll') { await onBiliQrPoll(req, res); return; }
      if (pathname === '/bili/qr/cancel') { await onBiliQrCancel(req, res); return; }
      if (pathname === '/douyin/whoami') { await onDouyinWhoami(req, res); return; }
      if (pathname === '/douyin/bind-self') { await onDouyinBindSelf(req, res); return; }
      if (pathname === '/qq/snowluma-login') { await onQqSnowlumaLogin(req, res); return; }
      if (pathname === '/qq/snowluma-download-page') { await onQqSnowlumaDownloadPage(req, res); return; }
      if (pathname === '/douyin/login') { await onDouyinLogin(req, res); return; }
      if (pathname === '/douyin/claim') { await onDouyinClaim(req, res); return; }
      if (pathname === '/config') { await onConfig(req, res); return; }
      if (pathname === '/doctor') { await onDoctor(req, res); return; }
      if (pathname === '/setup') { await onSetup(req, res); return; }
      if (pathname === '/test-send') { await onTestSend(req, res); return; }
      if (pathname === '/voice') { await onVoice(req, res); return; }
      if (pathname === '/voice/options') { await onVoiceOptions(req, res); return; }
      if (pathname === '/voice/test-tts') { await onVoiceTestTts(req, res); return; }
      if (pathname === '/voice/test-send') { await onVoiceTestSend(req, res); return; }
      if (pathname === '/env-check') { await onEnvCheck(req, res); return; }
      if (pathname === '/env-install') { await onEnvInstall(req, res); return; }
      if (pathname === '/memory-v2') { await onMemoryV2(req, res); return; }
  if (pathname === '/memory-v2/aiscope') { await onMemoryV2AiScope(req, res); return; }
  if (pathname === '/diary') { await onDiary(req, res); return; }
  if (pathname === '/diary/run') { await onDiaryRun(req, res); return; }
  if (pathname === '/tts/synthesize') { await onTtsSynthesize(req, res); return; }
  if (pathname === '/memory-stats') { await onMemoryStats(req, res); return; }
  if (pathname === '/mood-dist') { await onMoodDist(req, res); return; }
  if (pathname === '/memory-search') { await onMemorySearch(req, res); return; }
      if (pathname === '/memory-v2/context') { await onMemoryV2Context(req, res); return; }
      if (pathname === '/memory-v2/remember') { await onMemoryV2Remember(req, res); return; }
      if (pathname === '/emotion') { await onEmotion(req, res); return; }
      if (pathname === '/dispatch') { await onDispatch(req, res); return; }
      if (pathname === '/qq-bridge') { await onQqBridge(req, res); return; }
      if (pathname === '/qq-proactive') { await onQqProactive(req, res); return; }
      if (pathname === '/bili-scheduler') { await onBiliScheduler(req, res); return; }
      if (pathname === '/douyin-behavior') { await onDouyinBehavior(req, res); return; }
      if (pathname === '/bootstrap') { await onBootstrap(req, res); return; }
      if (pathname === '/supervisor') { await onSupervisor(req, res); return; }
      if (pathname === '/sessions-list') { await onSessionsList(req, res); return; }
      json(res, 404, { ok: false, code: 'UNKNOWN_API', error: `未知接口：${pathname}`, hint: 'config / doctor / setup / test-send / voice / voice/test-tts / voice/test-send / env-check / env-install / memory-v2 / memory-v2/context / memory-v2/remember / emotion / dispatch / qq-bridge / bili-scheduler / douyin-behavior / bootstrap / supervisor' });
    } catch (error) {
      try { json(res, 500, { ok: false, code: 'API_THREW', error: String(error ? error.message : error), hint: '看 DSH 日志里 [dsh-channels] 行' }); } catch { /* socket 已断 */ }
    }
  };
}

/** 测试钩子：纯函数判定不依赖 ctx，可在 Node 里单测。 */
export const __test = { normalizeConfigPut: null, normalizeVoicePut: null };

/**
 * 配置安全快照（index.js 聚合导出面要求的名字）：
 * 给诊断 / channelSummary 一类只读调用方一个统一的「现在配置长什么样」。
 * 内容与 GET /config 同源（publicView + voiceView），凭据只回掩码。
 */
export function channelsApiSnapshot() {
  const cfg = readChannels();
  return {
    ok: true,
    file: publicView(cfg).file,
    config: publicView(cfg),
    voice: voiceView(cfg),
    at: new Date().toISOString(),
  };
}
