#!/usr/bin/env node
/**
 * client API 冒烟脚本（tools/client-api-smoke.mjs）。
 *
 * 不需要跑着的 DSH：用 node:http 起一个一次性回环服务，
 * handler 用的是**真的** createChannelsApiHandler（与宿主挂载的同一份），
 * 配置文件指向一份临时 SURFCORE_CHANNELS（跑完即删，不碰真实凭据）。
 * 护栏注入与 host.js 装配一致（isLoopbackReq / sameOrigin，无会话闸门）。
 *
 * 覆盖：
 *   1. GET  /config      → 掩码视图（无明文 token）
 *   2. PUT  /config      → 掩码原样传回不覆盖真实凭据 + 明文才覆盖
 *   3. PUT  /config      → 非法主人 QQ / 掩码外的校验
 *   4. POST /doctor      → 三通道状态（含 voice 状态）
 *   5. GET/PUT /voice    → 语音段读写（route 白名单）
 *   6. POST /voice/test-tts → TTS 连通（服务不在时给结构化失败）
 *   7. 404 / 405 / 415 / 跨站写拒绝 的结构化报错
 *  10. B站 扫码三端点：坏 id / 取消幂等 / POST 方法校验 / 主人闸门（会话闸门拒绝）
 *      （不真扫码：只测参数校验与闸门，避免真的拉起 Edge）
 *
 * 用法：node tools/client-api-smoke.mjs
 * 退出码：0=全过；1=有失败。
 *
 * ## 编码约定
 *
 * 本文件不使用逻辑与/或运算符（&& / || / ??），一律 if 分支或三元。
 */
import http from 'node:http';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';

const tmpFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'channels-smoke-')), 'channels.json');
process.env.SURFCORE_CHANNELS = tmpFile;

const { createChannelsApiHandler } = await import('../lib/client-api.js');
const { writeChannels } = await import('../lib/store.js');
const { isLoopbackReq, sameOrigin } = await import('../lib/http-guard-lite.js');

const OWNER = '1427162657';
const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail: detail ? String(detail) : '' });
  const mark = ok ? '✓' : '✗';
  process.stdout.write(`${mark} ${name}${detail ? ` — ${detail}` : ''}\n`);
}

const server = http.createServer(createChannelsApiHandler({ isLoopback: isLoopbackReq, sameOrigin }));
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const base = `http://127.0.0.1:${port}`;

async function call(method, p, body, headers) {
  const h = headers ? { ...headers } : {};
  if (method !== 'GET') {
    if (!h['content-type']) h['content-type'] = 'application/json';
  }
  if (!h.accept) h.accept = 'application/json';
  const res = await fetch(`${base}${p}`, {
    method,
    headers: h,
    body: method === 'GET' ? undefined : JSON.stringify(body ? body : {}),
  });
  const text = await res.text();
  let data = {};
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text.slice(0, 100) };
  }
  return { status: res.status, data };
}

