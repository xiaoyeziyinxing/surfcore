/**
 * 统一通道层的唯一配置落点。
 *
 * ## 为什么要有这个文件
 *
 * 2026-12-02 之前，三平台凭据散在四处：
 *   · QQ   → C:\SnowLuma\config\onebot_<uin>.json（网关自己那份）
 *            + <仓库>/config.json 的 snowluma.accessToken（桥接读的那份）
 *   · B站  → ~/.dsh/surfcore/bili/credentials.json
 *   · 抖音 → ~/.dsh/douyin-duty/runtime.json + chrome-profile
 *
 * 换台电脑时用户要挨个找、挨个填，还要知道「哪份才是权威」。
 * 现在：**一份 channels.json** 是通道层的唯一权威（用户只改这一份），
 * 向导负责从各处探测出来写进去。
 *
 * ## 与旧文件的兼容（别删，删了就断）
 *
 * 桥接进程（src/bridge.js）启动时读的是 <仓库>/config.json 的 snowluma 段，
 * 它不认识 channels.json。所以向导写入 channels.json 之后，会**自动镜像**一份
 * snowluma.{httpUrl,wsUrl,accessToken} 进 config.json（桥接兼容镜像）。
 * 用户永远只改 channels.json；镜像由代码同步，不靠人记得。
 *
 * ## 编码规矩
 *
 * 本目录所有文件**不使用**逻辑与/或运算符（&& / || / ??），
 * 一律 if 分支或三元。原因见 README「编码约定」：桥接里有历史踩坑，
 * 压缩/转译后 && || 会变成分号，整个文件静默跑成另一段逻辑。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HOME = process.env.USERPROFILE ? process.env.USERPROFILE : os.homedir();
const DSH_HOME = process.env.DSH_HOME ? process.env.DSH_HOME : path.join(HOME, '.dsh');

export const HOME_DIR = HOME;
export const DSH_HOME_DIR = DSH_HOME;
export const STATE_DIR = path.join(DSH_HOME, 'surfcore');
export const BACKUP_DIR = path.join(STATE_DIR, 'backups');
export const CHANNELS_FILE = process.env.SURFCORE_CHANNELS
  ? process.env.SURFCORE_CHANNELS
  : path.join(STATE_DIR, 'channels.json');

/** 默认主人 QQ：需求里写死的那个。配置文件里可以改，改了就以后者为准。 */
export const DEFAULT_OWNER_QQ = '1427162657';

/** 通道名。加通道只改这里 + adapters 注册表。voice 是能力（不是独立社交通道），单独存。 */
export const CHANNELS = ['qq', 'bili', 'douyin'];

/** 语音通道（第二步新增）的默认值。协议与桥接 src/voice-tts.js 对齐：
 *  POST {baseUrl}/v1/speak/file → wav 字节（X-Duration-Ms 头）；QQ 发送走 OneBot record 段。 */
export const VOICE_DEFAULTS = {
  enabled: true,
  localUrl: 'http://127.0.0.1:8765',
  cloudUrl: '',
  route: 'local',
  timeoutMs: 60000,
  maxChars: 120,
  character: '',
  outDir: '',
  // 情绪风格 id（voice.js VOICE_STYLES 里的 id；空 = 不加情绪）。自定义描述非空时优先用自定义。
  styleId: '',
  styleInstructions: '',
  // 情绪跟随（2026-12-03）：true = styleId/styleInstructions 都为空时，按 surfcore 的
  // 当前情绪（state/emotion.json）自动映射风格并注入；false = 完全不自动注入情绪。
  emotionFollow: true,
  // 音色包目录覆盖（.breeze 所在目录；空 = %LOCALAPPDATA%\breeze-tts2\voices）。
  voicesDir: '',
};

/**
 * 配置里的路径变量展开（2026-12-06）。
 *
 * 为什么要有：channels.json 里的 credFile / homeDir 可能是从模板原样抄进来的占位串，
 * 例如字面量 `$DSH_HOME\surfcore\bili\credentials.json`。以前 readCred 直接把它当路径
 * 去 fs.readFileSync，必然 ENOENT——B站 私信轮询于是每 10 分钟失败一次，永远走不到
 * aiRound，也就永远走不到派发闸门（日志里「私信轮询失败：没有凭据文件」就是这个）。
 *
 * 只在**读**的时候展开，不写回配置：用户已经写下的值一个字都不改，只让代码正确读到它。
 * 认三种前缀：$DSH_HOME、%USERPROFILE%、~。
 */
