/**
 * lib/toutiao-comments/tools.js —— 头条三工具注册（toutiaoComments/toutiao 开关，默认关）
 *   · toutiao_send_weitoutiao  发微头条（toutiao.enabled）
 *   · toutiao_comments_list    看评论（toutiaoComments.enabled）
 *   · toutiao_comment_reply    回评论（toutiaoComments.enabled）
 * 本文件不用 && / || / ??（本包编码约定）。
 */
import { listComments, replyComment, commentSessionStats, parseGroupId } from './index.js';

const TEXT = (text) => [{ type: 'text', text }];

function errText(error) {
  if (!error) return String(error);
  if (error.message) return String(error.message);
  return String(error);
}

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

export function registerToutiaoTools(ctx) {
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
    name: 'toutiao_send_weitoutiao',
    description:
      '发一条微头条（今日头条动态）。安全闸：出站内容过滤（网址/手机号/站外引导/禁词）、'
      + '同一句去重、小时/日额度（toutiao.perHour 默认 3 / perDay 默认 10）。'
      + '发布端点按调研推断，真发前请先 dry 预检。',
    parameters: {
      text: { type: 'string', required: true, description: '微头条正文' },
      images: { type: 'string', description: '图片 URL，逗号分隔（可选）' },
      dry: { type: 'boolean', description: '只预检（过完闸、造好请求体），不真发' },
      scope: { type: 'string', description: '会话标识；本机 DSH 会话不传' },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          dry: { type: 'boolean' },
          id: { type: 'string' },
          state: { type: 'string' },
          code: { type: 'string' },
          error: { type: 'string' },
          hint: { type: 'string' },
        },
      },
      render: (_args, value) => {
        if (!value) return TEXT('发微头条失败');
        if (value.ok !== true) {
          const parts = [];
          if (value.code) parts.push(`[${value.code}]`);
          if (value.error) parts.push(String(value.error));
          if (value.hint) parts.push(`→ ${value.hint}`);
          return TEXT(parts.join(' ') ? parts.join(' ') : '发微头条失败');
        }
        if (value.dry === true) return TEXT('预检通过：闸都过了，请求体已造好，没有真发');
        if (value.state === 'unverified') return TEXT('服务端 200 但没回 id，如实记为 unverified（已记账防重发），去后台确认');
        return TEXT(`已发出（id=${value.id ? value.id : '?'}）`);
      },
    },
    async execute(args) {
      const a = args ? args : {};
      const mod = await import('../toutiao-send/index.js');
      const images = a.images ? String(a.images).split(/[,，]/).map((s) => s.trim()).filter(Boolean) : [];
      const r = await mod.sendWeitoutiao({
        text: a.text,
        images,
        dry: a.dry === true,
        scope: a.scope,
      });
      // 2026-12-10 修：宿主要求无损 JSON——undefined 字段一律不放进结果对象
      const out2 = { ok: r.ok === true, dry: r.dry === true };
      if (r.id !== undefined) out2.id = String(r.id);
      if (r.state !== undefined) out2.state = String(r.state);
      if (r.code !== undefined) out2.code = String(r.code);
      if (r.error !== undefined) out2.error = String(r.error);
      if (r.hint !== undefined) out2.hint = String(r.hint);
      if (r.wouldPost !== undefined) out2.wouldPost = r.wouldPost;
      return out2;
    },
  });

  reg({
    name: 'toutiao_comments_list',
    description:
      '看某篇头条文章/微头条的评论列表（含楼中楼）。入参给文章链接、微头条链接或纯数字 group_id。'
      + '返回评论 id、昵称、内容、时间，并标注哪条是我自己发的（mine）。',
    parameters: {
      groupId: { type: 'string', description: '纯数字 group_id；和 url 二选一' },
      url: { type: 'string', description: '文章/微头条链接' },
      max: { type: 'number', description: '最多读多少条（默认 20）' },
      withReplies: { type: 'boolean', description: '要不要顺带读楼中楼（默认要）' },
      scope: { type: 'string', description: '会话标识；本机 DSH 会话不传' },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          groupId: { type: 'string' },
          total: { type: 'integer' },
          n: { type: 'integer' },
          code: { type: 'string' },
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
        const lines = [`文章 ${value.groupId}：共 ${value.total} 条评论，读到 ${value.n} 条`, ...briefItems(value.items)];
        return TEXT(lines.join('\n').slice(0, 4000));
      },
    },
    async execute(args) {
      const a = args ? args : {};
      const r = await listComments({
        groupId: a.groupId,
        url: a.url,
        max: a.max,
        withReplies: a.withReplies === false ? false : undefined,
        scope: a.scope,
      });
      return {
        ok: r.ok === true,
        groupId: String(r.groupId ? r.groupId : ''),
        total: num0(r.total),
        n: num0(r.n),
        items: Array.isArray(r.items) ? r.items : [],
        replies: Array.isArray(r.replies) ? r.replies : [],
        code: r.code ? String(r.code) : undefined,
        error: r.error ? String(r.error) : undefined,
        hint: r.hint ? String(r.hint) : undefined,
      };
    },
  });

  reg({
    name: 'toutiao_comment_reply',
    description:
      '回某条头条评论（或发顶层评论，不传 commentId 时）。安全闸：出站内容过滤、不许回自己发的、'
      + '每次会话最多 N 条（toutiaoComments.perSession，默认 5）、同一句去重、小时/日额度。'
      + '评论端点按调研推断，真发前请先 dry 预检。',
    parameters: {
      groupId: { type: 'string', description: '纯数字 group_id；和 url 二选一' },
      url: { type: 'string', description: '文章/微头条链接' },
      commentId: { type: 'string', description: '要回复的评论 id（不传=发顶层评论）' },
      matchText: { type: 'string', description: '没有 id 时用评论内容片段定位' },
      text: { type: 'string', description: '回复正文（默认上限 60 字）' },
      dry: { type: 'boolean', description: '只预检（过完所有闸、造好请求体），不真发' },
      scope: { type: 'string', description: '会话标识；本机 DSH 会话不传' },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          dry: { type: 'boolean' },
          cid: { type: 'string' },
          state: { type: 'string' },
          code: { type: 'string' },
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
        if (value.state === 'unverified') return TEXT('服务端 200 但没给 cid，记为 unverified（已记账防重发）');
        return TEXT(`已发出（cid=${value.cid ? value.cid : '?'}）`);
      },
    },
    async execute(args) {
      const a = args ? args : {};
      const r = await replyComment({
        groupId: a.groupId,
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
        groupId: String(r.groupId ? r.groupId : ''),
        repliedTo: r.repliedTo ? String(r.repliedTo) : undefined,
        cid: r.cid ? String(r.cid) : undefined,
        state: r.state ? String(r.state) : undefined,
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

export { parseGroupId, commentSessionStats };
