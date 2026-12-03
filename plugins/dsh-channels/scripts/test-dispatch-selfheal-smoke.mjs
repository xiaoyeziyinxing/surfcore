#!/usr/bin/env node
/**
 * 派发服务单例客户端自愈冒烟（test-dispatch-selfheal-smoke.mjs，2026-12-03）。
 *
 * 钉住真实线上故障：插件 apply 早期 discoverDshBaseUrl() 失败，单例客户端被
 * 永久绑到端口 0 占位地址；env 后来钉对也无效，bootstrap/supervisor 的 DSH 项
 * 永远 fetch failed。修法：createDispatchService 用可重建的委托壳，每次调用前
 * 先 rediscoverIfNeeded()，连接类失败再强制重发现并重试一次，失败后 60 秒防抖。
 *
 * 本测试纯内存：注入 discoverImpl + fetchImpl + 内存 secret（Buffer.alloc），
 * 不跑 netstat、不连真实端口、不读/打印任何真实凭据。
 *
 * 用法：node plugins/dsh-channels/scripts/test-dispatch-selfheal-smoke.mjs
 * 退出码：0 = 全过；1 = 有失败。
 *
 * ## 编码约定
 * 本文件不使用逻辑与/或运算符（&& / || / ??），一律 if 分支或三元。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-selfheal-'));
process.env.DSH_HOME = path.join(TMP, 'dsh-home');
process.env.SURFCORE_CHANNELS = path.join(TMP, 'dsh-home', 'surfcore', 'channels.json');
process.env.SURFCORE_CONFIG_PATH = path.join(TMP, 'surfcore-config.json');
process.env.DSH_WEB_URL = '';
fs.mkdirSync(path.join(TMP, 'dsh-home', 'surfcore'), { recursive: true });
fs.writeFileSync(process.env.SURFCORE_CHANNELS, JSON.stringify({ owner: { qq: '1427162657' } }, null, 2), 'utf8');
fs.writeFileSync(process.env.SURFCORE_CONFIG_PATH, JSON.stringify({}, null, 2), 'utf8');

const FAKE_SECRET = Buffer.alloc(32, 0x2a);
const RIGHT = 'http://127.0.0.1:49793';
const PLACEHOLDER = 'http://127.0.0.1:0';
let failures = 0;
function check(name, ok, detail) {
  process.stdout.write(`${ok === true ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}\n`);
  if (ok !== true) failures += 1;
}

const { createDispatchService } = await import(pathToFileURL(path.join(HERE, '..', 'lib', 'dispatch-service.js')).href);

/** 构造 fetch mock：按 url 返回 status+json，记录每次请求 URL；rpcId 原样回显。 */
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

/** 合法 server-response 信封：rpcId 原样回显，result.ok=true。 */
function okResult(init) {
  let rpcId = '';
  try { rpcId = JSON.parse(init.body).rpcId; } catch { rpcId = ''; }
  return { type: 'server-response', rpcId, result: { ok: true, value: { items: [{ sessionId: 's-selfheal' }] } } };
}

console.log('组 1：占位客户端自愈（启动期 discover null → 调用时重发现命中正确端口）');
{
  const f = makeFetch({
    [`${RIGHT}/api/session/list`]: { status: 200, body: okResult },
  });
  let calls = 0;
  const logs = [];
  const svc = await createDispatchService((m) => logs.push(String(m)), {
    discoverImpl: async () => {
      calls += 1;
      if (calls === 1) return null;
      return RIGHT;
    },
    fetchImpl: f,
    secret: FAKE_SECRET,
  });
  check('服务创建后 dshBaseUrl 为空（带占位客户端）', svc.dshBaseUrl() === '', svc.dshBaseUrl());
  const r = await svc.listSessions();
  check('listSessions 成功（占位客户端自愈）', r.ok === true, JSON.stringify(r.items));
  check('discoverImpl 被调用 2 次（创建 1 + 自愈 1）', calls === 2, String(calls));
  check('请求打到了正确端口', f.seen.join(' | ').indexOf(RIGHT) >= 0, f.seen.join(' | '));
  check('日志含重发现成功记录', logs.some((m) => m.indexOf('重发现成功') >= 0), logs.join(' | '));
  check('dshBaseUrl 反映自愈后的地址', svc.dshBaseUrl() === RIGHT, svc.dshBaseUrl());
}

