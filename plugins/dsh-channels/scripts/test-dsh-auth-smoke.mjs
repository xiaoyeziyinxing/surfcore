#!/usr/bin/env node
/**
 * DSH 签名密钥结构化读取冒烟（test-dsh-auth-smoke.mjs，2026-12-03）。
 *
 * 钉住真实线上故障的根因：dispatch-service.readSessionSecret() 过去手写逐行 YAML
 * 解析，versionOk = (value === '1') 用字符串比较，但权威版（src/dsh-client.js）
 * 的 payload.version 是数字 1，且文件用 records: 包装 —— 于是永远读不到密钥，
 * bootstrap 的 DSH 连接项报「读不到 DSH 签名密钥（连败 3 次，已停自动重连）」。
 *
 * 本测试全部用**内存中的假 YAML 文本**，不读真实凭据文件、不含任何真实路径或明文：
 *   · version 为数字 1 的合法 records 结构 → 解析出已知 32 字节 secret；
 *   · version 为字符串 '1' / kind 非 grant / 无 records 包装 / secret 长度不对 → null；
 *   · 保留导出名 readSessionSecret（函数存在），零跨包 import（源码不 import surfcore）。
 *
 * 用法：node plugins/dsh-channels/scripts/test-dsh-auth-smoke.mjs
 * 退出码：0 = 全过；1 = 有失败。
 *
 * ## 编码约定
 * 本文件不使用逻辑与/或运算符（&& / || / ??），一律 if 分支或三元。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readSessionSecret, readSessionSecretFromText } from '../lib/dispatch-service.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVICE_FILE = path.join(HERE, '..', 'lib', 'dispatch-service.js');

let failures = 0;
function check(name, ok, detail) {
  process.stdout.write(`${ok === true ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}\n`);
  if (ok !== true) failures += 1;
}

// 已知 base64url：32 字节 0x2a，纯测试常量，与真实凭据无关。
// 由固定字节在内存中生成，不手写长串以免抄错长度。
const KNOWN_SECRET = Buffer.alloc(32, 0x2a).toString('base64url');
const KEY_LINE = '  client-connection/browser-session:';

function doc(kind, versionLine, secret) {
  return [
    'version: 1',
    'records:',
    KEY_LINE,
    `    kind: ${kind}`,
    '    payload:',
    `      version: ${versionLine}`,
    `      secret: ${secret}`,
  ].join('\n');
}

console.log('组 1：合法 records 结构 + 数字 version 1');
const good = readSessionSecretFromText(doc('grant', '1', KNOWN_SECRET));
check('数字 version 1 → 解析出 32 字节 secret', good !== null ? (good.byteLength === 32) : false, good !== null ? `${good.byteLength} bytes` : 'null');
if (good !== null) {
  check('secret 内容等于已知常量（逐字节）', good.toString('base64url') === KNOWN_SECRET, 'byte-equal');
}

console.log('组 2：坏结构返回 null');
const strVersion = readSessionSecretFromText(doc('grant', "'1'", KNOWN_SECRET));
check("version 为字符串 '1' → null", strVersion === null, strVersion === null ? 'null' : '非 null');
const strVersionDq = readSessionSecretFromText(doc('grant', '"1"', KNOWN_SECRET));
check('version 为字符串 "1" → null', strVersionDq === null, strVersionDq === null ? 'null' : '非 null');
const badKind = readSessionSecretFromText(doc('revoke', '1', KNOWN_SECRET));
check('kind 非 grant → null', badKind === null, badKind === null ? 'null' : '非 null');
const noRecords = readSessionSecretFromText([
  'version: 1',
  'refs:',
  KEY_LINE,
  '    kind: grant',
  '    payload:',
  '      version: 1',
  `      secret: ${KNOWN_SECRET}`,
].join('\n'));
check('无 records 包装（旧 refs 结构）→ null', noRecords === null, noRecords === null ? 'null' : '非 null');
const shortSecret = readSessionSecretFromText(doc('grant', '1', 'QUJD'));
check('secret 解码长度不足 32 → null', shortSecret === null, shortSecret === null ? 'null' : '非 null');
const wrongKey = readSessionSecretFromText([
  'version: 1',
  'records:',
  '  some/other-key:',
  '    kind: grant',
  '    payload:',
  '      version: 1',
  `      secret: ${KNOWN_SECRET}`,
].join('\n'));
check('record key 不匹配 → null', wrongKey === null, wrongKey === null ? 'null' : '非 null');
const garbage = readSessionSecretFromText('this is not yaml at all');
check('完全不是映射文本 → null', garbage === null, garbage === null ? 'null' : '非 null');

console.log('组 3：导出契约 / 零跨包 / 无明文');
check('readSessionSecret 仍为导出函数', typeof readSessionSecret === 'function', typeof readSessionSecret);
const src = fs.readFileSync(SERVICE_FILE, 'utf8');
check('dispatch-service.js 不 import surfcore', src.indexOf("from '../surfcore") < 0 ? (src.indexOf("from '../../src") < 0) : false, '零跨包 import');
check('结构化校验用 payload.version !== 1（数字）', src.includes('payload.version !== 1'), '钉住数字比较');
check('结构化取值用 doc.records[BROWSER_SESSION_KEY]', src.includes('records[BROWSER_SESSION_KEY]'), '钉住 records 包装');

process.stdout.write(`\ndsh-auth smoke: ${failures === 0 ? 'ALL PASS' : `${failures} FAIL`}\n`);
process.exit(failures === 0 ? 0 : 1);
