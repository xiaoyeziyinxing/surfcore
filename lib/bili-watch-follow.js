/**
 * B站观看行为回写（2026-11-26）。
 *
 * ## 为什么需要
 *
 * 上一轮只接了「B站 分享」（`onShared`）。但她**单纯看了**某个视频（没分享）时，
 * 那份记录只落在 `bili/watch-history.jsonl` 里，inbox 完全不知道。
 * 于是「今天干啥了」仍然答不全——她看了三个视频，答"没干啥"。
 *
 * ## 为什么跟文件而不是加回调
 *
 * 写这份文件的是 `tools/commands/bili-watch.mjs` 和 `debrief.mjs`，
 * 它们是**独立 CLI 进程**（`node bili.mjs watch ...`），跟桥接不同进程，
 * 拿不到桥接的回调。跟文件是唯一跨进程的办法。
 *
 * ## 只认「真看了」，不认「只是查了元信息」
 *
 * 每行有 `mode` 和 `frames`：
 *   · `mode: 'meta'` / `frames: false` —— 只拉了标题封面（`debrief` 的浅看），
 *     这也算"看了"，但信息量少；
 *   · `mode: 'frames'` / `frames: true` —— 真抽帧看了画面（深看）。
 * 两种都记，但措辞不同：「看了《xx》」vs「细看了《xx》」。
 *
 * ## 不去重时间之外的任何东西
 *
 * 同一个视频看两遍是两件事（第二次可能是重看），所以**不按 bvid 去重**。
 * 只靠游标保证同一条不重复读。
 *
 * @module surfcore/lib/bili-watch-follow
 */
import fs from 'node:fs';

/**
 * 从一段新增的 JSONL 里抽出"她看了什么"。
 *
 * @param {string} chunk 新增的文本（可能含多行、可能有半截行）
 * @returns {string[]} 一句话一条
 */
export function parseBiliWatchActions(chunk) {
  const out = [];
  for (const line of String(chunk ?? '').split('\n')) {
    const text = line.trim();
    if (!text) continue;
    let item;
    try { item = JSON.parse(text); } catch { continue; } // 半截行/坏行跳过
    if (!item || typeof item !== 'object') continue;
    const title = String(item.title ?? '').trim();
    if (!title) continue;
    // 深看（抽了帧）措辞重一点：她真的看了画面
    const deep = item.frames === true || String(item.mode ?? '') === 'frames';
    const one = `${deep ? '细看了' : '看了'}《${title.slice(0, 50)}》`;
    if (!out.includes(one)) out.push(one);
  }
  return out;
}

/**
 * 造一个 JSONL 跟随器。逻辑与 `douyin-action-follow` 同源：
 * 记住上次读到的字节位置，只返回新增部分。
 *
 * @param {object} p
 * @param {string} p.file
 * @param {number} [p.maxBytesPerRead]
 * @param {(msg:string)=>void} [p.log]
 */
export function createBiliWatchFollower({ file = '', maxBytesPerRead = 256 * 1024, log = () => {} } = {}) {
  let offset = -1;

  return {
    poll() {
      if (!file) return [];
      try {
        const stat = fs.statSync(file);
        const size = stat.size;
        // 首次：只看尾部，不补历史（否则启动就灌几百条陈年观看）
        if (offset < 0) {
          offset = size;
          return [];
        }
        // 文件变小 = 轮转/截断，游标失效
        if (size < offset) {
          log(`B站观看历史被轮转/截断（${offset} → ${size}），重置游标`);
          offset = 0;
        }
        if (size === offset) return [];
        const start = Math.max(offset, size - maxBytesPerRead);
        const len = size - start;
        const fd = fs.openSync(file, 'r');
        let raw = '';
        let prevByte = -1;
        try {
          // 读 start 前一个字节：判断 start 是否落在行边界
          // （`start > 0` 不等于「第一行是残片」—— 见 PITFALLS #160）
          if (start > 0) {
            const pb = Buffer.alloc(1);
            fs.readSync(fd, pb, 0, 1, start - 1);
            prevByte = pb[0];
          }
          const buf = Buffer.alloc(len);
          fs.readSync(fd, buf, 0, len, start);
          raw = buf.toString('utf8');
        } finally {
          fs.closeSync(fd);
        }
        const lines = raw.split('\n');
        // 最后一段没换行 = 还没写完的半截行，留着下轮
        const tail = lines.pop() ?? '';
        const firstIsFragment = start > 0 && prevByte !== 0x0a;
        const completeLines = firstIsFragment ? lines.slice(1) : lines;
        offset = size - Buffer.byteLength(tail, 'utf8');
        return parseBiliWatchActions(completeLines.join('\n'));
      } catch {
        return [];
      }
    },

    get offset() { return offset; },
    seekToEnd() {
      try { offset = fs.statSync(file).size; } catch { offset = 0; }
      return offset;
    },
  };
}
