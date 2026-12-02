/**
 * dsh-channels 版 B站 扫码登录（从 surfcore/lib/bili-qr-login.mjs 复制并独立化）。
 *
 * 为什么用 Edge 而不是自己画二维码：
 *   B站 登录页本身会把二维码画成一张 data:image/png。
 *   用本机已有的 Edge headless 打开官方登录页 → 取出二维码图片 → 轮询 cookie，
 *   不用把登录 URL 发给第三方二维码服务，也不用手工粘贴 cookie。
 *
 * 独立化硬约束：
 *   · lib/ 零跨包 import —— 本文件不 import surfcore 的任何文件；
 *   · 但**共用同一份数据文件**（不是代码）：
 *       BILI_CRED          = ~/.dsh/surfcore/bili/credentials.json
 *       OWNER_BILI_CRED    = ~/.dsh/surfcore/bili/owner-credentials.json
 *       BILI_CONFIG        = ~/.dsh/surfcore/bili.config.json（可用 SURFCORE_BILI_CONFIG 覆盖）
 *     所以扫码写进去之后，dsh-channels 的 bili.js 与 surfcore 都能直接读到，不用重复扫。
 *
 * 边界（写死）：
 *   · 只打开 B站 官方登录页；不填账号密码、不模拟点击登录按钮；
 *   · 登录成功后只把 cookie 写本地凭据文件（mode 0o600），不回显 SESSDATA；
 *   · 校验扫码的 mid 是否等于配置里的 owner.mid / self.mid；不一致就拒绝保存（防串号）。
 *
 * 依赖：Windows + Edge（本项目本来就是 Windows-only；Edge 缺失时返回可读错误）。
 *
 * ## 编码约定
 * 本文件不使用逻辑与/或运算符（&& / || / ??），一律 if 分支或三元。
 * （由 tools/fix-ops.mjs 做 AST 级转换，tools/no-ops-check.mjs 钉死。）
 */
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

const HOME = process.env.USERPROFILE ? process.env.USERPROFILE : os.homedir();
const DSH_HOME = process.env.DSH_HOME ? process.env.DSH_HOME : path.join(HOME, '.dsh');
const BILI_DIR = path.join(DSH_HOME, 'surfcore', 'bili');
export const BILI_CRED = path.join(BILI_DIR, 'credentials.json');
export const OWNER_BILI_CRED = path.join(BILI_DIR, 'owner-credentials.json');
const BILI_CONFIG = process.env.SURFCORE_BILI_CONFIG ? process.env.SURFCORE_BILI_CONFIG : path.join(DSH_HOME, 'surfcore', 'bili.config.json');

/** 读共享的 bili.config.json（与 surfcore/lib/paths.js 同一路径），失败返回空配置。 */
function readBiliConfig() {
  try {
    let text = fs.readFileSync(BILI_CONFIG, 'utf8');
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    const parsed = JSON.parse(text);
    if (parsed === null) return { config: {} };
    if (typeof parsed !== 'object') return { config: {} };
    return { config: parsed };
  } catch {
    return { config: {} };
  }
}

