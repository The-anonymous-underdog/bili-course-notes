/**
 * dsh-bili-course-notes — B 站课程实时总结 & 知识笔记应用（宿主侧引导入口）。
 *
 * 应用把两个插件组合成一个闭环：
 *   1. dsh-video-coursemap  —— 学科分类 + 知识地图 / 学习手册（Word）
 *   2. dsh-memory-evolve    —— 把每次学习沉淀进项目长期记忆
 *   本插件负责：定时观察浏览器前台窗口、B 站课程识别与静默去重、
 *   抓取视频内容 / 弹幕 / 评论做深度总结、生成 Word，并把文档投递到对话框。
 *
 * 目录约定：
 *   <outputDir>/.state/state.json   观察去重与产出记录
 *   <outputDir>/.state/app.log      运行日志
 *   <outputDir>/知识总结/<学科>/*.docx 每次检测到的视频的知识总结（交付物）
 *
 * 本文件只做「装配」：配置校验、定时器、工具与 HTTP 入口，真正的流程在
 * src/impl.js 里。src/ 下的模块按需动态载入，因此 devSource 指向源码目录时
 * 改代码无需重启 DSH（见 README「开发热重载」）。
 */

import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { homedir } from 'node:os'

export const name = 'dsh-bili-course-notes'

/** 本插件依赖 DSH 的工具注册表（工具 + 状态查询）。 */
export const inject = ['tools', 'llm']

const PKG_DIR = join(dirname(fileURLToPath(import.meta.url)), '..')

export const DEFAULTS = {
  enabled: true,
  pollIntervalMs: 8000,
  stablePolls: 2,
  requireBilibili: true,
  titleMinLen: 4,
  workspaceDir: null,
  outputDir: null,
  coursemapOutputDir: null,
  fetchContent: true,
  danmakuLimit: 150,
  commentLimit: 20,
  provider: null,
  model: null,
  maxTokens: 4096,
  deliverToChat: true,
  deliverSessionId: null,
  memoryEnabled: true,
  devSource: null,
}

function fail(message) {
  throw new Error('dsh-bili-course-notes: ' + message)
}

/** 校验并补全配置；未知键直接报错，避免拼错配置后静默失效。 */
export function resolveConfig(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) fail('配置必须是对象')
  const config = { ...DEFAULTS }
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue
    if (!(key in DEFAULTS)) fail('未知配置项 "' + key + '"')
    config[key] = value
  }
  for (const key of ['enabled', 'requireBilibili', 'fetchContent', 'deliverToChat', 'memoryEnabled']) {
    if (typeof config[key] !== 'boolean') fail(key + ' 必须是布尔值')
  }
  for (const key of ['pollIntervalMs', 'stablePolls', 'titleMinLen', 'danmakuLimit', 'commentLimit', 'maxTokens']) {
    const v = config[key]
    if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) fail(key + ' 必须是正数')
  }
  for (const key of ['provider', 'model', 'deliverSessionId', 'devSource']) {
    const v = config[key]
    if (v !== null && (typeof v !== 'string' || v.trim() === '')) fail(key + ' 必须是 null 或非空字符串')
  }
  config.outputDir = (config.outputDir ?? join(homedir(), 'B站课程笔记')).replace(/[\\/]+$/, '')
  config.workspaceDir = (config.workspaceDir ?? config.outputDir).replace(/[\\/]+$/, '')
  config.coursemapOutputDir = (config.coursemapOutputDir ?? join(config.outputDir, '知识地图')).replace(/[\\/]+$/, '')
  return config
}

