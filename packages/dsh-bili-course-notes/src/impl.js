/**
 * 主流程（每次 tick 由 lib/index.js 动态载入，因此这里必须是无状态的）。
 *
 * tick    ：观察前台窗口 → B 站视频识别 → 稳定性去抖 → 静默去重 → 触发处理
 * process ：① dsh-video-coursemap 做学科分类 + 知识地图（旧学科更新 / 新学科建手册）
 *           ② 抓取视频简介 / 字幕 / 弹幕 / 评论
 *           ③ LLM 生成结构化知识总结
 *           ④ 写 Markdown + Word
 *           ⑤ dsh-memory-evolve 写项目长期记忆
 *           ⑥ 把 Word 投递到结算对话（文件卡片 + 一条说明）
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const SUMMARY_DIR = '知识总结'

function normalizeTitle(text) {
  return String(text || '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
}

/** 两条标题是不是同一个视频（去标点后互相包含即认为是）。 */
function sameVideo(a, b) {
  const na = normalizeTitle(a)
  const nb = normalizeTitle(b)
  if (!na || !nb) return false
  return na === nb || na.includes(nb) || nb.includes(na)
}

function coursemapStatePath(config) {
  return join(config.coursemapOutputDir, '.state', 'state.json')
}

/** 读 dsh-video-coursemap 的状态（它把学科/视频/去重表都存在这里）。 */
function readCoursemapState(runtime) {
  const candidates = [
    coursemapStatePath(runtime.config),
    join(homedir(), '课程知识地图', '.state', 'state.json'),
  ]
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(readFileSync(candidate, 'utf8'))
      if (parsed && typeof parsed === 'object') return parsed
    } catch { /* 试下一个 */ }
  }
  return { subjects: {} }
}

/**
 * 功能一（定时观察）+ 静默去重。
 */
export async function tick(runtime) {
  const { config, log } = runtime
  if (!config.enabled) return
  const store = await runtime.load('store.js')
  const observe = await runtime.load('observe.js')

  const state = store.loadState(config)
  const foreground = await observe.readForeground(runtime)
  if (!foreground) {
    log('读取前台窗口失败（powershell 不可用？）')
    return
  }
  const changed = state.lastObserved.title !== foreground.title || state.lastObserved.proc !== foreground.proc
  state.lastObserved = { title: foreground.title, proc: foreground.proc, at: Date.now() }

  const parsed = observe.parseForeground(foreground, config)
  if (!parsed.ok) {
    // 非 B 站 / 非视频页：保持静默，只在窗口变化时落盘（不刷日志）
    if (changed && state.pending) {
      state.pending = null
      store.saveState(config, state)
    } else if (changed) {
      store.saveState(config, state)
    }
    return
  }

  const title = parsed.title
  if (Object.hasOwn(state.seen, title)) {
    if (state.pending) {
      state.pending = null
      store.saveState(config, state)
    }
    return // 已处理过：静默
  }

  if (!state.pending || state.pending.title !== title) {
    state.pending = { title, count: 1 }
  } else {
    state.pending.count = (state.pending.count || 1) + 1
  }
  if (state.pending.count < config.stablePolls) {
    store.saveState(config, state)
    return
  }
  state.pending = null
  store.saveState(config, state)
  log('检测到新的 B 站课程视频：' + title)
  await processVideo(runtime, { title, source: 'auto' })
}

/**
 * 立即扫描一次（工具 / HTTP 入口）。
 * @param {object} runtime
 * @param {{title?: string, force?: boolean}} options
 * @returns {Promise<{ok: boolean, message: string, docx: string}>}
 */
export async function scan(runtime, options) {
  const { config } = runtime
  if (!config.enabled) return { ok: false, message: '应用已停用（config.enabled=false）', docx: '' }
  const title = options && options.title ? String(options.title).trim() : ''
  if (title) {
    return await processVideo(runtime, { title, force: Boolean(options && options.force), source: 'manual' })
  }
  const observe = await runtime.load('observe.js')
  const foreground = await observe.readForeground(runtime)
  if (!foreground) return { ok: false, message: '无法读取当前前台窗口', docx: '' }
  const parsed = observe.parseForeground(foreground, config)
  if (!parsed.ok) {
    return { ok: false, message: parsed.reason + '（窗口标题：' + foreground.title + '）', docx: '' }
  }
  return await processVideo(runtime, { title: parsed.title, force: false, source: 'manual' })
}

