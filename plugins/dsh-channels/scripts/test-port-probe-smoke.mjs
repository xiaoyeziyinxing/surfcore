#!/usr/bin/env node
/**
 * 端口探测鉴权强化冒烟（test-port-probe-smoke.mjs，2026-12-03）。
 *
 * 钉住真实线上故障：discoverDshBaseUrl() 过去靠 probeDshBaseUrl() 把
 * 「/api/status 返回 401」当命中；同一台机器多个 DSH 附属端口都返回 401，
 * 于是错误的旧端口 18317 排在正确端口前被选中，session/list → HTTP 401。
 *
 * 本测试**纯内存**：不跑 netstat、不连真实端口、不读真实凭据文件。
 *   · fetch mock 按 URL 决定响应：/api/status 与 /api/session/list 分开模拟；
 *   · 注入的 secret 是内存 Buffer.alloc(32, 0x2a)，与真实凭据无关；
 *   · 断言里不出现任何真实路径/明文；
 *   · 证明：错误的 401 端口被淘汰、正确端口被选中、DSH_WEB_URL 优先逻辑保留。
 *
 * 用法：node plugins/dsh-channels/scripts/test-port-probe-smoke.mjs
 * 退出码：0 = 全过；1 = 有失败。
 *
 * ## 编码约定
 * 本文件不使用逻辑与/或运算符（&& / || / ??），一律 if 分支或三元。
 */
import {
  discoverDshBaseUrl,
  probeDshBaseUrlAuth,
  mintSessionCookie,
} from '../lib/dispatch-service.js';
import {
  apply as hostApply,
  readWebServerPort,
  pinDshWebUrlFromWebServer,
} from '../lib/host.js';

const FAKE_SECRET = Buffer.alloc(32, 0x2a);
const WRONG = 'http://127.0.0.1:18317';
const RIGHT = 'http://127.0.0.1:49793';
let failures = 0;
function check(name, ok, detail) {
  process.stdout.write(`${ok === true ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}\n`);
  if (ok !== true) failures += 1;
}

/** 构造一个 fetch mock：返回 (url, init) => {status, json}，并记录每次请求的 URL。 */
function makeFetch(handlers) {
  const seen = [];
  const doFetch = async (url, init) => {
    seen.push(String(url));
    const h = handlers[String(url)];
    let status = 500;
    let body = null;
    if (h) {
      status = h.status;
      body = h.body;
    }
    let resolved = body;
    if (typeof body === 'function') resolved = body(init);
    let isOk = false;
    if (status >= 200) {
      if (status < 300) isOk = true;
    }
    return {
      status,
      ok: isOk,
      body: { cancel: async () => {} },
      json: async () => resolved,
    };
  };
  doFetch.seen = seen;
  return doFetch;
}

/** 从 fetch init.body（JSON 字符串）里取 rpcId，回显成合法 server-response。 */
function echoRpc(init, result) {
  let rpcId = '';
  try { rpcId = JSON.parse(init.body).rpcId; } catch { rpcId = ''; }
  return { type: 'server-response', rpcId, result };
}
function okResult(init) {
  return echoRpc(init, { ok: true, value: { items: [] } });
}
function failResult(init) {
  return echoRpc(init, { ok: false, error: { code: 'AUTH', message: 'denied' } });
}

/** 端口响应：18317 的 /api/status 返回 401（旧逻辑会命中），但 session/list 返回 401；
 *  49793 的 /api/status 返回 401，session/list 返回 result.ok=true（真 GUI）。 */
function wrongStatusOkAuthFails() {
  return {
    [`${WRONG}/api/status`]: { status: 401, body: null },
    [`${WRONG}/api/session/list`]: { status: 401, body: null },
    [`${RIGHT}/api/status`]: { status: 401, body: null },
    [`${RIGHT}/api/session/list`]: { status: 200, body: okResult },
  };
}

console.log('组 1：决定性鉴权探测（错的 401 端口淘汰 / 正确端口通过）');
{
  const f = makeFetch(wrongStatusOkAuthFails());
  const baseOpts = { fetchImpl: f, secret: FAKE_SECRET, timeoutMs: 2500 };
  const wrongOk = await probeDshBaseUrlAuth(WRONG, baseOpts);
  const rightOk = await probeDshBaseUrlAuth(RIGHT, baseOpts);
  check('错端口 18317：/api/status 401 但 session/list 401 → false', wrongOk === false, String(wrongOk));
  check('正确端口 49793：session/list 200+ok → true', rightOk === true, String(rightOk));
}
{
  const f = makeFetch(wrongStatusOkAuthFails());
  const wrongOk = await probeDshBaseUrlAuth(WRONG, { fetchImpl: f, secret: FAKE_SECRET, timeoutMs: 2500 });
  const calls = f.seen.join(' | ');
  check('错端口确实打了 session/list（不是只看 /api/status）', calls.indexOf('/api/session/list') >= 0, calls);
  check('错端口探测调用了 401 淘汰分支', wrongOk === false, String(wrongOk));
}

