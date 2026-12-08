/**
 * B站 行为调度器（2026-12-03 架构独立化 Phase E，精简版）。
 *
 * 职责（替代 surfcore 内联的「B站生物钟」，surfcore 退役后独立存活）：
 *   · 60 秒 tick：四类动态时段检查（到点触发一次，过点不补；当日已发跳过）；
 *   · 觉醒流程：feed 拉推荐 → 候选发给 B站会话（aiRound 回 JSON）→
 *     点赞/收藏/评论（频控：评论每小时 ≤2）→ 发四类动态 → 记当日已发；
 *   · 私信轮询（每 10 分钟）：未读 → AI 回复 → 发送（间隔 ≥60 秒）。
 *
 * 依赖注入（测试可全部 fake）：
 *   apiFactory() → { nav, feedPopular, like, fav, comment, dynamicPost, dmSessions, dmSend }
 *   aiRound(prompt) → Promise<string>（DSH 会话回合，宿主组装；测试传假实现）
 *   getConfig() → biliScheduler 配置块（每 tick 重读，改动即时生效）
 *   memory → lib/bili/memory.js 的三本账
 *
 * 频控铁律（配置只许更严，硬顶写死）：评论每小时 ≤2；动态每类每日 ≤1；私信回复间隔 ≥60 秒。
 *
 * 编码约定：本文件不使用逻辑与/或运算符（&& / || / ??），一律 if 分支或三元。
 *
 * 长任务派发（2026-12-04）：私信 inbound 文本经 aiRound 第三参交给派发闸门；
 * 命中派发时 aiRound 返回派发标记，本轮不 dmSend（派发任务在绑定会话执行）。
 */
import { slotDue, parseClock } from './memory.js';
import { sleep } from './api.js';
import { isDispatchedMarker } from '../dispatch-marker.js';

export const DYNAMIC_KINDS = ['best', 'game', 'anime', 'gaming'];
export const KIND_LABELS = { best: '一类·精选', game: '二类·游戏', anime: '三类·动画', gaming: '四类·游戏区' };

export function schedulerDefaults() {
  return {
    enabled: false,
    dynamics: { best: '08:00', game: '12:00', anime: '16:00', gaming: '20:00' },
    commentQuotaPerHour: 2,
    dmPollMinutes: 10,
    graceMinutes: 15,
  };
}

const COMMENT_HARD_CAP_PER_HOUR = 2;
const DM_GAP_HARD_MS = 60000;
/** 空选退避：同一时段最多空转 N 轮（含解析失败与主动空选），之后本时段放弃。 */
const EMPTY_PICK_GIVE_UP_AFTER = 3;
const EMPTY_PICK_COUNTS = new Map();
/** 兜底动态：AI 没给出文案时用一句通用短句，避免整轮纯空转。 */
const FALLBACK_DYNAMIC = '刷了一圈推荐，先记下几个有意思的，回头慢慢聊～';

function emptyPickKey(kind, cfg, atMs) {
  const clock = cfg.dynamics[kind] ? cfg.dynamics[kind] : '';
  const day = new Date(atMs);
  return `${String(kind)}|${clock}|${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`;
}

function emptyPickCount(key) {
  const n = Number(EMPTY_PICK_COUNTS.get(key));
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.floor(n));
}

function bumpEmptyPick(key) {
  const n = emptyPickCount(key) + 1;
  EMPTY_PICK_COUNTS.set(key, n);
  return n;
}

function clearEmptyPick(key) {
  EMPTY_PICK_COUNTS.delete(key);
}


function clampQuota(value) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return COMMENT_HARD_CAP_PER_HOUR;
  return Math.max(0, Math.min(COMMENT_HARD_CAP_PER_HOUR, n));
}

function isPlainObject(v) {
  if (!v) return false;
  if (typeof v !== 'object') return false;
  if (Array.isArray(v)) return false;
  return true;
}