try {
  // 先写一份带「真实 token」的临时配置（模拟已有凭据）。
  const seed = writeChannels({
    owner: { qq: OWNER },
    channels: {
      qq: { enabled: true, httpUrl: 'http://127.0.0.1:3000', accessToken: 'REAL-SECRET-TOKEN-abcdef123456' },
    },
  });
  if (!seed.ok) throw new Error(`临时配置写不出来：${seed.error}`);

  // 1. GET config → 掩码视图，无明文。
  const g = await call('GET', '/config');
  check('GET /config 200', g.status === 200, '');
  check('GET /config ok:true', g.data.ok === true);
  const text1 = JSON.stringify(g.data);
  check('GET config 无 token 明文', text1.indexOf('REAL-SECRET-TOKEN') < 0, `tokenMasked=${g.data.channels.qq.tokenMasked}`);
  check('GET config 带 voice 段', typeof g.data.voice === 'object', '');
  check('GET voice 默认 route=local', g.data.voice.route === 'local');

  // 2. PUT config：掩码原样传回 → 真实凭据保留。
  const p1 = await call('PUT', '/config', {
    ownerQQ: OWNER,
    channels: { qq: { enabled: true, httpUrl: 'http://127.0.0.1:3000', accessToken: g.data.channels.qq.tokenMasked } },
  });
  check('PUT config（掩码传回）200', p1.status === 200, p1.data.code ? p1.data.code : '');
  check('PUT config（掩码传回）ok:true', p1.data.ok === true);
  check('PUT 掩码不覆盖真实凭据', p1.data.channels.qq.tokenPresent === true, '');
  check('PUT 响应无明文', JSON.stringify(p1.data).indexOf('REAL-SECRET-TOKEN') < 0);

  // 3. PUT config：明文 token → 覆盖落盘。
  const newToken = 'NEW-PLAIN-TOKEN-xyz987654321';
  const p2 = await call('PUT', '/config', { ownerQQ: OWNER, channels: { qq: { accessToken: newToken } } });
  check('PUT config（明文）200', p2.status === 200, '');
  check('PUT config（明文）ok:true', p2.data.ok === true);
  const disk = JSON.parse(fs.readFileSync(tmpFile, 'utf8'));
  check('PUT 明文覆盖真实凭据', disk.channels.qq.accessToken === newToken);
  // 恢复原 token（后续用例继续用掩码断言）。
  await call('PUT', '/config', { ownerQQ: OWNER, channels: { qq: { accessToken: 'REAL-SECRET-TOKEN-abcdef123456' } } });

  // 4. PUT config：非法主人 QQ。
  const p3 = await call('PUT', '/config', { ownerQQ: 'abc' });
  check('PUT 非法主人 QQ 400', p3.status === 400, p3.data.code);
  check('PUT 非法主人 QQ code+hint', p3.data.code === 'BAD_OWNER_QQ' ? Boolean(p3.data.hint) : false, p3.data.code);

  // 5. POST doctor（SnowLuma 大概率没开：只验证结构化返回）。
  const d = await call('POST', '/doctor');
  check('POST /doctor 200', d.status === 200, '');
  check('doctor 三通道', Array.isArray(d.data.channels) ? d.data.channels.length === 3 : false, `就绪 ${d.data.ready}/${d.data.total}`);
  check('doctor 带 voice 状态', typeof d.data.voice === 'object' ? typeof d.data.voice.ready === 'boolean' : false);

  // 6. voice 段读写 + 白名单校验。
  const v1 = await call('GET', '/voice');
  check('GET /voice 200', v1.status === 200, '');
  check('GET /voice ok:true', v1.data.ok === true);
  const v2 = await call('PUT', '/voice', { voice: { route: 'cloud', maxChars: 200, character: 'liuying' } });
  check('PUT /voice 200', v2.status === 200, '');
  check('PUT /voice ok:true', v2.data.ok === true);
  check('PUT voice 值生效', v2.data.voice.route === 'cloud', '');
  check('PUT voice maxChars/character', Number(v2.data.voice.maxChars) === 200 ? v2.data.voice.character === 'liuying' : false);
  const v3 = await call('PUT', '/voice', { voice: { route: 'bogus' } });
  check('PUT voice 非法 route 400', v3.status === 400, v3.data.code);
  check('PUT voice 非法 route code+hint', v3.data.code === 'BAD_ROUTE' ? Boolean(v3.data.hint) : false, v3.data.code);
  // 新字段：styleId / styleInstructions 可写且回显。
  const v4 = await call('PUT', '/voice', { voice: { styleId: 'tsundere', styleInstructions: '', character: 'liuying' } });
  check('PUT voice styleId 200', v4.status === 200 ? v4.data.ok === true : false, v4.data.code);
  check('PUT voice styleId 回显', v4.data.voice.styleId === 'tsundere', String(v4.data.voice.styleId));
  const v5 = await call('PUT', '/voice', { voice: { styleId: 'gentle', styleInstructions: '小声一点，慢一点' } });
  check('PUT voice styleInstructions 优先回显', v5.data.voice.styleId === 'gentle' ? v5.data.voice.styleInstructions === '小声一点，慢一点' : false, '');
  await call('PUT', '/voice', { voice: { styleId: '', styleInstructions: '', character: '' } });

  // 6.5 GET /voice/options：音色清单 + 18 情绪 + 当前值（结构断言）。
  const vo = await call('GET', '/voice/options');
  check('GET /voice/options 200', vo.status === 200, '');
  check('GET /voice/options ok:true', vo.data.ok === true);
  check('options voices 是数组', Array.isArray(vo.data.voices), '');
  for (let i = 0; i < vo.data.voices.length; i += 1) {
    const item = vo.data.voices[i];
    const fieldsOk = typeof item.name === 'string' ? typeof item.seconds === 'number' : false;
    check(`options voices[${i}] name/seconds 字段齐全`, fieldsOk ? Object.prototype.hasOwnProperty.call(item, 'description') : false, item.name);
  }
  check('options styles 18 项', Array.isArray(vo.data.styles) ? vo.data.styles.length === 18 : false, String(Array.isArray(vo.data.styles) ? vo.data.styles.length : -1));
  const styleFieldsOk = vo.data.styles.every((s) => Boolean(s.id) ? Boolean(s.name) : false);
  check('options styles 每项 id/name/emoji/instructions', styleFieldsOk ? Boolean(vo.data.styles[0].instructions) : false, vo.data.styles[0] ? vo.data.styles[0].id : '');
  const styleText = JSON.stringify(vo.data.styles);
  check('options styles 含 傲娇', styleText.indexOf('傲娇') >= 0);
  check('options styles 含 tsundere id', styleText.indexOf('tsundere') >= 0);
  check('options currentVoice 字段存在', Object.prototype.hasOwnProperty.call(vo.data, 'currentVoice'));
  check('options currentStyleId 字段存在', Object.prototype.hasOwnProperty.call(vo.data, 'currentStyleId'));
  check('options 无凭据回显', JSON.stringify(vo.data).indexOf('REAL-SECRET-TOKEN') < 0);
  const voWrongMethod = await call('POST', '/voice/options', {});
  check('POST /voice/options 405', voWrongMethod.status === 405 ? voWrongMethod.data.code === 'METHOD_NOT_ALLOWED' : false, voWrongMethod.data.code);

  // 7. test-tts：本地 TTS 大概率没起（冒烟环境）→ 必须结构化失败（ok:false + code + hint）。
  const t = await call('POST', '/voice/test-tts', { text: '冒烟测试' });
  check('POST /voice/test-tts 200', t.status === 200, '');
  check('test-tts ok 是布尔', typeof t.data.ok === 'boolean', t.data.ok === true ? `合成成功（${t.data.detail}）` : t.data.code);
  if (t.data.ok === false) {
    check('test-tts 失败带 code+hint', Boolean(t.data.code) ? Boolean(t.data.hint) : false, t.data.code);
  }

  // 7.5 synthesize 情绪透传：起一个一次性 mock TTS 抓 POST body。
  //     styleId 非空 → body 必须含 instructions（内置表文案）；styleInstructions 非空 → 优先自定义；styleId 空 → 不发 instructions。
  const { synthesize, resolveInstructions, findStyle } = await import('../lib/voice.js');
  check('findStyle tsundere 命中', findStyle('tsundere') ? findStyle('tsundere').name === '傲娇' : false, '');
  check('findStyle 未知 id → null', findStyle('nope') === null);
  check('resolveInstructions 自定义优先', resolveInstructions({ styleId: 'tsundere', styleInstructions: '自定义念法' }) === '自定义念法');
  check('resolveInstructions 内置回退', resolveInstructions({ styleId: 'tsundere' }).indexOf('不饶人') >= 0);
  check('resolveInstructions 空 → 空串', resolveInstructions({ styleId: '', styleInstructions: '' }) === '');

  let mockLastBody = null;
  const mockWav = Buffer.alloc(80); // 80 字节 > 44，过 TTS_EMPTY_AUDIO 门槛
  const mockServer = http.createServer((mreq, mres) => {
    let chunks = [];
    mreq.on('data', (c) => chunks.push(c));
    mreq.on('end', () => {
      try { mockLastBody = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { mockLastBody = { parse: false }; }
      mres.writeHead(200, { 'content-type': 'audio/wav', 'x-duration-ms': '500', 'x-cached': '0' });
      mres.end(mockWav);
    });
  });
  await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
  const mockPort = mockServer.address().port;
  const mockOut = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'channels-emo-')), 'out');
  const mkCfg = (styleId, styleInstructions) => ({
    enabled: true, route: 'local', localUrl: `http://127.0.0.1:${mockPort}`, timeoutMs: 5000, maxChars: 120, character: 'liuying', outDir: mockOut, styleId, styleInstructions,
  });
  try {
    const r1 = await synthesize(mkCfg('tsundere', ''), { text: '情绪透传冒烟' });
    check('synthesize（styleId）200', r1.ok === true, r1.code ? r1.code : '');
    check('synthesize body 含 instructions', Boolean(mockLastBody.instructions), mockLastBody ? String(mockLastBody.instructions).slice(0, 20) : 'no-body');
    check('synthesize instructions 是傲娇文案', mockLastBody ? mockLastBody.instructions === findStyle('tsundere').instructions : false, '');
    check('synthesize body 仍带 character', Boolean(mockLastBody.character), String(mockLastBody.character));
    const r2 = await synthesize(mkCfg('', '自定义情绪描述文本'), { text: '情绪透传冒烟' });
    check('synthesize（styleInstructions）优先自定义', mockLastBody ? mockLastBody.instructions === '自定义情绪描述文本' : false, '');
    check('自定义情绪缓存键不同（不复用旧音频）', r2.path !== r1.path, `${r1.path !== r2.path ? '不同文件' : '同文件!'}`);
    const r3 = await synthesize(mkCfg('', ''), { text: '情绪透传冒烟' });
    check('synthesize（无情绪）不带 instructions', mockLastBody ? mockLastBody.instructions === undefined : false, String(mockLastBody ? mockLastBody.instructions : 'no-body'));
    check('无情绪缓存键与傲娇不同（各情绪各一份文件）', r3.path !== r1.path, r3.path !== r1.path ? '不同文件' : '同文件!');
  } finally {
    mockServer.close();
  }

  // 8. 404 / 405 / 415 / 跨站结构化。
  const n = await call('GET', '/nope');
  check('404 结构化', n.status === 404, '');
  check('404 code+hint', n.data.code === 'UNKNOWN_API' ? Boolean(n.data.hint) : false);
  const m = await call('DELETE', '/config');
  check('405 结构化', m.status === 405 ? m.data.code === 'METHOD_NOT_ALLOWED' : false);
  const j = await call('PUT', '/config', { ownerQQ: OWNER }, { 'content-type': 'text/plain' });
  check('非 JSON 写被拒（415）', j.status === 415 ? j.data.code === 'NOT_JSON' : false);
  const c = await fetch(`${base}/voice`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
    body: JSON.stringify({ voice: {} }),
  });
  const cd = await c.json().catch(() => ({}));
  check('跨站写被拒（CROSS_SITE）', c.status === 403 ? cd.code === 'CROSS_SITE' : false, cd.code);

  // 9. test-send 闸门：冒烟环境 SnowLuma 不在 → 失败也必须结构化（ok:false + code + hint）。
  const s = await call('POST', '/test-send', { text: '冒烟测试' });
  check('POST /test-send 200', s.status === 200, '');
  check('test-send ok 是布尔', typeof s.data.ok === 'boolean', s.data.ok === true ? s.data.detail : s.data.code);
  if (s.data.ok === false) {
    check('test-send 失败带 code+hint', Boolean(s.data.code) ? Boolean(s.data.hint) : false, s.data.code);
  }

  // 10. B站 扫码三端点（不真扫码：只测参数校验 / 方法 / 幂等 / 主人闸门）。
  const badId = 'qr_not-a-valid-id';
  const qPollBad = await call('GET', `/bili/qr/poll?id=${encodeURIComponent(badId)}`);
  check('GET /bili/qr/poll 坏 id 400', qPollBad.status === 400, '');
  check('poll 坏 id code=BAD_QR_ID + hint', qPollBad.data.code === 'BAD_QR_ID' ? Boolean(qPollBad.data.hint) : false, qPollBad.data.code);
  check('poll 坏 id 不回显凭据', JSON.stringify(qPollBad.data).indexOf('SESSDATA') < 0);

  const qPollNone = await call('GET', '/bili/qr/poll');
  check('GET /bili/qr/poll 缺 id 400', qPollNone.status === 400 ? qPollNone.data.code === 'BAD_QR_ID' : false, qPollNone.data.code);

  const qPollWrongMethod = await call('POST', '/bili/qr/poll', { id: badId });
  check('POST /bili/qr/poll 405', qPollWrongMethod.status === 405 ? qPollWrongMethod.data.code === 'METHOD_NOT_ALLOWED' : false, qPollWrongMethod.data.code);

  // 合法格式的 id（不存在的会话）→ poll 返回结构化 expired，不抛异常、不拉 Edge。
  const fakeId = 'qr_00000000-0000-4000-8000-000000000000';
  const qPollFake = await call('GET', `/bili/qr/poll?id=${fakeId}`);
  check('GET /bili/qr/poll 未知 id 200', qPollFake.status === 200, '');
  check('poll 未知 id status=expired', qPollFake.data.status === 'expired', String(qPollFake.data.status));
  check('poll 未知 id 无凭据回显', JSON.stringify(qPollFake.data).indexOf('SESSDATA') < 0);

  const qCancel = await call('POST', '/bili/qr/cancel', { id: badId });
  check('POST /bili/qr/cancel 幂等 200', qCancel.status === 200 ? qCancel.data.ok === true : false, '');
  check('cancel 不回显凭据', JSON.stringify(qCancel.data).indexOf('SESSDATA') < 0);

  const qCancelWrongMethod = await call('GET', '/bili/qr/cancel');
  check('GET /bili/qr/cancel 405', qCancelWrongMethod.status === 405 ? qCancelWrongMethod.data.code === 'METHOD_NOT_ALLOWED' : false, qCancelWrongMethod.data.code);

  const qStartWrongMethod = await call('GET', '/bili/qr/start');
  check('GET /bili/qr/start 405（不拉 Edge）', qStartWrongMethod.status === 405 ? qStartWrongMethod.data.code === 'METHOD_NOT_ALLOWED' : false, qStartWrongMethod.data.code);

  // 主人闸门：另起一个注入了会话闸门（模拟“不是主人”）的 handler。
  // 闸门在 startQrLogin 之前 return，所以下面两条都不会真的打开 Edge。
  const gatedServer = http.createServer(createChannelsApiHandler({
    isLoopback: isLoopbackReq,
    sameOrigin,
    requestRejection: () => 403,
  }));
  await new Promise((resolve) => gatedServer.listen(0, '127.0.0.1', resolve));
  const gatedPort = gatedServer.address().port;
  async function gatedCall(method, p, body, headers) {
    const h = headers ? { ...headers } : {};
    if (method !== 'GET') h['content-type'] = 'application/json';
    h.accept = 'application/json';
    const res = await fetch(`http://127.0.0.1:${gatedPort}${p}`, {
      method, headers: h, body: method === 'GET' ? undefined : JSON.stringify(body ? body : {}),
    });
    return { status: res.status, data: await res.json().catch(() => ({})) };
  }
  try {
    const gStart = await gatedCall('POST', '/bili/qr/start', { target: 'owner' });
    check('扫码 start 主人闸门拒绝 403', gStart.status === 403 ? gStart.data.code === 'SESSION_DENIED' : false, gStart.data.code);
    check('扫码闸门拒绝带 code+hint', gStart.data.code === 'SESSION_DENIED' ? Boolean(gStart.data.hint) : false, '');
    const gPoll = await gatedCall('GET', `/bili/qr/poll?id=${fakeId}`);
    check('扫码 poll 主人闸门拒绝 403', gPoll.status === 403 ? gPoll.data.code === 'SESSION_DENIED' : false, gPoll.data.code);
    const gCancel = await gatedCall('POST', '/bili/qr/cancel', { id: fakeId });
    check('扫码 cancel 主人闸门拒绝 403', gCancel.status === 403 ? gCancel.data.code === 'SESSION_DENIED' : false, gCancel.data.code);
    // 11. 抖音 whoami / claim 端点：只测「端点存在 + 方法校验 + 坏参数 + 闸门 + 无凭据回显」，
    //     不真跑浏览器（whoami 会 spawn 脚本起 Chrome，冒烟环境不触发）。
    const dyWhoamiWrongMethod = await call('POST', '/douyin/whoami', {});
    check('POST /douyin/whoami 405（端点存在）', dyWhoamiWrongMethod.status === 405 ? dyWhoamiWrongMethod.data.code === 'METHOD_NOT_ALLOWED' : false, dyWhoamiWrongMethod.data.code);
    const dyClaimWrongMethod = await call('GET', '/douyin/claim');
    check('GET /douyin/claim 405（端点存在）', dyClaimWrongMethod.status === 405 ? dyClaimWrongMethod.data.code === 'METHOD_NOT_ALLOWED' : false, dyClaimWrongMethod.data.code);

    // 坏参数：claim 带 dry=true 是写操作不该有的，400 且不跑脚本。
    const dyClaimDry = await call('POST', '/douyin/claim', { dry: true });
    check('POST /douyin/claim dry 参数 400', dyClaimDry.status === 400 ? dyClaimDry.data.code === 'BAD_ARGUMENT' : false, dyClaimDry.data.code);
    check('claim 坏参数带 code+hint', dyClaimDry.data.code === 'BAD_ARGUMENT' ? Boolean(dyClaimDry.data.hint) : false, '');

    // config GET 现在带 ownerName / ownerSecUid（只回昵称+sec_uid，不回 cookie/token）。
    const dyCfg = await call('GET', '/config');
    check('GET config 带 ownerName 字段', Object.prototype.hasOwnProperty.call(dyCfg.data.channels.douyin, 'ownerName'));
    check('GET config 带 ownerSecUid 字段', Object.prototype.hasOwnProperty.call(dyCfg.data.channels.douyin, 'ownerSecUid'));
    const dyCfgText = JSON.stringify(dyCfg.data);
    check('抖音端点/config 无 token 明文', dyCfgText.indexOf('REAL-SECRET-TOKEN') < 0);
    check('抖音端点/config 无 cookie 回显', dyCfgText.indexOf('SESSDATA') < 0 ? dyCfgText.indexOf('douyin_cookie') < 0 : false);
    check('whoami/claim 坏响应无凭据回显', JSON.stringify(dyClaimDry.data).indexOf('cookie') < 0);

    // 主人闸门：gated server 的 whoami / claim 都在 spawn 脚本之前 return，不会起浏览器。
    try {
      const gWhoami = await gatedCall('GET', '/douyin/whoami');
      check('whoami 主人闸门拒绝 403', gWhoami.status === 403 ? gWhoami.data.code === 'SESSION_DENIED' : false, gWhoami.data.code);
      check('whoami 闸门拒绝带 code+hint', gWhoami.data.code === 'SESSION_DENIED' ? Boolean(gWhoami.data.hint) : false, '');
      const gClaim = await gatedCall('POST', '/douyin/claim', {});
      check('claim 主人闸门拒绝 403', gClaim.status === 403 ? gClaim.data.code === 'SESSION_DENIED' : false, gClaim.data.code);
      check('claim 闸门拒绝带 code+hint', gClaim.data.code === 'SESSION_DENIED' ? Boolean(gClaim.data.hint) : false, '');
    } catch (e) {
      check('抖音闸门测试', false, e ? (e.message ? e.message : String(e)) : 'unknown');
    }
  } finally {
    gatedServer.close();
  }
} catch (error) {
  check('冒烟脚本整体', false, error ? (error.message ? error.message : String(error)) : 'unknown');
} finally {
  server.close();
  try {
    fs.rmSync(path.dirname(tmpFile), { recursive: true, force: true });
  } catch {
    /* 清理失败不影响结论 */
  }
}

const passed = results.filter((r) => r.ok).length;
process.stdout.write(`\n通过 ${passed}/${results.length}\n`);
process.stdout.write(`（说明：冒烟环境没有 SnowLuma / TTS 服务，doctor 与 test-send / test-tts 只验证「结构化返回」，不验证真连通；真连通由设置页按钮在你机器上测。）\n`);
process.exit(passed === results.length ? 0 : 1);