console.log('组 2：discover 持续 null → listSessions 返回明确错误、不崩');
{
  let calls = 0;
  let clock = 500000;
  const svc = await createDispatchService(() => {}, {
    discoverImpl: async () => { calls += 1; return null; },
    fetchImpl: makeFetch({
      [`${PLACEHOLDER}/api/session/list`]: { status: 500, body: null },
    }),
    secret: FAKE_SECRET,
    now: () => clock,
  });
  const r = await svc.listSessions();
  check('listSessions ok:false（明确错误）', r.ok === false, JSON.stringify(r));
  check('错误信息非空', typeof r.error === 'string' ? r.error.length > 0 : false, r.error);
  check('discover 调用有限（创建 1 + 首次调用 1 = 2，防抖吃掉了强制重试）', calls === 2, String(calls));
  check('未拿到端口时 dshBaseUrl 为空', svc.dshBaseUrl() === '', svc.dshBaseUrl());
}

console.log('组 3：防抖（60 秒窗口内连续两次调用只 discover 一次）');
{
  const f = makeFetch({
    [`${PLACEHOLDER}/api/session/list`]: { status: 500, body: null },
  });
  let clock = 1000000;
  let calls = 0;
  const svc = await createDispatchService(() => {}, {
    discoverImpl: async () => { calls += 1; return null; },
    fetchImpl: f,
    secret: FAKE_SECRET,
    now: () => clock,
  });
  const a = await svc.listSessions();
  const b = await svc.listSessions();
  let bothFailed = false;
  if (a.ok === false) {
    if (b.ok === false) bothFailed = true;
  }
  check('两次调用都安全失败（ok:false）', bothFailed, `${a.error} | ${b.error}`);
  check('60 秒窗口内 discover 只走 1 次（创建那次不计入窗口）', calls === 2, String(calls));
  check('占位端口确实被请求过（走的是 HTTP 500 失败路径）', f.seen.some((u) => u.indexOf(':0/') >= 0), f.seen.join(' | '));
  clock += 61000;
  const c = await svc.listSessions();
  check('窗口过后允许再次 discover', calls === 3, String(calls));
  check('窗口后调用仍安全失败', c.ok === false, c.error);
}

console.log('组 4：静态守卫（selfheal 新增段无 &&/||/??、零跨包 import、无明文凭据）');
{
  const src = fs.readFileSync(new URL('../lib/dispatch-service.js', import.meta.url), 'utf8');
  // 只查本次新增的 selfheal 段（文件既有段落本就存在历史运算符，不在本任务范围）。
  const block = src.slice(src.indexOf('/* selfheal:begin'), src.indexOf('/* selfheal:end */'));
  let noLogicOps = block.indexOf(' && ') < 0;
  if (noLogicOps) {
    if (block.indexOf(' || ') >= 0) noLogicOps = false;
  }
  if (noLogicOps) {
    if (block.indexOf(' ?? ') >= 0) noLogicOps = false;
  }
  check('selfheal 新增段无 &&/||/??', noLogicOps, '只查新增段');
  check('createDispatchService 支持 opts.discoverImpl', src.includes('discoverImpl'), '注入点存在');
  check('委托壳每次调用前先 rediscoverIfNeeded', src.includes('await rediscoverIfNeeded(false)'), '自愈入口');
  check('占位判定含端口 0 地址', src.includes('http://127.0.0.1:0'), '占位地址');
  check('防抖窗口 60 秒', src.includes('60 * 1000'), '防抖');
  check('连接类失败重试一次', src.includes('return activeClient.callUnary(method, payload);'), '重试路径');
  check('零跨包 import', src.indexOf("from '../surfcore") < 0, '零跨包');
  // 断言 needle 拼接，避免本行自己命中自己的自引用误报。
  const needle = '.' + 'credentials';
  const self = fs.readFileSync(new URL('./test-dispatch-selfheal-smoke.mjs', import.meta.url), 'utf8');
  check('测试自身不引用真实凭据文件', self.indexOf(needle) < 0, '脱敏');
}

fs.rmSync(TMP, { recursive: true, force: true });
console.log(failures === 0 ? 'ALL PASS' : `FAILURES=${failures}`);
process.exit(failures === 0 ? 0 : 1);
