/**
 * 通道任务派发运行时服务（dsh-channels，2026-12-03 架构独立化 Phase C）。
 *
 * 职责（在 DSH 宿主进程内跑，host.js 启动，client-api.js 的 /dispatch 端点调用）：
 *   1. 绑定数据主权：bindings 段落在自己的 channels.json；首次启动时若缺失而
 *      surfcore config.json 里有旧绑定（socialV2.channelBindings/globalBinding）
 *      → 一次性迁移进来（允许**读** surfcore 配置做迁移，这是任务书明确的豁免；
 *      同一次迁移生成共享回报密钥 dispatchReportSecret 写到两边）。
 *   2. 持有一个自包含的 DSH HTTP 客户端（铸造浏览器会话 Cookie 的方式借鉴重写自
 *      surfcore src/dsh-client.js；端口发现借鉴重写自 src/dsh-port.js——**零跨包 import**），
 *      提供 session/create、session/prompt、session/state、session/wait、
 *      session/list、workspace/create、workspace/rename 六类宿主调用。
 *   3. 创建 task-dispatch 引擎实例，启动 60 秒 poll 循环；任务完成时经 onReport 回报——
 *      先探 surfcore /dispatch-report（成功就不重复发），405/失败就由 dsh-channels
 *      自己用 QQ 桥 OneBot 直发主人 QQ。2026-12-05 起：回报先过 humanizeReport 口语化
 *      （滤掉路径/文件名/驼峰字段名/命令，只留大白话 1~3 句），且一律发文字不走语音
 *      （sendReportReply 纯文字出口）——TTS 念技术串像读代码，主人明确要求改。
 *      任务表 reported 标记 + 内存 Set 双重去重；启动时扫未完成回报补发。
 *   4. tryDispatch：给 surfcore 桥接的判定入口（开关 → isLongTask → dispatch 全链；
 *      2026-12-06 chatfilter 架构起，opts.judged=true 跳过词表——判定已由对话会话模型完成）。
 *
 * 失败口径（仓库铁律 1.7）：所有外部调用失败只记日志并返回安全值，
 * 绝不影响设置页与宿主；回报发送失败会留在日志里（不重发，避免重复打扰）。
 *
 * ## 编码约定
 * 本文件不使用逻辑与/或运算符（&& / || / ??），一律 if 分支或三元。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execSync } from 'node:child_process';
import { readChannels, writeChannels, STATE_DIR, CHANNELS_FILE } from './store.js';
import { createTaskDispatcher, DISPATCH_CHANNELS } from './task-dispatch.js';

const HOME = process.env.USERPROFILE ? process.env.USERPROFILE : os.homedir();
const DSH_HOME = process.env.DSH_HOME ? process.env.DSH_HOME : path.join(HOME, '.dsh');
/** surfcore 插件安装位（一次性迁移读它的 config.json；env 可覆盖）。 */
const SURFCORE_CONFIG_FILE = process.env.SURFCORE_CONFIG_PATH
  ? process.env.SURFCORE_CONFIG_PATH
  : path.join(DSH_HOME, 'profiles', 'desktop', 'node_modules', 'surfcore', 'config.json');

/** 派发状态目录：与 memory/情绪状态同区（channels.json 同级）。 */
export const DISPATCH_STATE_DIR = path.join(STATE_DIR, 'channels-state');

/* ── DSH 地址发现（借鉴重写自 surfcore src/dsh-port.js，零跨包 import）──────── */

function listeningLoopbackPorts() {
  let out = '';
  try {
    out = execSync('netstat -ano -p TCP', { encoding: 'utf8', windowsHide: true });
  } catch {
    return [];
  }
  const rows = [];
  for (const line of out.split(/\r?\n/)) {
    if (!line.includes('LISTENING')) continue;
    const cols = line.trim().split(/\s+/);
    const local = typeof cols[1] === 'string' ? cols[1] : '';
    const pid = typeof cols[4] === 'string' ? cols[4] : '';
    if (!/^127\.0\.0\.1:\d+$/.test(local)) continue;
    rows.push({ port: Number(local.split(':').pop()), pid });
  }
  return rows;
}

function processNames() {
  const map = new Map();
  try {
    const out = execSync('tasklist /fo csv /nh', { encoding: 'utf8', windowsHide: true });
    for (const line of out.split(/\r?\n/)) {
      const m = line.match(/^"([^"]+)","(\d+)"/);
      if (m) map.set(m[2], m[1]);
    }
  } catch { /* 拿不到进程名就只按端口探测 */ }
  return map;
}

/**
 * 端口探活（宽松）：只回答「这里有 DSH 在听吗」，不回答「cookie 能不能用」。
 * /api/status 返回 401 只说明服务要鉴权 —— 同进程的附属端口也会 401，不能据此认定 GUI。
 * fetchImpl 可注入（冒烟用内存 mock），默认走全局 fetch。
 */
async function probeDshBaseUrlAlive(baseUrl, timeoutMs, fetchImpl) {
  const base = String(baseUrl === undefined ? '' : baseUrl).trim().replace(/\/+$/, '');
  if (!base) return false;
  const doFetch = typeof fetchImpl === 'function' ? fetchImpl : fetch;
  try {
    const res = await doFetch(`${base}/api/status`, { method: 'GET', signal: AbortSignal.timeout(timeoutMs) });
    if (res.status === 401) {
      await res.body?.cancel?.();
      return true;
    }
    if (res.status !== 200) {
      await res.body?.cancel?.();
      return false;
    }
    const body = await res.json().catch(() => null);
    if (!body) return false;
    if (typeof body !== 'object') return false;
    if ('modelConnection' in body) return true;
    if ('latestEventCursor' in body) return true;
    if ('sessions' in body) return true;
    return false;
  } catch {
    return false;
  }
}

/**
 * 决定性判据（收紧）：用**传入的 baseUrl 直接造 client**（绝不调 discoverDshBaseUrl，
 * 避免递归），mint cookie 真打一次 session/list；只有 HTTP 200 + result.ok 才算有效端口。
 * 鉴权失败（401）/超时/信封坏 → 淘汰这个端口。
 *
 * opts（全部可注入，冒烟用纯内存 mock，不碰真实凭据/端口）：
 *   { timeoutMs, fetchImpl, secret }
 *   secret 为 Buffer 时直接拿来铸造 cookie；缺省才读 readSessionSecret()（真实凭据文件）。
 */
export async function probeDshBaseUrlAuth(baseUrl, opts) {
  let o = {};
  if (typeof opts === 'number') {
    o = { timeoutMs: opts };
  } else {
    if (typeof opts === 'object') {
      if (opts !== null) o = opts;
    }
  }
  const timeoutMs = typeof o.timeoutMs === 'number' ? o.timeoutMs : 2500;
  const doFetch = typeof o.fetchImpl === 'function' ? o.fetchImpl : fetch;
  const base = String(baseUrl === undefined ? '' : baseUrl).trim().replace(/\/+$/, '');
  if (!base) return false;
  if (!(await probeDshBaseUrlAlive(base, timeoutMs, doFetch))) return false;
  let secret = o.secret;
  if (!Buffer.isBuffer(secret)) secret = readSessionSecret();
  if (!secret) return false;
  const client = createDshClient({
    baseUrl: base,
    timeoutMs,
    fetchImpl: doFetch,
    secret,
  });
  try {
    const response = await client.callUnary('session/list', {});
    if (!response) return false;
    if (!response.result) return false;
    return response.result.ok === true;
  } catch {
    return false;
  }
}

/** 兼容旧名：等价于决定性鉴权探测（不再把裸 401 当命中）。 */
export async function probeDshBaseUrl(baseUrl, opts) {
  return probeDshBaseUrlAuth(baseUrl, opts);
}

/** 枚举本机正在监听的 DSH；先看 DSH_WEB_URL 环境变量（DSH 拉起插件时可能带上）。
 *  每个候选都过 session/list 鉴权验证，第一个通过的才返回。
 *
 * opts（可注入，冒烟用纯内存候选列表，不跑 netstat）：
 *   { timeoutMs, fetchImpl, secret, envUrl, candidates, platform }
 *   candidates 为 base URL 字符串数组时直接逐个验证；缺省才枚举回环监听端口。
 */
