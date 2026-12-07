/**
 * 重启空窗补捞（2026-12-07）：桥接随 DSH 重启期间，SnowLuma 推来的消息没人消费。
 *
 * 链路事实（只读排查确认）：
 *   · SnowLuma 是独立长驻进程（不随 DSH 重启），有自己的 messages.db；
 *     OneBot 网关 http://127.0.0.1:3000 在重启期间照样收消息、照样落盘；
 *   · 桥接靠 WS 收事件，WS 断线那几秒的消息只有一次推送，没人消费就永久丢；
 *   · 网关没有 get_unread_messages（实测 unknown action），但有
 *     get_friend_msg_history / get_group_msg_history（返回最近 N 条，含 message_id）；
 *   · message_seq 在历史接口里是各会话各自的发送计数（实测同一会话两条相差上万），
 *     不是全序游标，不能当去重水位；message_id 才全局唯一。
 *
 * 策略：启动时按会话拉历史，用「已见 message_id 集合」去重，新消息按时间顺序回灌
 * handleIncoming；水位（已见 id 上限列表）落盘 channels.json 顶层 bridgeReplaySeen，
 * 拉取失败留水位不动，下轮 tick 重试，日志可见。
 *
 * 本文件是纯函数 + fetch 适配器，不引用桥接内部状态，冒烟可单独驱动。
 * 编码约定：不使用 && / || / ??，一律 if 分支或三元。
 */

/** 补捞retention：每个会话最多记住多少个已见 message_id（防 channels.json 膨胀）。 */
export const REPLAY_SEEN_MAX = 200;
/** 单次拉取条数（网关历史接口上限未知，取小值；实测 limit=4 返回 20 条，够用）。 */
export const REPLAY_HISTORY_LIMIT = 20;
/** 桥启动后补捞延迟：等 WS 先连上，避免把刚到的 WS 消息当空窗消息。 */
export const REPLAY_BOOT_DELAY_MS = 1200;
/** 补捞重试间隔（丢过一次就别再静默，下一次 tick 继续试）。 */
export const REPLAY_RETRY_MS = 15000;
/** 只回灌这么近的历史（默认 6 小时），更早的不碰，防把陈年旧话当新话回。 */
export const REPLAY_MAX_AGE_MS = 6 * 60 * 60 * 1000;

/** 安全取对象。 */
function obj(value) {
  if (value === null) return false;
  if (typeof value !== 'object') return false;
  if (Array.isArray(value)) return false;
  return true;
}

/** 安全取数组。 */
function arr(value) {
  return Array.isArray(value) === true ? value : [];
}

/** message_id 归一化：网关可能 number/string 混用，统一字符串。 */
export function replayId(value) {
  if (value === undefined) return '';
  if (value === null) return '';
  return String(value).trim();
}

/**
 * 从 channels.json 的 bridgeReplaySeen 读水位。
 * 结构：{ "private:<qq>": ["<message_id>", ...], "group:<gid>": [...] }
 */
export function readReplaySeen(channels) {
  const out = {};
  if (obj(channels) === false) return out;
  const raw = channels.bridgeReplaySeen;
  if (obj(raw) === false) return out;
  for (const key of Object.keys(raw)) {
    out[key] = arr(raw[key]).map(replayId).filter((x) => x !== '').slice(-REPLAY_SEEN_MAX);
  }
  return out;
}

/** 构造写回 channels.json 的顶层补丁（只动一个字段，其余原样）。 */
export function replaySeenPatch(seenMap) {
  const out = {};
  if (obj(seenMap) === false) return { bridgeReplaySeen: out };
  for (const key of Object.keys(seenMap)) {
    out[key] = arr(seenMap[key]).slice(-REPLAY_SEEN_MAX);
  }
  return { bridgeReplaySeen: out };
}

/**
 * 从 get_friend_msg_history / get_group_msg_history 的响应里提取 OneBot message 事件。
 * 只认来自别人（uid != selfId）且文本非空的消息；自己的回复、纯图片/语音（占位后为空）跳过。
 */