export function expandPathIn(value) {
  const raw = String(value === undefined ? '' : (value === null ? '' : value));
  if (raw === '') return '';
  if (raw.startsWith('$DSH_HOME')) return DSH_HOME + raw.slice('$DSH_HOME'.length);
  if (raw.startsWith('%USERPROFILE%')) return HOME + raw.slice('%USERPROFILE%'.length);
  if (raw.startsWith('~')) return HOME + raw.slice(1);
  return raw;
}

/** 是不是「普通对象」（非数组、非 null）。替代 b && typeof b === 'object' 的写法。 */
function isPlainObject(v) {
  if (!v) return false;
  if (typeof v !== 'object') return false;
  if (Array.isArray(v)) return false;
  return true;
}

/** 统一取错误文案。替代 error && error.message 的写法。 */
function errText(error) {
  if (!error) return String(error);
  if (error.message) return String(error.message);
  return String(error);
}

/** soul 段（2026-12-05 阶段 A）：人格/笔记/日记/惦记/心情镜像的开关。
 *  默认全关 —— 装上去与改造前逐字节等价，开关打开才注册工具与系统提示段。 */
export const SOUL_DEFAULTS = {
  enabled: false,
  source: 'v2',
  mirror: false,
};

/** soul 段合并（确保新字段补齐，旧文件升级安全）。 */
function readSoul(rawSoul) {
  const out = { ...SOUL_DEFAULTS };
  if (!isPlainObject(rawSoul)) return out;
  out.enabled = rawSoul.enabled === true;
  if (typeof rawSoul.source === 'string') {
    if (rawSoul.source.trim() !== '') out.source = rawSoul.source.trim();
  }
  out.mirror = rawSoul.mirror === true;
  if (typeof rawSoul.v2ModulePath === 'string') {
    if (rawSoul.v2ModulePath.trim() !== '') out.v2ModulePath = rawSoul.v2ModulePath.trim();
  }
  if (typeof rawSoul.v2DataDir === 'string') {
    if (rawSoul.v2DataDir.trim() !== '') out.v2DataDir = rawSoul.v2DataDir.trim();
  }
  if (isPlainObject(rawSoul.persona)) out.persona = rawSoul.persona;
  return out;
}

/** douyinComments 段（2026-12-05 阶段 A）：channels 自己的抖音评论模块开关。
 *  默认关 —— 装上去与改造前行为一致；enabled:true 才注册 douyin_comments_* 工具。 */
export const DOUYIN_COMMENTS_DEFAULTS = {
  enabled: false,
  perSession: 5,
  maxChars: 60,
  perHour: 6,
  perDay: 30,
  dedupeHours: 168,
  bannedWords: '',
  withReplies: true,
  maxComments: 20,
  timeoutMs: 180000,
  homeDir: '',
  browser: '',
  // 阶段 B：自动刷视频链路子开关（默认关，与手动评论工具共存）
  autoWatch: false,
  autoScrollWhen: 'uptime',
  autoScrollWindows: [],
  autoScrollWindowPer: [],
  autoScrollPerDay: 5,
  autoScrollSpread: 'spread',
  autoScrollMaxAgeHours: 48,
  autoScrollSkipNicks: '豆包,抖音求真',
  autoScrollSkipPureMention: true,
  autoScrollReplyPerVideo: 1,
  autoScrollAnalyze: false,
  autoScrollMinDescLen: 0,
  autoScrollMinComments: 0,
  feedDedupeHours: 168,
  autoScrollTickMinutes: 1,
  // 通知互动（阶段 C）：默认关，沿用 autoWatch 总开关。
  notify: false,
  notifyTypes: '31,45',
  notifyScanMinutes: 10,
  notifyMaxPerRound: 3,
  notifyMaxAgeHours: 48,
  notifySkipPureMention: true,
  notifySkipNicks: '',
  notifyAnnounceMinutes: 40,
  notifyTimeoutMs: 90000,
};

