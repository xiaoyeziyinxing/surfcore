/**
 * 抖音唤醒消息的「哪条是新的」（2026-11-26 凌晨）。
 *
 * ## 问题（真实事故，不是推测）
 *
 * 2026-11-25 23:44，她在抖音回了「哼 这么晚了还摊上个醉鬼…」，发送成功。
 * 然后进入 step 2（DSH 正常的 agent 循环），那一步的上下文里有 system-reminder
 * 注入的「本会话近期对话」——里面**残留着上一条私信的原文**。
 *
 * 她的 reasoning 原文：
 *   > 用户又推来一条抖音私信：「不行啦，还有一个醉鬼在所里没被接走」。
 *   > 但查看近期对话，这条在上一轮（23:44 的 user 消息）已经出现过…
 *
 * **她把上下文里的历史当成了新推送。** 实际数据：81 条唤醒消息零重复、
 * 109 次 douyin_send 同 turn / 跨 turn 全部零重复。**没有重复推送，是她误判。**
 *
 * 为什么 QQ 那边不会误判：QQ 的唤醒提示有【本轮要回的话】锚点，明确标出"这条是新的"。
 * 抖音的唤醒消息只有 65 字裸文本，**没有任何元信息**区分「新的」和「历史里出现过的」。
 *
 * ## 修法
 *
 * 记一份极小的内存状态：
 *   · `noteWake()` —— session/event 收到抖音唤醒时记下「这次来的是哪条」
 *   · `noteReply()` —— 检测到 douyin_send 时记下「这轮已经回过了」
 *   · `block()` —— 抖音的 readBlock 调它，渲染成一小段元信息塞进提示词
 *
 * 时序依据（实测事件顺序，见 docs/cases）：
 *   user/message（唤醒）→ … → request/header（此处求值 readBlock）
 * 所以 readBlock 求值时，noteWake 已经跑过了。
 *
 * ## 为什么不改那个第三方包
 *
 * `dsh-douyin-watch` 在 `node_modules` 里，改了一升级就没。而且唤醒文案是它拼的，
 * 我们在**宿主侧**补元信息更稳——它改文案也不影响我们判断。
 *
 * @module surfcore/lib/douyin-wake-context
 */

/** 超过这个时间就不再加元信息（避免陈旧状态干扰新对话）。 */
export const DEFAULT_WAKE_MAX_AGE_MS = 10 * 60 * 1000;

/**
 * 转发视频归属硬规则（2026-11-27，主人反馈「转发别人的视频总被当成我拍的，尤其抖音」）。
 *
 * ## 根因（实测，非推测）
 * 抖音唤醒文案里有两个独立信号，模型把它们叠在一起就误判了：
 *   ① 尾巴「来自主人。」——只指**发消息的人**是主人（第三方包用 sec_uid/头像验证），
 *      跟视频是谁拍的毫无关系；
 *   ② 卡片行「视频：https://www.douyin.com/video/<id>」——主人转发的**别人作品**。
 * 第三方包 dsh-douyin-watch 的读消息脚本把 parsedContent 摊平，原作者字段根本没保留
 * （只留 `keys: Object.keys(pc)`，是键名不是值），所以宿主侧拿不到「原作者是谁」。
 * 唯一能纠正的，就是在唤醒元信息里明确「来自主人≠他拍的」这条判断规则。
 *
 * ## 为什么放这里
 * block() 的返回在 index.js 的 readBlock 里排最前（wakeMeta 第一），每次抖音唤醒都会
 * 读给模型，且时机正好是「这批消息刚到、正要判断视频是谁的」。不改第三方包（一升级就没）。
 */
export const FORWARD_ATTRIBUTION_RULE = '【转发视频别认错人】「来自主人」只说明是主人发的消息，不代表视频是主人拍的。'
  + '消息里出现视频链接或视频卡片，是主人转发的别人作品，原作者另有其人；'
  + '除非主人明确说「这是我拍的/我原创的」，一律别当成他自己的视频，也别夸他拍得好。\n\n';