export function decodeHistoryMessages(payload, opts = {}) {
  const o = obj(opts) === true ? opts : {};
  const selfId = replayId(o.selfId);
  // 私聊历史只保留「对方」发的消息（user_id === targetId），机器人自己发的那几条跳过；
  // 群聊历史来自多人，不能按单一 uid 过滤，交给 handleIncoming 的 self_id 判据去重。
  const onlyFrom = replayId(o.onlyFrom);
  const body = obj(payload) === true ? payload : {};
  const retcode = Number(body.retcode);
  if (Number.isFinite(retcode) === false) return { ok: false, list: [], reason: 'retcode 缺失' };
  if (retcode !== 0) return { ok: false, list: [], reason: 'retcode 非 0' };
  const data = obj(body.data) === true ? body.data : {};
  const messages = arr(data.messages);
  const nowSec = Math.floor(Date.now() / 1000);
  const maxAgeSec = Math.floor((Number(o.maxAgeMs) > 0 ? Number(o.maxAgeMs) : REPLAY_MAX_AGE_MS) / 1000);
  const list = [];
  for (const m of messages) {
    if (obj(m) === false) continue;
    const id = replayId(m.message_id);
    if (id === '') continue;
    const uid = replayId(m.user_id);
    if (onlyFrom !== '') {
      if (uid !== onlyFrom) continue;
    } else {
      if (selfId !== '') {
        if (uid === selfId) continue;
      }
    }
    const time = Number(m.time);
    if (Number.isFinite(time) === true) {
      if (time < nowSec - maxAgeSec) continue;
    }
    const message = arr(m.message);
    const parts = [];
    for (const seg of message) {
      if (obj(seg) === false) continue;
      if (seg.type === 'text') {
        const d = obj(seg.data) === true ? seg.data : {};
        const t = String(d.text === undefined ? '' : d.text);
        if (t !== '') parts.push(t);
      } else if (seg.type === 'at') {
        const d = obj(seg.data) === true ? seg.data : {};
        parts.push('@' + String(d.qq === undefined ? '' : d.qq));
      } else if (seg.type === 'image') {
        parts.push('[图片]');
      } else if (seg.type === 'face') {
        parts.push('[表情]');
      } else if (seg.type === 'record') {
        parts.push('[语音]');
      }
    }
    const text = parts.join('').trim();
    if (text === '') continue;
    list.push({ id, time, uid, text, raw: m });
  }
  list.sort((a, b) => a.time - b.time);
  return { ok: true, list };
}

/**
 * 算出真正需要补投的条目：没在 seen 里的、新于 waterLine 的。
 * waterLine 是上次成功补捞的最后一个 message_id（数组末尾），防止历史接口返回顺序抖动。
 * 返回 { fresh, seen } —— fresh 已追加进 seen（调用方负责落盘）。
 */
export function pickFreshMessages(list, seen, opts = {}) {
  const o = obj(opts) === true ? opts : {};
  const idOf = typeof o.idOf === 'function' ? o.idOf : (x) => x.id;
  const skipBefore = Number(o.skipBefore);
  const hasSkip = Number.isFinite(skipBefore) === true ? (skipBefore > 0) : false;
  const existing = arr(seen).map(replayId).filter((x) => x !== '');
  const known = new Set(existing);
  const fresh = [];
  for (const item of arr(list)) {
    const id = replayId(idOf(item));
    if (id === '') continue;
    if (known.has(id) === true) continue;
    known.add(id);
    existing.push(id);
    // 已有水位（bridgeConversations.lastIncomingAt）之前的消息是桥重启前就消费过的，
    // 静默记为已见，不回灌——否则首次部署会把几小时内的旧话全重发一遍。
    if (hasSkip === true) {
      const t = Number(item.time);
      if (Number.isFinite(t) === true) {
        if (t * 1000 <= skipBefore) continue;
      }
    }
    fresh.push(item);
  }
  while (existing.length > REPLAY_SEEN_MAX) existing.shift();
  return { fresh, seen: existing };
}

/**
 * 构造 OneBot HTTP 请求 URL（只读 GET，token 只进 header，不进 URL）。
 */
export function historyUrl(httpUrl, kind, targetId, limit) {
  const base = String(httpUrl === undefined ? '' : httpUrl).replace(/\/+$/, '');
  const action = kind === 'group' ? 'get_group_msg_history' : 'get_friend_msg_history';
  const idKey = kind === 'group' ? 'group_id' : 'user_id';
  const n = Number(limit) > 0 ? Math.floor(Number(limit)) : REPLAY_HISTORY_LIMIT;
  return base + '/' + action + '?' + idKey + '=' + encodeURIComponent(String(targetId)) + '&limit=' + n;
}
