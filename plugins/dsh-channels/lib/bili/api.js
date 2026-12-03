/**
 * B站 API 直连层（2026-12-03 架构独立化 Phase E，精简版调度器专用）。
 *
 * 链路：lib/bili/scheduler.js → 本文件 → B站公开/登录态 HTTP API。
 * 凭据：channels.json channels.bili.credFile（唯一权威源，与 bili.js/readCred 同一份）；
 *   cookie / csrf 永不回显、不写日志、不进任何返回值。
 *
 * 请求形态与 lib/bili-send/commands/{comment,dm,dynamic}.mjs 同源（同一台机器上
 * 跑通过的报文），只抽调度器需要的六个方法；点赞/收藏/推荐流是 B站 稳定公开接口。
 *
 * 频控铁律（调用方 scheduler 兜底检查，本层不做账本）：
 *   评论每小时 ≤2、动态每类每日 ≤1、私信回复间隔 ≥60 秒。
 *
 * 编码约定：本文件不使用逻辑与/或运算符（&& / || / ??），一律 if 分支或三元。
 */
import crypto from 'node:crypto';
import { readCred } from '../bili.js';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/* WBI 签名表（与 bili-send/commands/comment.mjs 同一份；B站 用于反爬的固定混淆表）。 */
const MIXIN_TAB = [46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52];

function keyOf(u) {
  return String(u).slice(String(u).lastIndexOf('/') + 1, String(u).lastIndexOf('.'));
}

function errText(error) {
  if (!error) return String(error);
  if (error.message) return String(error.message);
  return String(error);
}

function fail(code, error, hint) {
  return { ok: false, code, error: String(error), hint: String(hint ? hint : '') };
}

function isPlain(v) {
  if (!v) return false;
  if (typeof v !== 'object') return false;
  if (Array.isArray(v)) return false;
  return true;
}

export function sleep(ms) {
  const wait = Number(ms) > 0 ? Number(ms) : 0;
  return new Promise((resolve) => setTimeout(resolve, wait));
}

/** 会话级缓存：nav 拿到的 mid 与 wbi key（进程内复用，nav 接口不宜高频打）。 */
const cache = { mid: '', wbiKey: '', wbiAt: 0 };

function loadCred(credFile) {
  const cred = readCred(String(credFile ? credFile : ''));
  if (cred.ok !== true) {
    return fail(cred.code ? cred.code : 'NO_CRED', cred.error ? cred.error : '凭据不可用', cred.hint ? cred.hint : '先在设置页完成 B站 登录');
  }
  return cred;
}

function cookieOf(cred) {
  return `SESSDATA=${cred.sessdata}; bili_jct=${cred.bili_jct}; buvid3=${cred.buvid3}`;
}

function headers(cred, referer) {
  return {
    'user-agent': UA,
    referer: referer ? referer : 'https://www.bilibili.com/',
    cookie: cookieOf(cred),
  };
}

async function jget(url, cred, timeoutMs, referer) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs > 0 ? timeoutMs : 15000);
  try {
    const res = await fetch(url, { headers: headers(cred, referer), signal: controller.signal });
    const body = await res.json().catch(() => ({}));
    return { http: res.status, body };
  } finally {
    clearTimeout(timer);
  }
}

async function jpostForm(url, params, cred, timeoutMs, referer) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs > 0 ? timeoutMs : 20000);
  try {
    const form = new URLSearchParams();
    const keys = Object.keys(params);
    for (const k of keys) form.set(k, String(params[k]));
    const res = await fetch(url, {
      method: 'POST',
      headers: { ...headers(cred, referer), 'content-type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
      signal: controller.signal,
    });
    const body = await res.json().catch(() => ({}));
    return { http: res.status, body };
  } finally {
    clearTimeout(timer);
  }
}