console.log('组 2：discoverDshBaseUrl 按候选顺序选第一个通过 session/list 的端口');
{
  const f = makeFetch(wrongStatusOkAuthFails());
  const picked = await discoverDshBaseUrl({
    envUrl: '',
    candidates: [WRONG, RIGHT],
    fetchImpl: f,
    secret: FAKE_SECRET,
    timeoutMs: 2500,
  });
  check('错端口在前 → 返回通过鉴权的正确端口', picked === RIGHT, String(picked));
  check('不选错端口 18317', picked !== WRONG, String(picked));
}

console.log('组 3：DSH_WEB_URL 优先逻辑保留（环境变量准就用它）');
{
  const f = makeFetch({
    [`${RIGHT}/api/status`]: { status: 401, body: null },
    [`${RIGHT}/api/session/list`]: { status: 200, body: okResult },
    [`${WRONG}/api/status`]: { status: 401, body: null },
    [`${WRONG}/api/session/list`]: { status: 401, body: null },
  });
  const picked = await discoverDshBaseUrl({
    envUrl: RIGHT,
    candidates: [WRONG],
    fetchImpl: f,
    secret: FAKE_SECRET,
    timeoutMs: 2500,
  });
  check('DSH_WEB_URL 优先且通过验证 → 返回环境变量端口', picked === RIGHT, String(picked));
}
{
  // 环境变量值也走鉴权：环境变量错端口也会被淘汰，回退候选。
  const f = makeFetch(wrongStatusOkAuthFails());
  const picked = await discoverDshBaseUrl({
    envUrl: WRONG,
    candidates: [RIGHT],
    fetchImpl: f,
    secret: FAKE_SECRET,
    timeoutMs: 2500,
    requireEnvAuth: true,
  });
  check('环境变量错端口被淘汰 → 回退到通过验证的候选', picked === RIGHT, String(picked));
}

console.log('组 4：失败路径（全错 / 信封坏 / 空地址）返回 null');
{
  const f = makeFetch({
    [`${WRONG}/api/status`]: { status: 401, body: null },
    [`${WRONG}/api/session/list`]: { status: 401, body: null },
  });
  const picked = await discoverDshBaseUrl({
    envUrl: '',
    candidates: [WRONG],
    fetchImpl: f,
    secret: FAKE_SECRET,
    timeoutMs: 2500,
  });
  check('全部候选都过不了 session/list → null', picked === null, String(picked));
}
{
  const f = makeFetch({
    [`${RIGHT}/api/status`]: { status: 401, body: null },
    [`${RIGHT}/api/session/list`]: { status: 200, body: failResult },
  });
  const ok = await probeDshBaseUrlAuth(RIGHT, { fetchImpl: f, secret: FAKE_SECRET, timeoutMs: 2500 });
  check('result.ok=false（信封坏）→ false', ok === false, String(ok));
}
{
  const ok = await probeDshBaseUrlAuth('', { fetchImpl: makeFetch({}), secret: FAKE_SECRET, timeoutMs: 2500 });
  check('空地址 → false', ok === false, String(ok));
}

console.log('组 5：无递归 / 零跨包 / 无明文 / 不新增逻辑运算符');
{
  const src = (await import('node:fs')).readFileSync(new URL('../lib/dispatch-service.js', import.meta.url), 'utf8');
  const probeBlock = src.slice(src.indexOf('export async function probeDshBaseUrlAuth'), src.indexOf('/** 兼容旧名'));
  check('probeDshBaseUrlAuth 内不调 discoverDshBaseUrl（防递归）', probeBlock.indexOf('discoverDshBaseUrl') < 0, '无递归');
  check('探测用 createDshClient({baseUrl}) 直连候选', probeBlock.includes('createDshClient('), '直连候选');
  check('调用 session/list 验证', probeBlock.includes("callUnary('session/list'"), 'session/list');
  check('dsh-channels 零跨包 import', src.indexOf("from '../surfcore") < 0, '零跨包');
  const cookie = mintSessionCookie(RIGHT, FAKE_SECRET);
  let clean = false;
  if (cookie.indexOf('C:') < 0) {
    if (cookie.indexOf('.credentials') < 0) clean = true;
  }
  check('注入 secret 铸造的 cookie 不含真实路径/明文', clean, '脱敏');
}