/** 应用状态（工具 bili_notes_status 与 HTTP GET /status 共用）。 */
export async function status(runtime) {
  const { config } = runtime
  const store = await runtime.load('store.js')
  const state = store.loadState(config)
  const counters = new Map()
  for (const video of state.videos) {
    const key = video.subject || '未分类'
    counters.set(key, (counters.get(key) || 0) + 1)
  }
  const subjects = [...counters.entries()].map(([subject, videos]) => ({ subject, videos }))
  const map = readCoursemapState(runtime)
  const mapLines = Object.entries(map.subjects || {}).map(([subject, data]) => {
    const count = data && Array.isArray(data.videos) ? data.videos.length : 0
    return '  · ' + subject + '（' + count + ' 个视频）'
  })
  const message = [
    'B 站课程实时总结与知识笔记：',
    '- 定时观察：' + (config.enabled ? '开启' : '已停用') + '（每 ' + config.pollIntervalMs + 'ms 读一次前台窗口）',
    '- 输出目录：' + config.outputDir,
    '- 已总结视频：' + state.videos.length + ' 个',
    '- 最近观察：' + (state.lastObserved.title || '（无）') + (state.lastObserved.proc ? '（' + state.lastObserved.proc + '）' : ''),
    '- 最近生成的 Word：' + (state.lastDocx || '（无）'),
    '- 本应用学科分布：' + (subjects.length ? subjects.map((item) => item.subject + '×' + item.videos).join('，') : '（暂无）'),
    '- 知识地图（dsh-video-coursemap）：' + (mapLines.length ? '' : '（暂无学科）'),
    ...mapLines,
  ].join('\n')
  return {
    ok: true,
    message,
    enabled: config.enabled,
    outputDir: config.outputDir,
    processed: state.videos.length,
    lastObserved: state.lastObserved.title || '',
    lastDocx: state.lastDocx || '',
    subjects,
  }
}

/**
 * 处理一个视频：分类 → 抓取 → 总结 → Word → 记忆 → 投递。
 * @returns {Promise<{ok: boolean, message: string, docx: string}>}
 */
