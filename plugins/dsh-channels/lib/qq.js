/**
 * QQ 通道适配器（SnowLuma / OneBot 11 HTTP）。
 *
 * ## 复用而不是重写
 *
 * 真正干活的是 SnowLuma 网关 + 桥接进程（<仓库>/src/bridge.js）。
 * 这个适配器只做「一个发送入口」需要的那点事：探活、拿 token、POST、
 * 回读校验。桥接那套社交逻辑（唤醒、人格、闸门）一行都不动。
 *
 * ## 两个必须记住的坑
 *
 * ① **中文编码**：JSON 必须先转 UTF-8 字节再发。2026-12-02 实测：
 *    用 shell/PowerShell 直接传字符串时，中文到了对端变成一串问号。
 *    这里统一 `Buffer.from(JSON.stringify(body), 'utf8')`，Node 的 fetch
 *    拿到 Buffer 会原样当请求体，不经过任何本地代码页转换。
 * ② **回读校验**：OneBot 返回 status=ok 不等于「真的发出去了」。
 *    发完必须 get_msg 回读一次，确认 message_id 存在且文本对得上。
 *
 * ## 编码约定
 *
 * 本文件不使用逻辑与/或运算符（&& / || / ??），一律 if 分支或三元。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HOME = process.env.USERPROFILE ? process.env.USERPROFILE : os.homedir();

/* ── 小工具：替代 && / || 的写法（仓库约定：新代码不用逻辑运算符） ── */

function errText(error) {
  if (!error) return String(error);
  if (error.message) return String(error.message);
  return String(error);
}

function codeOf(error) {
  if (!error) return String(error);
  if (error.code) return String(error.code);
  return String(error);
}

function pickArr(networks, key) {
  if (!networks) return [];
  const v = networks[key];
  if (!v) return [];
  return v;
}

function firstEnabled(list) {
  if (!list) return undefined;
  for (let i = 0; i < list.length; i += 1) {
    const s = list[i];
    if (!s) continue;
    if (s.enabled === false) continue;
    return s;
  }
  return list[0];
}

function pickToken(server) {
  if (!server) return '';
  if (!server.accessToken) return '';
  return String(server.accessToken);
}

/** 取一个对象字段（可能是数字/字符串/对象），取不到就 null。 */
function pickField(v, key) {
  if (!v) return null;
  if (typeof v !== 'object') return null;
  const inner = v[key];
  if (inner === undefined) return null;
  if (inner === null) return null;
  return inner;
}



