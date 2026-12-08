#!/usr/bin/env node
/**
 * 环境功能冒烟（tools/env-smoke.mjs）。
 *
 * 三段验证（全部真实跑，不 mock）：
 *   1. env-check 真实体检：报告结构齐全、≥5 项就绪（本机应为健康环境）；
 *      结果里绝不出现 token/cookie 明文字样。
 *   2. env-install dry-run：产出「将执行的步骤清单」，todoCount 与清单一致、
 *      全部步骤带 kind、不执行任何 winget/写配置动作。
 *   3. client API 新端点：GET /env-check 200 + POST /env-install 缺 confirm 被 400 拦下
 *      （CONFIRM_REQUIRED，结构化 code+hint），dry 预览 200。
 *
 * 用法：node tools/env-smoke.mjs
 * 退出码：0=全过；1=有失败。
 *
 * ## 编码约定
 *
 * 本文件不使用逻辑与/或运算符（&& / || / ??），一律 if 分支或三元。
 */
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'channels-env-smoke-')), 'channels.json');
process.env.SURFCORE_CHANNELS = tmpFile;

const { createChannelsApiHandler } = await import('../lib/client-api.js');
const { envCheck } = await import('../lib/env-check.mjs');
const { envInstall } = await import('../lib/env-install.mjs');
const { writeChannels } = await import('../lib/store.js');
const { isLoopbackReq, sameOrigin } = await import('../lib/http-guard-lite.js');

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail: detail ? String(detail) : '' });
  process.stdout.write(`${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}\n`);
}

try {
  // 先写一份临时骨架（env-check 的 dsh 项要求 channels.json 存在；不碰真实凭据）。
  const seed = writeChannels({ owner: { qq: '1427162657' }, channels: { qq: { accessToken: 'SMOKE-SECRET-abcdef123456' } } });
  if (!seed.ok) throw new Error(`临时配置写不出来：${seed.error}`);
  // ── 1. 真实 env-check ──
  const rep = await envCheck();
  check('env-check 返回 6 项依赖', Array.isArray(rep.items) ? rep.items.length === 6 : false, rep.items ? rep.items.map((i) => i.name).join('/') : '');
  const names = rep.items.map((i) => i.name).join(',');
  check('env-check 六项齐全', ['dsh', 'snowluma', 'chrome', 'tts', 'ffmpeg', 'node'].every((n) => names.indexOf(n) >= 0), names);
  check('env-check 至少 5 项就绪（真实健康环境）', rep.summary.ready >= 5, `就绪 ${rep.summary.ready}/${rep.summary.total}；缺失=${((__lv1) => { if (__lv1) return __lv1; return '无'; })(rep.summary.bad.join('/'))}；提醒=${((__lv2) => { if (__lv2) return __lv2; return '无'; })(rep.summary.warn.join('/'))}`);
  const leak = JSON.stringify(rep);
  check('env-check 无凭据明文', leak.indexOf('SMOKE-SECRET') < 0, 'env-check 报告里不含种子 token 明文，也不含 accessToken 字段');
  check('env-check 不含 accessToken 字段', leak.indexOf('accessToken') < 0 ? leak.indexOf('sessdata') < 0 : false, '');

  // ── 2. 真实 env-install dry-run ──
  const dry = await envInstall({ dry: true, confirm: false });
  check('env-install dry-run 不动手', dry.dry === true ? dry.code === 'DRY_RUN' : false, dry.code);
  const steps = Array.isArray(dry.plan) ? dry.plan : [];
  const todoSteps = steps.filter((s) => s.need === true);
  check('dry-run 步骤清单与 todoCount 一致', steps.length > 0 ? dry.todoCount === todoSteps.length : false, `清单 ${steps.length} 步 / 待执行 ${dry.todoCount}`);
  check('dry-run 每步带 kind（guide/winget/config/skip）', steps.every((s) => ['guide', 'winget', 'config', 'skip'].indexOf(s.kind) >= 0), '');
  check('dry-run winget 步骤只装官方包 ID', steps.filter((s) => s.kind === 'winget').every((s) => s.command.indexOf('winget install --id ') === 0), steps.filter((s) => s.kind === 'winget').map((s) => s.command).join(' | '));
  check('dry-run 不含密钥写入动作', JSON.stringify(dry).indexOf('accessToken') < 0, '安装计划里没有任何凭据字段');

  // ── 3. client API 新端点 ──
  const server = http.createServer(createChannelsApiHandler({ isLoopback: isLoopbackReq, sameOrigin }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  async function call(method, p, body) {
    const res = await fetch(`${base}${p}`, {
      method,
      headers: method === 'GET' ? { accept: 'application/json' } : { 'content-type': 'application/json', accept: 'application/json' },
      body: method === 'GET' ? undefined : JSON.stringify(body ? body : {}),
    });
    const text = await res.text();
    let data = {};
    try {
      data = JSON.parse(text);
    } catch {
      data = { raw: text.slice(0, 120) };
    }
    return { status: res.status, data };
  }
  const g = await call('GET', '/env-check');
  check('GET /env-check 200', g.status === 200, '');
  check('GET /env-check 结构化', typeof g.data.summary === 'object' ? Array.isArray(g.data.items) : false, `就绪 ${g.data.summary ? g.data.summary.ready : '?'}`);
  check('GET /env-check 带人读 text', typeof g.data.text === 'string' ? g.data.text.indexOf('环境体检') >= 0 : false, '');
  const c1 = await call('POST', '/env-install', { dry: false, confirm: false });
  check('POST /env-install 缺 confirm 被 400 拦', c1.status === 400 ? c1.data.code === 'CONFIRM_REQUIRED' : false, c1.data.code);
  check('400 结构化带 code+hint', c1.data.code === 'CONFIRM_REQUIRED' ? Boolean(c1.data.hint) : false, '');
  const c2 = await call('POST', '/env-install', { dry: true });
  check('POST /env-install dry 预览 200', c2.status === 200 ? c2.data.dry === true : false, c2.data.code);
  server.close();
} catch (error) {
  check('env 冒烟整体', false, error ? (error.message ? error.message : String(error)) : 'unknown');
} finally {
  try {
    fs.rmSync(path.dirname(tmpFile), { recursive: true, force: true });
  } catch {
    /* 清理失败不影响结论 */
  }
}

const passed = results.filter((r) => r.ok).length;
process.stdout.write(`\n通过 ${passed}/${results.length}\n`);
process.exit(passed === results.length ? 0 : 1);