/** 写共享的 bili.config.json（写前 tmp+rename，避免半截文件）。 */
function saveBiliConfig(next) {
  try {
    fs.mkdirSync(path.dirname(BILI_CONFIG), { recursive: true });
    const tmp = `${BILI_CONFIG}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, BILI_CONFIG);
    return { ok: true };
  } catch {
    return { ok: false };
  }
}

const LOGIN_URL = 'https://passport.bilibili.com/login';
const SESSION_TTL_MS = 170_000;      // B站 二维码大约 180 秒过期，留 10 秒余量
const START_WAIT_MS = 20_000;        // 等 Edge/CDP 起来
const QR_WAIT_MS = 18_000;           // 等登录页画出二维码
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const sessions = new Map();

function findEdge() {
  const candidates = [
    process.env.SURFCORE_EDGE,
    path.join(((__lv1) => { if (__lv1) return __lv1; return 'C:\\Program Files (x86)'; })(process.env['PROGRAMFILES(X86)']), 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(((__lv2) => { if (__lv2) return __lv2; return 'C:\\Program Files'; })(process.env.PROGRAMFILES), 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Microsoft', 'Edge', 'Application', 'msedge.exe') : '',
  ].filter(Boolean);
  for (const candidate of candidates) {
    try { if (fs.existsSync(candidate)) return candidate; } catch {}
  }
  return '';
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address()?.port;
      server.close(() => resolve(port));
    });
  });
}

async function waitJson(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return res.json();
    } catch {}
    await sleep(250);
  }
  throw new Error(`Edge 调试端口没响应（${Math.round(timeoutMs / 1000)} 秒）`);
}

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    ws.addEventListener('message', (event) => {
      let message = null;
      try { message = JSON.parse(String(event.data)); } catch { return; }
      if (((__lv3) => { if (__lv3) return __lv3; return !this.pending.has(message.id); })(!message?.id)) return;
      const { resolve, reject } = this.pending.get(message.id);
      this.pending.delete(message.id);
      if (message.error) reject(new Error(((__lv4) => { if (__lv4) return __lv4; return JSON.stringify(message.error); })(message.error.message)));
      else resolve(message.result);
    });
    ws.addEventListener('close', () => {
      for (const { reject } of this.pending.values()) reject(new Error('Edge 调试连接已关闭'));
      this.pending.clear();
    });
  }

  static connect(url) {
    if (typeof WebSocket !== 'function') return Promise.reject(new Error('当前运行时没有 WebSocket，无法驱动 Edge'));
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      const timer = setTimeout(() => { try { ws.close(); } catch {} reject(new Error('连接 Edge 调试端口超时')); }, 10_000);
      ws.addEventListener('open', () => { clearTimeout(timer); resolve(new Cdp(ws)); }, { once: true });
      ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('连接 Edge 调试端口失败')); }, { once: true });
    });
  }

  send(method, params = {}) {
    if (((__lv5) => { if (__lv5) return __lv5; return this.ws.readyState !== 1; })(!this.ws)) return Promise.reject(new Error('Edge 调试连接不可用'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        reject(new Error(`${method} 超时`));
      }, 15_000).unref?.();
    });
  }

  async evaluate(expression) {
    const result = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    return result?.result?.value;
  }

  close() {
    try { this.ws.close(); } catch {}
  }
}

function killEdge(edge) {
  if (!edge?.pid) return;
  try { edge.kill(); } catch {}
  setTimeout(() => {
    try {
      spawn('taskkill', ['/pid', String(edge.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } catch {}
  }, 400).unref?.();
}

function removeDir(dir) {
  if (!dir) return;
  // 先同步删一次（大部分情况 Edge 退出后就能删）；被占用再延迟重试，
  // 不要只排定时器 —— 进程紧接着退出时定时器不会跑，会留临时 profile。
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  for (const delay of [800, 2000]) {
    setTimeout(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} }, delay).unref?.();
  }
}

/** 清掉上次崩溃/提前退出留下的临时 Edge profile（超过 1 小时的才算）。 */
function cleanupStaleProfiles() {
  try {
    const root = os.tmpdir();
    for (const name of fs.readdirSync(root)) {
      if (!name.startsWith('surfcore-bili-qr-')) continue;
      const dir = path.join(root, name);
      try {
        const stat = fs.statSync(dir);
        if (Date.now() - stat.mtimeMs > 3_600_000) fs.rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
  } catch {}
}

function cleanupSession(id) {
  const session = sessions.get(id);
  if (!session) return;
  sessions.delete(id);
  if (session.timer) clearTimeout(session.timer);
  try { session.cdp?.close(); } catch {}
  killEdge(session.edge);
  removeDir(session.profileDir);
}

export function closeAllQrLogins() {
  for (const id of [...sessions.keys()]) cleanupSession(id);
}

/** 二维码页里取「可见的」data:image/png（隐藏 canvas 是空白占位，不能用）。 */
async function waitForQrImage(cdp, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const image = await cdp.evaluate(`(() => {
        const imgs = [...document.querySelectorAll('img')];
        const hit = imgs.find((img) => {
          const src = String((__lvs) => { if (__lvs) return __lvs; return ''; })(img.src);
          const rect = img.getBoundingClientRect();
          if (!src.startsWith('data:image/png')) return false;
          if (rect.width <= 50) return false;
          if (rect.height <= 50) return false;
          return true;
        });
        return hit ? hit.src : '';
      })()`);
      if (((__lv6) => { if (!__lv6) return __lv6; return image.length > 2000; })(image)) return image;
    } catch { /* 页面导航中，继续等 */ }
    await sleep(500);
  }
  return '';
}

function cookieHeaderOf(cookies) {
  const parts = [];
  if (cookies.SESSDATA) parts.push(`SESSDATA=${cookies.SESSDATA}`);
  if (cookies.bili_jct) parts.push(`bili_jct=${cookies.bili_jct}`);
  if (cookies.buvid3) parts.push(`buvid3=${cookies.buvid3}`);
  return parts.join('; ');
}

async function navAccount(cookies) {
  const cookie = cookieHeaderOf(cookies);
  if (!cookie) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const res = await fetch('https://api.bilibili.com/x/web-interface/nav', {
      headers: {
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        referer: 'https://www.bilibili.com/',
        cookie,
      },
      signal: controller.signal,
    });
    const data = await res.json();
    if (((__lv7) => { if (__lv7) return __lv7; return !data.data.mid; })(!data?.data?.isLogin)) return null;
    return { mid: String(data.data.mid), name: String(((__lv8) => { if (__lv8 !== null) { if (__lv8 !== undefined) return __lv8; } return ''; })(data.data.uname)) };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 核查已保存的登录凭据：读文件 → 再问一次 B站 nav → 核对 mid。
 * 不是"信任扫码那一刻的结果"，而是每次都能重新验证（用户要求：要有核查机制）。
 * 返回 { ok, account:{mid,name}, savedAt } 或 { ok:false, code, error, hint }。
 */
export async function verifyStoredCredentials(target = 'owner') {
  const file = target === 'owner' ? OWNER_BILI_CRED : BILI_CRED;
  if (!fs.existsSync(file)) {
    return {
      ok: false, code: 'bili.no-credentials',
      error: `${target === 'owner' ? '主人' : '小肥鱼'}还没有扫码登录`,
      hint: '到「B站」页点「扫码登录」，扫完再核查',
    };
  }
  let cred = null;
  try { cred = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { cred = null; }
  if (!cred?.sessdata) {
    return { ok: false, code: 'bili.bad-credentials', error: '凭据文件读不出来或缺少 SESSDATA', hint: '点「换号（清除旧凭据）」后重新扫码' };
  }
  const account = await navAccount({ SESSDATA: cred.sessdata, bili_jct: cred.bili_jct, buvid3: cred.buvid3 });
  if (!account) {
    return {
      ok: false, code: 'bili.cookie-expired',
      error: 'B站 返回“未登录”（cookie 过期、被踢下线，或网络不通）',
      hint: '先确认网络能访问 api.bilibili.com；仍失败就重新扫码登录',
    };
  }
  if (((__lv9) => { if (!__lv9) return __lv9; return String(cred.mid) !== String(account.mid); })(cred.mid)) {
    return {
      ok: false, code: 'bili.mid-mismatch',
      error: `凭据里记的是 ${cred.mid}（${((__lv10) => { if (__lv10) return __lv10; return '?'; })(cred.name)}），但 B站 现在返回 ${account.mid}（${account.name}）`,
      hint: '点「换号（清除旧凭据）」后重新扫码，避免张冠李戴',
    };
  }
  return { ok: true, account: { mid: String(account.mid), name: String(((__lv11) => { if (__lv11) return __lv11; return ''; })(account.name)) }, savedAt: String(((__lv12) => { if (__lv12) return __lv12; return ''; })(cred.savedAt)) };
}

function writeOwnerCredentials(cookies, account) {
  const payload = {
    version: 1,
    sessdata: cookies.SESSDATA,
    bili_jct: cookies.bili_jct,
    buvid3: ((__lv13) => { if (__lv13 !== null) { if (__lv13 !== undefined) return __lv13; } return ''; })(cookies.buvid3),
    mid: String(account.mid),
    name: String(((__lv14) => { if (__lv14 !== null) { if (__lv14 !== undefined) return __lv14; } return ''; })(account.name)),
    savedAt: new Date().toISOString(),
  };
  fs.mkdirSync(path.dirname(OWNER_BILI_CRED), { recursive: true });
  const tmp = `${OWNER_BILI_CRED}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, OWNER_BILI_CRED);
  return { mid: payload.mid, name: payload.name, savedAt: payload.savedAt };
}