async function processVideo(runtime, input) {
  const { config, log } = runtime
  const title = String(input.title || '').trim()
  if (!title) return { ok: false, message: '缺少视频标题', docx: '' }

  const store = await runtime.load('store.js')
  const state = store.loadState(config)
  if (!input.force && Object.hasOwn(state.seen, title)) {
    return { ok: true, message: '「' + title + '」已处理过，保持静默（不重复生成）', docx: '' }
  }
  const startedAt = Date.now()
  log('开始处理：' + JSON.stringify(title))

  // ① 学科分类 + 知识地图（交给 dsh-video-coursemap）
  const map = await ensureKnowledgeMap(runtime, title)
  if (map.skipped) {
    store.markSeen(state, title)
    store.saveState(config, state)
    log('跳过：' + map.reason)
    return { ok: true, message: '「' + title + '」' + map.reason + '，已静默跳过', docx: '' }
  }

  // ② 抓取 B 站素材
  const bili = await runtime.load('bili.js')
  let content = null
  if (config.fetchContent) {
    try {
      content = await bili.fetchBiliContent(title, config)
      log('抓取完成：bvid=' + ((content && content.bvid) || '无')
        + ' 弹幕=' + ((content && content.danmaku.length) || 0)
        + ' 评论=' + ((content && content.comments.length) || 0)
        + ' 字幕=' + ((content && content.transcript.length) || 0))
    } catch (error) {
      log('B 站抓取失败，降级为仅标题总结：' + (error && error.message ? error.message : String(error)))
    }
  }

  // ③ 学科：优先用知识地图引擎的判定，缺失时自己做兜底分类
  const llm = await runtime.load('llm.js')
  const keywords = []
  const pushKeyword = (value) => {
    const text = String(value || '').trim()
    if (text && keywords.length < 8 && !keywords.includes(text)) keywords.push(text)
  }
  for (const tag of ((content && content.tags) || [])) pushKeyword(tag)
  for (const keyword of (map.keywords || [])) pushKeyword(keyword)

  let subject = map.subject
  let subjectIsNew = Boolean(map.subjectIsNew)
  if (!subject) {
    const fallback = await llm.classify(runtime.ctx, config, { title, subjects: [] })
    if (fallback && !fallback.isCourse) {
      store.markSeen(state, title)
      store.saveState(config, state)
      log('兜底分类判定为非课程，跳过：' + title)
      return { ok: true, message: '「' + title + '」被判定为非课程内容，已静默跳过', docx: '' }
    }
    subject = fallback ? fallback.subject : '未分类'
    subjectIsNew = true
    for (const keyword of ((fallback && fallback.keywords) || [])) pushKeyword(keyword)
  }

  // ④ LLM 结构化总结
  const data = await llm.summarize(runtime.ctx, config, { title, subject, keywords, content })

  // ⑤ 写 Markdown + Word
  const render = await runtime.load('render.js')
  const docx = await runtime.load('docx.js')
  const subjectDir = join(config.outputDir, SUMMARY_DIR, render.safeFileName(subject, 40))
  store.ensureDir(subjectDir)
  const stamp = render.formatTime(Date.now()).slice(0, 10)
  const baseName = stamp + '_' + render.safeFileName(title, 60)
  const mdPath = join(subjectDir, baseName + '.md')
  const docxPath = join(subjectDir, baseName + '.docx')
  const markdown = render.summaryMarkdown({
    title,
    subject,
    subjectIsNew,
    keywords,
    content,
    data,
    mapInfo: map.ok ? { manualPath: map.manualPath, videoIndex: map.videoIndex } : null,
    at: Date.now(),
  })
  writeFileSync(mdPath, markdown, 'utf8')
  docx.toDocx(runtime, mdPath, docxPath, title + ' · 知识总结')

  // ⑥ 记录 + 索引
  const record = {
    title,
    subject,
    bvid: (content && content.bvid) || '',
    url: (content && content.url) || '',
    at: Date.now(),
    docx: docxPath,
    md: mdPath,
    points: data.points.length,
    danmaku: (content && content.danmaku.length) || 0,
    comments: (content && content.comments.length) || 0,
  }
  state.videos = state.videos.filter((item) => !sameVideo(item.title, title))
  state.videos.push(record)
  state.lastDocx = docxPath
  store.markSeen(state, title)
  store.saveState(config, state)
  await regenerateIndex(runtime, store, render, docx, state)

  // ⑦ 长期记忆（dsh-memory-evolve）
  const deliver = await runtime.load('deliver.js')
  const agent = deliver.pickAgent(runtime)
  const memory = await runtime.load('memory.js')
  const pointTitles = data.points.slice(0, 3).map((point) => point.title).join('、')
  const projectEntry = 'B站课程《' + title + '》（学科：' + subject + '）已生成知识总结：'
    + pointTitles + ' 等 ' + data.points.length + ' 个知识点；文档 ' + docxPath
  const dailyEntry = 'B站课程《' + title + '》→《' + subject + '》：' + data.points.length + ' 个知识点，已生成 Word 总结'
  const memoryResult = config.memoryEnabled
    ? await memory.remember(runtime, { agent, projectEntry, dailyEntry })
    : { ok: false, reason: 'memoryEnabled=false' }
  if (!memoryResult.ok) log('记忆写入跳过：' + memoryResult.reason)

  // ⑧ 投递到对话
  const files = [{ path: docxPath, description: '《' + subject + '》' + title + ' · 知识总结（Word）' }]
  if (map.ok && map.manualPath && existsSync(map.manualPath)) {
    files.push({ path: map.manualPath, description: '《' + subject + '》学习手册（知识地图，第 ' + map.videoIndex + ' 个视频）' })
  }
  const notice = [
    '【B站课程笔记】已生成知识总结：' + title,
    '- 学科：' + subject + (subjectIsNew ? '（新建学科）' : '（已更新既有学科）'),
    '- 知识点 ' + data.points.length + ' 条 · 弹幕热点 ' + data.danmaku.length + ' 条 · 评论补充 ' + data.comments.length + ' 条',
    '- Word：' + docxPath,
    map.ok ? '- 知识地图：' + map.manualPath + '（第 ' + map.videoIndex + ' 个视频）' : '',
    memoryResult.ok ? '- 已写入项目长期记忆（dsh-memory-evolve）' : '',
  ].filter(Boolean).join('\n')
  const delivered = config.deliverToChat
    ? deliver.deliver(runtime, { agent, files, notice })
    : { ok: false, reason: 'deliverToChat=false' }
  if (!delivered.ok) log('投递跳过：' + delivered.reason)

  const cost = Math.round((Date.now() - startedAt) / 1000)
  log('处理完成：' + title + '，用时 ' + cost + 's，文档 ' + docxPath)
  return {
    ok: true,
    docx: docxPath,
    message: '已为「' + title + '」生成《' + subject + '》知识总结（' + data.points.length + ' 个知识点，用时 '
      + cost + 's）：' + docxPath + (delivered.ok ? '\n已投递到对话（' + (delivered.sessionId || '当前会话') + '）' : '\n投递到对话失败：' + delivered.reason)
      + (memoryResult.ok ? '\n已写入项目长期记忆' : '\n记忆未写入：' + memoryResult.reason),
  }
}

