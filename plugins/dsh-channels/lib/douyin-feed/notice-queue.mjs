/**
 * lib/douyin-feed/notice-queue.mjs —— 从评论里挑值得回的（阶段 B，照抄 dsh-douyin-watch/lib/notice-queue.mjs）
 * ============================================================================
 * 纯函数：REPLYABLE_TYPES / isPureMention / pickReplyTargets / buildCommentPrompt。
 * 判据一条不改：类型闸门→cid→aweme→正文→自己→已回→不可见→批内重复→跳过名单→纯@→太旧；
 * 按时间新的优先，截到 limit；total 是截断前的数。
 * 本文件不用 && / || / ??（本包编码约定）。
 * ============================================================================
 */

export const REPLYABLE_TYPES = new Set([31, 35, 45, 46])

/** 只有 @、没有可接的内容？ */
export function isPureMention(text) {
  let t = String(text || '')
  t = t.replace(/@[^\s@]+/g, '')
  t = t.replace(/\[[^\]]{1,8}\]/g, '')
  t = t.replace(/[\s\u3000\u200b]+/g, '')
  t = t.replace(/[，。！？、,.!?~～…—\-:：;；"'“”‘’()（）【】\[\]<>《》/\\|+*]/g, '')
  return t.length === 0
}

/**
 * @param {Array} items
 * @param {{replied?:Set,unreachable?:Set,selfNick?:string,maxAgeHours?:number,limit?:number,now?:number,skipNicks?:any,skipPureMention?:boolean}} o
 * @returns {{targets:Array, skipped:Array, total:number}}
 */
export function pickReplyTargets(items = [], o = {}) {
  const replied = o.replied instanceof Set ? o.replied : new Set()
  const unreachable = o.unreachable instanceof Set ? o.unreachable : new Set()
  const selfNick = String(o.selfNick || '').trim()
  const maxAgeHours = Number(o.maxAgeHours) > 0 ? Number(o.maxAgeHours) : 48
  const limit = Number(o.limit) > 0 ? Number(o.limit) : 3
  const now = Number(o.now) || Date.now()
  const skipNicks = (Array.isArray(o.skipNicks) ? o.skipNicks : String(o.skipNicks || '').split(/[,，、\s]+/))
    .map((s) => String(s || '').trim()).filter(Boolean)
  const skipPureMention = o.skipPureMention !== false

  const targets = []
  const skipped = []
  const seen = new Set()

  for (const it of (Array.isArray(items) ? items : [])) {
    const cid = String((it && it.comment_id) || '').trim()
    const type = Number(it && it.type)
    const nick = String((it && it.nickname) || '').trim()
    const text = String((it && it.content) || '').trim()
    const aweme = String((it && it.aweme_id) || '').trim()

    const skip = (reason) => skipped.push({ cid, type, nick, reason })
    if (!REPLYABLE_TYPES.has(type)) { skip('类型不参与回复'); continue }
    if (!cid) { skip('没有 comment_id（回不了线程）'); continue }
    if (!aweme || aweme === '0') { skip('没有 aweme_id'); continue }
    if (!text) { skip('正文为空（图片/表情评论）'); continue }
    if (selfNick && nick === selfNick) { skip('是我自己'); continue }
    if (replied.has(cid)) { skip('已经回过了（台账里有）'); continue }
    if (unreachable.has(cid)) { skip('发过了但服务端查不到（线程不可见，不再重试）'); continue }
    if (seen.has(cid)) { skip('同一批里重复'); continue }
    if (skipNicks.length && skipNicks.some((n) => nick === n || nick.includes(n))) {
      skip('「' + nick + '」在不回的名单里（机器人/客服号）'); continue
    }
    if (skipPureMention && isPureMention(text)) {
      skip('只有 @ 没有内容（回了像客服机器人）'); continue
    }

    const ts = Number(it && it.create_time)
    if (ts > 0) {
      const ageH = (now / 1000 - ts) / 3600
      if (ageH > maxAgeHours) { skip('太旧了（' + Math.round(ageH) + ' 小时前）'); continue }
    }

    seen.add(cid)
    targets.push({
      cid, type, nick, text: text.slice(0, 120), aweme,
      url: 'https://www.douyin.com/video/' + aweme,
      at: ts > 0 ? ts * 1000 : null,
      parent_cid: String(it.parent_cid || ''),
      parent_nick: String(it.parent_nick || ''),
      parent_text: String(it.parent_text || '').slice(0, 120),
    })
  }
  targets.sort((a, b) => (b.at || 0) - (a.at || 0))
  return { targets: targets.slice(0, limit), skipped, total: targets.length }
}

/** 生成给 agent 的唤醒提示（只在 targets 非空时调用） */
export function buildCommentPrompt(targets = [], o = {}) {
  const maxChars = Number(o.maxChars) || 60
  const persona = String(o.personaPublic || '').trim()
  const lines = targets.map((t, i) => {
    const ctx = t.parent_text
      ? '\n   ↳ 这是对「' + (t.parent_nick || '某人') + '」那条评论的回复，原文是：' + t.parent_text
      : ''
    return (i + 1) + '. 「' + t.nick + '」在 ' + t.url + ' 下说：' + t.text + ctx
      + '\n   回评用 douyin_comment_reply：url=' + t.url + ' commentId=' + t.cid
  })
  return '评论区有 ' + targets.length + ' 条新的公开互动等你处理（只算最近 ' + (Number(o.maxAgeHours) || 48) + ' 小时内）：\n\n'
    + lines.join('\n\n') + '\n\n'
    + (persona ? '公开评论语气：' + persona + '\n' : '')
    + '硬性要求：每条 ≤' + maxChars + ' 字；不带网址/手机号/微信等站外引导；别用「亲/客服腔/欢迎关注/家人们」这类词（工具会直接拒发）。\n'
    + '不想回的那条就说明原因，别硬回。回完在 DSH 正文里用一行列出「已回：<昵称> → <一句摘要>」。\n'
    + '🔴 红线：评论区是公开的，绝不把私信里的内容、称呼、隐私放进去。'
}
