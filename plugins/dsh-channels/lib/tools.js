/**
 * 把通道层挂成 DSH 工具，让模型可以直接调。
 *
 * ## 为什么工具名要长这样
 *
 * 需求 2 要求「保留原有工具名向后兼容」。原来的三套工具名分别是：
 *   · QQ   → mcp__snowluma__qq_send_message（MCP 服务器提供，不是我们注册的）
 *   · B站  → 没有工具，只有 tools/bili.mjs 命令行
 *   · 抖音 → douyin_send（第三方包注册）
 * 这些**都不由本插件注册**，所以我们不能也不该去覆盖它们。
 *
 * 本插件注册的是**新的一层**（统一入口），命名避开所有既有前缀：
 *   · channel_send   统一发送
 *   · channel_status 三通道自检
 *   · channel_setup  首次运行向导
 * 老调用（qq_send_message / douyin_send / bili.mjs）完全不受影响，继续用它们原来那条路。
 *
 * ## 为什么参数里没有 token/cookie
 *
 * 凭据只从 channels.json 读。工具入参里出现凭据字段就等于让它进对话历史，
 * 那是最容易泄露的一条路（模型会复述参数）。所以**故意不提供**这些字段。
 *
 * ## 编码约定
 *
 * 本文件不使用逻辑与/或运算符（&& / || / ??），一律 if 分支或三元。
 */
import { send, doctor, readChannels, publicView, CHANNELS } from './index.js';
import { setup, formatSetup } from './setup.js';
// soul 四工具（2026-12-05 阶段 A）：soul.enabled === true 才注册，默认关。
import { registerSoulTools } from './soul-tools.js';
// 抖音评论两工具（2026-12-05 阶段 A）：douyinComments.enabled === true 才注册，默认关。
import { registerDouyinCommentTools } from './douyin-comments/tools.js';
import { registerDouyinFeedTools } from './douyin-feed/tools.js';
// 头条三工具（2026-12-06）：toutiao.enabled / toutiaoComments.enabled === true 才注册，默认关。
import { registerToutiaoTools } from './toutiao-comments/tools.js';
import { registerGeneralTools } from './toutiao-general/tools.js';

/** defineTool 由宿主提供；拿不到就用原样对象（同 douyin-watch 的兜底策略）。 */
let defineTool = (spec) => spec;
try {
  const tools = await import('@deepseek-ai/dsh-tools');
  if (tools) {
    if (typeof tools.defineTool === 'function') defineTool = tools.defineTool;
  }
} catch {
  /* 宿主没暴露就按原样对象注册 */
}

const TEXT = (text) => [{ type: 'text', text }];

function errText(error) {
  if (!error) return String(error);
  if (error.message) return String(error.message);
  return String(error);
}

function pickReport(value) {
  if (!value) return '';
  if (!value.report) return '';
  return value.report;
}

function statusLine(r) {
  const mark = r.ready === true ? '✓' : '✗';
  let line = `${mark} ${r.channel}：${r.detail}`;
  if (r.ready !== true) {
    if (r.fix) line += `\n   → ${r.fix}`;
  }
  return line;
}

/**
 * 注册三个工具。
 *
 * @param {object} ctx cordis 上下文（需要有 ctx.tools.register）
 * @returns {{ok:boolean, registered:string[], errors:string[]}}
 */