/** WBI 签名：返回 query string（含 wts 与 w_rid）；拿不到 key 时返回空串（降级无签名）。 */
async function wbiQuery(params, cred) {
  try {
    const now = Date.now();
    const stale = now - cache.wbiAt > 30 * 60 * 1000;
    if (cache.wbiKey === '') {
      stale = true;
    }
    if (stale) {
      const r = await jget('https://api.bilibili.com/x/web-interface/nav', cred, 10000);
      const d = r.body ? r.body.data : null;
      const img = d ? String(d.wbi_img ? d.wbi_img.img_url : '') : '';
      const sub = d ? String(d.wbi_img ? d.wbi_img.sub_url : '') : '';
      if (img === '') {
        return '';
      }
      if (sub === '') {
        return '';
      }
      cache.wbiKey = MIXIN_TAB.map((i) => (keyOf(img) + keyOf(sub))[i]).join('').slice(0, 32);
      cache.wbiAt = now;
    }
    const wts = Math.round(now / 1000);
    const clean = (v) => String(v).replace(/[!'()*]/g, '');
    const merged = { ...params, wts };
    const q = Object.keys(merged).sort()
      .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(k === 'wts' ? wts : clean(merged[k]))}`)
      .join('&');
    return `${q}&w_rid=${crypto.createHash('md5').update(q + cache.wbiKey).digest('hex')}`;
  } catch {
    return '';
  }
}

/** 登录态验活：nav 接口。成功时顺带缓存 mid。 */
export async function nav(credFile) {
  const cred = loadCred(credFile);
  if (cred.ok !== true) return cred;
  try {
    const r = await jget('https://api.bilibili.com/x/web-interface/nav', cred, 10000);
    const body = r.body ? r.body : {};
    if (body.code !== 0) {
      return fail('COOKIE_EXPIRED', `登录态无效（code=${body.code} ${body.message ? body.message : ''}）`, '重新复制 cookie 写进凭据文件');
    }
    const d = body.data ? body.data : {};
    cache.mid = String(d.mid ? d.mid : '');
    return { ok: true, mid: cache.mid, name: String(d.uname ? d.uname : ''), mobileVerified: d.mobile_verified === true };
  } catch (error) {
    const isAbort = error ? error.name === 'AbortError' : false;
    return fail(isAbort ? 'TIMEOUT' : 'NETWORK', isAbort ? 'nav 接口超时' : `连不上 B站：${errText(error)}`, '检查网络后重试');
  }
}

/**
 * 推荐流（热门视频列表，无需 WBI）。返回前 N 条 { bvid, title, up, desc }。
 * 候选过滤（已看过的）交给 memory，本层只拉原始列表。
 */
export async function feedPopular(credFile, { pageSize = 20 } = {}) {
  const cred = loadCred(credFile);
  if (cred.ok !== true) return cred;
  try {
    const r = await jget(`https://api.bilibili.com/x/web-interface/popular?ps=${pageSize}&pn=1`, cred, 15000);
    const body = r.body ? r.body : {};
    if (body.code !== 0) {
      return fail('FEED_FAILED', `推荐流 code=${body.code} ${body.message ? body.message : ''}`, '稍后重试；B站 接口偶发限流');
    }
    const rawList = isPlain(body.data) ? body.data.list : null;
    const list = Array.isArray(rawList) ? rawList : [];
    const out = [];
    for (const it of list) {
      const bvid = String(it ? (it.bvid ? it.bvid : '') : '').trim();
      if (bvid === '') continue;
      out.push({
        bvid,
        title: String(it.title ? it.title : '').trim(),
        up: String(isPlain(it.owner) ? String(it.owner.name ? it.owner.name : '') : '').trim(),
        desc: String(it.desc ? it.desc : '').trim(),
        aid: String(it.aid ? it.aid : ''),
      });
    }
    return { ok: true, items: out };
  } catch (error) {
    const isAbort = error ? error.name === 'AbortError' : false;
    return fail(isAbort ? 'TIMEOUT' : 'NETWORK', isAbort ? '推荐流超时' : `推荐流失败：${errText(error)}`, '检查网络后重试');
  }
}

/** bvid → aid（view 接口；评论/收藏都要 aid）。 */
async function resolveAid(bvid, cred) {
  const r = await jget(`https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(String(bvid))}`, cred, 10000);
  const body = r.body ? r.body : {};
  if (body.code !== 0) {
    return fail('VIEW_FAILED', `视频信息 code=${body.code} ${body.message ? body.message : ''}`, '确认 BV 号有效');
  }
  const d = body.data ? body.data : {};
  const ownerName = isPlain(d.owner) ? String(d.owner.name ? d.owner.name : '') : '';
  return { ok: true, aid: String(d.aid ? d.aid : ''), title: String(d.title ? d.title : ''), up: ownerName };
}

/** 点赞（like=1）。已赞过时 B站 返回负 code，按幂等成功处理（不重试）。 */
export async function like(credFile, bvid) {
  const cred = loadCred(credFile);
  if (cred.ok !== true) return cred;
  try {
    const view = await resolveAid(bvid, cred);
    if (view.ok !== true) return view;
    const r = await jpostForm('https://api.bilibili.com/x/web-interface/like', { bvid: String(bvid), like: 1, csrf: cred.bili_jct }, cred, 10000, `https://www.bilibili.com/video/${bvid}/`);
    const body = r.body ? r.body : {};
    if (body.code !== 0) {
      const codeNum = Number(body.code);
      if (codeNum === 65004) {
        return { ok: true, already: true, note: '已赞过（幂等）' };
      }
      if (codeNum === 10009) {
        return { ok: true, already: true, note: '已赞过（幂等）' };
      }
      return fail('LIKE_FAILED', `点赞 code=${body.code} ${body.message ? body.message : ''}`, '风控或接口变更；跳过不重试');
    }
    return { ok: true, bvid: String(bvid) };
  } catch (error) {
    return fail('LIKE_FAILED', `点赞失败：${errText(error)}`, '跳过不重试');
  }
}

/** 收藏进默认收藏夹。folderId 留空则自动取第一个（默认收藏夹）。 */
export async function fav(credFile, bvid, folderId) {
  const cred = loadCred(credFile);
  if (cred.ok !== true) return cred;
  try {
    const view = await resolveAid(bvid, cred);
    if (view.ok !== true) return view;
    let mediaId = String(folderId ? folderId : '').trim();
    if (mediaId === '') {
      const mid = cache.mid !== '' ? cache.mid : (await nav(credFile)).mid;
      const fr = await jget(`https://api.bilibili.com/x/v3/fav/folder/created/list?up_mid=${mid}&ps=5`, cred, 10000);
      const fb = fr.body ? fr.body : {};
      const rawFolders = isPlain(fb.data) ? fb.data.list : null;
      const fl = Array.isArray(rawFolders) ? rawFolders : [];
      if (fl.length === 0) {
        return fail('NO_FOLDER', '没有可用收藏夹', '在 B站 网页端建一个收藏夹后重试');
      }
      mediaId = String(fl[0].id ? fl[0].id : '');
    }
    const r = await jpostForm('https://api.bilibili.com/x/v3/fav/resource/deal', { rid: view.aid, type: 2, add_media_ids: mediaId, csrf: cred.bili_jct }, cred, 10000, `https://www.bilibili.com/video/${bvid}/`);
    const body = r.body ? r.body : {};
    if (body.code !== 0) {
      if (Number(body.code) === 11203) {
        return { ok: true, already: true, note: '已收藏过（幂等）' };
      }
      return fail('FAV_FAILED', `收藏 code=${body.code} ${body.message ? body.message : ''}`, '风控或接口变更；跳过不重试');
    }
    return { ok: true, bvid: String(bvid) };
  } catch (error) {
    return fail('FAV_FAILED', `收藏失败：${errText(error)}`, '跳过不重试');
  }
}

/** 评论（x/v2/reply/add，带 WBI 签名；报文与 comment.mjs 同源）。 */
export async function comment(credFile, bvid, message) {
  const cred = loadCred(credFile);
  if (cred.ok !== true) return cred;
  const text = String(message ? message : '').trim();
  if (text === '') return fail('EMPTY_COMMENT', '评论文案为空', 'AI 回合必须产出非空文案');
  try {
    const view = await resolveAid(bvid, cred);
    if (view.ok !== true) return view;
    const params = { type: 1, oid: view.aid, message: text, plat: '1', csrf: cred.bili_jct };
    const signed = await wbiQuery(params, cred);
    const url = signed !== ''
      ? `https://api.bilibili.com/x/v2/reply/add?${signed}`
      : 'https://api.bilibili.com/x/v2/reply/add';
    const r = await jpostForm(url, params, cred, 15000, `https://www.bilibili.com/video/${bvid}/`);
    const body = r.body ? r.body : {};
    if (body.code !== 0) {
      return fail('COMMENT_FAILED', `评论 code=${body.code} ${body.message ? body.message : ''}`, '风控/审核拦截或额度用完；跳过不重试');
    }
    return { ok: true, bvid: String(bvid), rpid: body.data ? String(body.data.rpid ? body.data.rpid : '') : '' };
  } catch (error) {
    return fail('COMMENT_FAILED', `评论失败：${errText(error)}`, '跳过不重试');
  }
}

/** 发文字动态（x/dynamic/feed/create/dyn，JSON 报文与 dynamic.mjs 同源）。 */
export async function dynamicPost(credFile, text) {
  const cred = loadCred(credFile);
  if (cred.ok !== true) return cred;
  const body = String(text ? text : '').trim();
  if (body === '') return fail('EMPTY_DYNAMIC', '动态文案为空', 'AI 回合必须产出非空文案');
  try {
    const qs = await wbiQuery({ csrf: cred.bili_jct }, cred);
    const url = qs !== ''
      ? `https://api.bilibili.com/x/dynamic/feed/create/dyn?${qs}`
      : `https://api.bilibili.com/x/dynamic/feed/create/dyn?csrf=${encodeURIComponent(cred.bili_jct)}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);
    const payload = JSON.stringify({
      dyn_req: {
        content: { contents: [{ raw_text: body, type: 1, biz_id: '' }] },
        scene: 1,
        meta: { app_meta: { from: 'create.dynamic.web', mobi_app: 'web' } },
      },
    });
    let res;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { ...headers(cred, 'https://t.bilibili.com/'), origin: 'https://t.bilibili.com', 'content-type': 'application/json' },
        body: payload,
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
    const out = await res.json().catch(() => ({}));
    if (out.code !== 0) {
      return fail('DYNAMIC_FAILED', `发动态 code=${out.code} ${out.message ? out.message : ''}`, '风控/额度/审核；跳过不重试');
    }
    const dynId = out.data ? String(out.data.dyn_id ? out.data.dyn_id : (out.data.dyn_id_str ? out.data.dyn_id_str : '')) : '';
    return { ok: true, dynId };
  } catch (error) {
    const isAbort = error ? error.name === 'AbortError' : false;
    return fail(isAbort ? 'TIMEOUT' : 'DYNAMIC_FAILED', isAbort ? '发动态超时' : `发动态失败：${errText(error)}`, '跳过不重试');
  }
}

/**
 * 私信会话列表（未读来源）。只保留调度器需要的字段：
 * talkerId / name / unread / lastFromMe / lastTs / lastText。正文 ≤120 字。
 */
export async function dmSessions(credFile) {
  const cred = loadCred(credFile);
  if (cred.ok !== true) return cred;
  try {
    const r = await jget('https://api.vc.bilibili.com/session_svr/v1/session_svr/get_sessions?session_type=1&group_id=0&count=50&mobi_app=web', cred, 15000);
    const body = r.body ? r.body : {};
    if (body.code !== 0) {
      return fail('DM_SESSIONS_FAILED', `会话列表 code=${body.code} ${body.message ? body.message : ''}`, '稍后重试');
    }
    const rawSessions = isPlain(body.data) ? body.data.session_list : null;
    const list = Array.isArray(rawSessions) ? rawSessions : [];
    const out = [];
    for (const s of list) {
      if (!s) continue;
      const last = s.last_msg ? s.last_msg : {};
      let lastText = '';
      try {
        const c = JSON.parse(String(last.content ? last.content : '{}'));
        lastText = String(c.content ? c.content : (c.text ? c.text : '')).trim();
      } catch {
        lastText = String(last.content ? last.content : '').trim();
      }
      const acct = isPlain(s.account_info) ? s.account_info : {};
      const cacheMid = cache.mid !== '' ? cache.mid : '-1';
      out.push({
        talkerId: String(s.talker_id ? s.talker_id : ''),
        name: String(acct.name ? acct.name : '').trim(),
        unread: Number(s.unread_count ? s.unread_count : 0),
        lastFromMe: Number(last.sender_uid ? last.sender_uid : 0) === Number(cacheMid),
        lastTs: Number(last.timestamp ? last.timestamp : 0),
        lastText: lastText.slice(0, 120),
      });
    }
    return { ok: true, sessions: out };
  } catch (error) {
    return fail('DM_SESSIONS_FAILED', `会话列表失败：${errText(error)}`, '稍后重试');
  }
}

/** 发私信（web_im/send_msg，form 报文与 dm.mjs 同源）。调用方已管 60 秒间隔。 */
export async function dmSend(credFile, toMid, text) {
  const cred = loadCred(credFile);
  if (cred.ok !== true) return cred;
  const body = String(text ? text : '').trim();
  if (body === '') return fail('EMPTY_DM', '私信文案为空', 'AI 回合必须产出非空文案');
  if (!/^\d+$/.test(String(toMid))) return fail('BAD_MID', '收信 mid 不是数字', '从 dmSessions 的 talkerId 取');
  try {
    if (cache.mid === '') {
      const n = await nav(credFile);
      if (n.ok !== true) return n;
    }
    const form = {
      'msg[sender_uid]': cache.mid,
      'msg[receiver_id]': String(toMid),
      'msg[receiver_type]': '1',
      'msg[msg_type]': '1',
      'msg[msg_status]': '0',
      'msg[timestamp]': String(Math.floor(Date.now() / 1000)),
      'msg[dev_id]': `WEB-${crypto.randomUUID().toUpperCase()}`,
      'msg[content]': JSON.stringify({ content: body }),
      csrf: cred.bili_jct,
    };
    const r = await jpostForm('https://api.vc.bilibili.com/web_im/v1/web_im/send_msg', form, cred, 15000);
    const out = r.body ? r.body : {};
    if (out.code !== 0) {
      return fail('DM_SEND_FAILED', `发私信 code=${out.code} ${out.message ? out.message : ''}`, '风控或关系限制；跳过不重试');
    }
    return { ok: true, toMid: String(toMid) };
  } catch (error) {
    return fail('DM_SEND_FAILED', `发私信失败：${errText(error)}`, '跳过不重试');
  }
}

/** 状态视图（凭据侧）：只回有没有、掩码不回明文。 */
export function credView(credFile) {
  const cred = loadCred(credFile);
  if (cred.ok !== true) {
    return { present: false, code: cred.code, error: cred.error, hint: cred.hint };
  }
  return { present: true, sessdataLen: String(cred.sessdata).length, jctLen: String(cred.bili_jct).length, mid: String(cred.mid ? cred.mid : ''), name: String(cred.name ? cred.name : '') };
}

export const __test = { cookieOf, wbiQuery, headers, MIXIN_TAB };
export default { nav, feedPopular, like, fav, comment, dynamicPost, dmSessions, dmSend, credView, sleep };
