/**
 * LLM 调用与两个提示词（学科兜底分类 / 视频知识总结）。
 *
 * 模型选择与 dsh-video-coursemap 保持同一套回退顺序：显式配置 → 当前会话
 * 默认模型 → 第一个可用 provider → deepseek-official。这样应用在默认环境
 * 下不需要任何额外配置。
 *
 * 总结一律要求模型只返回一个 JSON 对象（而不是 Markdown），页面结构、知识
 * 地图、表格全部由 render.js 确定性拼装 —— 模型只负责「内容」，不负责排版，
 * 输出更稳定，也不容易被 Markdown 语法细节搞崩。
 */

import { randomUUID } from 'node:crypto'

function parseJson(text) {
  if (!text) return null
  const raw = String(text).trim()
  try {
    return JSON.parse(raw)
  } catch { /* 继续尝试 */ }
  const fence = raw.match(/\x60\x60\x60(?:json)?\s*([\s\S]*?)\x60\x60\x60/)
  if (fence) {
    try {
      return JSON.parse(fence[1].trim())
    } catch { /* 继续尝试 */ }
  }
  const object = raw.match(/\{[\s\S]*\}/)
  if (!object) return null
  try {
    return JSON.parse(object[0])
  } catch { /* 尝试修复 */ }
  try {
    const fixed = object[0]
      .replace(/,\s*([}\]])/g, '$1')
      .replace(/([{,]\s*)([A-Za-z_][A-Za-z0-9_]*)(\s*:)/g, '$1"$2"$3')
      .replace(/:\s*'([^']*)'/g, ':"$1"')
    return JSON.parse(fixed)
  } catch {
    return null
  }
}

export function resolveModel(ctx, config) {
  if (config.provider && config.model) return { provider: config.provider, model: config.model }
  try {
    const selection = ctx.get?.('agentDefaultModel')?.currentSelection?.()
    if (selection && typeof selection.provider === 'string' && typeof selection.model === 'string') {
      return { provider: selection.provider, model: selection.model }
    }
  } catch { /* 忽略 */ }
  try {
    const providers = ctx.llm?.listProviders?.() ?? []
    for (const provider of providers) {
      const model = (provider.models && provider.models[0] && provider.models[0].id) || provider.defaultModel || provider.model
      if (provider.id && model) return { provider: provider.id, model }
    }
  } catch { /* 忽略 */ }
  return { provider: 'deepseek-official', model: 'deepseek-v4-pro' }
}

async function callLlm(ctx, config, options) {
  const model = resolveModel(ctx, config)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('dsh-bili-course-notes: LLM 调用超时')), 180000)
  try {
    const stream = ctx.llm.stream({
      provider: model.provider,
      model: model.model,
      system: options.system,
      messages: [{ role: 'user', id: randomUUID(), content: [{ type: 'text', text: options.user }] }],
      maxTokens: options.maxTokens ?? config.maxTokens,
      signal: controller.signal,
    })
    let text = ''
    for await (const chunk of stream) {
      if (chunk && chunk.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
    }
    return text
  } finally {
    clearTimeout(timer)
  }
}

const JSON_ONLY = '只返回一个合法 JSON 对象：不要解释文字，不要 markdown 代码块，不要尾逗号。'

/**
 * 学科兜底分类（dsh-video-coursemap 不可用时使用）。
 * @returns {Promise<{isCourse: boolean, subject: string, keywords: string[], reason: string} | null>}
 */
export async function classify(ctx, config, { title, subjects }) {
  const existing = Array.isArray(subjects) ? subjects : []
  const user = [
    '浏览器当前标题：' + JSON.stringify(title),
    '已有学科列表：' + JSON.stringify(existing),
    '',
    '判断这是不是一个值得整理成知识地图的视频课程，并归类到学科。',
    '格式：{"isCourse":true,"subject":"学科名","keywords":["关键词1","关键词2"],"reason":"一句话理由"}',
    '规则：',
    '- isCourse=true：课程、教程、教学、科普、纪录片、开箱测评、知识分享、技能讲解、历史/文化/科技解读。',
    '- isCourse=false：纯音乐、搞笑段子、无解说游戏实况、直播聊天、新闻播报、普通网页、社交页、邮箱、工作软件。',
    '- 命中已有学科时必须原样使用列表里的名字；否则给一个简洁的新学科名（中文，不超过 8 字）。',
    '- keywords 3~6 个核心知识点关键词。',
    JSON_ONLY,
  ].join('\n')
  let text = await callLlm(ctx, config, { system: '你是视频内容分类助手，判断标题的知识价值并归类学科。', user, maxTokens: 700 })
  let parsed = parseJson(text)
  if (!parsed) {
    text = await callLlm(ctx, config, {
      system: '你是视频内容分类助手，判断标题的知识价值并归类学科。',
      user: user + '\n\n（上一次回复无法解析。请严格只输出一个 JSON 对象本身。）',
      maxTokens: 700,
    })
    parsed = parseJson(text)
  }
  if (!parsed) return null
  return {
    isCourse: parsed.isCourse !== false,
    subject: String(parsed.subject || '未分类').trim() || '未分类',
    keywords: (Array.isArray(parsed.keywords) ? parsed.keywords : []).map((k) => String(k).trim()).filter(Boolean).slice(0, 8),
    reason: String(parsed.reason || '').trim(),
  }
}

