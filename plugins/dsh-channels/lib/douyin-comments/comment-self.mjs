/**
 * lib/douyin-comments/comment-self.mjs —— 「这条评论是不是我自己发的」
 * ============================================================================
 * 从 dsh-douyin-watch/lib/comment-self.mjs 搬入（2026-12-05 阶段 A）。
 * 原文件是纯函数，搬入时只做两处调整：
 *   ① 不用 && / || / ??（本包编码约定，见 README「编码约定」）；
 *   ② 去掉对 watch 包的任何引用，保持纯函数。
 *
 * 为什么「分不清」必须当成"可能是我"（watch 2026-11-13 事故）：
 *   uid 来自作品详情接口；详情接口被拦时 selfUid 为空 —— 昵称过滤整个失效，
 *   就可能去回自己发的那条评论（"Bot 在自己视频下面自己回自己"）。
 *
 * 判定顺序（uid 永远比昵称可信）：
 *   ① mine === true            → 是我（按 uid 比出来的，最准）
 *   ② mine === false           → 不是我（uid 明明不一样，昵称撞了也不认）
 *   ③ mine 未知（null）        → 退化成比 uid / 昵称：两边都有且相等 → 是我；
 *                                任一边为空或不等 → 不是我
 *   ④ 昵称也对不上号（两边有一边空）→ 'unknown'：分不清，宁可跳过
 *      （这条是关键：以前"分不清"被当成"不是我"，等于默认放过。）
 *
 * 纯函数，不读文件不看时间。
 * ============================================================================
 */

/**
 * @param {object} o
 * @param {boolean|null} [o.mine]        列表侧已经按 uid 比出来的结论（true/false/null）
 * @param {string} [o.nick]              这条评论的昵称
 * @param {string} [o.uid]               这条评论的数字 uid
 * @param {string} [o.selfNick]          本账号昵称（self.json / 页面身份）
 * @param {string} [o.selfUid]           本账号数字 uid
 * @param {string} [o.ownerNick]         主人昵称（主人发的评论不是我，该进候选）
 * @returns {'self'|'ok'|'unknown'}
 */
export function classifyCommentSelf(o) {
  const s = o ? o : {};
  const n = String(s.nick == null ? '' : s.nick).trim();
  const selfNick = String(s.selfNick == null ? '' : s.selfNick).trim();
  const u = String(s.uid == null ? '' : s.uid).trim();
  const selfUid = String(s.selfUid == null ? '' : s.selfUid).trim();
  const own = String(s.ownerNick == null ? '' : s.ownerNick).trim();

  if (s.mine === true) return 'self';
  if (s.mine === false) return 'ok';

  // mine 未知：本机缓存能给出"我自己的 uid"时，按 uid 精确比（比昵称可靠）
  if (selfUid) {
    if (u) return u === selfUid ? 'self' : 'ok';
    if (n) {
      if (selfNick) return n === selfNick ? 'self' : 'ok';
    }
    // uid 拿不到：但这条如果是「能命令我的人」发的，那肯定不是账号自己（两个号不同）
    if (n) {
      if (own) {
        if (n === own) return 'ok';
      }
    }
    return 'unknown';
  }

  // 只有昵称可比
  if (n) {
    if (selfNick) return n === selfNick ? 'self' : 'ok';
  }
  // 账号身份完全未知时：主人发的评论**不是"我"**，该进候选（别因为认不出自己就把它也丢掉）
  if (n) {
    if (own) {
      if (n === own) return 'ok';
    }
  }
  return 'unknown';
}

/** 给日志/状态卡用的一句话原因 */
export function selfSkipReason(kind) {
  if (kind === 'self') return '这是我自己发的，不许回自己';
  if (kind === 'unknown') return '拿不到本账号 uid 和昵称，分不清是不是我发的，先不回';
  return '';
}
