/**
 * B 站内容抓取（零依赖，只用 fetch）。
 *
 * 标题 → 搜索反查 → 视频详情 → 弹幕 + 热评 + 字幕（尽力而为，失败静默降级）。
 * 坑位（来自实践）：
 *   - 搜索接口必须带浏览器 UA + Referer，否则返回 -412；
 *   - 先取 /x/frontend/finger/spi 的 buvid3 塞 Cookie，成功率明显更高；
 *   - 匿名评论接口封顶 3 条热评，ps 上限 20；
 *   - 多数视频没有机器字幕，subtitle 为空是常态。
 */

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

let cachedBuvid3 = null

async function getBuvid3() {
  if (cachedBuvid3 !== null) return cachedBuvid3
  try {
    const res = await fetch('https://api.bilibili.com/x/frontend/finger/spi', { headers: { 'User-Agent': UA } })
    const json = await res.json()
    cachedBuvid3 = (json && json.data && json.data.b_3) || ''
  } catch {
    cachedBuvid3 = ''
  }
  return cachedBuvid3
}

async function biliFetch(url, options = {}) {
  const { json = true, timeoutMs = 12000, retries = 2 } = options
  const buvid3 = await getBuvid3()
  let lastError = null
  for (let attempt = 0; attempt <= retries; attempt++) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs)
    try {
      const res = await fetch(url, {
        headers: {
          'User-Agent': UA,
          Referer: 'https://www.bilibili.com/',
          Accept: 'application/json, text/plain, */*',
          ...(buvid3 ? { Cookie: 'buvid3=' + buvid3 } : {}),
        },
        signal: controller.signal,
      })
      if (res.status === 412) throw new Error('HTTP 412（被风控）')
      if (!res.ok) throw new Error('HTTP ' + res.status)
      const text = await res.text()
      return json ? JSON.parse(text) : text
    } catch (error) {
      lastError = error
      if (attempt < retries) await sleep(1200 * (attempt + 1))
    } finally {
      clearTimeout(timer)
    }
  }
  throw lastError
}

const stripHtml = (s) => String(s || '').replace(/<[^>]+>/g, '').trim()

const decodeXml = (s) => String(s || '')
  .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&nbsp;/g, ' ')

const normTitle = (s) => String(s || '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')

/** 标题相似度：包含关系算 1，否则用 bigram Dice 系数。 */
export function titleSimilar(a, b) {
  const na = normTitle(a)
  const nb = normTitle(b)
  if (!na || !nb) return 0
  if (na.includes(nb) || nb.includes(na)) return 1
  const bigrams = (s) => {
    const set = new Set()
    for (let i = 0; i < s.length - 1; i++) set.add(s.slice(i, i + 2))
    return set
  }
  const A = bigrams(na)
  const B = bigrams(nb)
  if (!A.size || !B.size) return 0
  let inter = 0
  for (const token of A) if (B.has(token)) inter++
  return (2 * inter) / (A.size + B.size)
}

/** 从标题/链接里抠出 BV 号。 */
export function parseBvid(text) {
  const match = /BV[0-9A-Za-z]{10}/.exec(String(text || ''))
  return match ? match[0] : null
}

export async function searchBili(title) {
  const direct = parseBvid(title)
  if (direct) return { bvid: direct, aid: null, title: '', desc: '', tags: [], direct: true }
  const url = 'https://api.bilibili.com/x/web-interface/search/type?search_type=video&keyword=' + encodeURIComponent(title)
  const data = await biliFetch(url)
  if (!data || data.code !== 0) throw new Error('bili 搜索失败：code=' + (data && data.code))
  const results = ((data.data && data.data.result) || []).filter((item) => item && item.bvid)
  if (!results.length) return null
  let best = null
  let bestScore = 0
  for (const item of results.slice(0, 8)) {
    const clean = stripHtml(item.title)
    const score = titleSimilar(title, clean)
    if (score > bestScore) {
      bestScore = score
      best = item
    }
  }
  if (!best || bestScore < 0.5) return null
  return {
    bvid: best.bvid,
    aid: best.aid,
    title: stripHtml(best.title),
    desc: stripHtml(best.description || ''),
    tags: String(best.tag || '').split(',').map((s) => s.trim()).filter(Boolean),
    score: bestScore,
  }
}