/** 绑定小肥鱼自己的号：写回原来的 credentials.json，并把 nav 确认到的 self 落进配置。 */
function writeFishCredentials(cookies, account) {
  const payload = {
    sessdata: cookies.SESSDATA,
    bili_jct: cookies.bili_jct,
    buvid3: ((__lv15) => { if (__lv15 !== null) { if (__lv15 !== undefined) return __lv15; } return ''; })(cookies.buvid3),
    mid: String(account.mid),
    name: String(((__lv16) => { if (__lv16 !== null) { if (__lv16 !== undefined) return __lv16; } return ''; })(account.name)),
    savedAt: new Date().toISOString(),
  };
  fs.mkdirSync(path.dirname(BILI_CRED), { recursive: true });
  const tmp = `${BILI_CRED}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, BILI_CRED);
  try {
    const bili = readBiliConfig().config;
    bili.self = { mid: payload.mid, name: payload.name };
    saveBiliConfig(bili);
  } catch { /* 配置写失败不影响凭据本身；下次保存设置会再写 */ }
  return { mid: payload.mid, name: payload.name, savedAt: payload.savedAt };
}

/**
 * 扫码账号归属校验（纯函数，单测覆盖）：
 *   · 主人目标：不能是鱼自己的号；配了 owner.mid 就必须完全一致；
 *   · 鱼目标：不能是主人的号；已有 self.mid 时不允许不声不响换号（新用户 self.mid 为空则放行）。
 * 返回 { ok:true } 或 { ok:false, status:'wrong-account', error }。
 */
export function validateQrAccount({ target = 'owner', account = {}, selfMid = '', ownerMid = '', expectedMid = '', expectedName = '', allowSameAsOwner = false } = {}) {
  const mid = String(((__lv17) => { if (__lv17 !== null) { if (__lv17 !== undefined) return __lv17; } return ''; })(account?.mid));
  if (!mid) return { ok: false, status: 'failed', error: '扫码后没读到 mid' };
  const who = `${((__lv18) => { if (__lv18) return __lv18; return mid; })(account.name)}（${mid}）`;
  if (target === 'owner') {
    if (((__lv19) => { if (!__lv19) return __lv19; return mid === selfMid; })(selfMid)) {
      return { ok: false, status: 'wrong-account', error: `扫码的是小肥鱼自己的号（${who}），不是主人；请换主人的 B站 账号扫。` };
    }
    if (((__lv20) => { if (!__lv20) return __lv20; return mid !== String(expectedMid); })(expectedMid)) {
      return { ok: false, status: 'wrong-account', error: `扫码的是 ${who}，不是配置里的主人 ${((__lv21) => { if (__lv21) return __lv21; return ''; })(expectedName)}（${expectedMid}）` };
    }
    return { ok: true };
  }
  // 单账号用户（self.mid == owner.mid）本来就是一个号；新用户 self.mid 为空时，
  // 允许显式勾选「与主人同一个号」后再扫，避免把「只有一个小号」的新用户卡死。
  const sameAccountConfigured = Boolean(((__lv22) => { if (!__lv22) return __lv22; return String(selfMid) === String(ownerMid); })(((__lv23) => { if (!__lv23) return __lv23; return ownerMid; })(selfMid)));
  if (((__lv24) => { if (!__lv24) return __lv24; return mid === ownerMid; })(((__lv25) => { if (!__lv25) return __lv25; return ownerMid; })(((__lv26) => { if (!__lv26) return __lv26; return !sameAccountConfigured; })(!allowSameAsOwner)))) {
    return { ok: false, status: 'wrong-account', error: `扫码的是主人账号（${who}），不能当小肥鱼；请换小肥鱼的 B站 账号扫。如果你只有一个 B站 号（主人=小肥鱼），勾选「与主人同一个号」后重扫。` };
  }
  const mustBe = ((__lv27) => { if (__lv27) return __lv27; return selfMid; })(expectedMid);
  if (((__lv28) => { if (!__lv28) return __lv28; return mid !== String(mustBe); })(mustBe)) {
    // 2026-10-27 修：用户明确勾了「与主人同一个号」时，应该允许**换号**（主人=小肥鱼=新号），
    // 否则会卡死：管理员卡片已改成新号、小肥鱼还指着旧号 → 永远报"不是当前小肥鱼"。
    // 只放行"换成本人同一个号"（主人号），不放行换成任意第三个号（防被换人）。
    if (((__lv29) => { if (!__lv29) return __lv29; return mid === String(ownerMid); })(((__lv30) => { if (!__lv30) return __lv30; return ownerMid; })(allowSameAsOwner))) return { ok: true, switched: true };
    return { ok: false, status: 'wrong-account', error: `扫码的是 ${who}，不是当前小肥鱼 ${((__lv31) => { if (__lv31) return __lv31; return ''; })(expectedName)}（${mustBe}）。要点：① 只想用同一个号（主人=小肥鱼）→ 勾选「与主人同一个号」再扫；② 要换到别的号 → 先点「清除旧 B站 凭据（归档）」再扫。` };
  }
  return { ok: true };
}

/** 只读：告诉设置页「小肥鱼账号登录过没有」，绝不回显 cookie。 */
export function readFishAccount() {  try {
    const data = JSON.parse(fs.readFileSync(BILI_CRED, 'utf8'));
    if (((__lv32) => { if (__lv32) return __lv32; return !data?.bili_jct; })(!data?.sessdata)) return { configured: false };
    return { configured: true, mid: String(((__lv33) => { if (__lv33 !== null) { if (__lv33 !== undefined) return __lv33; } return ''; })(data.mid)), name: String(((__lv34) => { if (__lv34 !== null) { if (__lv34 !== undefined) return __lv34; } return ''; })(data.name)), savedAt: String(((__lv35) => { if (__lv35 !== null) { if (__lv35 !== undefined) return __lv35; } return ''; })(data.savedAt)) };
  } catch {
    return { configured: false };
  }
}

export function readOwnerAccount() {
  try {
    const data = JSON.parse(fs.readFileSync(OWNER_BILI_CRED, 'utf8'));
    if (((__lv36) => { if (__lv36) return __lv36; return !data?.bili_jct; })(!data?.sessdata)) return { configured: false };
    return {
      configured: true,
      mid: String(((__lv37) => { if (__lv37 !== null) { if (__lv37 !== undefined) return __lv37; } return ''; })(data.mid)),
      name: String(((__lv38) => { if (__lv38 !== null) { if (__lv38 !== undefined) return __lv38; } return ''; })(data.name)),
      savedAt: String(((__lv39) => { if (__lv39 !== null) { if (__lv39 !== undefined) return __lv39; } return ''; })(data.savedAt)),
    };
  } catch {
    return { configured: false };
  }
}

/**
 * 从共享 bili.config.json 读「扫码时期望的账号」（防串号用）。
 * owner → cfg.owner.{mid,name}；fish → cfg.self.{mid,name}。
 * 只读，不回显任何 cookie。
 */
export function expectedAccount(target) {
  const cfg = readBiliConfig().config;
  const source = target === 'fish' ? cfg.self : cfg.owner;
  return {
    mid: String(((__lve1) => { if (__lve1 !== null) { if (__lve1 !== undefined) return __lve1; } return ''; })(source ? source.mid : '')).trim(),
    name: String(((__lve2) => { if (__lve2 !== null) { if (__lve2 !== undefined) return __lve2; } return ''; })(source ? source.name : '')).trim(),
  };
}

/**
 * 打开 B站 登录页并取出二维码。target='fish' 绑定小肥鱼自己的号，target='owner' 绑定主人号。
 * @returns {{id:string, image:string, expiresAt:number, expected:{mid:string,name:string}, target:string}}
 */
export async function startQrLogin({ target = 'owner', expectedMid = '', expectedName = '', allowSameAsOwner = false } = {}) {
  closeAllQrLogins();          // 同时只保留一个扫码会话，避免多个 Edge 泄漏
  cleanupStaleProfiles();
  const edgePath = findEdge();
  if (!edgePath) throw new Error('找不到 Edge（可设 SURFCORE_EDGE 指向 msedge.exe）');
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'surfcore-bili-qr-'));
  const port = await freePort();
  const edge = spawn(edgePath, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profileDir}`,
    '--window-size=560,760',
    'about:blank',
  ], { stdio: 'ignore', windowsHide: true });

  let cdp = null;
  try {
    await waitJson(`http://127.0.0.1:${port}/json/version`, START_WAIT_MS);
    const tabRes = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' });
    if (!tabRes.ok) throw new Error(`Edge 新建标签失败（HTTP ${tabRes.status}）`);
    const tab = await tabRes.json();
    cdp = await Cdp.connect(tab.webSocketDebuggerUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Network.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 560, height: 760, deviceScaleFactor: 1, mobile: false });
    await cdp.send('Page.navigate', { url: LOGIN_URL });
    const image = await waitForQrImage(cdp, QR_WAIT_MS);
    if (!image) throw new Error('没等到二维码：B站 登录页可能被风控/改版，过一会儿重试或手动粘贴 cookie');

    const id = `qr_${crypto.randomUUID()}`;
    const session = {
      id, edge, cdp, profileDir, createdAt: Date.now(),
      expiresAt: Date.now() + SESSION_TTL_MS,
      target: target === 'fish' ? 'fish' : 'owner',
      expectedMid: String(((__lv40) => { if (__lv40 !== null) { if (__lv40 !== undefined) return __lv40; } return ''; })(expectedMid)).trim(),
      expectedName: String(((__lv41) => { if (__lv41 !== null) { if (__lv41 !== undefined) return __lv41; } return ''; })(expectedName)).trim(),
      allowSameAsOwner: allowSameAsOwner === true,
      timer: null,
    };
    session.timer = setTimeout(() => cleanupSession(id), SESSION_TTL_MS + 3_000);
    session.timer.unref?.();
    sessions.set(id, session);
    return {
      id,
      image,
      expiresAt: session.expiresAt,
      target: session.target,
      expected: { mid: session.expectedMid, name: session.expectedName },
    };
  } catch (error) {
    try { cdp?.close(); } catch {}
    killEdge(edge);
    removeDir(profileDir);
    throw error;
  }
}