/**
 * 造一个唤醒状态跟踪器（单例，挂在插件作用域）。
 *
 * @param {object} [options]
 * @param {number} [options.maxAgeMs]
 */
/**
 * 一条消息文本里是否带「视频卡片 / 视频链接」信号。
 * 第三方包拼的卡片行长这样：`视频：https://www.douyin.com/video/<id>（…）`。
 * 只认两种最稳的形态：抖音视频 url，或显式「视频：」前缀；不碰别的内容。
 */
export function messageHasVideo(text) {
  const s = String(text ?? '');
  return /视频[：:]\s*https?:\/\//.test(s) || /douyin\.com\/video\/\d+/.test(s);
}

export function createDouyinWakeTracker({ maxAgeMs = DEFAULT_WAKE_MAX_AGE_MS } = {}) {
  /** @type {{at:number, peer:string, items:Array<{text:string,isOwner:boolean}>, hasVideo:boolean, repliedAt:number}} */
  let state = { at: 0, peer: '', items: [], hasVideo: false, repliedAt: 0 };

  return {
    /**
     * 收到一条抖音唤醒消息。
     * @param {{peer:string, items:Array<{text:string,isOwner:boolean}>, hasVideo?:boolean}} parsed
     * @param {number} [at]
     */
    noteWake(parsed, at = Date.now()) {
      const items = Array.isArray(parsed?.items) ? parsed.items.filter((x) => x && x.text) : [];
      if (!items.length) return;
      // hasVideo 优先用解析结果里的显式标记；没有就按正文文本兜底识别。
      const hasVideo = parsed?.hasVideo === true
        || items.some((x) => x.hasVideo === true || messageHasVideo(x.text));
      state = { at, peer: String(parsed?.peer ?? ''), items, hasVideo, repliedAt: 0 };
    },

    /** 检测到 douyin_send（这轮已经回过了）。 */
    noteReply(at = Date.now()) {
      if (!state.at) return;
      state.repliedAt = at;
    },

    /** 清空（会话重置/测试用）。 */
    reset() {
      state = { at: 0, peer: '', items: [], repliedAt: 0 };
    },

    /** 给测试看当前状态。 */
    snapshot() {
      return { ...state, items: state.items.map((x) => ({ ...x })) };
    },

    /**
     * 渲染成提示词片段。没有新鲜的唤醒就返回空串。
     *
     * @param {number} [now]
     * @returns {string}
     */
    block(now = Date.now()) {
      if (!state.at || !state.items.length) return '';
      const age = now - state.at;
      if (age < 0 || age > maxAgeMs) return '';
      const replied = state.repliedAt > 0 && state.repliedAt >= state.at;
      const hhmm = (ms) => {
        const d = new Date(ms);
        return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
      };
      const lines = state.items.map((x) => `- ${x.text}`).join('\n');
      const who = state.peer ? `「${state.peer}」` : '';
      // 只有这批里真有视频卡片/链接时才加归属规则，普通文字私信不打扰。
      const attribution = state.hasVideo ? FORWARD_ATTRIBUTION_RULE : '';

      if (replied) {
        // 这轮已经发过了 —— 明确说「别重发」，这正是她上次纠结的那个点。
        return attribution + `【这条已经回过了】${hhmm(state.at)} 抖音私信${who}：\n${lines}\n`
          + '（这条你已经用 douyin_send 发出去了。**不要再发一遍**，也不用在文字里解释「刚才回过了」——'
          + '上下文里出现过的旧私信都是历史记录，不是新消息，别把它们当成又被推了一遍。）\n\n';
      }
      return attribution + `【这条是新来的】${hhmm(state.at)} 抖音私信${who}：\n${lines}\n`
        + '（这是**本轮刚到的**，直接回它就行。上下文里其它私信原文都是之前聊过的历史，'
        + '已经回过、不会再推一遍——不要把它们当成新消息重复回，也不要在文字里讨论「是不是重复了」。）\n\n';
    },
  };
}
