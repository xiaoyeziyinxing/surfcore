#!/usr/bin/env node
/**
 * bootstrap / supervisor 冒烟（plugins/dsh-channels/scripts/test-bootstrap-smoke.mjs）。
 *
 * 覆盖：
 *   1. startAll 按依赖顺序调用（dsh → qq → memory → dispatch → bili → douyin）
 *   2. 单项失败不影响其他项（第二项抛错，后面照样跑）
 *   3. 每项是 { name, ok, detail } 汇总；lastRun 有值
 *   4. supervisor 连续失败 3 次自动停止该项重连
 *   5. 恢复成功后 failCount 清零
 *   6. runtimeStatus 摘要不含凭据（token/cookie 不出现）
 *   7. 静态：bootstrap/supervisor 无 && || ??；路由与前端卡已注册
 *   8. GET /bootstrap 实时重探：GET 分支调 startAll()，不再返回旧 snapshot()
 *   9. supervisor 瞬时 service-unavailable/unavailable/gateway 错误不计连败
 *
 * 全程隔离 env + 假 store，不连 DSH、不碰真实 ~/.dsh。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(HERE, '..');
const LIB = path.join(PLUGIN_ROOT, 'lib');
let failures = 0;

function check(name, ok, detail) {
  process.stdout.write(`${ok === true ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}\n`);
  if (ok !== true) failures += 1;
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bootstrap-smoke-'));
process.env.DSH_HOME = path.join(TMP, 'dsh-home');
process.env.SURFCORE_CHANNELS = path.join(TMP, 'dsh-home', 'surfcore', 'channels.json');
fs.mkdirSync(path.join(TMP, 'dsh-home', 'surfcore'), { recursive: true });
process.env.DSH_WEB_URL = '';

const mod = (rel) => import(pathToFileURL(path.join(LIB, rel)).href);
const { createBootstrap, dispatchWanted } = await mod('bootstrap.js');
const { createSupervisor } = await mod('supervisor.js');

console.log('组 1：startAll 顺序 / 单项失败隔离');
const calls = [];
const fakeModules = {
  dsh: async () => { calls.push('dsh'); return { ok: true, detail: 'ok' }; },
  qqBridge: async () => { calls.push('qq'); throw new Error('boom'); },
  memoryV2: async () => { calls.push('memory'); return { ok: true, detail: 'ok' }; },
  dispatch: async () => { calls.push('dispatch'); return { ok: true, detail: 'ok' }; },
  biliScheduler: async () => { calls.push('bili'); return { ok: true, detail: 'ok' }; },
  douyinBehavior: async () => { calls.push('douyin'); return { ok: true, detail: 'ok' }; },
};
const fakeStore = { readChannels: () => ({}) };
const boot = createBootstrap({ modules: fakeModules, store: fakeStore, log: () => {} });
const snap = await boot.startAll();
check('startAll 六项全跑（失败项不中断）', calls.length === 6, calls.join(' → '));
check('顺序正确', calls.join(' → ') === 'dsh → qq → memory → dispatch → bili → douyin');
check('失败项是 ok:false 且带 detail', snap.items[1].ok === false && snap.items[1].detail.indexOf('boom') >= 0, snap.items[1].detail);
check('其余 5 项 ok:true', snap.items.filter((it) => it.ok === true).length === 5);
check('每项都有 name/ok/detail', snap.items.every((it) => typeof it.name === 'string' && typeof it.ok === 'boolean' && typeof it.detail === 'string'));
check('lastRun 有值', typeof snap.lastRun === 'string' && snap.lastRun.length > 0, snap.lastRun);
check('allOk=false（有一项失败）', snap.allOk === false);
check('dispatchWanted：global.enabled=true 命中', dispatchWanted({ global: { enabled: true } }) === true);
check('dispatchWanted：通道 dispatchEnabled=true 命中', dispatchWanted({ qq: { dispatchEnabled: true } }) === true);
check('dispatchWanted：全关为 false', dispatchWanted({ qq: { dispatchEnabled: false }, global: { enabled: false } }) === false);

console.log('组 2：supervisor 连续失败 3 次停重连 / 恢复清零');
let runningCfg = { supervisor: { enabled: true, intervalMs: 60000, autoStartOnBoot: false } };
let persisted = {};
let clock = 100000;
const supStore = {
  readChannels: () => runningCfg,
  writeChannels: (next) => { persisted = JSON.parse(JSON.stringify(next)); runningCfg = next; return { ok: true }; },
};
const failBoot = {
  order: ['dsh', 'qq-bridge'],
  async startOne(key) {
    if (key === 'dsh') return { name: 'DSH', ok: false, detail: 'token=very-secret-xyz 探活失败' };
    return { name: 'QQ', ok: true, detail: 'ok' };
  },
};
const sup = createSupervisor({
  bootstrap: failBoot,
  store: supStore,
  log: () => {},
  now: () => clock,
  setTimeout: () => ({ unref() {} }),
  clearTimeout: () => {},
  setInterval: () => ({ unref() {} }),
  clearInterval: () => {},
});
sup.start();
await sup.checkNow();
await sup.checkNow();
let v = await sup.checkNow();
check('连续 3 次失败后 autoStopped=true', v.statuses.dsh.autoStopped === true, JSON.stringify(v.statuses.dsh));
check('failCount=3', v.statuses.dsh.failCount === 3);
const before = v.statuses.dsh.lastCheck;
await sup.checkNow();
v = sup.view();
check('autoStopped 后不再重试（lastCheck 不变）', v.statuses.dsh.lastCheck === before);
check('status 摘要不含凭据明文', JSON.stringify(v).indexOf('very-secret-xyz') < 0);
check('channels.json runtimeStatus 摘要不含凭据', JSON.stringify(persisted).indexOf('very-secret-xyz') < 0);
check('runtimeStatus 字段齐全', ['ok', 'lastCheck', 'lastOk', 'failCount', 'lastError'].every((k) => Object.prototype.hasOwnProperty.call(persisted.runtimeStatus.dsh, k)));
const resetView = sup.reset('dsh');
check('reset 清计数/autoStopped', resetView.statuses.dsh.failCount === 0 && resetView.statuses.dsh.autoStopped === false);
failBoot.startOne = async (key) => (key === 'dsh' ? { name: 'DSH', ok: true, detail: 'ok' } : { name: 'QQ', ok: true, detail: 'ok' });
await sup.checkNow();
v = sup.view();
check('恢复后 ok=true、lastOk 有值', v.statuses.dsh.ok === true && v.statuses.dsh.lastOk.length > 0);
check('恢复后 failCount=0', v.statuses.dsh.failCount === 0);
sup.dispose();
check('dispose 后 timerRunning=false', sup.view().timerRunning === false);

console.log('组 2b：loadStatus 清除跨重启残留的 failCount/autoStopped/lastError');
{
  const staleCfg = {
    runtimeStatus: {
      dsh: {
        ok: false,
        lastCheck: '2026-12-03T00:00:00.000Z',
        lastOk: '2026-12-02T23:59:00.000Z',
        failCount: 5,
        lastError: 'token=stale-secret 探活失败',
        autoStopped: true,
        detail: 'stale detail',
      },
    },
  };
  const staleStore = { readChannels: () => staleCfg, writeChannels: () => ({ ok: true }) };
  const staleSup = createSupervisor({
    bootstrap: { order: ['dsh'], async startOne() { return { ok: true, detail: 'ok' }; } },
    store: staleStore,
    log: () => {},
    setInterval: () => ({ unref() {} }),
    clearInterval: () => {},
    setTimeout: () => ({ unref() {} }),
    clearTimeout: () => {},
  });
  const loaded = staleSup.loadStatus();
  const st = staleSup.view().statuses.dsh;
  check('loadStatus 后 failCount=0', st.failCount === 0, `failCount=${st.failCount}`);
  check('loadStatus 后 autoStopped=false', st.autoStopped === false, `autoStopped=${st.autoStopped}`);
  check('loadStatus 后 lastError 清空', st.lastError === '', `lastError=${st.lastError}`);
  check('loadStatus 后 detail 清空（无 stale 失败文案）', st.detail === '', `detail=${st.detail}`);
  let historyOk = st.ok === false;
  if (st.lastOk.length === 0) historyOk = false;
  if (st.lastCheck.length === 0) historyOk = false;
  check('loadStatus 保留历史 ok/lastOk/lastCheck', historyOk);
  check('loadStatus 返回 cfg 原样（供 start() 读取）', loaded === staleCfg);
  const afterStart = staleSup.start();
  let startOk = afterStart.statuses.dsh.failCount === 0;
  if (afterStart.statuses.dsh.autoStopped !== false) startOk = false;
  check('start() 调 loadStatus，启动时状态已复位', startOk);
  staleSup.dispose();
}

console.log('组 2c：QQ 桥已连时只探活、不重连（防每分钟双 WS）');
{
  const bootSrc = fs.readFileSync(path.join(LIB, 'bootstrap.js'), 'utf8');
  const qqFn = bootSrc.slice(bootSrc.indexOf('async qqBridge()'), bootSrc.indexOf('async memoryV2()'));
  check('qqBridge 先读 status().connected', qqFn.includes('bridge.status()') && qqFn.includes('status.connected'));
  check('仅未连接时才调 bridge.start()', qqFn.indexOf('if (status.connected !== true)') < qqFn.indexOf('const started = await bridge.start()'));
  check('每次都调 probe() 探活', qqFn.includes('await bridge.probe()'));
}

console.log('组 2d：瞬时 service-unavailable 错误不计入连败');
{
  const cfg = { supervisor: { enabled: false, intervalMs: 60000, autoStartOnBoot: false } };
  const store = { readChannels: () => cfg, writeChannels: () => ({ ok: true }) };
  const transientSup = createSupervisor({
    bootstrap: { order: ['dsh'] },
    store,
    log: () => {},
    now: () => 200000,
    setInterval: () => ({ unref() {} }),
    clearInterval: () => {},
    setTimeout: () => ({ unref() {} }),
    clearTimeout: () => {},
  });
  const cases = [
    'session/list failed: gateway/service-unavailable: sessionController is unavailable',
    'SESSION CONTROLLER UNAVAILABLE',
    'gateway timeout',
  ];
  for (let i = 0; i < cases.length; i += 1) {
    transientSup.markFailure('dsh', cases[i]);
    const st = transientSup.view().statuses.dsh;
    check(`瞬时错误 ${i + 1} failCount 不增`, st.failCount === 0, `failCount=${st.failCount}`);
    check(`瞬时错误 ${i + 1} autoStopped=false`, st.autoStopped === false);
    check(`瞬时错误 ${i + 1} lastError 已记录`, st.lastError.length > 0, st.lastError);
  }
  transientSup.markFailure('dsh', '真失败：cookie 已过期');
  let real = transientSup.view().statuses.dsh;
  check('真失败 failCount 仍从 0 起算为 1', real.failCount === 1, `failCount=${real.failCount}`);
  transientSup.markFailure('dsh', '真失败 2');
  real = transientSup.view().statuses.dsh;
  const secondRealOk = real.failCount === 2;
  if (real.autoStopped !== false) secondRealOk = false;
  check('第二次真失败 failCount=2、仍未停', secondRealOk);
  transientSup.dispose();
}

console.log('组 3：静态断言（路由 / 前端卡 / 编码约定）');
const bootSrc = fs.readFileSync(path.join(LIB, 'bootstrap.js'), 'utf8');
const supSrc = fs.readFileSync(path.join(LIB, 'supervisor.js'), 'utf8');
const apiSrc = fs.readFileSync(path.join(LIB, 'client-api.js'), 'utf8');
const clientSrc = fs.readFileSync(path.join(LIB, 'client.js'), 'utf8');
const hostSrc = fs.readFileSync(path.join(LIB, 'host.js'), 'utf8');
for (const [label, src] of [['bootstrap.js', bootSrc], ['supervisor.js', supSrc]]) {
  const ops = src.split('\n').filter((line) => {
    const t = line.trim();
    if (t.startsWith('*') || t.startsWith('//')) return false;
    return /&&|\|\||\?\?/.test(line);
  });
  check(`${label} 无 && / || / ??`, ops.length === 0, ops.slice(0, 2).join(' | '));
}
check('client-api 注册 /bootstrap 路由', apiSrc.includes("pathname === '/bootstrap'"));
// GET /bootstrap 实时重探：从 onBootstrap 函数体里切出 GET 分支，钉住它调 startAll() 而非旧 snapshot()。
const bootstrapFn = apiSrc.slice(apiSrc.indexOf('async function onBootstrap'), apiSrc.indexOf('async function onSupervisor'));
const getBranch = bootstrapFn.slice(0, bootstrapFn.indexOf("if (req.method !== 'POST')"));
check('GET /bootstrap 分支调 startAll() 实时重探', getBranch.indexOf('.startAll()') >= 0, getBranch.replace(/\s+/g, ' ').slice(0, 220));
check('GET /bootstrap 不再只返回旧 snapshot()', getBranch.indexOf('.snapshot()') < 0);
check('client-api 注册 /supervisor 路由', apiSrc.includes("pathname === '/supervisor'"));
check('client-api 有 start-all / check-now 动作', apiSrc.includes("'start-all'") && apiSrc.includes("'check-now'"));
check('client.js 有 BootstrapCard 且挂总览', clientSrc.includes('function BootstrapCard()') && clientSrc.indexOf('h(BootstrapCard)') > clientSrc.indexOf('tab === "overview"'));
check('host.js 挂 supervisor', hostSrc.includes('getSupervisor') && hostSrc.includes('supervisor.start()'));
check('无跨包 import surfcore', bootSrc.indexOf('surfcore') < 0 || bootSrc.indexOf("from '../surfcore") < 0);

console.log(`\nbootstrap smoke: ${failures === 0 ? 'ALL PASS' : `${failures} FAIL`}`);
process.exit(failures === 0 ? 0 : 1);