function textOf(value, max) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max)
}

function listOf(value, maxItems, maxLen) {
  if (!Array.isArray(value)) return []
  return value.map((item) => textOf(item, maxLen)).filter(Boolean).slice(0, maxItems)
}

function normalizeSummary(parsed) {
  const points = []
  const rawPoints = Array.isArray(parsed.points) ? parsed.points : []
  for (const point of rawPoints) {
    if (!point) continue
    if (typeof point === 'string') {
      const title = textOf(point, 40)
      if (title) points.push({ title, details: [], tip: '' })
      continue
    }
    const title = textOf(point.title ?? point.name ?? point.topic, 40)
    if (!title) continue
    points.push({
      title,
      details: listOf(point.details ?? point.points ?? point.items, 5, 80),
      tip: textOf(point.tip ?? point.note ?? '', 80),
    })
    if (points.length >= 12) break
  }
  return {
    summary: textOf(parsed.summary ?? parsed.overview ?? parsed.oneLine, 160),
    points,
    danmaku: listOf(parsed.danmaku ?? parsed.danmakuInsights, 6, 90),
    comments: listOf(parsed.comments ?? parsed.commentInsights, 6, 90),
    questions: listOf(parsed.questions ?? parsed.quiz, 6, 120),
    next: listOf(parsed.next ?? parsed.nextSteps, 5, 90),
  }
}

/**
 * 结合视频内容 / 弹幕 / 评论做知识总结，返回结构化数据（排版交给 render.js）。
 * @returns {Promise<object>} 归一化后的总结数据。
 */
export async function summarize(ctx, config, { title, subject, keywords, content }) {
  const parts = []
  if (content) {
    if (content.desc) parts.push('【视频简介】\n' + String(content.desc).slice(0, 900))
    if (content.tags && content.tags.length) parts.push('【视频标签】\n' + content.tags.join('、'))
    if (content.transcript) parts.push('【字幕/讲解文本（节选）】\n' + String(content.transcript).slice(0, 1800))
    if (content.danmaku && content.danmaku.length) {
      parts.push('【弹幕（共抓到 ' + content.danmaku.length + ' 条，节选）】\n' + content.danmaku.slice(0, 120).join('\n'))
    }
    if (content.comments && content.comments.length) {
      parts.push('【评论区热评（节选 ' + content.comments.length + ' 条）】\n' + content.comments.slice(0, 20).join('\n'))
    }
  }
  const sourceBlock = parts.length ? '\n\n已抓取到的真实材料（务必基于它们，不要凭空编造）：\n\n' + parts.join('\n\n') : ''
  const user = [
    '视频标题：' + title,
    '学科：' + subject,
    '关键词：' + (keywords && keywords.length ? keywords.join('、') : '（未提供）') + sourceBlock,
    '',
    '请把这个视频整理成一份可以复习的知识总结。' + JSON_ONLY,
    '格式：',
    '{"summary":"一句话讲清这个视频在讲什么（不超过 60 字）",',
    ' "points":[{"title":"知识点标题（不超过 12 字）","details":["要点1","要点2"],"tip":"易错点或记忆提示（可为空字符串）"}],',
    ' "danmaku":["弹幕里反复问/反复讨论的点"],',
    ' "comments":["评论区里补充的、纠错的或争议的观点"],',
    ' "questions":["学完之后可以用来检验自己的问题"],',
    ' "next":["接着往下学的建议"]}',
    '要求：',
    '- points 6~12 条，每条 details 2~4 个要点；知识点要有层级感，从概念到细节。',
    '- danmaku 3~6 条：观众在哪些地方卡住了、哪里刷"没懂"、哪里在补充背景。',
    '- comments 2~5 条：只写评论区真正出现的观点，没有就返回空数组。',
    '- questions 3~5 条，next 2~4 条。',
    '- 全部用中文；所有字符串里不要出现换行符。',
    content ? '- 有真实材料时优先使用材料；材料缺口处可以合理补充通用知识，但不要编造视频里没说的结论。' : '- 没有抓到真实材料，请基于标题与关键词做通用、稳妥的推断。',
  ].join('\n')
  let text = await callLlm(ctx, config, {
    system: '你是学习笔记整理专家，擅长从课程视频的简介、字幕、弹幕和评论里提炼可复习的知识结构。',
    user,
    maxTokens: Math.max(config.maxTokens, 3000),
  })
  let parsed = parseJson(text)
  if (!parsed) {
    text = await callLlm(ctx, config, {
      system: '你是学习笔记整理专家，擅长从课程视频的简介、字幕、弹幕和评论里提炼可复习的知识结构。',
      user: user + '\n\n（上一次回复无法解析。请严格只输出一个 JSON 对象本身，不要任何解释文字。）',
      maxTokens: Math.max(config.maxTokens, 3000),
    })
    parsed = parseJson(text)
  }
  if (!parsed) throw new Error('LLM 未返回可解析的 JSON 总结')
  const normalized = normalizeSummary(parsed)
  if (!normalized.points.length) throw new Error('LLM 返回的知识点为空')
  return normalized
}