/**
 * 功能二：调用 dsh-video-coursemap 做学科分类与知识地图更新。
 * 旧学科 → 追加到已有学习手册；新学科 → 新建学习手册。
 * 它判定为非课程时不写任何东西，这里返回 skipped，调用方静默退出。
 */
async function ensureKnowledgeMap(runtime, title) {
  const { config, log } = runtime
  const result = {
    ok: false, skipped: false, reason: '', subject: null, subjectIsNew: false,
    keywords: [], videoIndex: 0, manualPath: '', videoTitle: '',
  }
  const tools = runtime.ctx && runtime.ctx.tools
  const definition = tools && typeof tools.get === 'function' ? tools.get('course_map_scan') : null
  if (!definition || typeof definition.execute !== 'function') {
    result.reason = 'dsh-video-coursemap 未安装或未启用，跳过知识地图'
    log(result.reason)
    return result
  }
  const before = readCoursemapState(runtime)
  try {
    const outcome = await definition.execute({ title }, {})
    log('course_map_scan：' + JSON.stringify(outcome))
    if (outcome && outcome.ok === false) {
      result.reason = '知识地图引擎返回失败：' + (outcome.message || '未知原因')
      log(result.reason)
      return result
    }
  } catch (error) {
    result.reason = '调用 dsh-video-coursemap 失败：' + (error && error.message ? error.message : String(error))
    log(result.reason)
    return result
  }
  const after = readCoursemapState(runtime)
  const subjects = after.subjects || {}
  // 先按标题相似度找；找不到再按 videos 数量增量定位（引擎可能改写标题）
  for (const [subject, data] of Object.entries(subjects)) {
    const videos = (data && Array.isArray(data.videos)) ? data.videos : []
    for (let index = 0; index < videos.length; index++) {
      if (!sameVideo(videos[index], title)) continue
      result.ok = true
      result.subject = subject
      result.videoTitle = videos[index]
      result.videoIndex = index + 1
      result.subjectIsNew = !(before.subjects && before.subjects[subject])
      result.manualPath = join(config.coursemapOutputDir, subject, '学习手册.docx')
      result.keywords = (data && data.keywords) || []
      return result
    }
  }
  let grew = null
  for (const [subject, data] of Object.entries(subjects)) {
    const videos = (data && Array.isArray(data.videos)) ? data.videos : []
    const previous = (before.subjects && before.subjects[subject] && before.subjects[subject].videos) || []
    if (videos.length > previous.length) {
      grew = { subject, videoTitle: videos[videos.length - 1], index: videos.length }
    }
  }
  if (grew) {
    result.ok = true
    result.subject = grew.subject
    result.videoTitle = grew.videoTitle
    result.videoIndex = grew.index
    result.subjectIsNew = !(before.subjects && before.subjects[grew.subject])
    result.manualPath = join(config.coursemapOutputDir, grew.subject, '学习手册.docx')
    return result
  }
  result.skipped = true
  result.reason = '被 dsh-video-coursemap 判定为非课程内容'
  return result
}

async function regenerateIndex(runtime, store, render, docx, state) {
  const { config, log } = runtime
  try {
    const dir = join(config.outputDir, SUMMARY_DIR)
    store.ensureDir(dir)
    const mdPath = join(dir, '索引.md')
    const docxPath = join(dir, '知识笔记索引.docx')
    writeFileSync(mdPath, render.indexMarkdown(state.videos, Date.now()), 'utf8')
    docx.toDocx(runtime, mdPath, docxPath, 'B站课程知识笔记索引')
  } catch (error) {
    log('索引生成失败（不影响主流程）：' + (error && error.message ? error.message : String(error)))
  }
}
