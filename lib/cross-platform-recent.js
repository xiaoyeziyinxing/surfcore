/**
 * 璺ㄥ钩鍙般€屽垰鎵嶅湪鍒鑱婁簡浠€涔堛€嶏紙2026-11-25 娣卞锛屼富浜洪€?C 鏂规锛夈€? *
 * ## 闂
 *
 * QQ / B绔?/ 鎶栭煶 鏄?*涓変釜鐙珛鐨?DSH 浼氳瘽**锛坈wd + preset 閮戒笉鍚岋級锛? * 瀵硅瘽鍘嗗彶澶╃劧涓嶅叡浜€備富浜哄湪 QQ 璇淬€屼粖澶╁ソ绱€嶏紝杞ご鍘绘姈闊宠銆屼慨閬撹兘鎴愪粰鍚椼€嶁€斺€? * 鎶栭煶閭ｄ釜浼氳瘽鐪嬩笉鍒?QQ 閭ｅ嚑鍙ワ紝浜庢槸銆屽璇濇病鎺ヤ笂銆嶃€? *
 * 鎴戜滑涔嬪墠鍙墦閫氫簡**璁板繂搴?*锛堥暱鏈熶簨瀹烇紝闈?vector 鍙洖锛夛紝
 * 娌℃湁鎵撻€?*瀵硅瘽娴?*锛堝垰鎵嶉偅鍑犲彞锛夈€? *
 * ## 鏂规锛氫笉鍚堝苟浼氳瘽锛屾敞鍏ャ€屽埆澶勭殑鏈€杩戝嚑鍙ャ€? *
 * 鍚堝苟浼氳瘽浠ｄ环澶ぇ锛堜笂涓嬫枃鐖嗙偢 + B绔?鏄叕寮€骞冲彴鐨勯殣绉侀棶棰?+ preset 涓嶅悓锛夈€? * 鏀规垚锛氭瘡娆″敜閱掓椂锛屼粠璁板繂 inbox 閲屽彇**鍏跺畠骞冲彴**鏈€杩戠殑鍑犲彞锛屽帇鎴愪竴灏忓潡濉炶繘鎻愮ず璇嶃€? *
 * 涓轰粈涔堢敤 inbox 鑰屼笉鏄悇骞冲彴鐨勪細璇濇棩蹇楋細
 *   路 inbox 鏄笁涓钩鍙?*鍞竴鍏卞悓鐨勮惤鐐?*锛圦Q 妗ユ帴銆丅绔?scheduler銆佹姈闊?writeback 閮藉線閲屽啓锛夛紱
 *   路 宸茬粡鏈?`platform` / `conversationKey` / `at` 瀛楁锛屼笉鐢ㄨВ鏋愪笁濂楁棩蹇楁牸寮忥紱
 *   路 浼氳瘽鏃ュ織鏄?DSH 鍐呴儴缁撴瀯锛屽崌绾у氨鍙樸€? *
 * ## 涓婁笅鏂囨帶鍒讹紙涓讳汉鏄庣‘瑕佹眰銆屼笂涓嬫枃鎺т竴涓嬨€嶏級
 *
 * 杩欏潡鏄?*姣忚疆閮芥敞鍏?*鐨勶紝鎵€浠ュ繀椤荤嫚锛? *   路 `maxChars` 纭笂闄愶紙榛樿 420 瀛楋紝鍚〃澶达級锛? *   路 鍙彇鏈€杩?`windowMs`锛堥粯璁?3 灏忔椂锛夆€斺€斿啀鏃╃殑浜嬪睘浜庛€岃蹇嗐€嶄笉灞炰簬銆屽璇濄€嶏紱
 *   路 鍙彇**鍒殑骞冲彴**锛堝綋鍓嶅钩鍙扮殑涓婁笅鏂囨湰鏉ュ氨鍦ㄤ細璇濋噷锛岄噸澶嶆敞鍏ョ函娴垂锛夛紱
 *   路 姣忔潯鎴柇鍒?`perLineChars`锛堥粯璁?34 瀛楋級锛? *   路 鏉℃暟涓婇檺锛堥粯璁?8 鏉★級锛? *   路 浠庢柊鍒版棫鍙栵紝瓒呴绠楀氨鍋滐紙淇濊瘉銆屾渶杩戠殑銆嶄紭鍏堬紝鑰屼笉鏄鑰佺殑鎸ゆ帀锛夈€? *
 * 澶辫触涓€寰嬭繑鍥炵┖涓诧細娉ㄥ叆澶辫触缁濅笉鑳藉奖鍝嶅敜閱掋€? *
 * @module surfcore/lib/cross-platform-recent
 */