function defaultLog(msg) {
  try { console.log(`[dsh-channels] ${msg}`); } catch { /* 日志失败不影响主链路 */ }
}

/** 归一配置：缺省补默认，非法值回退；配额只许 ≤ 硬顶。 */
export function normalizeSchedulerConfig(raw) {
  const src = isPlainObject(raw) ? raw : {};
  const out = schedulerDefaults();
  if (typeof src.enabled === 'boolean') out.enabled = src.enabled;
  const dyn = isPlainObject(src.dynamics) ? src.dynamics : {};
  for (const kind of DYNAMIC_KINDS) {
    const parsed = parseClock(dyn[kind], out.dynamics[kind]);
    out.dynamics[kind] = parsed.text;
  }
  out.commentQuotaPerHour = clampQuota(src.commentQuotaPerHour);
  const poll = Math.round(Number(src.dmPollMinutes));
  if (Number.isFinite(poll)) out.dmPollMinutes = Math.max(1, Math.min(120, poll));
  const grace = Math.round(Number(src.graceMinutes));
  if (Number.isFinite(grace)) out.graceMinutes = Math.max(1, Math.min(120, grace));
  return out;
}

/** 从 AI 回复里抠第一个 JSON 对象；抠不到返回 null。 */
export function parsePlan(replyText) {
  const text = String(replyText ? replyText : '');
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0) return null;
  if (end <= start) return null;
  try {
    const plan = JSON.parse(text.slice(start, end + 1));
    if (!isPlainObject(plan)) return null;
    return plan;
  } catch {
    return null;
  }
}

/** 觉醒提示词（精简版：选题 + 评论 + 该类动态文案，一次产出）。 */
export function buildAwakenPrompt(kind, candidates, now) {
  const label = KIND_LABELS[kind] ? KIND_LABELS[kind] : kind;
  const lines = [];
  lines.push(`【B站觉醒·${label}】现在是 ${new Date(now ? now : Date.now()).toTimeString().slice(0, 5)}，请你刷刷推荐流并完成一轮「选题 + 互动 + 发动态」。`);
  lines.push('候选视频（已过滤近期看过的）：');
  const list = Array.isArray(candidates) ? candidates.slice(0, 10) : [];
  if (list.length === 0) lines.push('（本次没有新鲜候选，直接给动态文案即可，pick 留空对象）');
  for (const c of list) {
    const title = c.title ? String(c.title) : '';
    const up = c.up ? String(c.up) : '未知';
    lines.push(`- ${c.bvid}《${title.slice(0, 40)}》UP:${up}`);
  }
  lines.push('');
  lines.push('要求：只输出一个 JSON 对象（不要解释、不要代码块），字段：');
  lines.push('  {"pick":{"bvid":"候选里的 BV 号，没有合适的就留空字符串","comment":"给这条视频的评论，口语短句 20~50 字，可以留空"},"dynamic":"要发的动态文案 30~80 字，像随口分享，不用 Markdown"}');
  lines.push('注意：bvid 留空时 dynamic 必须照常给一条文案（哪怕候选全不合适也要发这条动态）；不要连 bvid 和 dynamic 一起留空。');
  lines.push('限制：不聊政治/时政/娱乐圈；不透露任何私人信息；评论与动态都用你自己的口吻。');
  return lines.join('\n');
}

/** 私信回复提示词（精简版：一段对话一次回复）。 */
export function buildDmReplyPrompt(session) {
  const who = String(session.name ? session.name : `mid ${session.talkerId}`);
  return [
    `【B站私信·回复】${who} 给你发来了私信，请回复一句：`,
    `对方说：${String(session.lastText ? session.lastText : '（无正文）').slice(0, 120)}`,
    '要求：只输出要回复的正文（一句话，20~60 字，你的口吻）；不要 JSON、不要解释、不要提任何私人信息；',
    '如果对方只是打招呼，就自然地回应，不要编话题。',
  ].join('\n');
}

