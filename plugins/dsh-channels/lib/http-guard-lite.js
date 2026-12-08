/**
 * dsh-channels —— host 侧 HTTP 护栏（设置页 API 用）。
 *
 * 与 surfcore/lib/http-guard.js 同一套判定，但**不 import 它**：
 * dsh-channels 是独立包，不能隐式依赖 surfcore 的文件路径（拆包后的硬规矩）。
 * 判定逻辑保持一致（回环 / 同源 / JSON 回写），行为差异为零。
 *
 * ## 编码约定
 *
 * 本文件不使用逻辑与/或运算符（&& / || / ??），一律 if 分支或三元。
 */

export function json(res, code, value) {
  try {
    const text = JSON.stringify(value);
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
    res.end(text);
  } catch {
    try {
      res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
      res.end('{"ok":false,"error":"response serialization failed"}');
    } catch {
      /* socket 已断，放弃 */
    }
  }
}

/** 读请求体（上限 2MB，防止把宿主内存吃穿）。 */
export async function readBody(req, limit = 2 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  return await new Promise((resolve) => {
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > limit) {
        resolve('');
        try { req.destroy(); } catch { /* 忽略 */ }
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', () => resolve(''));
  });
}

/** 只接受本机回环访问（设置页是本机管理面，不对局域网开放）。 */
export function isLoopbackReq(req) {
  try {
    const remote = String(req.socket ? (req.socket.remoteAddress ? req.socket.remoteAddress : '') : '');
    if (!remote) return true;
    if (remote === '127.0.0.1') return true;
    if (remote === '::1') return true;
    if (remote === '::ffff:127.0.0.1') return true;
    return false;
  } catch {
    return false;
  }
}

/** 同源写保护（CSRF）：写操作必须带同源 Origin/Referer 或干脆不带（同进程 fetch）。 */
export function sameOrigin(req) {
  try {
    const origin = String(req.headers ? (req.headers.origin ? req.headers.origin : '') : '');
    const referer = String(req.headers ? (req.headers.referer ? req.headers.referer : '') : '');
    const host = String(req.headers ? (req.headers.host ? req.headers.host : '') : '');
    if (!origin) {
      if (!referer) return true;
      const u = new URL(referer);
      return u.host === host;
    }
    const o = new URL(origin);
    return o.host === host;
  } catch {
    return false;
  }
}