console.log('组 6：宿主 webServer 端口钉死 env.DSH_WEB_URL（2026-12-03）');
{
  const saved = process.env.DSH_WEB_URL;
  try {
    // 6a: 主路径 ws.port（DSH 宿主 WebServer 的 get port() → listenedPort）。
    process.env.DSH_WEB_URL = '';
    const ws = { port: 54321 };
    check('readWebServerPort 读到 ws.port', readWebServerPort(ws, null) === 54321, String(readWebServerPort(ws, null)));
    const pinned = pinDshWebUrlFromWebServer(ws, null);
    check('pin 返回 http://127.0.0.1:54321', pinned === 'http://127.0.0.1:54321', pinned);
    check('env.DSH_WEB_URL 被设置为该 URL', process.env.DSH_WEB_URL === 'http://127.0.0.1:54321', process.env.DSH_WEB_URL);

    // 6b: apply() 端到端——模拟 ctx.webServer.port，验证 apply 后 env 被设置。
    process.env.DSH_WEB_URL = '';
    const fakeCtx = {
      webServer: { port: 60123, register: () => () => {} },
      connection: { requestRejection: () => true },
      tools: { register: () => ({ dispose() {} }) },
      get: (key) => (key === 'webServer' ? null : null),
      on: () => {},
      emit: () => {},
    };
    hostApply(fakeCtx);
    check('apply() 后 env.DSH_WEB_URL = ctx.webServer.port 对应 URL',
      process.env.DSH_WEB_URL === 'http://127.0.0.1:60123', process.env.DSH_WEB_URL);

    // 6c: 同端口 URL 保留；异端口（过期继承）URL 用权威端口覆盖。
    process.env.DSH_WEB_URL = 'http://127.0.0.1:62222';
    const keep = pinDshWebUrlFromWebServer({ port: 62222 }, null);
    let keepOk = keep === '';
    if (process.env.DSH_WEB_URL !== 'http://127.0.0.1:62222') keepOk = false;
    check('同端口已有 URL 时保留', keepOk, process.env.DSH_WEB_URL);
    process.env.DSH_WEB_URL = 'http://127.0.0.1:11111';
    const stale = pinDshWebUrlFromWebServer({ port: 62222 }, null);
    let staleOk = stale === 'http://127.0.0.1:62222';
    if (process.env.DSH_WEB_URL !== 'http://127.0.0.1:62222') staleOk = false;
    check('过期端口的 URL 被权威端口覆盖', staleOk, process.env.DSH_WEB_URL);

    // 6d: 拿不到端口时保留空串（兜底 discover 仍走 tasklist）。
    process.env.DSH_WEB_URL = '';
    const none = pinDshWebUrlFromWebServer({}, null);
    let noneOk = none === '';
    if (process.env.DSH_WEB_URL !== '') noneOk = false;
    check('拿不到端口时不写 env（保留原探测兜底）', noneOk, String(process.env.DSH_WEB_URL));

    // 6e: 兜底链 address()/getOrigin()/config.port。
    check('兜底 address().port', readWebServerPort({ address: () => ({ port: 40001 }) }, null) === 40001);
    check('兜底 getOrigin()', readWebServerPort({ getOrigin: () => 'http://127.0.0.1:40002' }, null) === 40002);
    check('兜底 ws.config.port', readWebServerPort({ config: { port: 40003 } }, null) === 40003);
    check('兜底 ctx.get(config).port', readWebServerPort({}, { get: (k) => (k === 'config' ? { port: 40004 } : null) }) === 40004);
    check('非法端口 0 不采纳', readWebServerPort({ port: 0 }, null) === 0);
    check('非法端口 70000 不采纳', readWebServerPort({ port: 70000 }, null) === 0);

    // 6f: 不打印敏感信息——源码里钉死日志文案不含 env 值/端口/凭据。
    const hostSrc = (await import('node:fs')).readFileSync(new URL('../lib/host.js', import.meta.url), 'utf8');
    const pinBlock = hostSrc.slice(hostSrc.indexOf('function pinDshWebUrlFromWebServer'), hostSrc.indexOf('// 导出仅供冒烟'));
    check('钉死日志文案不含端口/URL/凭据', pinBlock.indexOf('plog(') < 0, 'pin 内无日志');
    const applyPinLog = hostSrc.slice(hostSrc.indexOf('// 端口钉死（2026-12-03）'), hostSrc.indexOf('const conn ='));
    let logSafe = applyPinLog.indexOf('端口不打印') >= 0;
    if (applyPinLog.indexOf('pinned}') >= 0) logSafe = false;
    check('apply 日志文案为固定串（端口不打印）', logSafe, '固定文案');
  } finally {
    if (saved === undefined) delete process.env.DSH_WEB_URL;
    else process.env.DSH_WEB_URL = saved;
  }
}

process.stdout.write(`\nport-probe smoke: ${failures === 0 ? 'ALL PASS' : `${failures} FAIL`}\n`);
process.exit(failures === 0 ? 0 : 1);