export function apply(ctx, rawConfig = {}) {
  const config = resolveConfig(rawConfig)
  const stateDir = join(config.outputDir, '.state')
  try {
    mkdirSync(stateDir, { recursive: true })
  } catch (error) {
    console.error('[dsh-bili-course-notes] 无法创建输出目录：', error)
  }

  const logFile = join(stateDir, 'app.log')
  const log = (message) => {
    const line = '[' + new Date().toISOString() + '] ' + message
    try {
      try {
        if (statSync(logFile).size > 512 * 1024) renameSync(logFile, logFile + '.1')
      } catch { /* 日志文件还不存在 */ }
      appendFileSync(logFile, line + '\n', 'utf8')
    } catch { /* 磁盘不可写：不影响主流程 */ }
    if (process.env.DSH_BILI_NOTES_DEBUG) console.log('[dsh-bili-course-notes] ' + message)
  }

  const devMode = Boolean(config.devSource)
  const srcDir = devMode ? dirname(config.devSource) : join(PKG_DIR, 'src')
  let version = 0

  /** 按需载入 src/ 下的模块；开发模式下带 cache-busting 查询串，改完即生效。 */
  const load = (file) => {
    const href = pathToFileURL(join(srcDir, file)).href
    return devMode ? import(href + '?v=' + (++version)) : import(href)
  }

  // 界面上调过的参数落在 <stateDir>/settings.json，启动时覆盖 profile 里的默认值
  const settingsPath = join(stateDir, 'settings.json')
  try {
    const saved = JSON.parse(readFileSync(settingsPath, 'utf8'))
    if (typeof saved.enabled === 'boolean') config.enabled = saved.enabled
    if (Number.isFinite(saved.pollIntervalMs) && saved.pollIntervalMs >= 1000) config.pollIntervalMs = saved.pollIntervalMs
    if (Number.isFinite(saved.stablePolls) && saved.stablePolls >= 1) config.stablePolls = saved.stablePolls
  } catch { /* 还没有保存过 */ }

  const saveSettings = () => {
    try {
      writeFileSync(settingsPath, JSON.stringify({
        enabled: config.enabled,
        pollIntervalMs: config.pollIntervalMs,
        stablePolls: config.stablePolls,
      }, null, 2) + '\n', 'utf8')
    } catch { /* 写不进去不影响运行 */ }
  }

  const runtime = { ctx, config, stateDir, log, load, devMode }

  // ---- 定时观察前台窗口（功能一：实时检测，非新视频则保持静默） ----
  // schedule() 可被 HTTP 配置接口重启：改轮询间隔立即生效，不用重装插件。
  let timer = null
  let kick = null
  let stopped = false
  const runOnce = async () => {
    if (stopped) return
    try {
      const impl = await load('impl.js')
      await impl.tick(runtime)
    } catch (error) {
      log('观察失败：' + (error && error.message ? error.message : String(error)))
    }
  }
  const schedule = () => {
    if (stopped) return
    if (timer) clearInterval(timer)
    if (kick) clearTimeout(kick)
    timer = setInterval(() => { void runOnce() }, config.pollIntervalMs)
    kick = setTimeout(() => { void runOnce() }, 3000)
  }
  runtime.schedule = schedule
  ctx.effect(() => {
    schedule()
    return () => {
      stopped = true
      if (timer) clearInterval(timer)
      if (kick) clearTimeout(kick)
    }
  }, 'dsh-bili-course-notes: 前台窗口定时观察')

  // ---- 工具：状态 / 立即扫描 ----
  ctx.effect(() => ctx.tools.register({
    name: 'bili_notes_status',
    description: '查看「B站课程实时总结与知识笔记」应用状态：是否启用、输出目录、已总结视频与学科、最近观察到的窗口标题、最近生成的 Word。',
    parameters: { type: 'object', properties: {} },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          message: { type: 'string' },
          enabled: { type: 'boolean' },
          outputDir: { type: 'string' },
          processed: { type: 'integer' },
          lastObserved: { type: 'string' },
          lastDocx: { type: 'string' },
          subjects: { type: 'array', items: { type: 'object', additionalProperties: false, properties: { subject: { type: 'string' }, videos: { type: 'integer' } }, required: ['subject', 'videos'] } },
        },
        required: ['ok', 'message'],
      },
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    async execute() {
      const impl = await load('impl.js')
      return impl.status(runtime)
    },
  }), 'dsh-bili-course-notes: status tool')

  ctx.effect(() => ctx.tools.register({
    name: 'bili_notes_scan',
    description: '立即观察一次浏览器前台窗口；检测到新的 B 站课程视频时生成知识地图与 Word 知识总结并投递到对话，已处理过的视频保持静默。可传 title 直接指定视频标题（便于测试）。',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '可选：直接指定视频标题，跳过前台窗口读取' },
        force: { type: 'boolean', description: '可选：true 时忽略去重，强制重新总结' },
      },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: { ok: { type: 'boolean' }, message: { type: 'string' }, docx: { type: 'string' } },
        required: ['ok', 'message'],
      },
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    async execute(args) {
      const impl = await load('impl.js')
      return impl.scan(runtime, { title: args && args.title, force: Boolean(args && args.force) })
    },
  }), 'dsh-bili-course-notes: scan tool')

  // ---- HTTP 入口（本机回环，便于脚本 / 自测 / 外部集成） ----
  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(() => webCtx.webServer.register({
      kind: 'prefix',
      path: '/bili-notes',
      handler: async (req, res) => {
        const send = (status, body) => {
          res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify(body))
        }
        const remote = String(req.socket && req.socket.remoteAddress || '')
        if (!/^(::1|::ffff:127\.0\.0\.1|127\.0\.0\.1)$/.test(remote)) {
          send(403, { ok: false, message: '仅允许本机访问' })
          return
        }
        const url = new URL(req.url || '/', 'http://127.0.0.1')
        try {
          const impl = await load('impl.js')
          if (req.method === 'GET' && url.pathname === '/bili-notes/api/status') {
            const snapshot = await impl.status(runtime)
            send(200, {
              ...snapshot,
              config: { enabled: config.enabled, pollIntervalMs: config.pollIntervalMs, stablePolls: config.stablePolls },
            })
            return
          }
          if (req.method === 'POST' && url.pathname === '/bili-notes/api/scan') {
            const body = await readJson(req)
            send(200, await impl.scan(runtime, { title: body.title, force: body.force === true }))
            return
          }
          if (req.method === 'POST' && url.pathname === '/bili-notes/api/summarize') {
            const body = await readJson(req)
            send(200, await impl.scan(runtime, { title: body.title, force: body.force !== false }))
            return
          }
          if (req.method === 'POST' && url.pathname === '/bili-notes/api/config') {
            const body = await readJson(req)
            if (typeof body.enabled === 'boolean') config.enabled = body.enabled
            if (Number.isFinite(body.pollIntervalMs)) {
              config.pollIntervalMs = Math.min(Math.max(Math.round(body.pollIntervalMs), 1000), 3600000)
            }
            if (Number.isFinite(body.stablePolls)) {
              config.stablePolls = Math.min(Math.max(Math.round(body.stablePolls), 1), 10)
            }
            saveSettings()
            schedule()
            log('配置已更新：enabled=' + config.enabled + ' interval=' + config.pollIntervalMs + 'ms stablePolls=' + config.stablePolls)
            send(200, { ok: true, config: { enabled: config.enabled, pollIntervalMs: config.pollIntervalMs, stablePolls: config.stablePolls } })
            return
          }
          if (req.method === 'POST' && url.pathname === '/bili-notes/api/toggle') {
            const body = await readJson(req)
            config.enabled = body.enabled !== false
            saveSettings()
            schedule()
            log('已' + (config.enabled ? '启用' : '停用') + '定时观察')
            send(200, { ok: true, enabled: config.enabled })
            return
          }
          send(404, { ok: false, message: 'not found' })
        } catch (error) {
          send(500, { ok: false, message: error && error.message ? error.message : String(error) })
        }
      },
    }), 'dsh-bili-course-notes: http api')
  })

  log('已启动：每 ' + config.pollIntervalMs + 'ms 观察前台窗口；输出目录 ' + config.outputDir
    + (devMode ? '（开发热重载：' + config.devSource + '）' : ''))
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > 256 * 1024) {
        reject(new Error('请求体过大'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim()
      if (!text) {
        resolve({})
        return
      }
      try {
        resolve(JSON.parse(text))
      } catch {
        resolve({})
      }
    })
    req.on('error', reject)
  })
}