export async function discoverDshBaseUrl(opts) {
  let o = {};
  if (typeof opts === 'object') {
    if (opts !== null) o = opts;
  }
  const timeoutMs = typeof o.timeoutMs === 'number' ? o.timeoutMs : 2500;
  const doFetch = typeof o.fetchImpl === 'function' ? o.fetchImpl : fetch;
  const authOpts = { timeoutMs, fetchImpl: doFetch, secret: o.secret };

  const envRaw = typeof o.envUrl === 'string' ? o.envUrl : String(process.env.DSH_WEB_URL === undefined ? '' : process.env.DSH_WEB_URL);
  const fromEnv = envRaw.trim().replace(/\/+$/, '');
  if (fromEnv !== '') {
    // env.DSH_WEB_URL 是宿主 webServer 端口钉入的权威地址（见 host.js pinDshWebUrlFromWebServer）。
    // 在插件进程内对其做鉴权探测会因宿主沙箱的 fetch 行为而假失败，导致整个 discover 落空。
    // 直接信任 env URL；真实连接失败交给 createDshClient 的 401 重试/自愈处理。
    if (o.requireEnvAuth === true) {
      if (await probeDshBaseUrlAuth(fromEnv, authOpts)) return fromEnv;
    } else {
      return fromEnv;
    }
  }

  const platform = typeof o.platform === 'string' ? o.platform : process.platform;
  let list = [];
  if (Array.isArray(o.candidates)) {
    list = o.candidates.map((x) => String(x === undefined ? '' : x).trim().replace(/\/+$/, '')).filter((x) => x !== '');
  } else if (platform === 'win32') {
    const names = processNames();
    list = listeningLoopbackPorts()
      .filter(({ pid }) => /harness|dsh/i.test(names.get(pid) === undefined ? '' : names.get(pid)))
      .map(({ port }) => `http://127.0.0.1:${port}`);
  }
  list = list.filter((x, i, all) => all.indexOf(x) === i);
  for (const base of list) {
    if (await probeDshBaseUrlAuth(base, authOpts)) return base;
  }
  return null;
}

/* ── 浏览器会话 Cookie 铸造（借鉴重写自 surfcore src/dsh-client.js，零跨包 import）──
 * 权威实现（src/dsh-client.js:98）用 js-yaml 把凭据文件解析成对象，再按
 * doc.records['client-connection/browser-session'] 结构化取记录，校验
 * kind==='grant' 且 payload.version === 1（**数字**，不是字符串 '1'）。
 * 本插件没有 js-yaml 依赖且禁止跨包 import，故内置一个极简块映射解析器，
 * 语义对齐 js-yaml.load 的输出形状；解析失败宁可返回 null 回退，不发坏 Cookie。 */

const BROWSER_SESSION_KEY = 'client-connection/browser-session';
const COOKIE_PREFIX = 'dsh-auth-';
const SECRET_BYTES = 32;
const COOKIE_LIFETIME_MS = 60 * 60 * 1000;
const COOKIE_REFRESH_MARGIN_MS = 5 * 60 * 1000;

function base64url(buffer) {
  return Buffer.from(buffer).toString('base64').replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function resolveDshHome() {
  return DSH_HOME;
}

/**
 * 极简 YAML 块映射解析器（等价于 js-yaml.load 对「纯映射 + 标量」子集的解析结果）。
 * 只支持 DSH 凭据文件的形状：顶层/嵌套 `key:` 映射 + 行内标量；不支持序列/锚点/多行块，
 * 遇到这些复杂结构返回 null（宁可回退也不误读）。键支持带引号（含 '/' 的 record id）。
 * 与权威版 src/dsh-client.js 用 js-yaml 得到的 doc 形状对齐，供 readSessionSecret 结构化取值。
 */
/** 字符串是否被引号成对包裹（不用 && / ||，全部嵌套 if）。 */
function isQuoted(v) {
  if (v.length < 2) return false;
  const first = v.charAt(0);
  if (first !== '"') {
    if (first !== "'") return false;
  }
  const last = v.charAt(v.length - 1);
  if (last !== first) return false;
  return true;
}

function parseSimpleYaml(text) {
  const rows = [];
  const lines = String(text).split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i].replace(/\t/g, '  ');
    const trimmed = raw.trim();
    if (trimmed === '') continue;
    if (trimmed.startsWith('#')) continue;
    // 数组/文档标记/复杂结构不认 → 交给 null 回退（不用 ||）。
    if (trimmed.startsWith('- ')) return null;
    if (trimmed.startsWith('---')) return null;
    if (trimmed.startsWith('&')) return null;
    if (trimmed.startsWith('*')) return null;
    const indent = raw.length - raw.trimStart().length;
    const kv = raw.slice(indent).match(/^("[^"]*"|'[^']*'|[^:]+)\s*:\s*(.*)$/);
    if (!kv) return null;
    let key = kv[1].trim();
    if (isQuoted(key)) key = key.slice(1, -1);
    let value = kv[2].trim();
    if (value.indexOf('#') >= 0) {
      // 去掉行尾注释（值本身带引号时不切）。
      let quotedValue = false;
      if (value.startsWith('"')) quotedValue = true;
      if (value.startsWith("'")) quotedValue = true;
      if (quotedValue === false) value = value.slice(0, value.indexOf('#')).trim();
    }
    rows.push({ indent, key, value });
  }
  if (rows.length === 0) return null;
  const rootIndent = rows[0].indent;
  let pos = 0;
  function readMap(parentIndent) {
    const map = {};
    while (pos < rows.length) {
      const row = rows[pos];
      if (row.indent < parentIndent) break;
      if (row.indent > parentIndent) return null; // 不该出现的深缩进来历不明
      pos += 1;
      if (row.value === '') {
        let hasChild = false;
        if (pos < rows.length) {
          if (rows[pos].indent > row.indent) hasChild = true;
        }
        if (hasChild) {
          map[row.key] = readMap(rows[pos].indent);
        } else {
          map[row.key] = null;
        }
      } else {
        map[row.key] = scalar(row.value);
      }
    }
    return map;
  }
  function scalar(v) {
    if (isQuoted(v)) return v.slice(1, -1);
    if (/^-?\d+$/.test(v)) return Number(v);
    if (v === 'true') return true;
    if (v === 'false') return false;
    if (v === 'null') return null;
    if (v === '~') return null;
    return v;
  }
  const doc = readMap(rootIndent);
  if (pos !== rows.length) return null;
  return doc;
}

/** 从 ~/.dsh/.credentials.yaml 结构化读取 browser-session 签名密钥；结构不符返回 null。
 *  与权威版 src/dsh-client.js:readBrowserSessionSecret 等价：
 *  doc.records['client-connection/browser-session'] → kind==='grant' → payload.version === 1（数字）
 *  → payload.secret base64url 解码且正好 32 字节。 */
export function readSessionSecretFromText(text) {
  try {
    const doc = parseSimpleYaml(text);
    if (!doc) return null;
    const records = doc.records;
    if (!records) return null;
    if (typeof records !== 'object') return null;
    const record = records[BROWSER_SESSION_KEY];
    if (!record) return null;
    if (typeof record !== 'object') return null;
    if (record.kind !== 'grant') return null;
    const payload = record.payload;
    if (!payload) return null;
    if (typeof payload !== 'object') return null;
    if (payload.version !== 1) return null; // 数字 1，不是字符串 '1'
    const secret = payload.secret;
    if (typeof secret !== 'string') return null;
    if (!/^[A-Za-z0-9_-]+$/.test(secret)) return null;
    const decoded = Buffer.from(secret.replaceAll('-', '+').replaceAll('_', '/'), 'base64');
    return decoded.byteLength === SECRET_BYTES ? decoded : null;
  } catch {
    return null;
  }
}

