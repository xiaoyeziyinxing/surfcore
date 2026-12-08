/**
 * lib/douyin-comments/tools.js —— 把评论能力注册成 DSH 工具（阶段 A）
 * ============================================================================
 * 注册两个工具（douyinComments.enabled === true 时才会被 lib/tools.js 调到，默认关）：
 *   · douyin_comments_list   看某视频的评论（awemeId 或视频链接）
 *   · douyin_comment_reply   回某条评论（先过出站过滤/自评论判定/频率限制）
 *
 * 凭据不入参（同 channel_send 的约定）；scope 走 store.js 的 assertOwnerScope。
 * 本文件不用 && / || / ??（本包编码约定）。
 * ============================================================================
 */
import { listComments, replyComment, commentSessionStats, parseAwemeId } from './index.js';

const TEXT = (text) => [{ type: 'text', text }];

function errText(error) {
  if (!error) return String(error);
  if (error.message) return String(error.message);
  return String(error);
}

/** Number 的安全版：不是有限数就给 0（替代 `Number(x) || 0` 的写法）。 */
function num0(v) {
  const n = Number(v);
  if (Number.isFinite(n)) return n;
  return 0;
}

function briefItems(items) {
  const rows = [];
  const cap = Array.isArray(items) ? Math.min(items.length, 50) : 0;
  for (let i = 0; i < cap; i += 1) {
    const it = items[i];
    const flags = [];
    if (it.mine === true) flags.push('我发的');
    if (it.is_reply === true) flags.push(`楼中楼→${it.parent_nick ? it.parent_nick : it.root_cid}`);
    const when = Number(it.time) > 0 ? new Date(Number(it.time) * 1000).toLocaleString('zh-CN', { hour12: false }) : '?';
    rows.push(`${i + 1}. [${it.cid}] ${it.nick}${flags.length ? `（${flags.join('，')}）` : ''} ${when}：${String(it.text ? it.text : '')}`);
  }
  return rows;
}

/**
 * @param {object} ctx cordis 上下文（需要 ctx.tools.register）
 * @returns {{ok:boolean, registered:string[], errors:string[]}}
 */