/**
 * 轮询扫码结果。状态：waiting / scanned / confirmed / expired / wrong-account / failed。
 * 只有 confirmed 时才写 cookie 文件。
 */
export async function pollQrLogin(id) {
  const session = sessions.get(id);
  if (!session) return { ok: false, status: 'expired', error: '扫码会话不存在或已过期' };
  if (Date.now() > session.expiresAt) {
    cleanupSession(id);
    return { ok: true, status: 'expired' };
  }
  try {
    let text = '';
    try { text = String(((__lv42) => { if (__lv42 !== null) { if (__lv42 !== undefined) return __lv42; } return ''; })(await session.cdp.evaluate('document.body.innerText'))); } catch {}
    if (/二维码已失效|二维码失效|二维码过期/.test(text)) {
      cleanupSession(id);
      return { ok: true, status: 'expired' };
    }
    const scanned = /扫码成功|请在手机上确认|已扫码/.test(text);
    const all = await session.cdp.send('Network.getAllCookies');
    const cookies = {};
    for (const cookie of (((__lv43) => { if (__lv43 !== null) { if (__lv43 !== undefined) return __lv43; } return []; })(all?.cookies))) {
      if (!/(^|\.)bilibili\.com$/.test(String(((__lv44) => { if (__lv44 !== null) { if (__lv44 !== undefined) return __lv44; } return ''; })(cookie.domain)))) continue;
      if (['SESSDATA', 'bili_jct', 'buvid3', 'DedeUserID'].includes(cookie.name)) cookies[cookie.name] = cookie.value;
    }
    if (((__lv45) => { if (!__lv45) return __lv45; return cookies.bili_jct; })(cookies.SESSDATA)) {
      const account = await navAccount(cookies);
      if (account) {
        const cfg = ((__lv46) => { if (__lv46 !== null) { if (__lv46 !== undefined) return __lv46; } return {}; })(readBiliConfig().config);
        const verdict = validateQrAccount({
          target: session.target,
          account,
          selfMid: String(((__lv47) => { if (__lv47 !== null) { if (__lv47 !== undefined) return __lv47; } return ''; })(cfg.self?.mid)),
          ownerMid: String(((__lv48) => { if (__lv48 !== null) { if (__lv48 !== undefined) return __lv48; } return ''; })(cfg.owner?.mid)),
          expectedMid: session.expectedMid,
          expectedName: session.expectedName,
          allowSameAsOwner: session.allowSameAsOwner,
        });
        if (!verdict.ok) {
          cleanupSession(id);
          return {
            ok: false,
            status: verdict.status,
            account,
            expected: { mid: session.expectedMid, name: session.expectedName },
            error: verdict.error,
          };
        }
        const saved = session.target === 'fish' ? writeFishCredentials(cookies, account) : writeOwnerCredentials(cookies, account);
        cleanupSession(id);
        return { ok: true, status: 'confirmed', account: saved, target: session.target };
      }
    }
    return { ok: true, status: scanned ? 'scanned' : 'waiting' };
  } catch (error) {
    cleanupSession(id);
    return { ok: false, status: 'failed', error: String(((__lv49) => { if (__lv49 !== null) { if (__lv49 !== undefined) return __lv49; } return error; })(error?.message)) };
  }
}

export function cancelQrLogin(id) {
  cleanupSession(id);
  return { ok: true };
}