function readJson(file, fallback) {
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

/**
 * 从 SnowLuma 自己的 onebot_<uin>.json 里读 token。
 *
 * 为什么还要读这里：换电脑后用户最先装好的是 SnowLuma，channels.json 还没有。
 * 向导要能在「用户什么都没填」的情况下自动发现 token，否则第一步就卡死。
 * 只读，不改 SnowLuma 任何文件（EULA §5.4：不部署、不改写第三方运行时）。
 */
export function discoverSnowLumaConfig(homeDir) {
  const dirs = [];
  if (homeDir) dirs.push(path.join(homeDir, 'config'));
  dirs.push(path.join('C:\\SnowLuma', 'config'));
  dirs.push(path.join(HOME, 'SnowLuma', 'config'));
  dirs.push(path.join(HOME, 'AppData', 'Local', 'SnowLuma', 'config'));

  for (let i = 0; i < dirs.length; i += 1) {
    const dir = dirs[i];
    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (let j = 0; j < names.length; j += 1) {
      const name = names[j];
      if (!name.startsWith('onebot_')) continue;
      if (!name.endsWith('.json')) continue;
      const file = path.join(dir, name);
      const raw = readJson(file, null);
      if (!raw) continue;
      const uin = name.replace(/^onebot_/, '').replace(/\.json$/, '');
      const httpServers = pickArr(raw.networks, 'httpServers');
      const wsServers = pickArr(raw.networks, 'websocketServers');
      const http = firstEnabled(httpServers);
      const ws = firstEnabled(wsServers);
      return {
        ok: true,
        file,
        uin,
        homeDir: path.dirname(dir),
        httpUrl: http ? `http://${http.host ? http.host : '127.0.0.1'}:${http.port ? http.port : 3000}` : 'http://127.0.0.1:3000',
        wsUrl: ws ? `ws://${ws.host ? ws.host : '127.0.0.1'}:${ws.port ? ws.port : 3001}` : 'ws://127.0.0.1:3001',
        accessToken: pickToken(http),
      };
    }
  }
  return { ok: false, code: 'NO_SNOWLUMA_CONFIG', error: '没找到 SnowLuma 的 onebot_*.json', hint: '先在 SnowLuma 里启用 OneBot HTTP 服务（默认 3000）' };
}

/** TCP 探活：端口能不能连上。 */
export function probePort(port, host, timeoutMs) {
  const h = host ? host : '127.0.0.1';
  const t = timeoutMs ? timeoutMs : 900;
  return new Promise((resolve) => {
    let settled = false;
    let socket = null;
    const done = (ok, detail) => {
      if (settled) return;
      settled = true;
      try {
        if (socket) socket.destroy();
      } catch {
        /* 忽略 */
      }
      resolve({ ok, detail: detail ? detail : '' });
    };
    try {
      // 动态 import 避免顶层 await 影响老宿主
      import('node:net').then((net) => {
        socket = net.connect({ port: Number(port), host: h });
        socket.setTimeout(t);
        socket.once('connect', () => done(true, ''));
        socket.once('timeout', () => done(false, 'timeout'));
        socket.once('error', (error) => done(false, codeOf(error)));
      }).catch((error) => done(false, String(error)));
    } catch (error) {
      done(false, String(error));
    }
  });
}

function bearer(token) {
  if (!token) return {};
  return { authorization: `Bearer ${token}` };
}

async function onebotPost(cfg, action, params, timeoutMs) {
  const base = String(cfg.httpUrl ? cfg.httpUrl : 'http://127.0.0.1:3000').replace(/\/+$/, '');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs ? timeoutMs : 15000);
  try {
    // ⚠️ 中文编码：先转 UTF-8 字节，不把 JS 字符串直接交给 fetch。
    const bytes = Buffer.from(JSON.stringify(params ? params : {}), 'utf8');
    const res = await fetch(`${base}/${action}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...bearer(cfg.accessToken) },
      body: bytes,
      signal: controller.signal,
    });
    const text = await res.text();
    let body = {};
    try {
      body = JSON.parse(text);
    } catch {
      body = { raw: text.slice(0, 300) };
    }
    if (res.status === 401) {
      return {
        ok: false,
        code: 'TOKEN_REJECTED',
        error: `OneBot 拒绝令牌（HTTP ${res.status}）`,
        hint: 'channels.json 的 qq.accessToken 和 SnowLuma 里的不一致；跑一次 setup 重新探测',
      };
    }
    if (res.status === 426) {
      return {
        ok: false,
        code: 'WRONG_PORT',
        error: 'HTTP 426：httpUrl 可能指向了 WebSocket 端口',
        hint: 'httpUrl 应是 OneBot HTTP（默认 3000），wsUrl 才是 3001',
      };
    }
    if (!res.ok) {
      return {
        ok: false,
        code: 'HTTP_ERROR',
        error: `OneBot ${action} 返回 HTTP ${res.status}`,
        hint: '确认 SnowLuma 正在运行、OneBot HTTP 已启用',
      };
    }
    return { ok: true, body };
  } catch (error) {
    const isAbort = error ? error.name === 'AbortError' : false;
    return {
      ok: false,
      code: isAbort ? 'TIMEOUT' : 'NETWORK',
      error: isAbort ? `OneBot ${action} 超时` : `连不上 OneBot：${errText(error)}`,
      hint: '先确认 SnowLuma 开着、QQ 已登录、端口 3000 在监听',
    };
  } finally {
    clearTimeout(timer);
  }
}

/** 探活：端口 + get_login_info（同时验证 token 与登录态）。 */
export async function status(cfg) {
  const url = String(cfg.httpUrl ? cfg.httpUrl : 'http://127.0.0.1:3000');
  const m = url.match(/^https?:\/\/([^:/]+):(\d+)/);
  const host = m ? m[1] : '127.0.0.1';
  const port = m ? Number(m[2]) : 3000;
  const portState = await probePort(port, host, 1200);
  if (!portState.ok) {
    return {
      channel: 'qq',
      ready: false,
      code: 'PORT_CLOSED',
      detail: `${host}:${port} 连不上（${portState.detail}）`,
      fix: '启动 SnowLuma 并扫码登录 QQ；确认 OneBot HTTP 服务端口为 3000',
    };
  }
  if (!cfg.accessToken) {
    return {
      channel: 'qq',
      ready: false,
      code: 'NO_TOKEN',
      detail: '端口通了，但 channels.json 里没有 accessToken',
      fix: 'node dsh-channels/tools/channels.mjs setup --only qq',
    };
  }
  const info = await onebotPost(cfg, 'get_login_info', {}, 6000);
  if (!info.ok) {
    return { channel: 'qq', ready: false, code: info.code, detail: info.error, fix: info.hint };
  }
  const data = pickField(info.body, 'data') ? pickField(info.body, 'data') : {};
  return {
    channel: 'qq',
    ready: true,
    code: 'OK',
    detail: `端口通、令牌有效、已登录 QQ ${data.user_id ? data.user_id : '?'}（${data.nickname ? data.nickname : '?'}）`,
    fix: '',
  };
}

/**
 * 发送一条 QQ 消息。
 *
 * target 支持：
 *   · 纯数字（'1427162657'）→ 私聊
 *   · 'private:<qq>'         → 私聊
 *   · 'group:<群号>'         → 群聊
 *
 * 主人闸门：私聊默认只允许发给 owner.qq（需求 4）。
 * 要发给别人必须显式传 allowOther: true —— 调用方得自己想清楚。
 */
export async function send(cfg, options) {
  const target = String(options.target ? options.target : '').trim();
  const text = String(options.text ? options.text : '');
  if (!target) {
    return { ok: false, channel: 'qq', code: 'BAD_TARGET', error: 'target 不能为空', hint: '私聊用 QQ 号，群聊用 group:<群号>' };
  }
  if (!text.trim()) {
    return { ok: false, channel: 'qq', code: 'EMPTY_TEXT', error: 'text 不能为空', hint: '一条消息至少要有内容' };
  }

  let kind = 'private';
  let id = target;
  if (target.startsWith('group:')) {
    kind = 'group';
    id = target.slice('group:'.length);
  } else if (target.startsWith('private:')) {
    kind = 'private';
    id = target.slice('private:'.length);
  }
  if (!/^\d+$/.test(id)) {
    return { ok: false, channel: 'qq', code: 'BAD_TARGET', error: `target 里的号码不合法：${id}`, hint: '只接受数字 QQ 号 / 群号' };
  }

  // 主人 QQ 可能来自两处：index.js 把它并进 cfg（第一参数），也可能调用方直接塞进
  // options。两处都认，否则闸门会因为「读到空值」而静默放行 —— 这是最危险的失败模式。
  let ownerQQ = String(options.ownerQQ ? options.ownerQQ : '');
  if (!ownerQQ) {
    if (cfg.ownerQQ) ownerQQ = String(cfg.ownerQQ);
  }
  if (kind === 'private') {
    const allowOther = options.allowOther === true;
    if (!allowOther) {
      if (!ownerQQ) {
        return {
          ok: false,
          channel: 'qq',
          code: 'NO_OWNER_CONFIGURED',
          error: '没配主人 QQ，无法判断这条私聊该不该发',
          hint: 'channels.json 的 owner.qq 必须是你的 QQ 号；本工具不会在没有主人配置时放行私聊',
        };
      }
      if (id !== ownerQQ) {
        return {
          ok: false,
          channel: 'qq',
          code: 'NOT_OWNER',
          error: `QQ 私聊只允许发给主人（${ownerQQ}），拒绝发给 ${id}`,
          hint: '要发给别人必须显式 allowOther=true，并且调用方要自己承担越界风险',
        };
      }
    }
  }

  // dry：只验证网关可达 + 登录信息，不发任何消息（independence-test 用）。
  if (options.dry === true) {
    const probe = await onebotPost(cfg, 'get_login_info', {}, 8000);
    if (!probe.ok) {
      return { ok: false, channel: 'qq', code: probe.code, error: probe.error, hint: probe.hint };
    }
    const info = probe.body ? (probe.body.data ? probe.body.data : {}) : {};
    return {
      ok: true,
      channel: 'qq',
      code: 'DRY_RUN',
      detail: `预检通过：网关可达、已登录 ${info.nickname ? info.nickname : '?'}（${info.user_id ? info.user_id : '?'}），未真的发送`,
      hint: '',
    };
  }

  const action = kind === 'private' ? 'send_private_msg' : 'send_group_msg';
  const params = kind === 'private' ? { user_id: Number(id), message: text } : { group_id: Number(id), message: text };
  const sent = await onebotPost(cfg, action, params, 15000);
  if (!sent.ok) {
    return { ok: false, channel: 'qq', code: sent.code, error: sent.error, hint: sent.hint };
  }
  const body = sent.body ? sent.body : {};
  if (body.status !== 'ok') {
    return {
      ok: false,
      channel: 'qq',
      code: 'ONEBOT_REJECTED',
      error: `OneBot 拒绝发送：${body.wording ? body.wording : body.retcode}`,
      hint: '确认 QQ 已登录、目标在好友/群列表里',
    };
  }
  const messageId = pickField(body.data, 'message_id');

  // 回读校验：status=ok 不代表真的落地。
  let verified = false;
  let readback = '';
  if (messageId !== null) {
    const got = await onebotPost(cfg, 'get_msg', { message_id: messageId }, 8000);
    if (got.ok) {
      if (got.body) {
        if (got.body.status === 'ok') {
          const raw = got.body.data ? got.body.data : {};
          const msg = raw.message;
          if (typeof msg === 'string') {
            readback = msg;
          } else if (Array.isArray(msg)) {
            const parts = [];
            for (let i = 0; i < msg.length; i += 1) {
              const seg = msg[i];
              if (!seg) continue;
              if (seg.type !== 'text') continue;
              if (!seg.data) continue;
              if (!seg.data.text) continue;
              parts.push(String(seg.data.text));
            }
            readback = parts.join('');
          } else if (raw.raw_message) {
            readback = String(raw.raw_message);
          }
          if (readback.indexOf(text) >= 0) verified = true;
        }
      }
    }
  }

  return {
    ok: true,
    channel: 'qq',
    code: 'SENT',
    messageId,
    verified,
    readback: readback ? readback.slice(0, 200) : '',
    detail: verified
      ? `已发送并回读确认（message_id ${messageId}）`
      : `已发送（message_id ${messageId}），但回读没对上原文 —— 可能被网关改写或回读接口不支持`,
  };
}