/** douyinComments 段合并（缺字段补默认，旧文件升级安全）。 */
function readDouyinComments(rawDyc) {
  const out = { ...DOUYIN_COMMENTS_DEFAULTS };
  if (!isPlainObject(rawDyc)) return out;
  const keys = Object.keys(out);
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i];
    const v = rawDyc[k];
    if (v !== undefined) out[k] = v;
  }
  out.enabled = out.enabled === true;
  return out;
}
function emptyConfig() {
  return {
    version: 1,
    updatedAt: null,
    owner: { qq: DEFAULT_OWNER_QQ },
    channels: {
      qq: {
        enabled: true,
        httpUrl: 'http://127.0.0.1:3000',
        wsUrl: 'ws://127.0.0.1:3001',
        accessToken: '',
        homeDir: '',
        source: '',
      },
      bili: {
        enabled: true,
        credFile: path.join(STATE_DIR, 'bili', 'credentials.json'),
        mid: '',
        name: '',
        // 拆包后新增：surfcore tools/bili.mjs 的绝对路径（可选）。
        // 留空时 bili.js 会自动探测（env → import.meta.resolve → 兜底扫描），
        // 探测不到时才需要手动填这一项。
        biliTools: '',
        source: '',
      },
      douyin: {
        enabled: true,
        homeDir: path.join(DSH_HOME, 'douyin-duty'),
        imSend: '',
        browser: '',
        ownerName: '',
        ownerSecUid: '',
        source: '',
      },
    },
    // 语音通道（第二步）：配置仍在同一份文件里，只是独立成段。
    voice: { ...VOICE_DEFAULTS },
    // soul 段（2026-12-05 阶段 A）：默认关，开了才注册 soul_* 工具与人格段。
    soul: { ...SOUL_DEFAULTS },
    // douyinComments 段（2026-12-05 阶段 A）：默认关，开了才注册评论两工具。
    douyinComments: { ...DOUYIN_COMMENTS_DEFAULTS },
  };
}

/** 语音段合并（确保新字段补齐，旧文件升级安全）。 */
function readVoice(rawVoice) {
  const out = {};
  const keys = Object.keys(VOICE_DEFAULTS);
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i];
    const d = VOICE_DEFAULTS[k];
    const v = rawVoice ? rawVoice[k] : undefined;
    if (v === undefined) {
      out[k] = d;
    } else {
      out[k] = v;
    }
  }
  if (out.route !== 'local') {
    if (out.route !== 'cloud') out.route = 'local';
  }
  return out;
}

function readJson(file, fallback) {
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    const parsed = JSON.parse(text);
    if (parsed === null) return fallback;
    if (typeof parsed !== 'object') return fallback;
    return parsed;
  } catch {
    return fallback;
  }
}

/** 深合并：只补缺，不用空值覆盖已有值。 */
function mergeDeep(base, over) {
  if (!over) return base;
  if (typeof over !== 'object') return base;
  if (Array.isArray(over)) return over;
  const out = {};
  const keys = Object.keys(base);
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i];
    const b = base[k];
    const o = Object.prototype.hasOwnProperty.call(over, k) ? over[k] : undefined;
    if (o === undefined) {
      out[k] = b;
    } else if (isPlainObject(b)) {
      out[k] = mergeDeep(b, o);
    } else {
      out[k] = o;
    }
  }
  const extra = Object.keys(over);
  for (let i = 0; i < extra.length; i += 1) {
    const k = extra[i];
    if (Object.prototype.hasOwnProperty.call(out, k)) continue;
    out[k] = over[k];
  }
  return out;
}

// toutiao 段（2026-12-06）：发微头条开关与额度。默认关。
function readToutiao(raw) {
  const d = {
    enabled: false,
    maxChars: 1000,
    maxImages: 9,
    perHour: 3,
    perDay: 10,
    dedupeHours: 168,
    bannedWords: '',
    timeoutMs: 180000,
    homeDir: '',
    browser: '',
  };
  const src = isPlainObject(raw) ? raw : {};
  const keys = Object.keys(d);
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i];
    const v = src[k];
    if (v !== undefined) d[k] = v;
  }
  d.enabled = d.enabled === true;
  return d;
}

// toutiaoComments 段（2026-12-06）：头条评论开关与安全闸。默认关。
function readToutiaoComments(raw) {
  const d = {
    enabled: false,
    perSession: 5,
    maxChars: 60,
    perHour: 6,
    perDay: 30,
    dedupeHours: 168,
    bannedWords: '',
    withReplies: true,
    maxComments: 20,
    timeoutMs: 180000,
    homeDir: '',
    browser: '',
  };
  const src = isPlainObject(raw) ? raw : {};
  const keys = Object.keys(d);
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i];
    const v = src[k];
    if (v !== undefined) d[k] = v;
  }
  d.enabled = d.enabled === true;
  return d;
}

