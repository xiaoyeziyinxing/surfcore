/**
 * 抖音行为回写（2026-11-26，借鉴 baishuyue/dsh-feiyu「事实与行为共享」）。
 *
 * ## 为什么需要
 *
 * `dsh-douyin-watch` 是第三方包：她自主观看、刷视频、写日报这些**行为**
 * 只在它自己的 `watch-plugin.log` 里留一行，从不告诉宿主。
 * 于是 surfcore 的 inbox 里只有对话，回 QQ 问「今天干啥了」她答"没干啥"——
 * **她说得没错，数据里真没有。**
 *
 * ## 为什么不改那个包
 *
 * `node_modules` 一升级就没（PITFALLS 反复强调）。而且它和 surfcore 是两个独立发布物，
 * 不该互相改源码。
 *
 * ## 做法：跟日志
 *
 * 读它日志的**增量**（记住上次读到的字节位置），认这几种"她真做成了一件事"的行：
 *   · `自动刷完成：N 条（今天累计 x/y）` —— 自主观看刷完了
 *   · `自动刷：日报已写 <文件名>` —— 写了日报
 *   · `已发送语音` / `已发送消息` 不认（那是对话，不是行为）
 *
 * **只认"完成"，不认"开始"**：`自动刷` 开始那行不代表刷成功了。
 *
 * ## 边界
 *
 * - 增量读取：只读新追加的字节，不重读整个文件（实测日志 486KB+ 且在涨）
 * - 文件轮转/截断：发现 size 变小就重置游标（否则会一直读到错位置）
 * - 失败静默：读日志失败绝不能影响她正在做的事
 *
 * @module surfcore/lib/douyin-action-follow
 */
import fs from 'node:fs';

/** 认哪些行是"她做成了一件事"。每条给一个渲染模板。 */
const ACTION_PATTERNS = [
  {
    // 自动刷完成：3 条（今天累计 3/3）
    re: /自动刷完成：\s*(\d+)\s*条/,
    render: (m) => `刷了 ${m[1]} 条抖音`,
  },
  {
    // 自动刷：日报已写 douyin-pick-20261126-0025.md
    re: /自动刷：日报已写\s*(\S+)/,
    render: () => '写了抖音日报',
  },
  {
    // 自主观看（别的版本可能这么写）
    re: /自主观看完成：\s*(\d+)\s*条/,
    render: (m) => `自主看了 ${m[1]} 条抖音`,
  },
];

/**
 * 从一段新增日志里抽出"她做的事"。
 *
 * @param {string} chunk 新增的日志文本（可能含多行）
 * @returns {string[]} 一句话一条
 */
export function parseDouyinActions(chunk) {
  const out = [];
  for (const line of String(chunk ?? '').split('\n')) {
    const text = line.trim();
    if (!text) continue;
    for (const { re, render } of ACTION_PATTERNS) {
      const m = re.exec(text);
      if (!m) continue;
      const one = String(render(m) ?? '').trim();
      if (one && !out.includes(one)) out.push(one);
      break; // 一行只认一条，别被多个模式重复计
    }
  }
  return out;
}

/**
 * 造一个"日志跟随器"：记住上次读到的位置，只返回新增部分解析出的行为。
 *
 * @param {object} p
 * @param {string} p.file 日志路径
 * @param {number} [p.maxBytesPerRead] 单次最多读多少字节（防一次性读爆）
 * @param {(msg:string)=>void} [p.log]
 */
export function createDouyinActionFollower({ file = '', maxBytesPerRead = 256 * 1024, log = () => {} } = {}) {
  /** 上次读到的字节位置。0 = 还没读过（首次只看文件尾部，不补历史）。 */
  let offset = -1;

  return {
    /**
     * 读一次增量，返回这段时间里她做成的事。
     * @returns {string[]}
     */
    poll() {
      if (!file) return [];
      try {
        const stat = fs.statSync(file);
        const size = stat.size;
        // 首次调用：只看尾部一小段，**不把历史全补一遍**——
        // 否则第一次启动就会往 inbox 里灌几百条陈年行为。
        // ⚠️ 游标必须设成**文件末尾**（size），不是 size-8192：
        //    第一版写成 `Math.max(0, size - 8192)`，文件小于 8192 时游标变成 0，
        //    下一轮就把整个历史当增量读了一遍——正好是"不补历史"要防的事。
        if (offset < 0) {
          offset = size;
          return [];
        }
        // 文件变小 = 轮转或截断，游标失效，重置到新文件开头
        if (size < offset) {
          log(`抖音行为日志被轮转/截断（${offset} → ${size}），重置游标`);
          offset = 0;
        }
        if (size === offset) return [];
        const start = Math.max(offset, size - maxBytesPerRead);
        const len = size - start;
        const fd = fs.openSync(file, 'r');
        let raw = '';
        // 读 start 前一个字节，用来判断 start 是否正好落在行边界上。
        // ★ 这是本模块最反直觉的一处：`start > 0` **不等于**「第一行是残片」。
        //   start 恰好是上一行换行符之后时，raw 的第一行是**完整**的。
        //   第一版直接按 `start > 0` 丢掉第一行，于是
        //   `[x] 自动刷完成：4 条\n[x] 自动刷完成：5` 这种两块完整行只剩半截那行 → 什么都解析不出。
        let prevByte = -1;
        try {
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
        // 找所有换行位置，据此切出「完整行」。
        const lines = raw.split('\n');
        // 最后一段没有换行符 = 还没写完的半截行，留着下轮再读
        const tail = lines.pop() ?? '';
        // 只有 start 前面不是换行符时，raw 的第一行才是被切开的残片
        const firstIsFragment = start > 0 && prevByte !== 0x0a;
        const completeLines = firstIsFragment ? lines.slice(1) : lines;
        // 游标 = 文件末尾 - 尾部半截行的字节数
        const restBytes = Buffer.byteLength(tail, 'utf8');
        offset = size - restBytes;
        return parseDouyinActions(completeLines.join('\n'));
      } catch (error) {
        // 文件不存在/没权限：不刷日志（每 60 秒一次会刷屏），只返回空
        return [];
      }
    },

    /** 当前游标（测试/诊断用）。 */
    get offset() { return offset; },
    /** 强制把游标推到文件末尾（测试用）。 */
    seekToEnd() {
      try { offset = fs.statSync(file).size; } catch { offset = 0; }
      return offset;
    },
  };
}