/**
 * @param {{
 *   apiFactory: () => object,
 *   aiRound: (prompt: string, kind: string) => Promise<string>,
 *   memory: object,
 *   getConfig?: () => object,
 *   log?: (msg: string) => void,
 *   now?: () => number,
 * }} options
 */
export function createBiliScheduler({ apiFactory, aiRound, memory, getConfig, log, now } = {}) {
  const note = typeof log === 'function' ? log : defaultLog;
  const clockNow = typeof now === 'function' ? now : (() => Date.now());
  const readCfg = typeof getConfig === 'function' ? getConfig : (() => schedulerDefaults());
  const callAi = typeof aiRound === 'function' ? aiRound : (async () => '');

  let timer = null;
  let running = false;
  let lastDmPollAt = 0;
  let tickCount = 0;
  let lastBeatAt = 0;
  const state = { lastRun: '', lastAwakenKind: '', lastError: '', todaySentKinds: [], lastDmReplyAt: '' };
  // 已跳过的官方/系统号（内存即可，重启清空）：同一 talkerId 每次运行只记一次日志（2026-12-06）。
  const skippedOfficial = new Set();

  function cfgNow() {
    return normalizeSchedulerConfig(readCfg());
  }

  /** 纯函数：当前到点且当日未发的 kind 列表（过点不补由 slotDue 的 grace 窗口保证）。 */
  function dueKinds(cfg, atMs) {
    const out = [];
    for (const kind of DYNAMIC_KINDS) {
      const clockText = cfg.dynamics[kind];
      if (slotDue(atMs, clockText, cfg.graceMinutes) !== true) continue;
      if (memory.sentToday(kind, atMs) === true) continue;
      out.push(kind);
    }
    return out;
  }

  /** 觉醒一轮：feed → AI 选题 → 互动 → 动态。每步失败只记日志，不抛。 */
  async function runAwaken(kind, cfg) {
    const atMs = clockNow();
    const api = apiFactory();
    const st = { kind, feed: 0, liked: false, faved: false, commented: false, dynamic: false, plan: null, usedFallback: false };
    const emptyKey = emptyPickKey(kind, cfg, atMs);
    // 空选退避：同一时段连续 N 次空选后本轮直接放弃，不再投递 AI（防 token 空转）。
    if (emptyPickCount(emptyKey) >= EMPTY_PICK_GIVE_UP_AFTER) {
      note(`[bili-scheduler] ${kind} 本时段空选已达 ${EMPTY_PICK_GIVE_UP_AFTER} 次，放弃本轮（下个时段再试）`);
      return { ok: false, why: 'empty-pick-give-up', ...st };
    }
    // ① feed
    const feed = await api.feedPopular();
    if (feed.ok !== true) {
      note(`[bili-scheduler] ${kind} 推荐流失败：${feed.error}`);
      state.lastError = `feed: ${feed.error}`;
      return { ok: false, why: 'feed-failed', ...st };
    }
    // ② 候选过滤（7 天内看过的丢掉）
    const fresh = [];
    for (const item of feed.items) {
      if (memory.seenRecently(item.bvid) !== true) fresh.push(item);
      if (fresh.length >= 10) break;
    }
    st.feed = fresh.length;
    // ③ AI 回合
    const prompt = buildAwakenPrompt(kind, fresh, atMs);
    const reply = await callAi(prompt, `awaken:${kind}`);
    const plan = parsePlan(reply);
    st.plan = plan;
    if (!plan) {
      const n = bumpEmptyPick(emptyKey);
      note(`[bili-scheduler] ${kind} AI 回复没有可解析的 JSON，跳过互动只发兜底动态（解析失败第 ${n}/${EMPTY_PICK_GIVE_UP_AFTER} 次）`);
    } else {
      const pickObj = isPlainObject(plan.pick) ? plan.pick : {};
      const rawBvid = String(pickObj.bvid ? pickObj.bvid : '').trim();
      if (rawBvid === '') {
        const n = bumpEmptyPick(emptyKey);
        note(`[bili-scheduler] ${kind} AI 本轮主动空选（bvid 为空，第 ${n}/${EMPTY_PICK_GIVE_UP_AFTER} 次）`);
      } else {
        clearEmptyPick(emptyKey);
      }
    }
    // ④ 互动（评论受小时配额硬顶；点赞/收藏幂等，失败不阻断）
    const hasPick = plan ? isPlainObject(plan.pick) : false;
    const pick = hasPick ? plan.pick : {};
    const bvid = String(pick.bvid ? pick.bvid : '').trim();
    if (bvid !== '') {
      if (/^BV[0-9A-Za-z]{10}$/.test(bvid)) {
        try {
          const likeRes = await api.like(bvid);
          st.liked = likeRes.ok === true;
          const favRes = await api.fav(bvid);
          st.faved = favRes.ok === true;
          if (likeRes.ok === true) {
            if (favRes.ok === true) {
              const seenTitle = pick.title ? String(pick.title) : '';
              memory.markSeen(bvid, { title: seenTitle });
            }
          }
        } catch (error) {
          note(`[bili-scheduler] ${kind} 互动异常：${error ? error.message : error}`);
        }
        const quotaNow = memory.commentsLastHour(atMs);
        const cap = Math.min(clampQuota(cfg.commentQuotaPerHour), COMMENT_HARD_CAP_PER_HOUR);
        const cmtText = String(pick.comment ? pick.comment : '').trim();
        const hasQuota = quotaNow < cap;
        const hasText = cmtText !== '';
        if (hasQuota) {
          if (hasText) {
            try {
              const cmt = await api.comment(bvid, cmtText);
              st.commented = cmt.ok === true;
              if (cmt.ok === true) memory.markComment(atMs);
              else note(`[bili-scheduler] ${kind} 评论被拒（不重试）：${cmt.error}`);
            } catch (error) {
              note(`[bili-scheduler] ${kind} 评论异常：${error ? error.message : error}`);
            }
          }
        }
        await sleep(2000);
      }
    }
    // ⑤ 四类动态（文案来自 plan.dynamic；动态是本轮的目的，失败不记已发）
    const hasDyn = plan ? (typeof plan.dynamic === 'string') : false;
    const aiDynText = hasDyn ? plan.dynamic.trim() : '';
    let dynText = aiDynText;
    if (dynText === '') {
      dynText = FALLBACK_DYNAMIC;
      st.usedFallback = true;
      note(`[bili-scheduler] ${kind} 没有动态文案，改用兜底动态（本轮照发，不空转）`);
    }
    try {
      const dyn = await api.dynamicPost(dynText);
      if (dyn.ok === true) {
        st.dynamic = true;
        memory.markSent(kind, { dynId: dyn.dynId }, atMs);
        state.lastRun = new Date(atMs).toISOString();
        state.lastAwakenKind = kind;
        state.lastError = '';
        note(`[bili-scheduler] ${kind}（${KIND_LABELS[kind]}）动态已发（dynId=${dyn.dynId}）`);
        return { ok: true, ...st };
      }
      state.lastError = `${kind}: ${dyn.error}`;
      note(`[bili-scheduler] ${kind} 发动态失败（不重试轰炸）：${dyn.error}`);
      return { ok: false, why: 'dynamic-failed', ...st };
    } catch (error) {
      state.lastError = `${kind}: ${error ? error.message : error}`;
      note(`[bili-scheduler] ${kind} 发动态异常：${error ? error.message : error}`);
      return { ok: false, why: 'dynamic-throw', ...st };
    }
  }

  /** 官方/系统号名字名单（社区中心等：系统提醒不是真人私信，不进回复链路，2026-12-06）。 */
  const OFFICIAL_DM_NAMES = ['社区中心', '哔哩哔哩', '哔哩哔哩活动', '直播姬', '会员购'];

  /** 官方号判据（与 bili-send dm.mjs 同规则：数字 mid < 1000 视为系统/官方号；另加名字名单兜底）。 */
  function officialReason(s) {
    const tid = String(s.talkerId ? s.talkerId : '');
    if (/^\d+$/.test(tid) === true) {
      if (Number(tid) < 1000) return `数字 mid 小于 1000（mid=${tid}）`;
    }
    const nm = String(s.name ? s.name : '');
    for (const official of OFFICIAL_DM_NAMES) {
      if (nm === official) return `名字命中官方名单（${official}）`;
    }
    return '';
  }

  /** 选一封要回复的私信：官方/系统号直接跳过（同一 talkerId 只记一次日志），返回首个真人会话。 */
  function pickDmTarget(sessions) {
    let target = null;
    for (const s of Array.isArray(sessions) ? sessions : []) {
      if (Number(s.unread) <= 0) continue;
      if (s.lastFromMe === true) continue;
      const reason = officialReason(s);
      if (reason === '') {
        target = s;
        break;
      }
      const key = String(s.talkerId ? s.talkerId : `name:${s.name ? s.name : 'unknown'}`);
      if (skippedOfficial.has(key) !== true) {
        skippedOfficial.add(key);
        const who = s.name ? String(s.name) : `mid ${s.talkerId}`;
        note(`[bili-scheduler] 跳过官方/系统号私信，不回复：${who}（判据：${reason}）`);
      }
    }
    return target;
  }

  /** 私信轮询一轮：未读 → AI 回复 → 发送（硬间隔 60 秒）。
   *  2026-12-06 修：官方/系统号（数字 mid < 1000 或名字在名单内）的会话不进回复链路，
   *  否则「社区中心」的安全提醒会被当成真人私信，反复塞进视频会话要 AI 回复。 */
  async function pollDm(cfg) {
    const atMs = clockNow();
    const api = apiFactory();
    const sess = await api.dmSessions();
    if (sess.ok !== true) {
      state.lastError = `dm: ${sess.error}`;
      note(`[bili-scheduler] 私信轮询失败：${sess.error}`);
      return { ok: false, why: 'sessions-failed' };
    }
    const target = pickDmTarget(sess.sessions);
    if (!target) return { ok: true, why: 'no-unread', checked: sess.sessions.length };
    if (memory.dmGapOk(atMs, DM_GAP_HARD_MS) !== true) {
      note('[bili-scheduler] 私信回复间隔不足 60 秒，本轮跳过');
      return { ok: false, why: 'gap-guard', talkerId: target.talkerId };
    }
    const inbound = String(target.lastText === undefined ? '' : target.lastText);
    const replyText = String(await callAi(buildDmReplyPrompt(target), 'dm:reply', inbound)).trim();
    if (isDispatchedMarker(replyText)) {
      note(`[bili-scheduler] 私信长任务已转派发，本轮不 dmSend（talkerId=${target.talkerId}）`);
      return { ok: true, why: 'dispatched', talkerId: target.talkerId };
    }
    const cleaned = replyText.replace(/^【[^】]*】/, '').trim().slice(0, 200);
    if (cleaned === '') {
      note('[bili-scheduler] AI 没有给出私信回复正文，跳过');
      return { ok: false, why: 'empty-reply', talkerId: target.talkerId };
    }
    try {
      const sent = await api.dmSend(target.talkerId, cleaned);
      if (sent.ok !== true) {
        state.lastError = `dm-send: ${sent.error}`;
        note(`[bili-scheduler] 私信发送失败（不重试轰炸）：${sent.error}`);
        return { ok: false, why: 'send-failed', talkerId: target.talkerId };
      }
      memory.markDm(atMs);
      state.lastDmReplyAt = new Date(atMs).toISOString();
      state.lastError = '';
      const who = target.name ? String(target.name) : String(target.talkerId);
      note(`[bili-scheduler] 已回复 ${who} 的私信`);
      return { ok: true, talkerId: target.talkerId };
    } catch (error) {
      state.lastError = `dm-send: ${error ? error.message : error}`;
      return { ok: false, why: 'send-throw', talkerId: target.talkerId };
    }
  }

  /** 60 秒 tick：时段检查 + 私信轮询计时。
   *  2026-12-06：每轮都记一条心跳（tickCount / lastBeatAt），否则日志里只有启动那一行，
   *  没法判断定时器到底有没有真的跑起来。 */
  async function tick() {
    tickCount += 1;
    lastBeatAt = clockNow();
    const cfg = cfgNow();
    // 心跳日志不必每分钟一行（一天 1440 行太吵）：首轮 + 每 10 轮记一次，够证明定时器真在跑。
    const beatLog = tickCount === 1 ? true : (tickCount % 10 === 0);
    if (cfg.enabled !== true) {
      if (beatLog) note(`[bili-scheduler] tick#${tickCount} 心跳：enabled=false，本轮跳过`);
      return { skipped: true };
    }
    if (running) {
      if (beatLog) note(`[bili-scheduler] tick#${tickCount} 心跳：上一轮未结束，本轮跳过`);
      return { skipped: true, why: 'running' };
    }
    running = true;
    try {
      const kinds = dueKinds(cfg, clockNow());
      if (beatLog) note(`[bili-scheduler] tick#${tickCount} 心跳：到点 ${kinds.length} 类，私信轮询按 ${cfg.dmPollMinutes} 分钟计`);
      if (kinds.length > 0) {
        await runAwaken(kinds[0], cfg);
      }
      const gap = cfg.dmPollMinutes * 60 * 1000;
      const dmDue = lastDmPollAt === 0 ? true : (clockNow() - lastDmPollAt >= gap);
      if (dmDue) {
        lastDmPollAt = clockNow();
        await pollDm(cfg);
      }
      return { skipped: false };
    } catch (error) {
      state.lastError = `tick: ${error ? error.message : error}`;
      note(`[bili-scheduler] tick 异常：${error ? error.message : error}`);
      return { skipped: false, error: true };
    } finally {
      running = false;
    }
  }

  function start() {
    if (timer) return { ok: true, already: true };
    timer = setInterval(() => { void tick(); }, 60000);
    if (typeof timer.unref === 'function') timer.unref();
    note('[bili-scheduler] 已启动（60 秒 tick；enabled=false 时 tick 直接跳过）');
    // 启动即跑一轮：不用干等 60 秒才看见第一条真实 tick（tick 内部自带 enabled 判断）。
    void tick();
    return { ok: true, already: false };
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
    return { ok: true };
  }

  function status() {
    const cfg = cfgNow();
    const atMs = clockNow();
    const sent = {};
    for (const kind of DYNAMIC_KINDS) sent[kind] = memory.sentToday(kind, atMs);
    return {
      enabled: cfg.enabled === true,
      dynamics: cfg.dynamics,
      commentQuotaPerHour: cfg.commentQuotaPerHour,
      graceMinutes: cfg.graceMinutes,
      dmPollMinutes: cfg.dmPollMinutes,
      dueNow: dueKinds(cfg, atMs),
      todaySent: sent,
      commentsLastHour: memory.commentsLastHour(atMs),
      lastRun: state.lastRun,
      lastAwakenKind: state.lastAwakenKind,
      lastDmReplyAt: state.lastDmReplyAt,
      lastError: state.lastError,
      emptyPickCounts: Object.fromEntries(EMPTY_PICK_COUNTS),
      running,
      started: timer !== null,
      tickCount,
      lastBeatAt,
    };
  }

  return { tick, runAwaken, pollDm, dueKinds, status, start, stop };
}

export default createBiliScheduler;