import fs from 'node:fs';

/** 骞冲彴 鈫?浜鸿瘽鏍囩銆備篃鍐冲畾銆岃繖鏄埆澶勩€嶇殑鎺緸銆?*/
const PLATFORM_LABEL = Object.freeze({
  qq: 'QQ',
  bili: 'B绔?,
  douyin: '鎶栭煶',
  pet: '妗屽疇',
});

/** 榛樿鍙傛暟銆傚叏閮ㄥ彲鍦?config 閲岃鐩栵紙瑙?normalizeRecentConfig锛夈€?*/
export const DEFAULT_RECENT_CONFIG = Object.freeze({
  enabled: true,
  maxChars: 420,
  windowMs: 3 * 60 * 60 * 1000,
  maxLines: 8,
  perLineChars: 34,
});

export function normalizeRecentConfig(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const int = (v, fallback, min, max) => {
    const n = Math.round(Number(v));
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
  };
  return {
    enabled: src.enabled !== false,
    // 涓婇檺鍗″湪 1200锛氳繖鍧楁瘡杞兘娉ㄥ叆锛屽啀澶у氨杩濊儗銆屾帶涓婁笅鏂囥€嶇殑鍒濊》
    maxChars: int(src.maxChars, DEFAULT_RECENT_CONFIG.maxChars, 120, 1200),
    // 绐楀彛鍗″湪 12 灏忔椂锛氳秴杩囪繖涓法搴﹀氨涓嶇畻銆屽垰鎵嶃€嶄簡锛屼氦缁欒蹇嗗簱
    windowMs: int(src.windowMs, DEFAULT_RECENT_CONFIG.windowMs, 10 * 60 * 1000, 12 * 60 * 60 * 1000),
    maxLines: int(src.maxLines, DEFAULT_RECENT_CONFIG.maxLines, 1, 20),
    perLineChars: int(src.perLineChars, DEFAULT_RECENT_CONFIG.perLineChars, 10, 100),
  };
}

/**
 * 鎶?inbox 閲岀殑 `at` 鍙樻垚姣銆? *
 * 鈿狅笍 inbox 閲屽啓鐨勬槸 **ISO 瀛楃涓?*锛坄"2026-11-25T15:41:48.306Z"`锛夛紝
 * 涓嶆槸姣鏁般€傜涓€鐗堢洿鎺?`Number(item.at)` 鈫?NaN 鈫?鍏ㄩ儴琚?`at < cutoff` 杩囨护鎺夛紝
 * 缁撴灉姘歌繙鏄┖涓诧紝鑰屼笖**涓嶆姤閿?*锛堢湅璧锋潵灏卞儚"娌℃湁璺ㄥ钩鍙板璇?锛夈€? * 杩欐槸鍐欒繖涓ā鍧楁椂鐪熻俯鍒扮殑鍧戯紝娴嬭瘯閲屼笓闂ㄩ拤浣忎簡銆? *
 * 涓ょ閮芥敹锛氭暟瀛楋紙姣锛夊拰 ISO 瀛楃涓层€傝В鏋愪笉鍑烘潵杩斿洖 NaN锛岀敱璋冪敤鏂逛涪鎺夈€? */