export function registerDouyinCommentTools(ctx) {
  const registered = [];
  const errors = [];
  const hasCtx = Boolean(ctx);
  const hasTools = hasCtx ? Boolean(ctx.tools) : false;
  const canRegister = hasTools ? typeof ctx.tools.register === 'function' : false;
  if (!canRegister) {
    return { ok: false, registered, errors: ['ctx.tools.register 不可用'] };
  }
  const reg = (spec) => {
    try {
      ctx.tools.register(spec);
      registered.push(spec.name);
    } catch (error) {
      errors.push(`${spec.name}: ${errText(error)}`);
    }
  };

  reg({
    name: 'douyin_comments_list',
    description:
      '看某个抖音视频的评论列表（含楼中楼）。入参给视频链接（分享口令里的 https://v.douyin.com 或 www.douyin.com/video/<id>）'
      + '或纯数字视频 id。返回评论 id、昵称、内容、时间，并标注哪条是我自己发的（mine）。',
    parameters: {
      awemeId: { type: 'string', description: '纯数字视频 id；和 url 二选一' },
      url: { type: 'string', description: '视频链接（/video/<id> / /note/<id> / ?modal_id=<id>）' },
      max: { type: 'number', description: '最多读多少条顶层评论（默认 20，上限 20）' },
      withReplies: { type: 'boolean', description: '要不要顺带读楼中楼（默认要；不要更快）' },
      scope: { type: 'string', description: '会话标识；本机 DSH 会话不传' },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          aweme: { type: 'string' },
          total: { type: 'integer' },
          n: { type: 'integer' },
          error: { type: 'string' },
          hint: { type: 'string' },
        },
      },
      render: (_args, value) => {
        if (!value) return TEXT('读评论失败');
        if (value.ok !== true) {
          const parts = [];
          if (value.code) parts.push(`[${value.code}]`);
          if (value.error) parts.push(String(value.error));
          if (value.hint) parts.push(`→ ${value.hint}`);
          return TEXT(parts.join(' ') ? parts.join(' ') : '读评论失败');
        }
        const lines = [`视频 ${value.aweme}：共 ${value.total} 条评论，读到 ${value.n} 条`, ...briefItems(value.items)];
        return TEXT(lines.join('\n').slice(0, 4000));
      },
    },
    async execute(args) {
      const a = args ? args : {};
      const r = await listComments({
        awemeId: a.awemeId,
        url: a.url,
        max: a.max,
        withReplies: a.withReplies === false ? false : undefined,
        scope: a.scope,
      });
      return {
        ok: r.ok === true,
        aweme: String(r.aweme ? r.aweme : ''),
        total: num0(r.total),
        n: num0(r.n),
        author: r.author ? r.author : undefined,
        my: r.my ? r.my : undefined,
        items: Array.isArray(r.items) ? r.items : [],
        replies: Array.isArray(r.replies) ? r.replies : [],
        code: r.code ? String(r.code) : undefined,
        error: r.error ? String(r.error) : undefined,
        hint: r.hint ? String(r.hint) : undefined,
      };
    },
  });

  reg({
    name: 'douyin_comment_reply',
    description:
      '回复某条抖音评论（或给视频发顶层评论，不传 commentId 时）。安全闸：出站内容过滤（网址/手机号/站外引导/禁词）、'
      + '不许回自己发的评论、每次会话最多 N 条（douyinComments.perSession，默认 5）、同一句去重、小时/日额度。'
      + '定位评论可传 commentId，或传 matchText 用评论内容找。',
    parameters: {
      awemeId: { type: 'string', description: '纯数字视频 id；和 url 二选一' },
      url: { type: 'string', description: '视频链接' },
      commentId: { type: 'string', description: '要回复的评论 id（不传=发顶层评论）' },
      matchText: { type: 'string', description: '没有 id 时用评论内容片段定位（取第一条命中的）' },
      text: { type: 'string', description: '回复正文（默认上限 60 字，公开评论越短越安全）' },
      dry: { type: 'boolean', description: '只预检（过完所有闸、造好请求体），不真发' },
      scope: { type: 'string', description: '会话标识；本机 DSH 会话不传' },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          code: { type: 'string' },
          cid: { type: 'string' },
          error: { type: 'string' },
          hint: { type: 'string' },
        },
      },
      render: (_args, value) => {
        if (!value) return TEXT('回复失败');
        if (value.ok !== true) {
          const parts = [];
          if (value.code) parts.push(`[${value.code}]`);
          if (value.error) parts.push(String(value.error));
          if (value.hint) parts.push(`→ ${value.hint}`);
          return TEXT(parts.join(' ') ? parts.join(' ') : '回复失败');
        }
        if (value.dry === true) return TEXT('预检通过：所有闸都过了，请求体已造好，没有真发');
        const head = value.cid ? `已发出（cid=${value.cid}）` : '已发出（服务端 200 但没给 cid，记为 unverified，已记账防重发）';
        const note = value.landNote ? `；${value.landNote}` : '';
        return TEXT(`${head}${note}`);
      },
    },
    async execute(args) {
      const a = args ? args : {};
      const r = await replyComment({
        awemeId: a.awemeId,
        url: a.url,
        commentId: a.commentId,
        matchText: a.matchText,
        text: a.text,
        dry: a.dry === true,
        scope: a.scope,
      });
      return {
        ok: r.ok === true,
        dry: r.dry === true,
        aweme: String(r.aweme ? r.aweme : ''),
        repliedTo: r.repliedTo ? String(r.repliedTo) : undefined,
        cid: r.cid ? String(r.cid) : undefined,
        state: r.state ? String(r.state) : undefined,
        landed: r.landed,
        landNote: r.landNote ? String(r.landNote) : undefined,
        sessionUsed: num0(r.sessionUsed),
        sessionLimit: num0(r.sessionLimit),
        code: r.code ? String(r.code) : undefined,
        error: r.error ? String(r.error) : undefined,
        hint: r.hint ? String(r.hint) : undefined,
        wouldPost: r.wouldPost ? r.wouldPost : undefined,
      };
    },
  });

  return { ok: errors.length === 0, registered, errors };
}

export { parseAwemeId, commentSessionStats };