/** 从凭据文件读 browser-session 签名密钥；不读/打印明文，任何异常都回退 null。 */
export function readSessionSecret() {
  try {
    const file = path.join(resolveDshHome(), '.credentials.yaml');
    return readSessionSecretFromText(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** 用签名密钥为指定 DSH 地址铸造会话 Cookie（等价 surfcore 的 mintBrowserSessionCookie）。 */
export function mintSessionCookie(baseUrl, secret, lifetimeMs = COOKIE_LIFETIME_MS) {
  const authority = new URL(String(baseUrl)).host;
  if (!authority) throw new Error('DSH baseUrl has no authority');
  const issuedAt = Date.now();
  const expiresAt = issuedAt + lifetimeMs;
  const body = base64url(Buffer.from(JSON.stringify({
    version: 1, authority, issuedAt, expiresAt,
  }), 'utf8'));
  const signature = base64url(crypto.createHmac('sha256', secret).update(body).digest());
  const name = COOKIE_PREFIX + base64url(crypto.createHash('sha256').update(authority).digest());
  return `${name}=v1.${body}.${signature}`;
}

/* ── DSH HTTP 客户端（协议等价 surfcore NodeApiClient：{ args } 包装 + result 信封）── */

/** 点号方法名 -> 斜杠 endpoint。 */
function endpointOf(method) {
  return String(method).replace(/\./g, '/');
}

/** 新协议 RPC 的 args 包装（本服务只用到这些方法）。 */
const METHOD_ARG_WRAPPERS = {
  'session/list': '_request',
  'session/create': 'request',
  'session/prompt': 'request',
  'session/state': 'request',
  'session/wait': 'request',
  'session/projections': 'request',
  'workspace/create': 'request',
  'workspace/rename': 'request',
};

function wrapArgs(method, payload) {
  const endpoint = endpointOf(method);
  let body = payload === undefined ? {} : (payload === null ? {} : payload);
  // 新版 SessionPromptRequest 强制要求 requestId。
  if (endpoint === 'session/prompt') {
    if (typeof body.requestId !== 'string') {
      body = { ...body, requestId: crypto.randomUUID() };
    }
  }
  const wrapper = METHOD_ARG_WRAPPERS[endpoint];
  if (wrapper === null) return { args: {} };
  if (wrapper === undefined) return { args: body };
  return { args: { [wrapper]: body } };
}

/** DSH 响应信封解包：result.ok → value；否则抛「label failed: code: message」。 */
export function unwrap(response, label) {
  if (response.result.ok) return response.result.value;
  const code = typeof response.result.error === 'object' && response.result.error !== null
    ? response.result.error.code
    : '';
  const message = typeof response.result.error === 'object' && response.result.error !== null
    ? response.result.error.message
    : '';
  throw new Error(`${label} failed: ${code}: ${message}`);
}

/**
 * 自包含 DSH HTTP 客户端：只实现派发引擎需要的那一小块。
 * 鉴权走铸造 Cookie（本机同用户进程离线签名，权限等同主人会话）。
 */
export function createDshClient({ baseUrl, timeoutMs = 10000, fetchImpl, secret: injectedSecret }) {
  let base = String(baseUrl === undefined ? '' : baseUrl).replace(/\/+$/, '');
  let cookie = '';
  let cookieAt = 0;
  const follows = new Set();
  let rpcSeq = 0;
  const doFetch = typeof fetchImpl === 'function' ? fetchImpl : fetch;

  function mint() {
    const secret = Buffer.isBuffer(injectedSecret) ? injectedSecret : readSessionSecret();
    if (!secret) throw new Error('读不到 DSH 签名密钥（~/.dsh/.credentials.yaml 的 browser-session 段）');
    cookie = mintSessionCookie(base, secret);
    cookieAt = Date.now();
    return cookie;
  }

  function ensureCookie() {
    if (cookie === '' || Date.now() > cookieAt + COOKIE_LIFETIME_MS - COOKIE_REFRESH_MARGIN_MS) {
      mint();
    }
    return cookie;
  }

  async function post(pathname, body, timeout) {
    const res = await doFetch(`${base}${pathname}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', cookie: ensureCookie() },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeout === undefined ? timeoutMs : timeout),
    });
    if (res.status === 401) {
      await res.body?.cancel?.();
      // Cookie 失效（DSH 重启/密钥更换）：重铸一次再试。
      mint();
      const retry = await doFetch(`${base}${pathname}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json', cookie: ensureCookie() },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeout === undefined ? timeoutMs : timeout),
      });
      return retry;
    }
    return res;
  }

  async function callUnary(method, payload) {
    const endpoint = endpointOf(method);
    rpcSeq += 1;
    const rpcId = `disp-${process.pid}-${rpcSeq}-${crypto.randomBytes(4).toString('hex')}`;
    const message = {
      type: 'client-request',
      rpcId,
      method: endpoint,
      payload: wrapArgs(method, payload),
    };
    const res = await post(`/api/${endpoint}`, message);
    if (!res.ok) throw new Error(`${endpoint} HTTP ${res.status}`);
    const full = await res.json().catch(() => null);
    if (!full || full.type !== 'server-response' || full.rpcId !== message.rpcId || !full.result) {
      throw new Error(`invalid server-response for ${endpoint}`);
    }
    return { rpcId: full.rpcId, result: full.result };
  }

  const api = {
    callUnary,
    workspace: {
      create: (payload) => callUnary('workspace/create', payload),
      rename: (payload) => callUnary('workspace/rename', payload),
    },
    sessions: {
      create: (payload) => callUnary('session/create', payload),
      prompt: (payload) => callUnary('session/prompt', payload),
    },
    events: {
      // 引擎只拿 follow 当「这个会话在监控中」的标记；本服务不订阅事件流，
      // 完成判定走 session/wait（非激活读取），不需要长连接。
      follow: (sessionId) => {
        if (sessionId) follows.add(String(sessionId));
      },
    },
  };
  return api;
}

/* ── 绑定段适配：channels.json 顶层 bindings ⇄ 引擎的 socialV2 视图 ─────────── */

function plainObject(value) {
  if (value === null) return false;
  if (typeof value !== 'object') return false;
  if (Array.isArray(value)) return false;
  return true;
}

function partShape(src) {
  const one = plainObject(src) ? src : {};
  return {
    workspacePath: typeof one.workspacePath === 'string' ? one.workspacePath : '',
    workspaceId: typeof one.workspaceId === 'string' ? one.workspaceId : '',
    sessionId: typeof one.sessionId === 'string' ? one.sessionId : '',
    // 会话复用策略（2026-12-04）：'always-new' = 每次派发都新建；其余（含缺省）= 优先复用最近会话。
    sessionReuse: one.sessionReuse === 'always-new' ? 'always-new' : 'reuse',
  };
}

/** bindings 归一：三通道逐个兜底 + global 拆 chat/work（旧格式顶层字段当 work 读）。
 *  client-api 的 /dispatch 端点也用它（绑定读写前的归一口径）。 */
export function normalizeBindings(raw) {
  const src = plainObject(raw) ? raw : {};
  const out = {};
  for (const channel of DISPATCH_CHANNELS) {
    const one = plainObject(src[channel]) ? src[channel] : {};
    out[channel] = {
      workspacePath: typeof one.workspacePath === 'string' ? one.workspacePath : '',
      workspaceId: typeof one.workspaceId === 'string' ? one.workspaceId : '',
      sessionId: typeof one.sessionId === 'string' ? one.sessionId : '',
      // 会话复用策略（2026-12-04）：'always-new' = 每次派发都新建；其余（含缺省）= 优先复用。
      sessionReuse: one.sessionReuse === 'always-new' ? 'always-new' : 'reuse',
      dispatchEnabled: one.dispatchEnabled === true,
      agentPreset: typeof one.agentPreset === 'string' ? one.agentPreset : '',
    };
  }
  const g = plainObject(src.global) ? src.global : {};
  const hasChat = plainObject(g.chat) ? true : false;
  const hasWork = plainObject(g.work) ? true : false;
  out.global = {
    enabled: g.enabled === true,
    chat: partShape(hasChat ? g.chat : {}),
    // 旧格式（顶层直接是绑定字段）按 work 段读，chat 段留空。
    work: partShape(hasWork ? g.work : g),
  };
  return out;
}

/** bindings → 引擎 readCfg 要的 socialV2 视图。 */
function bindingsToCfgView(bindings) {
  const safe = normalizeBindings(bindings);
  return {
    socialV2: {
      channelBindings: {
        qq: safe.qq, bili: safe.bili, douyin: safe.douyin,
      },
      globalBinding: safe.global,
    },
  };
}

/* ── 迁移与共享密钥 ─────────────────────────────────────────────────────────── */

function readJsonSafe(file) {
  try {
    let raw = fs.readFileSync(file, 'utf8');
    if (raw.charCodeAt(0) === 0xFEFF) raw = raw.slice(1);
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function atomicWriteJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
}

/**
 * 一次性迁移：channels.json 没有 bindings 而surfcore config.json 有旧绑定 → 搬进来。
 * 同时保证两边都有 dispatchReportSecret（缺哪边补哪边；新建时生成同一个随机值）。
 * 任何失败只记日志，不阻塞服务启动（引擎按空绑定继续跑）。
 */
function ensureBindingsMigrated(log) {
  try {
    const current = readChannels();
    if (plainObject(current.bindings) && Object.keys(current.bindings).length > 0) {
      // 已有 bindings：只补 secret（缺才生成）。
      ensureReportSecret(current, log);
      return;
    }
    const surfCfg = readJsonSafe(SURFCORE_CONFIG_FILE);
    const social = plainObject(surfCfg) && plainObject(surfCfg.socialV2) ? surfCfg.socialV2 : {};
    const hasOld = plainObject(social.channelBindings) ? true : false;
    if (!hasOld) {
      // 没有旧绑定可迁：写一份空 bindings（含三通道 + global 骨架），再补 secret。
      current.bindings = normalizeBindings({});
      ensureReportSecret(current, log);
      const saved = writeChannels(current);
      if (saved.ok === true) {
        log(`[派发] 绑定段已初始化到 ${CHANNELS_FILE}（旧配置无绑定，空表起步）`);
      } else {
        log(`[派发] 绑定段初始化失败：${String(saved.error === undefined ? '' : saved.error)}`);
      }
      return;
    }
    const migrated = normalizeBindings({
      qq: social.channelBindings.qq,
      bili: social.channelBindings.bili,
      douyin: social.channelBindings.douyin,
      global: social.globalBinding,
    });
    current.bindings = migrated;
    ensureReportSecret(current, log);
    const saved = writeChannels(current);
    if (saved.ok === true) {
      log(`[派发] 已从 surfcore config.json 迁移通道/全局绑定到 channels.json（一次性）`);
    } else {
      log(`[派发] 绑定迁移写盘失败：${String(saved.error === undefined ? '' : saved.error)}`);
    }
  } catch (error) {
    log(`[派发] 绑定迁移检查失败（按现状继续）：${String(error === undefined ? '' : (error.message === undefined ? error : error.message))}`);
  }
}

/** dispatchReportSecret：channels.json 顶层 + surfcore config.json 顶层各存一份。
 *  缺哪边补哪边；两边都缺时生成一次随机值写两边。 */
function ensureReportSecret(channelsCfg, log) {
  let mine = typeof channelsCfg.dispatchReportSecret === 'string' ? channelsCfg.dispatchReportSecret : '';
  if (mine !== '') {
    // 自己已有：只确保 surfcore 侧一致（缺失或为空才写）。
    writeSurfcoreSecretIfMissing(mine, log);
    return;
  }
  const theirs = readSurfcoreSecret();
  if (typeof theirs === 'string' && theirs !== '') {
    mine = theirs;
  } else {
    mine = crypto.randomBytes(24).toString('hex');
    writeSurfcoreSecret(mine, log);
  }
  channelsCfg.dispatchReportSecret = mine;
  writeChannels(channelsCfg);
  log('[派发] 回报密钥已就位（channels.json + surfcore config.json 各一份）');
}

function readSurfcoreSecret() {
  const cfg = readJsonSafe(SURFCORE_CONFIG_FILE);
  const value = plainObject(cfg) ? cfg.dispatchReportSecret : undefined;
  return typeof value === 'string' ? value : '';
}

function writeSurfcoreSecret(secret, log) {
  try {
    const cfg = readJsonSafe(SURFCORE_CONFIG_FILE);
    if (!plainObject(cfg)) {
      log(`[派发] 写回报密钥跳过：读不到 ${SURFCORE_CONFIG_FILE}`);
      return;
    }
    cfg.dispatchReportSecret = secret;
    atomicWriteJson(SURFCORE_CONFIG_FILE, cfg);
  } catch (error) {
    log(`[派发] 写回报密钥失败（回报链路将退化为仅日志）：${String(error === undefined ? '' : (error.message === undefined ? error : error.message))}`);
  }
}

function writeSurfcoreSecretIfMissing(secret, log) {
  const existing = readSurfcoreSecret();
  if (existing === secret) return;
  if (existing !== '') return;
  writeSurfcoreSecret(secret, log);
}

/* ── 服务主体 ─────────────────────────────────────────────────────────────── */

let serviceSingleton = null;
let serviceStarting = null;

export function getDispatchService(log) {
  if (serviceSingleton) return serviceSingleton;
  if (serviceStarting) return serviceStarting;
  serviceStarting = createDispatchService(typeof log === 'function' ? log : defaultLog).then((svc) => {
    serviceSingleton = svc;
    serviceStarting = null;
    return svc;
  }).catch((error) => {
    serviceStarting = null;
    defaultLog(`[派发] 服务启动失败（/dispatch 端点将回 ok:false）：${String(error === undefined ? '' : (error.message === undefined ? error : error.message))}`);
    return null;
  });
  return serviceStarting;
}

function defaultLog(msg) {
  try { console.log(`[dsh-channels] ${msg}`); } catch { /* 日志失败不影响主链路 */ }
}

/**
 * 创建派发服务。opts 可注入（仅冒烟用）：
 *   { discoverImpl, fetchImpl, secret, now }
 * 默认 discoverImpl = discoverDshBaseUrl，now = Date.now。
 * getDispatchService(log) 签名不变，仍按默认参数创建单例。
 */
export async function createDispatchService(log, opts) {
  let o = {};
  if (typeof opts === 'object') {
    if (opts !== null) o = opts;
  }
  const discoverImpl = typeof o.discoverImpl === 'function' ? o.discoverImpl : discoverDshBaseUrl;
  const fetchImpl = typeof o.fetchImpl === 'function' ? o.fetchImpl : undefined;
  const injectedSecret = Buffer.isBuffer(o.secret) ? o.secret : undefined;
  const now = typeof o.now === 'function' ? o.now : Date.now;
  const DISCOVER_RETRY_MS = 60 * 1000;
  const PLACEHOLDER_BASE = 'http://127.0.0.1:0';

  ensureBindingsMigrated(log);

  const initialBase = await discoverImpl();
  if (!initialBase) {
    log('[派发] 未发现正在运行的 DSH（回环探测为空）：客户端以占位地址创建，后续调用自动重发现');
  }

  function buildClient(base) {
    return createDshClient({ baseUrl: base, fetchImpl: fetchImpl, secret: injectedSecret });
  }

  let activeBase = initialBase === null ? PLACEHOLDER_BASE : initialBase;
  let activeClient = buildClient(activeBase);
  let lastDiscoverFailAt = 0;

  /* selfheal:begin — 可重建的委托壳：占位客户端在 DSH 就绪后自愈，不永久 fetch failed */
  function isPlaceholder(base) {
    if (base === null) return true;
    if (base === '') return true;
    if (base === PLACEHOLDER_BASE) return true;
    return false;
  }

  /** 需要时重发现 DSH 地址并整只重建客户端。
   *  force=true：activeBase 是真实地址但连接失败，也允许尝试（callUnary 失败路径调）。
   *  防抖对两种路径一视同仁：上次发现失败后 60 秒内不再全量扫端口。 */
  async function rediscoverIfNeeded(force) {
    if (isPlaceholder(activeBase) === false) {
      if (force !== true) return false;
    }
    const at = now();
    if (lastDiscoverFailAt > 0) {
      const since = at - lastDiscoverFailAt;
      if (since < DISCOVER_RETRY_MS) return false;
    }
    let found = null;
    try {
      found = await discoverImpl();
    } catch {
      found = null;
    }
    if (found) {
      activeBase = found;
      activeClient = buildClient(found);
      lastDiscoverFailAt = 0;
      log(`[派发] DSH 地址重发现成功：客户端已切换到 ${found}`);
      return true;
    }
    activeBase = null;
    lastDiscoverFailAt = at;
    log('[派发] DSH 地址重发现失败：保留占位客户端，60 秒后重试（不阻塞调用方）');
    return false;
  }

  function isConnectionFailure(message) {
    if (message.indexOf('fetch failed') >= 0) return true;
    if (message.indexOf('HTTP 0') >= 0) return true;
    if (message.indexOf('HTTP 5') >= 0) return true;
    return false;
  }

  /** 所有宿主调用走这里：每次先按需重发现，连接类失败再强制重发现并重试一次。 */
  async function callUnary(method, payload) {
    await rediscoverIfNeeded(false);
    try {
      return await activeClient.callUnary(method, payload);
    } catch (error) {
      const message = String(error === undefined ? '' : (error.message === undefined ? error : error.message));
      if (isConnectionFailure(message) === false) throw error;
      activeBase = null; // 下次调用重试 discover（受 60 秒防抖约束）
      const healed = await rediscoverIfNeeded(true);
      if (healed === false) throw error;
      return activeClient.callUnary(method, payload);
    }
  }

  const api = {
    callUnary,
    workspace: {
      create: (payload) => callUnary('workspace/create', payload),
      rename: (payload) => callUnary('workspace/rename', payload),
    },
    sessions: {
      create: (payload) => callUnary('session/create', payload),
      prompt: (payload) => callUnary('session/prompt', payload),
    },
    events: {
      follow: (sessionId) => {
        if (sessionId) activeClient.events.follow(sessionId);
      },
    },
  };
  /* selfheal:end */

  // readCfg/writeCfg：把 channels.json 的 bindings 段适配成引擎的 socialV2 视图。
  const readCfg = () => bindingsToCfgView(readChannels().bindings);
  const writeCfg = (target, patch) => {
    const current = readChannels();
    const bindings = plainObject(current.bindings) ? normalizeBindings(current.bindings) : normalizeBindings({});
    const patchObj = plainObject(patch) ? patch : {};
    if (target === 'global') {
      // 引擎只写 work 段（chat 段是聊天会话归属，派发回写不许碰）。
      bindings.global.work = { ...bindings.global.work, ...patchObj };
    } else {
      const one = plainObject(bindings[target]) ? bindings[target] : {};
      bindings[target] = { ...one, ...patchObj };
    }
    const saved = writeChannels({ ...current, bindings });
    if (saved.ok !== true) {
      throw new Error(String(saved.error === undefined ? '写 channels.json 失败' : saved.error));
    }
  };

  const dispatcher = createTaskDispatcher({
    api: api,
    log,
    unwrap,
    stateDir: DISPATCH_STATE_DIR,
    readCfg,
    writeCfg,
    onReport: (report) => reportToSurfcore(report, log),
  });

  /** 重启补发：loadTasks 已把「已完成未回报」读进 finished，启动时补一次。
   *  即使任务做完那一刻正好赶上 DSH 重启，重启后也能把结果送回 QQ。 */
  function startUnreportedFlush() {
    void dispatcher.flushUnreported().catch((error) => {
      log(`[派发] 启动补发失败：${String(error === undefined ? '' : (error.message === undefined ? error : error.message))}`);
    });
  }

  /** 60 秒 poll（在宿主进程内跑；poll 自身可重入保护）。 */
  async function pollOnce() {
    try {
      return await dispatcher.poll();
    } catch (error) {
      log(`[派发] poll 失败：${String(error === undefined ? '' : (error.message === undefined ? error : error.message))}`);
      return 0;
    }
  }

  let pollTimer = null;
  function start() {
    if (pollTimer) return;
    pollTimer = setInterval(() => { void pollOnce(); }, 60 * 1000);
    pollTimer.unref?.();
    log('[派发] 引擎已启动：每 60 秒检查一次在跑的派发任务');
    startUnreportedFlush();
  }

  /** surfcore 桥接的判定入口：开关 →（judged 标记路径跳过词表）→ dispatch 全链。 */
  async function tryDispatch(channel, text, opts) {
    let o = {};
    if (typeof opts === 'object') {
      if (opts !== null) o = opts;
    }
    // 2026-12-06 chatfilter 架构：judged=true 表示判定已由对话会话模型完成（派发标记协议），
    // 这里只做开关与绑定路由，不再用词表把模型已判定的活儿打回去。
    const preJudged = o.judged === true;
    const body = String(text === undefined ? '' : text).trim();
    if (body === '') return { dispatched: false, reason: 'empty' };
    if (!DISPATCH_CHANNELS.includes(channel)) return { dispatched: false, reason: 'channel' };
    let binding = null;
    try {
      binding = dispatcher.readBinding(channel);
    } catch (error) {
      log(`[派发] 读 ${channel} 绑定失败：${String(error === undefined ? '' : (error.message === undefined ? error : error.message))}`);
      return { dispatched: false, reason: 'binding-error' };
    }
    if (binding.dispatchEnabled !== true) return { dispatched: false, reason: 'disabled' };
    if (preJudged === true) {
      log(`[派发] ${channel} 标记路径：对话会话已判活儿，跳过词表直接派发`);
    } else {
      const { judgeDispatch } = await import('./task-dispatch.js');
      // 2026-12-05 从严重写：判定理由要能一眼看出「为什么没派」。
      const verdict = judgeDispatch(body);
      if (verdict.dispatch !== true) {
        const why = verdict.hit === '' ? verdict.reason : `${verdict.reason}（命中：${verdict.hit}）`;
        log(`[派发] ${channel} 不派发：${why} → 走正常聊天`);
        return { dispatched: false, reason: 'short-task', detail: why };
      }
      log(`[派发] ${channel} 判为工作指令：${verdict.reason}（命中：${verdict.hit}）`);
    }
    try {
      const result = await dispatcher.dispatch({ channel, task: body, meta: { source: 'channel' } });
      if (result.ok) {
        log(`[派发] ${channel} 已派发任务 ${result.taskId}（surfcore 主链路将跳过本轮 AI 回合）`);
        return { dispatched: true, taskId: result.taskId };
      }
      log(`[派发] ${channel} 派发被拒：${result.code} ${result.error}`);
      return { dispatched: false, reason: String(result.code === undefined ? 'rejected' : result.code) };
    } catch (error) {
      log(`[派发] ${channel} 派发异常：${String(error === undefined ? '' : (error.message === undefined ? error : error.message))}`);
      return { dispatched: false, reason: 'error' };
    }
  }

  /** session/list 清单（设置页工作区/会话下拉用）+ cwd 回填缓存。 */
  let sessionCache = [];
  async function listSessions() {
    try {
      const response = await api.callUnary('session/list', {});
      const value = unwrap(response, 'session/list');
      const items = Array.isArray(value?.items) ? value.items : [];
      sessionCache = items;
      return { ok: true, items, error: '' };
    } catch (error) {
      const message = String(error === undefined ? '' : (error.message === undefined ? error : error.message)).slice(0, 200);
      return { ok: false, items: [], error: message === '' ? '读不到 DSH 会话清单' : message };
    }
  }

  function sessionCwdOf(sessionId) {
    const wanted = String(sessionId === undefined ? '' : sessionId).trim();
    if (wanted === '') return '';
    for (const item of sessionCache) {
      const id = String(item === undefined ? '' : (item.sessionId === undefined ? '' : item.sessionId)).trim();
      if (id === wanted) {
        if (typeof item.cwd === 'string' && item.cwd.trim() !== '') return item.cwd.trim();
        const values = plainObject(item.projections) && plainObject(item.projections.values) ? item.projections.values : {};
        if (typeof values.workingDirectory === 'string') return values.workingDirectory.trim();
        return '';
      }
    }
    return '';
  }

  return {
    dispatcher,
    tryDispatch,
    pollOnce,
    listSessions,
    sessionCwdOf,
    start,
    bindingsView: () => normalizeBindings(readChannels().bindings),
    writeBindingPatch: writeCfg,
    reportToSurfcore: (report) => reportToSurfcore(report, log),
    dshBaseUrl: () => (isPlaceholder(activeBase) ? '' : activeBase),
  };
}

/** 回报目标：三通道统一发到主人 QQ（channels.json owner.qq，回落 qqBridge.owner）。
 *  这是「根据 channel 找目标」的落点——三个通道都归属同一位主人。 */
export function dispatchReportTarget(cfg) {
  if (plainObject(cfg.owner)) {
    const fromOwner = String(cfg.owner.qq === undefined ? '' : cfg.owner.qq).trim();
    if (fromOwner !== '') return fromOwner;
  }
  if (plainObject(cfg.qqBridge)) {
    const fromBridge = String(cfg.qqBridge.owner === undefined ? '' : cfg.qqBridge.owner).trim();
    if (fromBridge !== '') return fromBridge;
  }
  return '';
}

/** 默认 QQ 桥工厂（动态 import 规避 dispatch-service ↔ qq-bridge 的循环依赖）。 */
async function defaultBridgeFactory() {
  const mod = await import('./qq-bridge.js');
  return mod.getQqBridge;
}

/* ── 工作回报口语化（2026-12-05）：回报先滤成大白话再出门，技术串绝不念出去 ── */

/** 口语化兜底句（2026-12-08 修）：空文本或滤不出人话时也要告诉主人「活干完了但没拿到结论」，
 *  不再甩一句「细节在 DSH 里」让主人自己跑去看。刻意不与 qq-bridge 的 SIMPLIFY_FALLBACK 共用文案。 */
export const HUMANIZE_FALLBACK = '活干完了，但工作会话没留下具体结论，我会去补查，很快回你';

/** 清洗链：整段抹掉技术串（代码块/网址/盘符路径/文件名/驼峰与下划线标识符/命令与旗标/长混合编号/JSON 碎片/代码符号/emoji）。 */
const REPORT_STRIP_PATTERNS = [
  /```[\s\S]*?```/g,
  /`[^`]*`/g,
  /\bhttps?:\/\/\S+/gi,
  /\b[A-Za-z]:\\[^\s，。；！？、）)'"’“]*/g,
  /\b[A-Za-z]:\/[^\s，。；！？、）)'"’“]*/g,
  /(?:^|[\s，。；！？、：（(])\/(?:[\w.\-]+\/)+[\w.\-]*/g,
  /(?:^|[\s，。；！？、：（(])~[\\/][^\s，。；！？、）)'"’“]*/g,
  /\b[\w\-]+\.(?:js|mjs|cjs|ts|tsx|jsx|json|md|txt|log|bat|cmd|ps1|sh|py|yaml|yml|toml|html|css|xml|exe|dll|zip|mp3|mp4|wav|silk|png|jpe?g|gif)\b/gi,
  /\b[a-z]+(?:[A-Z][a-z0-9]+)+\b/g,
  /\b[a-z]+(?:_[a-z0-9]+)+\b/g,
  /\b[A-Z]{2,}(?:_[A-Z0-9]+)+\b/g,
  /\b[a-z][a-z0-9]*(?:[-_.][a-z0-9]+)+\b/gi,
  /\b(?:node|npm|npx|pnpm|git|winget|python|pip|curl|powershell|pwsh|ffmpeg)\b(?:\s+(?:--?[\w][\w-]*|[\w./\-]+))*?(?=\s|[，。；！？、：（）()'"’“]|$)/gi,
  /(?:--|-)[a-z][\w\-]*/gi,
  /\b(?:api|https?|json|xml|sql|url|uri|token|secret|cookie|password|apikey|cli|sdk|tts|asr)\b/gi,
  /\b(?:test|tests|smoke|check|pass|passed|fail|failed|error|bug|fix|lint|build|run|task|todo|commit|push|pull|merge|branch|deploy|restart|reboot|script|config|setup|install|update|upgrade|download|upload|import|export|worker|server|client|service|plugin|module|package|endpoint|socket|queue|cache|session|dispatch)\b/gi,
  /\b\d+(?:\.\d+)+(?:[-.](?:rc|beta|alpha)\.?\d*)?\b/gi,
  /\b(?=[\w\-]*\d)(?=[\w\-]*[A-Za-z])[\w\-]{8,}\b/g,
  /\{[^{}]*\}/g,
  /\[[^\[\]]*\]/g,
  /\\+/g,
  /-{2,}/g,
  /[{}[\]<>|=~^*#]+/g,
  /[\u{1F300}-\u{1FAFF}\u{2700}-\u{27BF}\u{FE0F}]/gu,
];

/** 出门闸门：命中任一条就视为「还带技术串」（回报不得带这些出门）。 */
const REPORT_RESIDUE_PATTERNS = [
  /```/,
  /`[^`]+`/,
  /\bhttps?:\/\/\S+/i,
  /[A-Za-z]:[\\/]/,
  /(?:^|[\s，。；！？、：（(])\/[\w.\-]+(?:\/[\w.\-]+)+/,
  /(?:^|[\s，。；！？、：（(])~[\\/]/,
  /\b[\w\-]+\.(?:js|mjs|cjs|ts|tsx|jsx|json|md|txt|log|bat|cmd|ps1|sh|py|yaml|yml|toml|html|css|xml|exe|dll|zip|mp3|mp4|wav|silk|png|jpe?g|gif)\b/i,
  /\b[a-z]+(?:[A-Z][a-z0-9]+)+\b/,
  /\b[a-z]+(?:_[a-z0-9]+)+\b/,
  /\b[A-Z]{2,}(?:_[A-Z0-9]+)+\b/,
  /\b[a-z][a-z0-9]*(?:[-_.][a-z0-9]+)+\b/i,
  /\b(?:node|npm|npx|pnpm|git|winget|python|pip|curl|powershell|pwsh|ffmpeg)\b/i,
  /\b(?:api|https?|json|xml|sql|url|uri|token|secret|cookie|password|apikey|cli|sdk|tts|asr)\b/i,
  /\b(?:test|tests|smoke|check|pass|passed|fail|failed|error|bug|fix|lint|build|run|task|todo|commit|push|pull|merge|branch|deploy|restart|reboot|script|config|setup|install|update|upgrade|download|upload|import|export|worker|server|client|service|plugin|module|package|endpoint|socket|queue|cache|session|dispatch)\b/i,
  /(?:--|-)[a-z]{2,}/i,
  /--/,
  /\b\d+(?:\.\d+)+/,
  /\b(?=[\w\-]*\d)(?=[\w\-]*[A-Za-z])[\w\-]{8,}\b/,
  /\\/,
  /[{}[\]<>|=~^*#]+/,
];

/** 数一句里的汉字个数（回报句子里汉字太少说明滤剩的不是人话）。 */
function cjkCount(s) {
  const hits = s.match(/[\u4e00-\u9fa5]/g);
  return hits === null ? 0 : hits.length;
}

/** 回报总字数上限（2026-12-09 改：主人要的是简短情况说明，不是工作汇报刷屏。
 *  120 字 = splitReply 3 条 × 40 字；只留结果性质 + 一句关键结论，
 *  文件名/路径/数字明细/回归套数一律不留，完整细节在工作会话里可查。 */
const REPORT_MAX_CHARS = 120;

/** 检查一段文本是否还带技术残留（humanizeReport 的出门闸门；冒烟也直测它）。 */
export function reportResidueHit(text) {
  const body = String(text === undefined ? '' : text);
  for (const re of REPORT_RESIDUE_PATTERNS) {
    if (re.test(body) === true) return true;
  }
  return false;
}

/* ── 只报终态闸（2026-12-08 修：状态优先，终态必报）──────────────────────────
 *  2026-12-07 加闸是为了拦工作会话的过程旁白，但按文本特征猜终态太严，
 *  真收尾总结（含「现在/继续」等词、没踩中强终态词）被误吞（dt-mxeit52m）。
 *  新铁律：任务已到终态（finish 后 onReport，ok:true 即终态）——文本非空就发，
 *  不再拿文本猜；文本特征闸只用于没有终态信号的中间回报（本链路不经过）。
 */

/** 进行时旁白标志：命中任一条就算「正在干活的叙述」，不是终态收尾。 */
const WORK_NARRATION_RE = /现在(?:就|先|建|来|去|改|写|跑|加|试|查|弄|读|看|做|盯|等|在)|正在|马上|这就|接着|接下来|继续|再冒烟|再验证|再跑|再试|再测|再查|再发|再确认|再检查|再读|再看|再去|再建|先(?:去|建|来|改|写|跑|加|试|查|弄|看|读|做|这样|确认)|我先|我直接|直接读|直接看|回头|稍后|待会|等(?:会|我|下)|一会儿|还差|还剩|快好了|还在弄|还没|下一步|已加上|已补上|刚加上|刚建好|刚写好|刚改好|刚跑完|刚测完|最后(?:确认|查|看|读|核验|复查|检查)|看原文确认/;

/** 终态收尾标志：至少命中一条才认作「活干完了的结果汇报」。 */
const FINAL_REPORT_RE = /搞定|弄好|做好|做完|完成|收工|修好|修完|改好|改完|写完|跑完|发完|传完|搬完|办妥|就绪|已发布|发布完成|已上线|上线了|已发出|已发送|发出去了|发好了|传好了|全绿|(?:冒烟|验证|测试|回归)通过|全部通过|全部成功|都好了|没有遗留问题|可以放心|交接完|归档完|备份完|好了/;

/**
 * 是否是进行时旁白（2026-12-07）：工作会话边干活边说的话不该进 QQ。
 * 纯函数：只做正则匹配，不动配置、不发消息。冒烟直测。
 */
export function isWorkNarration(raw) {
  const body = String(raw === undefined ? '' : raw);
  return WORK_NARRATION_RE.test(body) === true;
}

/**
 * 是否是任务终态收尾（2026-12-08 重定义：纯文本兜底判定，不再用于终态任务）。
 *   · 空摘要 → true（不是旁白，保持原有兜底句行为）；
 *   · 命中进行时旁白标志 → false（进行时叙述，静默）；
 *   · 其它 → true（2026-12-08 放宽：拿不准就发，宁漏旁白不吞收尾）。
 *   FINAL_REPORT_RE 保留给需要「强收尾证据」的其它调用方；本函数仅用于无状态信号的中间回报。
 * 纯函数：只做正则匹配，不动配置、不发消息。冒烟直测。
 */
export function isFinalReportText(raw) {
  const body = String(raw === undefined ? '' : raw).trim();
  if (body === '') return true;
  if (isWorkNarration(body) === true) return false;
  return true;
}

/**
 * 工作回报口语化（2026-12-05；2026-12-09 压成简短情况说明）：把 DSH 任务摘要改写成能念出口的大白话短句。
 *   · 保留：结果性质（成了/没成）+ 一句话关键结论（如「修好了，语音能用了」），有遗留带一句遗留；
 *   · 抹掉：代码块/网址/盘符路径/文件名/驼峰与下划线标识符/命令与旗标/长混合编号/
 *     JSON 碎片/代码符号/emoji，以及不带结论词的过程叙述句；
 *   · 产出：按句切分，每句压到 ≤40 字（QQ 展示友好），总量上限 120 字（splitReply 3 条 × 40 字）；
 *   · 兜底：空文本或滤不出人话 → HUMANIZE_FALLBACK（说明没拿到结论，不甩锅给 DSH）。
 * 纯函数：只做字符串处理，不动配置、不碰网络、不发消息。
 */

/** 一句话是否带「具体结果」（数字、路径名/文件名、终态结论词）。
 *  2026-12-09 改：主人要简短情况说明——路径/文件名/数字明细不再算「结果」，
 *  只有结论性关键词（修好/完成/失败/遗留…）才保留；工作过程细节留在工作会话。 */
function hasConcreteResult(s) {
  return /搞定|做完|完成|收工|修完|修好|改完|写完|跑完|发完|通过|全绿|没有遗留|没做完|遗留|失败|错误|成功|没成|卡在|卡住|等确认|待确认|已发布|已上线|已发出|好了|弄好|问题|建议|失败|缺|需要|未|卡|要你|确认/.test(s) === true;
}

/** 必须保真的结论信号（2026-12-09 主人点名）：带这些词的句子不许被过程清洗吃掉。
 *  注意：正则里的单竖线表示任选其一，本文件仍坚持只用 if 与三元。 */
const MUST_KEEP_RE = /问题|建议|失败|没成|缺|需要|未|卡|要你|确认/;

/** 强结论信号：带这些词的句子即便含「继续/再查」等过程词也不当旁白丢（兼容性：改到一半卡住了…）。 */
const STRONG_KEEP_RE = /问题|建议|失败|没成|缺|需要|未|卡|要你/;

/** 是否只是「核查完成/完成/搞定」这类空壳（可带元话，但没有任何实质内容）。 */
function isShellReport(s) {
  const body = String(s === undefined ? '' : s).trim();
  const withoutMeta = body.replace(/给出结论|给结论|给你结论|回报|报告|一下|再|就/g, '');
  const tokens = withoutMeta.replace(/[，,。！!？?、；;：:\s]/g, '');
  if (tokens === '') return true;
  return /^(?:核查|检查|复查)?(?:完成|搞定|弄好|好|做完|收工|修好|改完|写完|跑完|发完|结束)+$/.test(tokens) === true;
}

/** 空壳兜底：从原始回报里挑最长的一句实质句，技术串照常抹掉，截到 120 字内。 */
function longestSubstantiveFromRaw(raw) {
  const body = String(raw === undefined ? '' : raw).trim();
  const lines = body.split('\n').filter((line) => {
    const t = line.trim();
    if (/^\{.*\}$/.test(t) === true) return false;
    if (/^\[.*\]$/.test(t) === true) return false;
    if (/^(assistant|tool|system)\s+(to|called|with|=)/i.test(t) === true) return false;
    return true;
  }).join('\n');
  let cleaned = lines;
  for (const re of REPORT_STRIP_PATTERNS) {
    cleaned = cleaned.replace(re, ' ');
  }
  cleaned = cleaned.replace(/(?<=[\u4e00-\u9fa5])\s+(?=[\u4e00-\u9fa5])/g, '');
  cleaned = cleaned.replace(/\s{2,}/g, ' ').trim();
  const pieces = cleaned.split(/(?<=[。！？!?；;\n])/);
  let best = '';
  for (const piece of pieces) {
    let s = piece.replace(/^\s*(?:\d+[.、)]|[①②③④⑤⑥⑦⑧⑨⑩]|[一二三四五六七八九十]+[、，.])\s*/, '');
    s = s.replace(/^[\s，,、。；：:!！?？]+/, '').replace(/[\s，,、：:;；…]+$/, '').trim();
    if (cjkCount(s) < 2) continue;
    if (isShellReport(s) === true) continue;
    if (isWorkNarration(s) === true) {
      if (STRONG_KEEP_RE.test(s) === false) continue;
    }
    if (hasConcreteResult(s) === false) continue;
    if (s.length > best.length) best = s;
  }
  if (best === '') return [];
  const cut = best.length <= REPORT_MAX_CHARS ? best.length : best.lastIndexOf('，', REPORT_MAX_CHARS - 1);
  const end = cut >= 20 ? cut + 1 : REPORT_MAX_CHARS;
  return [best.slice(0, end).replace(/[，,、：:;；]+$/, '')];
}

/** 把长句按 40 字切成多条（在标点处断，尽量不拆词），供 splitReply 再打包。 */
function reportChunks(sentence) {
  const out = [];
  let rest = sentence.trim();
  while (rest.length > 0) {
    if (rest.length <= 40) {
      out.push(rest);
      break;
    }
    const head = rest.slice(0, 40);
    const lastPunct = Math.max(head.lastIndexOf('，'), head.lastIndexOf('。'), head.lastIndexOf('？'), head.lastIndexOf('！'), head.lastIndexOf('；'), head.lastIndexOf('：'));
    let cut = lastPunct >= 10 ? lastPunct + 1 : 40;
    // 别把盘符路径/文件名从中间劈开：整段里找最后一个路径起点，若它跨过截断点，就把整个路径挪到下一条。
    const pathStarts = Array.from(rest.matchAll(/[A-Za-z]:[\\/][^\s，。；！？、]*|\b[\w\-]+\.(?:js|mjs|json|md|txt|log|ps1|py|png|jpe?g|mp4|zip)\b/gi));
    let pathGuard = -1;
    let pathEnd = -1;
    for (const m of pathStarts) {
      const start = m.index;
      const end = start + m[0].length;
      if (start < cut) {
        if (end > cut) {
          pathGuard = start;
          pathEnd = end;
        }
      }
    }
    // 有路径跨过截断点：路径起点前的部分先发，路径整体挪到下一条（再长也独占，不劈开）。
    if (pathGuard >= 1) {
      if (pathGuard < 40) {
        out.push(rest.slice(0, pathGuard).trim());
        rest = rest.slice(pathGuard).trim();
        continue;
      }
    }
    if (pathGuard === 0) {
      if (pathEnd > 40) cut = pathEnd;
    }
    // 在空格处断句时，别把「node --check」这类词从中间劈开。
    const lastSpace = head.lastIndexOf(' ');
    if (lastPunct < 10) {
      if (pathGuard < 0) {
        if (lastSpace >= 10) cut = lastSpace + 1;
      }
    }
    out.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  return out.filter((one) => {
    if (one === '') return false;
    if (cjkCount(one) >= 1) return true;
    return /[A-Za-z]:[\\/]|\.(?:js|mjs|json|md|txt|log|ps1|py|png|jpe?g|mp4|zip)\b/i.test(one) === true;
  });
}

export function humanizeReport(raw) {
  let body = String(raw === undefined ? '' : raw).trim();
  if (body === '') return [HUMANIZE_FALLBACK];
  // ① 整行丢弃 JSON / 工具调用碎片（不是丢结论）。
  body = body.split('\n').filter((line) => {
    const t = line.trim();
    if (/^\{.*\}$/.test(t) === true) return false;
    if (/^\[.*\]$/.test(t) === true) return false;
    if (/^(assistant|tool|system)\s+(to|called|with|=)/i.test(t) === true) return false;
    return true;
  }).join('\n');
  // ② 抹掉 fenced 代码块、行内代码、以及全部技术串（路径/文件名/驼峰字段/命令等）。
  //    2026-12-09 改回清洗口径：QQ 只收简短情况说明，工作过程细节不外流。
  for (const re of REPORT_STRIP_PATTERNS) {
    body = body.replace(re, ' ');
  }
  // ③ 收拾多余空白（中文之间不留空格，句子不丢）。
  body = body.replace(/(?<=[\u4e00-\u9fa5])\s+(?=[\u4e00-\u9fa5])/g, '');
  body = body.replace(/\s{2,}/g, ' ').trim();
  // ④ 切句：去编号行头、去纯符号碎句，逐句压到 ≤40 字。
  const sentences = body.split(/(?<=[。！？!?；;\n])/);
  const kept = [];
  for (const piece of sentences) {
    let s = piece.replace(/^\s*(?:\d+[.、)]|[①②③④⑤⑥⑦⑧⑨⑩]|[一二三四五六七八九十]+[、，.])\s*/, '');
    s = s.replace(/^[\s，,、。；：:!！?？]+/, '').replace(/[\s，,、：:;；…]+$/, '').trim();
    if (s === '') continue;
    if (cjkCount(s) < 2) continue;
    for (const piece2 of reportChunks(s)) kept.push(piece2);
  }
  if (kept.length === 0) return [HUMANIZE_FALLBACK];
  // ⑤ 结论优先（2026-12-09）：只留带结论性关键词的句子（成了/没成 + 一句话关键结论），
  //    清洗后以「在/是/和」收尾的空洞残句（技术串挖掉后剩下的壳）不算结论；
  //    一个结论句都没有 → 兜底（不编造结果）。纯过程叙述不再进 QQ。
  const conclusions = kept.filter((s) => hasConcreteResult(s) === true);
  if (conclusions.length === 0) return [HUMANIZE_FALLBACK];
  // 结论句若夹带数字明细或产物/路径/文件这类工作过程词，整句丢——主人要纯结论，不要「结论+明细」残壳。
  // 2026-12-09 修：带「问题/建议/失败/缺/需要/未/卡/要你/确认」的句子必须保真，
  // 不因夹了过程词被整句丢（这正是「工作会话提出问题、QQ 只剩核查完成」的根因）。
  const WORK_DETAIL_RE = /\d|产物|路径|文件/;
  const solid = conclusions.filter((s) => {
    if (MUST_KEEP_RE.test(s) === true) return true;
    return WORK_DETAIL_RE.test(s) === false;
  });
  let chosen = solid.length > 0 ? solid : conclusions;
  // ⑥ 空壳兜底：若清洗后只剩「核查完成/完成/搞定」这类空话，回退到原始回报里最长的实质句（≤120 字）。
  //    例：dt-mxg7z0d9 的「需要你定：要不要补齐凭据把模拟量化搭起来？」原本被整句丢，只留「核查完成」。
  chosen = chosen.filter((s) => {
    if (isWorkNarration(s) === false) return true;
    return STRONG_KEEP_RE.test(s) === true;
  });
  if (chosen.length === 0) return [HUMANIZE_FALLBACK];
  const allShell = chosen.every((s) => isShellReport(s) === true);
  if (allShell === true) {
    const substantive = longestSubstantiveFromRaw(raw);
    if (substantive.length > 0) chosen = substantive;
  } else {
    // 混着空话和实质句：空话不占位置，直接丢（主人要的是情况说明，不是「核查完成」当开场）。
    const noShell = chosen.filter((s) => isShellReport(s) === false);
    if (noShell.length > 0) chosen = noShell;
  }
  // ⑦ 压到总预算 120 字：结论句放不下的从尾部丢（保前面的结论），绝不补「细节在 DSH 里」。
  let total = 0;
  const trimmed = [];
  for (const s of chosen) {
    if (total + s.length > REPORT_MAX_CHARS) break;
    trimmed.push(s);
    total += s.length;
  }
  chosen = trimmed.length === 0 ? [chosen[0].slice(0, REPORT_MAX_CHARS)] : trimmed;
  return chosen;
}

/**
 * 派发完成回报器（2026-12-04 根治：绕开 surfcore 坏端点；2026-12-05 口语化 + 纯文字）。
 *
 * 链路：
 *   0. 口语化——summary 先过 humanizeReport：滤掉路径/文件名/字段名/命令，只留
 *      结论性的大白话短句（≤120 字；滤不出人话给 HUMANIZE_FALLBACK 兜底）。
 *   1. 可选探针——POST surfcore /dispatch-report（带口语化后的 summary）。成功（ok:true）
 *      说明 surfcore 已投递 QQ（那边本来就走文字），直接返回，**不再自己发**，避免重复打扰；
 *      405/没加载/网络错一律视为失败。
 *   2. 根治路径——dsh-channels 自己用 QQ 桥 OneBot 直发主人，走 sendReportReply
 *      **纯文字出口**：回报不发语音（语音念技术串=念代码，主人 2026-12-05 明确要求）；
 *      聊天/主动开口的 sendReply 语音优先行为不变。
 *
 * 所有外部依赖可注入（冒烟纯内存 mock，不碰真实端口/凭据）：
 *   readCfg / discover / fetchImpl / bridgeFactory / log
 * 本文件不使用 && / || / ??（仓库铁律），全部 if 分支或三元。
 */
export function createDispatchReporter(deps) {
  const d = plainObject(deps) ? deps : {};
  const readCfg = typeof d.readCfg === 'function' ? d.readCfg : readChannels;
  const discover = typeof d.discover === 'function' ? d.discover : discoverDshBaseUrl;
  const doFetch = typeof d.fetchImpl === 'function' ? d.fetchImpl : fetch;
  const bridgeFactory = typeof d.bridgeFactory === 'function' ? d.bridgeFactory : defaultBridgeFactory;
  const note = (msg) => {
    try { d.log(msg); } catch { /* 日志失败不影响回报 */ }
  };

  /** 路径 1：surfcore 中转探针（仅用于去重；失败不抛，交给路径 2）。 */
  async function postSurfcore(report) {
    try {
      const cfg = readCfg();
      let secret = '';
      if (plainObject(cfg) === true) {
        if (typeof cfg.dispatchReportSecret === 'string') secret = cfg.dispatchReportSecret;
      }
      const base = await discover();
      if (!base) return { ok: false, reason: 'no-base' };
      const res = await doFetch(`${base}/dsh-surfcore/api/dispatch-report`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          'x-dispatch-secret': secret,
        },
        body: JSON.stringify(report),
        signal: AbortSignal.timeout(6000),
      });
      if (!res.ok) {
        await res.body?.cancel?.();
        note(`[派发] surfcore 中转不可用（HTTP ${res.status}），改走自己发 QQ`);
        return { ok: false, reason: `http-${res.status}` };
      }
      const data = await res.json().catch(() => null);
      if (!data) return { ok: false, reason: 'bad-json' };
      if (data.ok !== true) return { ok: false, reason: 'rejected' };
      return { ok: true, reason: 'surfcore' };
    } catch (error) {
      note(`[派发] surfcore 中转探针异常，改走自己发 QQ：${String(error === undefined ? '' : (error.message === undefined ? error : error.message))}`);
      return { ok: false, reason: 'error' };
    }
  }

  /**
   * 结论语音播报（2026-12-08 主人要求）：回报文字发完后，挑一句纯人话结论用语音念给主人。
   * 只挑不含路径/字段名/符号的短句，≤80字；语音失败静默降级（文字已在，不丢回报）。
   */
  async function reportVoiceBroadcast(bridge, owner, chunks) {
    try {
      const cfg = readCfg();
      // 开关：报告播报默认开；显式 false 关闭。
      const bridgeCfg = plainObject(cfg.qqBridge) ? cfg.qqBridge : {};
      if (bridgeCfg.reportVoiceBroadcast === false) return false;
      if (typeof bridge.sendReply !== 'function') return false;
      const BAD = /[\\/]|[A-Za-z]:|[\w-]+\.(js|mjs|ts|json|yml|log|md|png|jpg)|[{}[\]]|=>|==|[A-Za-z_]{4,}/;
      let pick = '';
      for (const one of chunks) {
        const s = String(one === undefined ? '' : one).trim();
        if (s === '' || s.length > 80) continue;
        if (BAD.test(s)) continue;
        // 优先挑带结论信号的句子
        // 元话过滤（2026-12-09）：说"语音已发/你听听"的句子不拿来念——
        // 念出来就是一条「说语音已经发了」的语音（主人反馈的老毛病）。
        if (/语音|听听|已经发出|发送成功|发出去了/.test(s)) continue;
        if (/成功|失败|搞定|好了|完成|全绿|通过|没成|卡在|遗留|没有|修好|可以了/.test(s)) { pick = s; break; }
        if (pick === '') pick = s;
      }
      if (pick === '') return false;
      const ok = await bridge.sendReply('private', owner, pick);
      if (ok === true) note('[派发] 结论已语音播报：' + pick.slice(0, 40));
      return ok === true;
    } catch (error) {
      note('[派发] 结论语音播报降级（不影响文字回报）：' + String(error === undefined ? '' : (error.message === undefined ? error : error.message)).slice(0, 100));
      return false;
    }
  }

  /** 路径 2：dsh-channels 自己发 QQ（根治；2026-12-05 起回报只发文字，不走语音）。 */
  async function sendViaQQ(report, chunks) {
    const taskId = String(report.taskId === undefined ? '' : report.taskId);
    const channel = String(report.channel === undefined ? '' : report.channel);
    try {
      const cfg = readCfg();
      const owner = dispatchReportTarget(cfg);
      if (owner === '') {
        note(`[派发] 直发 QQ 失败（${taskId}）：channels.json 没配主人 QQ`);
        return { ok: false, reason: 'no-owner' };
      }
      const getBridge = await bridgeFactory();
      const bridge = getBridge(d.log);
      let sentAny = false;
      if (typeof bridge.sendReportReply === 'function') {
        // 回报专用出口：纯文字分条，绝不进语音优先（语音念路径/字段名=念代码）。
        const sent = await bridge.sendReportReply('private', owner, chunks);
        if (sent === true) sentAny = true;
      } else {
        // 兼容旧桥/mock（没有纯文字出口就逐条 sendReply；回报文本已口语化，无技术串可念）。
        for (const chunk of chunks) {
          const sent = await bridge.sendReply('private', owner, chunk);
          if (sent === true) sentAny = true;
        }
      }
      if (sentAny === true) {
        note(`[派发] 已直发 QQ 回报（${taskId} / ${channel} / 主人QQ），纯文字 ${chunks.length} 条`);
        await reportVoiceBroadcast(bridge, owner, chunks);
        return { ok: true, via: 'qq-bridge', chunks };
      }
      note(`[派发] 直发 QQ 回报失败（${taskId}）：OneBot 没发出任何一条`);
      return { ok: false, reason: 'send-failed' };
    } catch (error) {
      note(`[派发] 直发 QQ 回报异常（${taskId}）：${String(error === undefined ? '' : (error.message === undefined ? error : error.message))}`);
      return { ok: false, reason: 'error' };
    }
  }

  return async function reportToSurfcore(report) {
    // 终态必报（2026-12-08）：状态优先于文本猜测。
    //   · 终态（引擎 finish 后 onReport，带 terminal:true）+ 文本非空 → 必发，不猜是不是旁白；
    //   · 终态 + 空文本 → 记日志不发；
    //   · 失败（ok:false）→ 照发；
    //   · 只有明确是进行时旁白且任务未到终态（terminal:false）才静默。
    const gateTaskId = String(report.taskId === undefined ? '' : report.taskId);
    const gateSummary = String(report.summary === undefined ? '' : report.summary);
    const terminal = report.terminal === true;
    if (terminal === true) {
      if (gateSummary.trim() === '') {
        note(`[派发] 任务 ${gateTaskId} 已到终态但回报文本为空，已静默（终态空文本），不占 QQ`);
        return { ok: true, via: 'terminal-empty-silent', chunks: [] };
      }
    } else {
      if (isWorkNarration(gateSummary) === true) {
        note(`[派发] 任务 ${gateTaskId} 回报是进行时旁白，任务未到终态，已静默（终态判定为旁白，细节在 DSH 可查）`);
        return { ok: true, via: 'final-gate-silent', chunks: [] };
      }
    }
    // 口语化先行：两条路径共用同一套大白话短句；探针带口语化 summary，自发按句分条。
    const chunks = humanizeReport(report.summary);
    const probeReport = Object.assign({}, report, { summary: chunks.join('') });
    const viaSurfcore = await postSurfcore(probeReport);
    if (viaSurfcore.ok === true) return { ok: true, via: 'surfcore', chunks };
    const sent = await sendViaQQ(report, chunks);
    if (sent.ok === true) sent.viaSurfcoreReason = viaSurfcore.reason;
    return sent;
  };
}

/** 进程内默认回报器（宿主线程共用；冒烟另造注入实例）。 */
let defaultReporter = null;
function reportToSurfcore(report, log) {
  if (defaultReporter === null) {
    defaultReporter = createDispatchReporter({ log });
  }
  return defaultReporter(report);
}

export default { getDispatchService, discoverDshBaseUrl, unwrap, normalizeBindings, createDispatchReporter, dispatchReportTarget, humanizeReport, reportResidueHit, HUMANIZE_FALLBACK };
