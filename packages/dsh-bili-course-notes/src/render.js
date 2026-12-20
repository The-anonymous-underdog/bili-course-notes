/**
 * Markdown 渲染：把结构化数据拼成可读、可转 Word 的文档。
 *
 * 两条原则：
 *   1. 模型只给内容，排版全部在这里确定性生成 —— 换模型也不会排版崩坏；
 *   2. mindmap 节点文字必须清洗（去掉括号等 Mermaid 特殊字符），否则
 *      Mermaid 解析失败、Word 里就只剩一段代码。
 */

const FENCE = '\x60\x60\x60'

/**
 * 清洗 Mermaid mindmap 节点文字：去掉会破坏语法的字符，超长时在标点处截断
 * 并补省略号（直接 slice 会把词语拦腰砍断，Word 大纲里看起来像错字）。
 */
export function mermaidSafe(text, max = 36) {
  const raw = String(text || '')
    .replace(/[()\[\]{}|<>'"\x60\\/]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (raw.length <= max) return raw
  const head = raw.slice(0, max - 1)
  let cut = -1
  for (const mark of ['，', '、', '：', '；', ',', ';', ' ']) {
    cut = Math.max(cut, head.lastIndexOf(mark))
  }
  const base = cut > Math.floor(max * 0.55) ? head.slice(0, cut) : head
  return base + '…'
}

function pad(n) {
  return String(n).padStart(2, '0')
}

export function formatDuration(seconds) {
  const total = Number(seconds) || 0
  if (total <= 0) return ''
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  return h > 0 ? h + ':' + pad(m) + ':' + pad(s) : m + ':' + pad(s)
}

export function formatNumber(value) {
  const n = Number(value) || 0
  if (n >= 10000) return (n / 10000).toFixed(1) + ' 万'
  return String(n)
}

export function formatTime(timestamp) {
  const date = timestamp ? new Date(timestamp) : new Date()
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate())
    + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes())
}

