/**
 * lib/toutiao-comments/comment-self.mjs —— 「这条评论是不是我自己发的」（照抖音版复制）
 * 判定顺序：mine===true → self；mine===false → ok；否则 uid 优先、昵称兜底、
 * 分不清一律 unknown（fail-closed，宁可跳过也不回自己）。
 * 本文件不用 && / || / ??（本包编码约定）。
 */
export function classifyCommentSelf(o) {
  const s = o ? o : {}
  const n = String(s.nick == null ? '' : s.nick).trim()
  const selfNick = String(s.selfNick == null ? '' : s.selfNick).trim()
  const u = String(s.uid == null ? '' : s.uid).trim()
  const selfUid = String(s.selfUid == null ? '' : s.selfUid).trim()
  const own = String(s.ownerNick == null ? '' : s.ownerNick).trim()

  if (s.mine === true) return 'self'
  if (s.mine === false) return 'ok'

  if (selfUid) {
    if (u) return u === selfUid ? 'self' : 'ok'
    if (n) {
      if (selfNick) return n === selfNick ? 'self' : 'ok'
    }
    if (n) {
      if (own) {
        if (n === own) return 'ok'
      }
    }
    return 'unknown'
  }

  if (n) {
    if (selfNick) return n === selfNick ? 'self' : 'ok'
  }
  if (n) {
    if (own) {
      if (n === own) return 'ok'
    }
  }
  return 'unknown'
}

export function selfSkipReason(kind) {
  if (kind === 'self') return '这是我自己发的，不许回自己'
  if (kind === 'unknown') return '拿不到本账号 uid 和昵称，分不清是不是我发的，先不回'
  return ''
}
