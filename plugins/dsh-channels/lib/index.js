/**
 * 统一通道层入口：对外只暴露 send({channel, target, text})。
 *
 * ## 这一层存在的理由
 *
 * 需求：换台电脑后要「一次配置完」，而不是 QQ / B站 / 抖音 三个插件分别装、分别配。
 * 做法不是把三套代码揉成一坨（那样任何一边改动都会污染另外两边），
 * 而是**三个 adapter 各自实现、互不引用**，这里只做路由 + 统一错误口径 + 主人闸门。
 *
 * ## 约定
 *
 * 1. 所有返回值都是同一种形状（成功/失败都是），调用方不需要知道是哪一路：
 *      { ok, channel, code, detail, hint, ... }
 *    ok:false 一定带 code（机器读）和 hint（人读的下一步），这是仓库铁律 1.7。
 * 2. 凭据只从 channels.json 读，且**永远不出现在返回值里**。
 * 3. 主人闸门在这里统一做一次（scope），adapter 里再做一次各自的越界检查。
 *    两层不是冗余：上层防「群聊触发」，下层防「代码里写错目标」。
 *
 * ## 编码约定
 *
 * 本文件不使用逻辑与/或运算符（&& / || / ??），一律 if 分支或三元。
 */
import { readChannels, assertOwnerScope, CHANNELS, publicView, maskSecret } from './store.js';
import * as qq from './qq.js';
import * as bili from './bili.js';
import * as douyin from './douyin.js';

function errText(error) {
  if (!error) return String(error);
  if (error.message) return String(error.message);
  return String(error);
}

const ADAPTERS = { qq, bili, douyin };

/** 通道名归一化：'B站' / 'bilibili' / 'qq' / 'douyin' / '抖音' 都认。 */
export function normalizeChannel(input) {
  const s = String(input ? input : '').trim().toLowerCase();
  if (s === 'qq') return 'qq';
  if (s === 'snowluma') return 'qq';
  if (s === 'onebot') return 'qq';
  if (s === 'bili') return 'bili';
  if (s === 'bilibili') return 'bili';
  if (s === 'b站') return 'bili';
  if (s === '哔哩哔哩') return 'bili';
  if (s === 'douyin') return 'douyin';
  if (s === 'dy') return 'douyin';
  if (s === '抖音') return 'douyin';
  return '';
}

/**
 * 统一发送入口。
 *
 * @param {{channel:string, target?:string, text:string, scope?:string,
 *          dry?:boolean, allowOther?:boolean, timeoutMs?:number}} request
 * @returns {Promise<{ok:boolean, channel:string, code:string, detail?:string,
 *          error?:string, hint?:string}>}
 */
export async function send(request) {
  const req = request ? request : {};
  const channel = normalizeChannel(req.channel);
  if (!channel) {
    return {
      ok: false,
      channel: String(req.channel ? req.channel : ''),
      code: 'UNKNOWN_CHANNEL',
      error: `不认识的通道：${req.channel}`,
      hint: `可用：${CHANNELS.join(' / ')}（也认 bilibili / 抖音 这些别名）`,
    };
  }

  const cfg = readChannels();

  // 主人闸门：群聊/他人私聊一律拒绝（需求 4）。
  const gate = assertOwnerScope(req.scope, cfg);
  if (!gate.ok) {
    return { ok: false, channel, code: gate.code, error: gate.error, hint: gate.hint };
  }

  const chCfg = cfg.channels[channel];
  if (chCfg.enabled === false) {
    return {
      ok: false,
      channel,
      code: 'CHANNEL_DISABLED',
      error: `${channel} 通道在 channels.json 里被关掉了（enabled=false）`,
      hint: `打开它：node dsh-channels/tools/channels.mjs enable ${channel}`,
    };
  }

  const adapter = ADAPTERS[channel];
  const text = String(req.text ? req.text : '');
  const target = req.target === undefined ? defaultTarget(channel, cfg) : String(req.target);

  const out = await adapter.send(
    { ...chCfg, ownerQQ: String(cfg.owner.qq), ownerMid: String(cfg.channels.bili.mid ? cfg.channels.bili.mid : '') },
    { target, text, dry: req.dry === true, allowOther: req.allowOther === true },
  );

  // 统一补字段：任何失败都必须有 hint（仓库铁律 1.7）。
  const result = { ...out, channel };
  if (result.ok !== true) {
    if (!result.hint) result.hint = '跑 node dsh-channels/tools/channels.mjs doctor 看三通道状态';
    if (!result.error) result.error = result.detail ? result.detail : '发送失败（原因未知）';
  }
  return result;
}

function defaultTarget(channel, cfg) {
  if (channel === 'qq') return String(cfg.owner.qq);
  if (channel === 'bili') return 'owner';
  return 'owner';
}

/** 三通道状态（自检脚本和 setup 共用这一份，避免两处口径漂移）。 */
export async function doctor(options) {
  const cfg = readChannels();
  let only = CHANNELS;
  if (options) {
    if (options.only) {
      const mapped = options.only.map(normalizeChannel);
      only = mapped.filter(Boolean);
    }
  }
  const list = [];
  for (let i = 0; i < only.length; i += 1) {
    const name = only[i];
    const adapter = ADAPTERS[name];
    let r = null;
    try {
      r = await adapter.status(cfg.channels[name]);
    } catch (error) {
      r = {
        channel: name,
        ready: false,
        code: 'STATUS_THREW',
        detail: errText(error),
        fix: '跑 node dsh-channels/tools/channels.mjs doctor --json 看堆栈',
      };
    }
    list.push(r);
  }
  const ready = list.filter((r) => r.ready === true).length;
  return {
    ok: ready === list.length,
    ready,
    total: list.length,
    channels: list,
    config: publicView(cfg),
  };
}

export { readChannels, publicView, maskSecret, assertOwnerScope, CHANNELS };

/* ── 聚合导出（拆包后新增）：让 surfcore 的薄转发层与外部调用方
 *    只 import 'dsh-channels/channels' 一个入口就能拿到全部公共面。
 *    实现仍然在各自模块里，这里只做转发，不复制逻辑。 ── */
export {
  writeChannels,
  patchChannel,
  patchVoice,
  channelsExists,
  CHANNELS_FILE,
  STATE_DIR,
  BACKUP_DIR,
  DEFAULT_OWNER_QQ,
  voiceView,
  VOICE_DEFAULTS,
} from './store.js';
export { setup, formatSetup } from './setup.js';
export { registerChannelTools, channelSummary } from './tools.js';
export { synthesize, sendVoice, sendAudioAsVoice, status as voiceStatus } from './voice.js';
export { createChannelsApiHandler } from './client-api.js';