export function readChannels() {
  const raw = readJson(CHANNELS_FILE, {});
  const merged = mergeDeep(emptyConfig(), raw);
  if (!isPlainObject(merged.owner)) merged.owner = { qq: DEFAULT_OWNER_QQ };
  if (!merged.owner.qq) merged.owner.qq = DEFAULT_OWNER_QQ;
  // 语音段单独归一（补默认值；route 只认 local/cloud）。
  merged.voice = readVoice(isPlainObject(merged.voice) ? merged.voice : {});
  // soul 段单独归一（2026-12-05 阶段 A）：缺字段补默认，enabled 只认严格 true。
  merged.soul = readSoul(isPlainObject(merged.soul) ? merged.soul : {});
  // douyinComments 段单独归一（2026-12-05 阶段 A）：缺字段补默认，enabled 只认严格 true。
  merged.douyinComments = readDouyinComments(isPlainObject(merged.douyinComments) ? merged.douyinComments : {});
  // toutiao / toutiaoComments 段单独归一（2026-12-06）：缺字段补默认，enabled 只认严格 true。
  merged.toutiao = readToutiao(isPlainObject(merged.toutiao) ? merged.toutiao : {});
  merged.toutiaoComments = readToutiaoComments(isPlainObject(merged.toutiaoComments) ? merged.toutiaoComments : {});
  return merged;
}

export function channelsExists() {
  try {
    return fs.existsSync(CHANNELS_FILE);
  } catch {
    return false;
  }
}

function stamp() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