function atMs(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
  const raw = String(value ?? '').trim();
  if (!raw) return NaN;
  // 绾暟瀛楀瓧绗︿覆锛堣€佹暟鎹彲鑳藉瓨鎴?"1795622101426"锛?  if (/^\d{10,}$/.test(raw)) {
    const n = Number(raw);
    return Number.isFinite(n) ? n : NaN;
  }
  const t = Date.parse(raw);
  return Number.isFinite(t) ? t : NaN;
}

/**
 * 浠?inbox 琛岄噷鎸戝嚭銆屽埆鐨勫钩鍙般€佹渶杩戠殑銆嶅嚑鏉°€? *
 * @param {string[]} lines inbox 鐨勫師濮嬭锛圝SON 瀛楃涓诧級
 * @param {object} p
 * @param {string} p.currentPlatform 褰撳墠鍦ㄥ摢涓钩鍙帮紙'qq'|'bili'|'douyin'|'pet'锛? * @param {number} [p.now]
 * @param {object} [p.config]
 * @returns {Array<{platform:string,label:string,at:number,text:string,isSelf:boolean}>}
 */
export function selectCrossPlatformRecent(lines, { currentPlatform = '', now = Date.now(), config = {} } = {}) {
  const cfg = normalizeRecentConfig(config);
  if (!cfg.enabled) return [];
  const current = String(currentPlatform ?? '').trim().toLowerCase();
  const cutoff = now - cfg.windowMs;
  const picked = [];
  for (const raw of Array.isArray(lines) ? lines : []) {
    let item;
    try { item = JSON.parse(String(raw ?? '')); } catch { continue; }
    if (!item || typeof item !== 'object') continue;
    const platform = String(item.platform ?? '').toLowerCase() || 'qq';
    // 鍙彇鍒殑骞冲彴锛氬綋鍓嶅钩鍙扮殑璇濇湰鏉ュ氨鍦ㄤ細璇濅笂涓嬫枃閲?    if (current && platform === current) continue;
    const at = atMs(item.at);
    if (!Number.isFinite(at) || at < cutoff) continue;
    // 鈿狅笍 鍏堟礂璺緞鍐嶆埅鏂細鎶栭煶鐨勫浘鐗囨秷鎭舰濡?    //   `[鍥剧墖] 宸插瓨鍒?C:\Users\<user>\.dsh\douyin-duty\inbox\img-7...`
    // 鏈満璺緞鏄?*瀵瑰绾㈢嚎**锛堜汉鏍煎崱鏄庝护绂佹锛夛紝鑰屼笖杩欏潡浼氳繘 B绔?鎶栭煶 鐨勫叕寮€闈€?    // 涓嶆礂灏变細椤虹潃"鍒氭墠鍦ㄥ埆澶?婕忓嚭鍘汇€?    const text = sanitizeForPrompt(String(item.text ?? '')).replace(/\s+/g, ' ').trim();
    if (!text) continue;
    // 杩欎簺鏄崰浣嶇锛屼笉鏄湡璇濓紙鍜?memory-card 鐨勮繃婊ゅ彛寰勪繚鎸佷竴鑷达級
    if (text.startsWith('/') || /^\[(鍥剧墖|琛ㄦ儏|杞彂娑堟伅|鎷嶄竴鎷?\]/.test(text)) continue;
    // 鈽?2026-11-26锛氥€屽ス鑷繁鍋氱殑浜嬨€嶅拰銆屽璇濄€嶈蛋鍚屼竴鏉℃椂闂寸嚎銆?    //   鍊熼壌 baishuyue/dsh-feiyu 鐨勩€屽璇濇祦鎸夐€氶亾鍒嗗紑銆佷簨瀹炰笌琛屼负鍏变韩銆嶏細
    //   inbox 閲屽師鏉ュ叏鏄璇濓紙1497 琛?kind:private锛夛紝涓€鏉?鎴戣嚜宸卞共浜嗕粈涔?閮芥病鏈夛紝
    //   浜庢槸"鍒蜂簡涓€鏅氫笂瑙嗛鍗磋娌″共鍟?"鍐欒繃鏃ヨ鍗磋娌″啓杩?杩欎袱涓簨鏁呭繀鐒跺彂鐢熴€?    //   鐜板湪琛屼负浜嬩欢涔熷啓杩涘悓涓€涓?inbox锛坘ind='action'锛夛紝杩欓噷缁欏畠浠崟鐙殑鎺緸銆?    const isAction = String(item.kind ?? '') === 'action';
    picked.push({
      platform,
      label: PLATFORM_LABEL[platform] ?? platform,
      at,
      text: text.slice(0, cfg.perLineChars),
      isSelf: isAction ? true : item.isSelf === true,
      isAction,
    });
  }
  // 浠庢柊鍒版棫锛屽彇澶?maxLines 灏卞仠锛堜繚璇佹渶杩戠殑浼樺厛锛屼笉琚€佹秷鎭尋鎺夛級
  picked.sort((a, b) => b.at - a.at);
  return picked.slice(0, cfg.maxLines);
}

/** 鏃堕棿鍙粰 HH:MM 鈥斺€?璺ㄥ钩鍙扮殑銆屽垰鎵嶃€嶄笉闇€瑕佹棩鏈燂紝鐪佸瓧銆?*/
function hhmm(at) {
  const d = new Date(Number(at));
  if (Number.isNaN(d.getTime())) return '';
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/**
 * 娲楁帀涓嶈杩涙彁绀鸿瘝鐨勪笢瑗匡紙2026-11-25 瀹炴祴韪╁埌锛夈€? *
 * 鎶栭煶鐨勫浘鐗囨秷鎭師鏂囬暱杩欐牱锛? *   `鎴戦棶澶ц偉楸?#澶ц偉楸?#钃濊壊澶ц偉楸?#Kimi [鍥剧墖] 宸插瓨鍒?C:\Users\<user>\.dsh\douyin-duty\inbox\img-7...`
 *
 * 鏈満璺緞鏄?*瀵瑰绾㈢嚎**锛堜汉鏍煎崱鏄庝护绂佹锛孊绔?鎶栭煶 閮芥槸鍏紑闈級銆? * 杩欏潡浼氭敞鍏ュ埌鎵€鏈夊钩鍙扮殑鎻愮ず璇嶉噷锛屼笉娲楀氨绛変簬鎶婅矾寰勯€佽繘鍏紑骞冲彴鐨勪笂涓嬫枃銆? *
 * 鍙﹀椤烘墜鐮嶆帀鎶栭煶閭ｄ覆鍒嗕韩閾炬帴锛氬張闀垮張娌＄敤锛岃繕浼氭妸棰勭畻鍚冨厜銆? * 鎴柇鍙戠敓鍦ㄦ礂瀹屼箣鍚庯紙瑙佽皟鐢ㄧ偣锛夛紝椤哄簭涓嶈兘鍙?鈥斺€?鍏堟埅鏂彲鑳芥妸璺緞鍒囨垚璁や笉鍑烘潵鐨勭鐗囥€? */
function sanitizeForPrompt(text) {
  let out = String(text ?? '');
  // 鈶?鍥剧墖娑堟伅鐨勬暣娈靛熬宸翠竴璧风爫锛歚宸插瓨鍒?<璺緞>锛堢敤 read_image 鐪嬭繖閲岋級`
  //    瀹炴祴鍘熸枃锛歚鎴戦棶澶ц偉楸?#澶ц偉楸?[鍥剧墖] 宸插瓨鍒?C:\...\img-xxx.jpg锛堢敤 read_image 鐪嬭繖閲岋級`
  //    杩欐鏄?*缁欏綋鍓嶄細璇?*鐨勭湅鍥炬寚寮曪紝璺ㄥ钩鍙版惉杩愯繃鏉ユ鏃犳剰涔夛紝
  //    鑰屼笖浼氭紡璺緞銆佽繕浼氳鍚庨潰鐨?ASCII 娓呯悊鍒囨垚 `read_` 杩欑鍗婁釜璇嶃€?  out = out.replace(/宸插瓨鍒癧^锛?]*[锛?][^锛?]*[锛?]/g, '');
  out = out.replace(/宸插瓨鍒癨S+/g, '');
  // 鈶?Windows 鐩樼璺緞锛堝惈涓枃璺緞鍚嶏級锛歚C:\Users\...`銆乣D:\鏌愮洰褰昞...`
  out = out.replace(/[A-Za-z]:\\[^\s"'<>|]*/g, '[鏈満璺緞]');
  // UNC / 瀹剁洰褰曠畝鍐?  out = out.replace(/\\\\[^\s"'<>|]+/g, '[鏈満璺緞]');
  out = out.replace(/~\/[^\s"'<>|]+/g, '[鏈満璺緞]');
  // 鈶?娈嬬暀鐨勫崰浣嶇鏁翠釜鍘绘帀锛堜笉瑕佽瀹冨嚭鐜板湪鎻愮ず璇嶉噷锛?  out = out.replace(/\[鏈満璺緞\]/g, '');
  // 鈶?鎶栭煶鍒嗕韩閾炬帴锛坕esdouyin / douyin.com/share锛夆€斺€旇秴闀夸笖鏃犱俊鎭噺
  out = out.replace(/https?:\/\/[^\s]*(?:iesdouyin|douyin\.com\/share)[^\s]*/gi, '[閾炬帴]');
  // 鍏跺畠 http 閾炬帴涔熷帇涓€涓嬶紝閬垮厤鍚冮绠?  out = out.replace(/https?:\/\/\S{40,}/gi, '[閾炬帴]');
  // 鈶?鏀跺熬绌虹櫧锛堢爫鎺夊熬宸村悗甯哥暀涓嬪浣欑┖鏍硷級
  return out.replace(/\s{2,}/g, ' ').trim();
}

/**
 * 娓叉煋鎴愭彁绀鸿瘝鍧椼€傜┖缁撴灉杩斿洖绌轰覆锛堣皟鐢ㄦ柟鐩存帴鎷硷紝涓嶇敤鍒ょ┖锛夈€? *
 * @param {Array} items selectCrossPlatformRecent 鐨勪骇鐗? * @param {object} p
 * @param {string} p.currentPlatform
 * @param {object} [p.config]
 * @returns {string}
 */
export function renderCrossPlatformRecent(items, { currentPlatform = '', config = {} } = {}) {
  const cfg = normalizeRecentConfig(config);
  const list = Array.isArray(items) ? items.filter((x) => x && x.text) : [];
  if (!list.length) return '';
  const here = PLATFORM_LABEL[String(currentPlatform ?? '').toLowerCase()] ?? '杩欒竟';
  const hasAction = list.some((x) => x.isAction);
  const header = `銆愬垰鎵嶅湪鍒銆戜綘鍦?${here} 涔嬪墠锛岃繕鍦ㄨ繖浜涘湴鏂?{hasAction ? '璇磋繃璇濄€佸仛杩囦簨' : '璺熶粬璇磋繃璇?}锛堟椂闂翠粠鏃╁埌鏅氾級锛歕n`;
  // 鈽?2026-11-26锛氳涓轰簨浠讹紙鍒疯棰?鍐欐棩璁?鑷富瑙傜湅锛変篃瑕佽锛屽惁鍒欍€屼粖澶╁共鍟ヤ簡銆嶇瓟涓嶅嚭鏉ャ€?  const footer = '\n锛堣繖浜涙槸浣犱滑鍒氳亰杩囥€佹垨浣犺嚜宸卞垰鍋氳繃鐨勪簨锛屽彲浠ヨ嚜鐒舵帴涓娾€斺€斾笉鐢ㄥ杩般€佷笉鐢ㄨ鈥滀綘鍒氭墠璇磋繃鈥濓紱'
    + '**鍒惁璁よ嚜宸卞仛杩囩殑浜?*锛氫笂闈㈠啓浜嗗氨鏄仛杩囷紝璇?鎴戞病鍋氳繃"浼氬緢濂囨€€?
    + '涔熷埆鎶婂埆澶勭殑璇濇惉鍒拌繖杈瑰綋鏂拌瘽棰橈紝闄ら潪浠栧厛鎻愩€傦級\n\n';
  // 棰勭畻鍏堟墸鎺夎〃澶村拰椤佃剼锛屽墿涓嬬殑鎵嶆槸姝ｆ枃鍙敤绌洪棿
  let budget = cfg.maxChars - header.length - footer.length;
  if (budget <= 0) return '';
  const rows = [];
  // 娓叉煋鏃舵寜鏃堕棿**姝ｅ簭**锛堜汉璇昏捣鏉ユ墠椤猴級锛屼絾閫夌殑鏃跺€欐槸浠庢柊鍒版棫鍙栫殑
  for (const item of [...list].sort((a, b) => a.at - b.at)) {
    // 琛屼负浜嬩欢鐢ㄣ€屾垜銆嶏細閭ｄ笉鏄璇濓紝鏄ス鑷繁骞茬殑浜?    const who = item.isAction ? '鎴? : (item.isSelf ? '浣? : '浠?);
    const line = `路 ${hhmm(item.at)} ${item.label}锝?{who}锛?{item.text}\n`;
    if (line.length > budget) break;
    rows.push(line);
    budget -= line.length;
  }
  if (!rows.length) return '';
  return `${header}${rows.join('')}${footer}`;
}

/**
 * 涓€姝ュ埌浣嶏細璇?inbox 鈫?閫?鈫?娓叉煋銆傚け璐ヨ繑鍥炵┖涓层€? *
 * @param {object} p
 * @param {string} p.inboxFile inbox 璺緞
 * @param {string} p.currentPlatform
 * @param {number} [p.now]
 * @param {object} [p.config]
 * @param {(msg:string)=>void} [p.log]
 * @returns {string}
 */
export function crossPlatformRecentBlock({ inboxFile = '', currentPlatform = '', now = Date.now(), config = {}, log = () => {} } = {}) {
  const cfg = normalizeRecentConfig(config);
  if (!cfg.enabled) return '';
  if (!inboxFile) return '';
  try {
    // inbox 鏄?append-only锛岃秺寰€鍚庤秺鏂般€傚彧璇诲熬閮ㄥ氨澶?鈥斺€?    // 浣嗘枃浠跺彲鑳藉緢澶э紙瀹炴祴 500KB+锛夛紝鎵€浠ョ敤 tail 璇诲彇鑰屼笉鏄暣璇汇€?    const stat = fs.statSync(inboxFile);
    const readBytes = Math.min(stat.size, 64 * 1024); // 灏鹃儴 64KB 瓒冲瑕嗙洊 3 灏忔椂
    const fd = fs.openSync(inboxFile, 'r');
    let chunk = '';
    try {
      const buf = Buffer.alloc(readBytes);
      fs.readSync(fd, buf, 0, readBytes, stat.size - readBytes);
      chunk = buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
    // 绗竴琛屽彲鑳借鎴柇锛堜粠涓棿鍒囧紑锛夛紝涓㈡帀
    const lines = chunk.split('\n').filter(Boolean);
    if (readBytes < stat.size && lines.length) lines.shift();
    const items = selectCrossPlatformRecent(lines, { currentPlatform, now, config: cfg });
    return renderCrossPlatformRecent(items, { currentPlatform, config: cfg });
  } catch (error) {
    log(`璺ㄥ钩鍙拌繎鏈熷璇濊鍙栧け璐ワ細${String(error?.message ?? error).slice(0, 120)}`);
    return '';
  }
}