export async function viewBili(bvid) {
  const data = await biliFetch('https://api.bilibili.com/x/web-interface/view?bvid=' + encodeURIComponent(bvid))
  if (!data || data.code !== 0) throw new Error('bili 详情失败：code=' + (data && data.code))
  const d = data.data || {}
  return {
    aid: d.aid,
    cid: d.cid ?? (d.pages && d.pages[0] ? d.pages[0].cid : undefined),
    title: d.title || '',
    desc: d.desc || '',
    owner: (d.owner && d.owner.name) || '',
    stat: d.stat || {},
    duration: d.duration || 0,
    pubdate: d.pubdate || 0,
    tname: d.tname || '',
    subtitle: (d.subtitle && d.subtitle.list) || [],
  }
}

export async function fetchDanmaku(cid, limit) {
  if (!cid) return []
  const xml = await biliFetch('https://comment.bilibili.com/' + cid + '.xml', { json: false })
  const items = []
  const re = /<d[^>]*>([\s\S]*?)<\/d>/g
  let match
  while ((match = re.exec(xml)) !== null) {
    const text = decodeXml(match[1]).trim()
    if (!text) continue
    if (text.startsWith('[') && text.endsWith(']')) continue // 高级弹幕 JSON
    items.push(text)
  }
  const seen = new Set()
  return items.filter((text) => {
    if (seen.has(text)) return false
    seen.add(text)
    return true
  }).slice(0, limit || 150)
}

export async function fetchComments(aid, limit) {
  if (!aid) return []
  const data = await biliFetch('https://api.bilibili.com/x/v2/reply?type=1&oid=' + aid + '&sort=2&ps=20&pn=1')
  if (!data || data.code !== 0) throw new Error('bili 评论失败：code=' + (data && data.code))
  return ((data.data && data.data.replies) || [])
    .map((reply) => String((reply && reply.content && reply.content.message) || '').trim())
    .filter(Boolean)
    .slice(0, limit || 20)
}

export async function fetchSubtitle(view) {
  const list = (view && view.subtitle) || []
  if (!list.length) return ''
  let url = list[0] && list[0].subtitle_url
  if (!url) return ''
  if (url.startsWith('//')) url = 'https:' + url
  const data = await biliFetch(url, { json: true })
  return ((data && data.body) || [])
    .map((piece) => String((piece && piece.content) || '').trim())
    .filter(Boolean)
    .join(' ')
}

/**
 * 综合抓取：标题 → 搜索 → 详情 → 弹幕/评论/字幕。
 * @returns {Promise<object|null>} 没匹配到视频时返回 null（调用方降级为仅标题总结）。
 */
export async function fetchBiliContent(title, config) {
  const search = await searchBili(title)
  if (!search) return null
  let view = null
  try {
    view = await viewBili(search.bvid)
  } catch { /* 详情抓不到就只用搜索结果 */ }
  const cid = view ? view.cid : undefined
  const aid = (view && view.aid) || search.aid
  const [danmaku, comments] = await Promise.allSettled([
    cid ? fetchDanmaku(cid, config.danmakuLimit) : Promise.resolve([]),
    aid ? fetchComments(aid, config.commentLimit) : Promise.resolve([]),
  ])
  let transcript = ''
  try {
    transcript = await fetchSubtitle(view)
  } catch { /* 字幕尽力而为 */ }
  return {
    bvid: search.bvid,
    aid,
    cid,
    url: 'https://www.bilibili.com/video/' + search.bvid,
    matchedTitle: (view && view.title) || search.title || '',
    desc: String((view && view.desc) || search.desc || '').trim(),
    tags: search.tags || [],
    owner: (view && view.owner) || '',
    stat: (view && view.stat) || {},
    duration: (view && view.duration) || 0,
    pubdate: (view && view.pubdate) || 0,
    zone: (view && view.tname) || '',
    transcript,
    danmaku: danmaku.status === 'fulfilled' ? danmaku.value : [],
    comments: comments.status === 'fulfilled' ? comments.value : [],
  }
}
