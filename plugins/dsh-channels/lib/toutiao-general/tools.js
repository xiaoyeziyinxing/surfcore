/**
 * lib/toutiao-general/tools.js —— 通用头条工具注册
 *   toutiao_topics       通用选题（不限领域）
 *   toutiao_outline      写作蓝图
 *   toutiao_checklist    改稿检查清单
 *   toutiao_image_plan   配图策略与生图提示
 *   toutiao_publish      一键发布（文章，带图分散插入、防重复）
 * 开关：channels.json 的 toutiaoGeneral.enabled（默认开）
 * 本文件不用 && / || / ??。
 */
import { generateTopics, buildOutline, revisionChecklist, imageStrategy } from './content-tools.mjs';
import { prepareImages, generationPrompt } from './images.mjs';
import { publishArticle } from './publish.mjs';

const TEXT = (t) => [{ type: 'text', text: String(t) }];
function errText(e) { return e && e.message ? String(e.message) : String(e); }

export function registerGeneralTools(ctx) {
  const registered = [];
  const errors = [];
  if (!ctx || !ctx.tools || typeof ctx.tools.register !== 'function') {
    return { ok: false, registered, errors: ['ctx.tools.register 不可用'] };
  }
  const reg = (spec) => {
    try { ctx.tools.register(spec); registered.push(spec.name); }
    catch (e) { errors.push(spec.name + ': ' + errText(e)); }
  };
  const tool = (name, description, parameters, execute) => ({
    name, description, parameters,
    output: { schema: { type: 'object', additionalProperties: true } },
    isConcurrencySafe: true,
    async execute(args) {
      try { return await execute(args || {}); }
      catch (e) { return { ok: false, error: errText(e) }; }
    },
  });

  reg(tool('toutiao_topics',
    '通用头条爆款选题（不限领域）。输入领域和可选主题，返回带标题/切入角度/目标人群/痛点/钩子思路的选题。领域可填：综合/科技/汽车/母婴/美食/旅行/健康/教育/体育/娱乐/星座/情感/职场等。',
    { type: 'object', properties: {
      field: { type: 'string', description: '领域，默认综合' },
      theme: { type: 'string', description: '可选主题方向' },
      count: { type: 'integer', description: '数量 1-20，默认 8' },
    } },
    (a) => ({ ok: true, result: generateTopics({ field: a.field, theme: a.theme, count: a.count }) })));

  reg(tool('toutiao_outline',
    '通用文章写作蓝图：标题备选、开头钩子、分段结构（每段要点）、结尾互动、配图建议、字数建议。',
    { type: 'object', properties: {
      title: { type: 'string', description: '标题或选题' },
      field: { type: 'string', description: '领域' },
      keyPoints: { type: 'array', items: { type: 'string' }, description: '希望覆盖的核心要点' },
    }, required: ['title'] },
    (a) => ({ ok: true, result: buildOutline({ title: a.title, field: a.field, keyPoints: a.keyPoints }) })));

  reg(tool('toutiao_checklist',
    '通用改稿检查清单：标题/开头/结构/语言/深度/合规，逐项自查。',
    { type: 'object', properties: {
      focus: { type: 'array', items: { type: 'string' }, description: '只查指定方面，留空查全部' },
    } },
    (a) => ({ ok: true, result: revisionChecklist({ focus: a.focus }) })));

  reg(tool('toutiao_image_plan',
    '配图策略：事实类用真实合法图（头条免费正版图库），玄学/星座/情感类可自生成图。返回 mode/reason/policy/placement；generate 模式还会给 doubao_paint 提示词。本地图路径可传入校验并登记防重复。',
    { type: 'object', properties: {
      field: { type: 'string', description: '领域' },
      title: { type: 'string', description: '标题' },
      localImages: { type: 'array', items: { type: 'string' }, description: 'agent 已生成/下载的本地图路径' },
      count: { type: 'integer', description: '生图张数' },
    } },
    (a) => {
      const prep = prepareImages({ field: a.field, title: a.title, localImages: a.localImages, galleryCount: 3 });
      const out = { ...prep };
      if (prep.mode === 'generate' && prep.localUsable.length === 0) {
        out.generationPrompt = generationPrompt({ subject: (a.title || a.field || '星座氛围'), count: a.count || 2 });
      }
      return { ok: true, result: out };
    }));

  reg(tool('toutiao_publish',
    '一键发布头条文章（通用领域）：填标题正文→自动插图（本地已生成的图优先，否则头条免费正版图库按主题找图，分散插在段落后）→预览并发布→确认发布。内置防重复：同一会话同一张本地图只用一次。需要浏览器已登录 mp.toutiao.com。',
    { type: 'object', properties: {
      title: { type: 'string', description: '文章标题（≤30字）' },
      content: { type: 'string', description: '正文纯文本，段落用换行分隔' },
      images: { type: 'array', items: { type: 'string' }, description: '可选：本地图片路径（生图产物）' },
      recommendedCount: { type: 'integer', description: '图库配图数量 1-5，默认 3' },
      autoSubmit: { type: 'boolean', description: '默认 true 自动发布；false 只填充不发布' },
    }, required: ['title', 'content'] },
    (a) => publishArticle({ title: a.title, content: a.content, images: a.images, recommendedCount: a.recommendedCount, autoSubmit: a.autoSubmit })));

  return { ok: errors.length === 0, registered, errors };
}