/** 文件系统安全的名字（Windows 保留字符全部替换掉）。 */
export function safeFileName(text, max = 60) {
  return String(text || '')
    .replace(/[\\/:*?"<>|\r\n\t]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max) || '未命名'
}

function mindmap(lines, root, branches) {
  lines.push(FENCE + 'mermaid')
  lines.push('mindmap')
  lines.push('  root((' + mermaidSafe(root, 34) + '))')
  for (const branch of branches) {
    lines.push('    ' + mermaidSafe(branch.title, 26))
    for (const detail of branch.details || []) lines.push('      ' + mermaidSafe(detail, 30))
  }
  lines.push(FENCE)
}

/**
 * 单个视频的知识总结文档。
 * @param {object} input
 * @param {string} input.title 视频标题
 * @param {string} input.subject 学科
 * @param {boolean} input.subjectIsNew 是否新建学科
 * @param {string[]} input.keywords 关键词
 * @param {object|null} input.content B 站抓取结果
 * @param {object} input.data LLM 结构化总结
 * @param {object} input.mapInfo 知识地图信息 { manualPath, videoIndex, subjectVideoCount }
 * @param {number} input.at 生成时间
 */
export function summaryMarkdown(input) {
  const { title, subject, subjectIsNew, keywords, content, data, mapInfo, at } = input
  const lines = []
  const info = content || {}

  lines.push('# 《' + title + '》· 知识总结')
  lines.push('')
  if (data.summary) {
    lines.push('> ' + data.summary)
    lines.push('')
  }

  // ---- 一、视频信息 ----
  lines.push('## 一、视频信息')
  lines.push('')
  lines.push('| 项目 | 内容 |')
  lines.push('| --- | --- |')
  lines.push('| 学科 | ' + subject + (subjectIsNew ? '（新建学科）' : '（已有学科，已更新）') + ' |')
  if (info.owner) lines.push('| UP 主 | ' + info.owner + ' |')
  if (info.duration) lines.push('| 时长 | ' + formatDuration(info.duration) + ' |')
  if (info.stat && (info.stat.view || info.stat.danmaku)) {
    lines.push('| 播放 / 弹幕 | ' + formatNumber(info.stat.view) + ' / ' + formatNumber(info.stat.danmaku) + ' |')
  }
  if (info.zone) lines.push('| 分区 | ' + info.zone + ' |')
  if (info.url) lines.push('| 视频链接 | ' + info.url + ' |')
  if (keywords && keywords.length) lines.push('| 关键词 | ' + keywords.join('、') + ' |')
  lines.push('| 抓取素材 | 弹幕 ' + ((info.danmaku && info.danmaku.length) || 0) + ' 条 · 评论 '
    + ((info.comments && info.comments.length) || 0) + ' 条 · 字幕 '
    + (info.transcript ? info.transcript.length + ' 字' : '无') + ' |')
  if (mapInfo && mapInfo.manualPath) {
    lines.push('| 知识地图 | ' + (subjectIsNew ? '已新建《' : '已更新《') + subject + ' 学习手册》第 '
      + mapInfo.videoIndex + ' 个视频 |')
  }
  lines.push('| 生成时间 | ' + formatTime(at) + ' |')
  lines.push('')

  // ---- 二、知识地图 ----
  lines.push('## 二、知识地图')
  lines.push('')
  mindmap(lines, title, data.points)
  lines.push('')

  // ---- 三、核心知识点 ----
  lines.push('## 三、核心知识点')
  lines.push('')
  data.points.forEach((point, index) => {
    lines.push('### ' + (index + 1) + '. ' + point.title)
    lines.push('')
    for (const detail of point.details) lines.push('- ' + detail)
    if (point.tip) {
      lines.push('')
      lines.push('> 提示：' + point.tip)
    }
    lines.push('')
  })

  // ---- 四、弹幕 ----
  if (data.danmaku.length) {
    lines.push('## 四、弹幕里的疑问与共鸣')
    lines.push('')
    for (const item of data.danmaku) lines.push('- ' + item)
    lines.push('')
  }

  // ---- 五、评论 ----
  if (data.comments.length) {
    lines.push('## 五、评论区的补充与争议')
    lines.push('')
    for (const item of data.comments) lines.push('- ' + item)
    lines.push('')
  }

  // ---- 六、自测 ----
  if (data.questions.length) {
    lines.push('## 六、学完自测')
    lines.push('')
    data.questions.forEach((item, index) => {
      lines.push((index + 1) + '. ' + item)
    })
    lines.push('')
  }

  // ---- 七、下一步 ----
  if (data.next.length) {
    lines.push('## 七、下一步学习建议')
    lines.push('')
    for (const item of data.next) lines.push('- ' + item)
    lines.push('')
  }

  lines.push('---')
  lines.push('')
  lines.push('本文档由「B站课程实时总结与知识笔记」应用自动生成：前台窗口检测 → 学科分类 → '
    + '知识地图 → 视频内容 / 弹幕 / 评论 总结 → Word。')
  lines.push('')
  return lines.join('\n')
}

/** 全部已总结视频的索引文档。 */
export function indexMarkdown(videos, at) {
  const lines = []
  lines.push('# B 站课程知识笔记 · 索引')
  lines.push('')
  lines.push('> 自动生成 · 最后更新 ' + formatTime(at) + ' · 共 ' + videos.length + ' 个视频')
  lines.push('')

  const bySubject = new Map()
  for (const video of videos) {
    const key = video.subject || '未分类'
    if (!bySubject.has(key)) bySubject.set(key, [])
    bySubject.get(key).push(video)
  }

  lines.push('## 学科总览')
  lines.push('')
  const branches = []
  for (const [subject, list] of bySubject) {
    branches.push({ title: subject, details: list.map((video) => video.title) })
  }
  mindmap(lines, '课程知识笔记', branches)
  lines.push('')

  lines.push('## 学科与视频')
  lines.push('')
  for (const [subject, list] of bySubject) {
    lines.push('### ' + subject + '（' + list.length + ' 个视频）')
    lines.push('')
    for (const video of list) {
      lines.push('- ' + video.title + ' — ' + formatTime(video.at) + (video.docx ? ' — ' + video.docx : ''))
    }
    lines.push('')
  }
  return lines.join('\n')
}