export function registerChannelTools(ctx) {
  const registered = [];
  const errors = [];
  const hasCtx = Boolean(ctx);
  const hasTools = hasCtx ? Boolean(ctx.tools) : false;
  const canRegister = hasTools ? typeof ctx.tools.register === 'function' : false;
  if (!canRegister) {
    return {
      ok: false,
      registered,
      errors: ['ctx.tools.register 不可用（宿主版本不支持，或插件没拿到 tools 服务）'],
    };
  }

  const reg = (spec) => {
    try {
      const d = ctx.tools.register(defineTool(spec));
      registered.push(spec.name);
      return typeof d === 'function' ? d : null;
    } catch (error) {
      errors.push(`${spec.name}: ${errText(error)}`);
      return null;
    }
  };

  reg({
    name: 'channel_send',
    description:
      '统一社交通道发送：一条入口发 QQ / B站 / 抖音，不用记三套参数。'
      + 'channel 取 qq / bili / douyin。target 因通道而异：'
      + 'qq 用 QQ 号（默认发主人）或 group:<群号>；bili 用 owner（私信主人）/ comment:<BV号> / dynamic；'
      + 'douyin 用 owner（默认）或对方昵称。'
      + '默认只允许发给主人；发别人要显式 allowOther=true 并自己承担风险。'
      + '群聊 / 他人私聊里传 scope 会被拒绝（scope 形如 private:<QQ号> 或 group:<群号>，本机会话不传）。',
    parameters: {
      channel: { type: 'string', required: true, description: 'qq / bili / douyin（也认 bilibili、抖音 等别名）' },
      text: { type: 'string', required: true, description: '要发送的正文' },
      target: { type: 'string', description: '目标；不传就用该通道的默认（一般是主人）' },
      dry: { type: 'boolean', description: '只预检不真发（B站/抖音支持；QQ 不支持）' },
      allowOther: { type: 'boolean', description: '允许发给非主人（默认 false，强烈不建议）' },
      scope: { type: 'string', description: '会话标识 private:<QQ号> / group:<群号>；本机 DSH 会话不传' },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          channel: { type: 'string' },
          code: { type: 'string' },
          detail: { type: 'string' },
          hint: { type: 'string' },
        },
      },
      render: (_args, value) => {
        if (value) {
          if (value.ok === true) return TEXT(value.detail ? value.detail : '已发送');
        }
        const parts = [];
        if (value) {
          if (value.code) parts.push(`[${value.code}]`);
        }
        if (value) {
          if (value.error) parts.push(value.error);
        }
        if (value) {
          if (value.hint) parts.push(`→ ${value.hint}`);
        }
        return TEXT(parts.join(' ') ? parts.join(' ') : '发送失败');
      },
    },
    async execute(args) {
      const a = args ? args : {};
      const result = await send({
        channel: a.channel,
        text: a.text,
        target: a.target,
        dry: a.dry === true,
        allowOther: a.allowOther === true,
        scope: a.scope,
      });
      return {
        ok: result.ok === true,
        channel: String(result.channel ? result.channel : ''),
        code: String(result.code ? result.code : ''),
        detail: String(result.detail ? result.detail : (result.error ? result.error : '')),
        hint: String(result.hint ? result.hint : ''),
      };
    },
  });

  reg({
    name: 'channel_status',
    description:
      '三通道自检：一次报出 QQ（SnowLuma/OneBot）、B站（cookie）、抖音（浏览器）各自是「已就绪 / 缺什么 / 怎么修」。'
      + '凭据一律掩码，不返回 token / cookie 明文。不确定能不能发的时候先跑这个。',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          ready: { type: 'integer' },
          total: { type: 'integer' },
          report: { type: 'string' },
        },
      },
      render: (_args, value) => TEXT(pickReport(value)),
    },
    async execute() {
      const r = await doctor({});
      const lines = ['社交通道自检：', ''];
      for (let i = 0; i < r.channels.length; i += 1) lines.push(statusLine(r.channels[i]));
      lines.push('');
      lines.push(`就绪 ${r.ready}/${r.total}`);
      lines.push(`配置文件：${r.config.file}`);
      return {
        ok: r.ok === true,
        ready: r.ready,
        total: r.total,
        report: lines.join('\n'),
      };
    },
  });

  reg({
    name: 'channel_setup',
    description:
      '首次运行向导：自动探测三通道的凭据并写进唯一配置文件（~/.dsh/surfcore/channels.json），'
      + '同时把 SnowLuma 三项镜像进桥接的 config.json。支持只配其中几项（only="qq,bili"）。'
      + '每项都会报「已就绪 / 缺什么 / 一条修复命令」。换电脑后第一条命令就跑它。',
    parameters: {
      only: { type: 'string', description: '只配这些通道，逗号分隔：qq,bili,douyin；不传=三项都配' },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          report: { type: 'string' },
          ready: { type: 'string' },
          notReady: { type: 'string' },
        },
      },
      render: (_args, value) => TEXT(pickReport(value)),
    },
    async execute(args) {
      const a = args ? args : {};
      const r = await setup({ only: a.only ? a.only : '' });
      return {
        ok: r.summary.ok === true,
        report: formatSetup(r),
        ready: r.summary.ready.join(' / '),
        notReady: r.summary.notReady.join(' / '),
      };
    },
  });

  // soul 四工具（2026-12-05 阶段 A）：soul_memory / soul_note / soul_diary / soul_goal。
  // 默认关（channels.json 的 soul.enabled !== true）→ 这里什么都不做，
  // 与改造前逐字节等价；工具名与 schema 与 dsh-agent-soul 完全一致。
  try {
    const cfg = readChannels();
    const soulCfg = cfg ? cfg.soul : null;
    const on = soulCfg ? soulCfg.enabled === true : false;
    if (on) {
      const soul = registerSoulTools(ctx, {
        getSoulConfig: () => {
          const now = readChannels();
          return now ? now.soul : {};
        },
      });
      for (let i = 0; i < soul.registered.length; i += 1) registered.push(soul.registered[i]);
      for (let i = 0; i < soul.errors.length; i += 1) errors.push(soul.errors[i]);
    }
  } catch (error) {
    errors.push(`soul 工具: ${errText(error)}`);
  }

  // 抖音评论两工具（2026-12-05 阶段 A）：douyin_comments_list / douyin_comment_reply。
  // 默认关（channels.json 的 douyinComments.enabled !== true）→ 这里什么都不做，
  // 与改造前逐字节等价；实现全部在本包 lib/douyin-comments/ 内，不依赖 dsh-douyin-watch。
  try {
    const dycfg = readChannels();
    const dyCfg = dycfg ? dycfg.douyinComments : null;
    const dyOn = dyCfg ? dyCfg.enabled === true : false;
    if (dyOn) {
      const dyc = registerDouyinCommentTools(ctx);
      for (let i = 0; i < dyc.registered.length; i += 1) registered.push(dyc.registered[i]);
      for (let i = 0; i < dyc.errors.length; i += 1) errors.push(dyc.errors[i]);
    }
  } catch (error) {
    errors.push(`douyinComments 工具: ${errText(error)}`);
  }

  // 抖音自动刷两工具（阶段 B）：autoWatch === true 才注册，默认关，与手动评论工具共存。
  try {
    const feedCfg = readChannels();
    const dyc = feedCfg ? feedCfg.douyinComments : null;
    if (dyc && dyc.autoWatch === true) {
      const feed = registerDouyinFeedTools(ctx);
      for (let i = 0; i < feed.registered.length; i += 1) registered.push(feed.registered[i]);
      for (let i = 0; i < feed.errors.length; i += 1) errors.push(feed.errors[i]);
    }
  } catch (error) {
    errors.push(`douyinFeed 工具: ${errText(error)}`);
  }
  // 头条三工具（2026-12-06）：toutiao_send_weitoutiao / toutiao_comments_list / toutiao_comment_reply。
  // 默认关（channels.json 的 toutiao / toutiaoComments 的 enabled !== true）→ 这里什么都不做，
  // 与改造前逐字节等价；实现全部在本包 lib/toutiao-send/ 与 lib/toutiao-comments/ 内。
  try {
    const tcfg = readChannels();
    const tt = tcfg ? tcfg.toutiao : null;
    const ttc = tcfg ? tcfg.toutiaoComments : null;
    const ttOn = (tt ? (tt.enabled === true) : false) ? true : ((ttc ? (ttc.enabled === true) : false) ? true : false);
    if (ttOn) {
      const ttreg = registerToutiaoTools(ctx);
      for (let i = 0; i < ttreg.registered.length; i += 1) registered.push(ttreg.registered[i]);
      for (let i = 0; i < ttreg.errors.length; i += 1) errors.push(ttreg.errors[i]);
    }
  } catch (error) {
    errors.push(`toutiao 工具: ${errText(error)}`);
  }
  // 通用头条工具（不限领域）：toutiaoGeneral.enabled !== false 才注册，默认开。
  try {
    const gcfg = tcfg ? tcfg.toutiaoGeneral : null;
    const gOn = gcfg ? (gcfg.enabled !== false) : true;
    if (gOn) {
      const greg = registerGeneralTools(ctx);
      for (let i = 0; i < greg.registered.length; i += 1) registered.push(greg.registered[i]);
      for (let i = 0; i < greg.errors.length; i += 1) errors.push(greg.errors[i]);
    }
  } catch (error) {
    errors.push(`通用头条工具: ${errText(error)}`);
  }
  return { ok: errors.length === 0, registered, errors };
}

/** 供设置页/诊断用：当前配置的安全视图。 */
export function channelSummary() {
  const cfg = readChannels();
  return publicView(cfg);
}

export { CHANNELS };