/** 写前备份（仓库铁律 6：删改必隔离）。备份失败就不写。 */
export function writeChannels(next) {
  const payload = mergeDeep(emptyConfig(), next);
  payload.updatedAt = new Date().toISOString();
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    if (fs.existsSync(CHANNELS_FILE)) {
      fs.copyFileSync(CHANNELS_FILE, path.join(BACKUP_DIR, `channels-${stamp()}.json`));
    }
    const tmp = `${CHANNELS_FILE}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, CHANNELS_FILE);
    return { ok: true, file: CHANNELS_FILE, config: payload };
  } catch (error) {
    return {
      ok: false,
      code: 'WRITE_FAILED',
      error: `写 ${CHANNELS_FILE} 失败：${errText(error)}`,
      hint: '检查 ~/.dsh 目录权限；本工具不会在没有备份的情况下覆盖原文件',
    };
  }
}

/** 只更新某一路通道，其余原样保留。 */
export function patchChannel(name, patch) {
  if (!CHANNELS.includes(name)) {
    return { ok: false, code: 'UNKNOWN_CHANNEL', error: `没有这个通道：${name}`, hint: `可用：${CHANNELS.join(' / ')}` };
  }
  const current = readChannels();
  const prev = current.channels[name];
  const merged = {};
  const keys = Object.keys(prev);
  for (let i = 0; i < keys.length; i += 1) merged[keys[i]] = prev[keys[i]];
  const pk = Object.keys(patch ? patch : {});
  for (let i = 0; i < pk.length; i += 1) merged[pk[i]] = patch[pk[i]];
  current.channels[name] = merged;
  return writeChannels(current);
}

/** 只更新语音段（设置页「语音」tab 的 PUT 通道）。值整体替换 + 归一化。 */
export function patchVoice(patch) {
  const current = readChannels();
  current.voice = readVoice(isPlainObject(patch) ? patch : {});
  return writeChannels(current);
}

/** 语音段的安全视图（语音段没有凭据，但路径仍脱敏）。 */
export function voiceView(cfg) {
  const c = cfg ? cfg : readChannels();
  const v = readVoice(isPlainObject(c.voice) ? c.voice : {});
  return {
    enabled: v.enabled === true,
    localUrl: v.localUrl,
    cloudUrl: v.cloudUrl,
    route: v.route,
    timeoutMs: Number(v.timeoutMs) > 0 ? Number(v.timeoutMs) : VOICE_DEFAULTS.timeoutMs,
    maxChars: Number(v.maxChars) > 0 ? Number(v.maxChars) : VOICE_DEFAULTS.maxChars,
    character: v.character,
    outDir: v.outDir ? maskPathIn(v.outDir) : '',
    styleId: v.styleId ? String(v.styleId) : '',
    styleInstructions: v.styleInstructions ? String(v.styleInstructions) : '',
    emotionFollow: v.emotionFollow !== false,
    voicesDir: v.voicesDir ? maskPathIn(v.voicesDir) : '',
  };
}

/** 脱敏：任何要打印/返回给模型的内容都先过这里。 */
export function maskSecret(value) {
  const s = String(value === undefined ? '' : (value === null ? '' : value));
  if (!s) return '';
  if (s.length <= 8) return '********';
  return `${s.slice(0, 3)}********${s.slice(-2)}`;
}

export function maskPathIn(value) {
  let text = String(value === undefined ? '' : (value === null ? '' : value));
  try {
    if (DSH_HOME) text = text.split(DSH_HOME).join('$DSH_HOME');
    if (HOME) text = text.split(HOME).join('%USERPROFILE%');
    text = text.replace(/[A-Za-z]:\\Users\\[^\\/]+/g, '%USERPROFILE%');
  } catch {
    /* 脱敏失败不致命 */
  }
  return text;
}

/** 给状态报告用的安全视图：token 只给长度和掩码，路径脱敏。 */
export function publicView(config) {
  const cfg = config ? config : readChannels();
  const qq = cfg.channels.qq;
  const bili = cfg.channels.bili;
  const douyin = cfg.channels.douyin;
  return {
    file: maskPathIn(CHANNELS_FILE),
    ownerQQ: String(cfg.owner.qq),
    channels: {
      qq: {
        enabled: qq.enabled === true,
        httpUrl: qq.httpUrl,
        wsUrl: qq.wsUrl,
        tokenMasked: maskSecret(qq.accessToken),
        tokenPresent: String(qq.accessToken).length > 0,
        homeDir: maskPathIn(qq.homeDir),
        source: qq.source,
      },
      bili: {
        enabled: bili.enabled === true,
        credFile: maskPathIn(bili.credFile),
        mid: bili.mid,
        name: bili.name,
        biliTools: maskPathIn(bili.biliTools),
        source: bili.source,
      },
      douyin: {
        enabled: douyin.enabled === true,
        homeDir: maskPathIn(douyin.homeDir),
        imSend: maskPathIn(douyin.imSend),
        browser: maskPathIn(douyin.browser),
        ownerName: String(douyin.ownerName ? douyin.ownerName : ''),
        ownerSecUid: String(douyin.ownerSecUid ? douyin.ownerSecUid : ''),
        source: douyin.source,
      },
    },
  };
}

/**
 * 主人闸门（需求 4：只允许主人触发本机操作，群聊/他人私聊一律拒绝）。
 *
 * scope 取值：
 *   · 不传 / null        → 本机 DSH 会话（主人自己的机器），放行
 *   · 'private:<qq>'     → 只认 owner.qq
 *   · 'group:<群号>'     → 一律拒绝
 *   · 其它字符串          → 一律拒绝（不认识就不放行，fail-closed）
 */
export function assertOwnerScope(scope, config) {
  const cfg = config ? config : readChannels();
  const ownerQQ = String(cfg.owner.qq);
  if (scope === undefined) return { ok: true, who: 'local' };
  if (scope === null) return { ok: true, who: 'local' };
  const key = String(scope).trim();
  if (!key) return { ok: true, who: 'local' };
  const parts = key.split(':');
  const kind = parts[0];
  const id = parts[1] ? parts[1] : '';
  if (kind === 'group') {
    return {
      ok: false,
      code: 'NOT_OWNER',
      error: '群聊里不允许触发本机通道操作',
      hint: '这条只能在主人自己的私聊或本机 DSH 会话里做',
    };
  }
  if (kind === 'private') {
    if (id === ownerQQ) return { ok: true, who: `private:${id}` };
    return {
      ok: false,
      code: 'NOT_OWNER',
      error: `私聊 ${id} 不是主人，拒绝本机通道操作`,
      hint: '只有主人的私聊可以操作本机',
    };
  }
  return {
    ok: false,
    code: 'BAD_SCOPE',
    error: `无法识别的会话标识：${key}`,
    hint: '格式应为 private:<QQ号> 或 group:<群号>；不传表示本机 DSH 会话',
  };
}
