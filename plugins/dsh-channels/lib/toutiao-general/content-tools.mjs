/**
 * toutiao-general/content-tools.mjs —— 通用头条内容工具（不限金融领域）
 * 参考 dsh-toutiao-finance 的选题/蓝图/改稿清单链路，做成领域中立版。
 * 只提供确定性能力：给领域和主题 → 出选题、蓝图、改稿清单；具体写稿由 agent 完成。
 */

export const FIELDS = ['综合', '个股', '板块', '基金', '大盘', 'A股', '股票', '理财', '宏观经济', '行业分析', '期货', '科技', '数码', '汽车', '母婴', '美食', '旅行', '健康', '教育', '体育', '娱乐', '星座', '情感', '职场', '数码测评', '游戏'];

const PROFILES = {
  星座: { pains: ['想知道今天运势准不准', '星座性格说得准吗', '水逆到底要不要信', '星座配对靠谱吗'], crowds: ['星座爱好者', '年轻女性', '社交话题玩家'], angles: ['星座性格解读', '今日运势提醒', '星座配对冷知识', '水逆心理暗示'], tone: '轻松、带点玄学趣味，结尾提示仅供参考娱乐' },
  情感: { pains: ['关系里总在猜对方心思', '吵架后该怎么开口', '异地恋怎么维持', '怎么拒绝又不伤人'], crowds: ['恋爱中的年轻人', '婚恋困惑者'], angles: ['情感心理机制', '沟通话术', '真实案例复盘', '关系边界'], tone: '温和共情，给可操作的小动作' },
  健康: { pains: ['体检报告看不懂', '养生方法真假难辨', '睡不好怎么调理', '减肥总是反弹'], crowds: ['养生人群', '上班族', '中老年'], angles: ['科普辟谣', '生活习惯建议', '就医常识', '饮食误区'], tone: '严谨克制，强调不替代医生诊断' },
  科技: { pains: ['新机参数看不懂', 'AI 工具眼花缭乱', '买数码怕踩坑', '系统更新好不好用'], crowds: ['数码爱好者', '通勤族', '学生党'], angles: ['参数解读', '上手体验', '避坑指南', '新旧对比'], tone: '口语化、有观点，少堆术语' },
  美食: { pains: ['下班不知道吃什么', '跟着教程做翻车', '外卖吃腻了', '食材搭配总踩雷'], crowds: ['厨房新手', '上班族', '家庭主妇'], angles: ['快手菜', '翻车复盘', '食材科普', '地域美食'], tone: '有烟火气、步骤清楚' },
  旅行: { pains: ['假期去哪人少', '攻略做太累', '预算总超支', '踩坑景点'], crowds: ['上班族', '亲子家庭', '穷游党'], angles: ['小众目的地', '避坑清单', '预算方案', '路线规划'], tone: '实用、带点个人体验感' },
  职场: { pains: ['升职加薪没方向', '同事关系难处理', '汇报总被否', '跳槽纠结'], crowds: ['职场新人', '中层管理者'], angles: ['沟通技巧', '职场心理', '效率方法', '真实案例'], tone: '过来人口吻，给具体做法' },
  _default: { pains: ['信息太多不知信谁', '看完就忘用不上', '想要能照做的步骤', '怕被标题党带偏'], crowds: ['普通读者', '通勤族', '好奇宝宝'], angles: ['现象解读', '避坑指南', '实用清单', '冷知识科普'], tone: '口语化、数据+观点+可操作建议' },
};
function profile(field) { return PROFILES[field] ?? PROFILES._default }
function norm(field) { return String(field || '').trim() || '综合' }

export function generateTopics({ field = '综合', theme = '', count = 8 } = {}) {
  const f = norm(field), p = profile(f)
  const n = Math.max(1, Math.min(20, Number(count) || 8))
  const themes = theme ? [theme] : p.angles
  const out = []
  for (let i = 0; i < n; i++) {
    const ang = themes[i % themes.length]
    const pain = p.pains[i % p.pains.length]
    const crowd = p.crowds[i % p.crowds.length]
    out.push({
      title: `${ang}：${pain}？看完这篇你自己判断`,
      angle: ang, audience: crowd, pain,
      hook: `开头直接抛「${pain}」，再用 3 个真实信息点拆开讲，结尾给一个能马上照做的动作`,
    })
  }
  return { ok: true, field: f, count: n, topics: out }
}

export function buildOutline({ title = '', field = '综合', keyPoints = [] } = {}) {
  const f = norm(field), p = profile(f)
  const points = Array.isArray(keyPoints) && keyPoints.length ? keyPoints.slice(0, 8) : p.angles.slice(0, 4)
  return {
    ok: true, title,
    hook: '前 3 行直接抛数据或痛点，别铺垫；让读者 10 秒内对号入座',
    sections: points.map((k, i) => ({ heading: `${i + 1}、${k}`, guide: `围绕「${k}」展开：给 1 个真实信息点 + 一句观点 + 一个可照做的动作，200 字以内` })),
    ending: '总结核心判断 + 一句互动提问（评论区聊聊），别用问号做标题党',
    imagePlan: '事实类用真实合法配图，玄学星座类可用自生成图；每张图放在对应段落后，不要堆在开头',
    words: '600-1200 字',
  }
}

export function revisionChecklist({ focus = [] } = {}) {
  const all = {
    标题: ['含数字/痛点/悬念', '不超过 30 字', '无绝对化用语（最/第一/100%/稳赚）', '蹭到当下热点关键词'],
    开头: ['前 3 行抛数据或痛点', '10 秒内能对号入座', '有「你」拉近距离'],
    结构: ['小标题分段', '每段一个观点', '数据或案例支撑', '结尾有互动引导'],
    语言表达: ['口语化像聊天', '少堆术语', '短句为主', '无错别字病句'],
    内容深度: ['观点有逻辑支撑', '有可操作方法', '数据有权威出处'],
    合规风险: ['无具体个股买卖推荐', '不承诺收益', '不制造恐慌', '文末有风险提示', '无绝对化夸张标题'],
  }
  const keys = Array.isArray(focus) && focus.length ? focus.filter(k => all[k]) : Object.keys(all)
  return { ok: true, checklist: keys.map(k => ({ area: k, items: all[k] })) }
}

/** 配图策略：事实类 → 网上找合法图；玄学/星座/情感类 → 自生成图 */
export function imageStrategy({ field = '综合', title = '' } = {}) {
  const f = norm(field)
  const GENERATE = ['星座', '情感', '玄学', '塔罗', '运势']
  const isGenerate = GENERATE.some(k => f.includes(k) || title.includes(k))
  return {
    ok: true,
    mode: isGenerate ? 'generate' : 'search',
    field: f,
    reason: isGenerate ? '玄学/星座/情感类，与真实事件无关，可用豆包/MiniMax 自生成图' : '事实类内容，须用真实合法配图（头条图库/免费正版图库），不生成',
    policy: isGenerate
      ? '用 doubao_paint 或 minimax 生图，图上文字要逐字写准；生成后检查是否有水印/错字'
      : '优先头条自带「免费正版图片」库，或明确可商用的免费图库；保留来源，不搬运他人图表',
    placement: '每张图插在对应段落后，按顺序分散；不要全部堆在开头或结尾',
  }
}
