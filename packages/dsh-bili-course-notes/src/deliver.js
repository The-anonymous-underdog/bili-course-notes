/**
 * 把产物送进对话：
 *   1. 在目标会话里落一条 deliverables/presented 事件 —— 会话里出现文件卡片
 *      （和 present 工具同一套持久事件，刷新页面也还在）；
 *   2. 再 inject 一条 notice 形态的消息，把标题/学科/知识点数讲清楚。
 *
 * 目标会话的选择顺序：显式配置 deliverSessionId → 工作目录与会话 cwd 一致的
 * 会话（通常就是本项目里的那个对话）→ 最近创建的前台会话。
 */

import { randomUUID } from 'node:crypto'

function normalizePath(value) {
  return String(value || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

/** 选出要投递的会话。 */
export function pickAgent(runtime) {
  const agents = runtime.ctx && typeof runtime.ctx.get === 'function' ? runtime.ctx.get('agents') : null
  if (!agents || typeof agents.get !== 'function') return null
  const config = runtime.config
  if (config.deliverSessionId) {
    try {
      return agents.get(config.deliverSessionId) || null
    } catch {
      return null
    }
  }
  let list = []
  try {
    list = (typeof agents.list === 'function' ? agents.list() : []) || []
  } catch {
    list = []
  }
  const usable = list.filter((agent) => agent && agent.session && agent.session.header)
  if (!usable.length) return null
  const workspace = normalizePath(config.workspaceDir)
  const sameCwd = usable.filter((agent) => normalizePath(agent.session.header.cwd) === workspace)
  const pool = sameCwd.length ? sameCwd : usable
  pool.sort((a, b) => (b.session.header.createdAt || 0) - (a.session.header.createdAt || 0))
  return pool[0]
}

/**
 * 投递文档卡片 + 一条说明消息。
 * @returns {{ok: boolean, reason?: string, sessionId?: string}}
 */
export function deliver(runtime, input) {
  const { agent, files, notice } = input || {}
  const session = agent && agent.session
  if (!session || typeof session.append !== 'function') {
    return { ok: false, reason: '没有可投递的会话' }
  }
  const agents = runtime.ctx && typeof runtime.ctx.get === 'function' ? runtime.ctx.get('agents') : null
  let turn = 1
  try {
    const boundary = agents && typeof agents.turnBoundaryOf === 'function' ? agents.turnBoundaryOf(session) : null
    if (boundary && Number.isSafeInteger(boundary.lastTurn) && boundary.lastTurn > 0) turn = boundary.lastTurn
  } catch { /* 退化为第 1 轮 */ }
  try {
    session.append('deliverables/presented', {
      turn,
      callId: 'bili-notes-' + randomUUID(),
      files: (files || []).map((file) => ({ path: file.path, description: file.description })),
    })
  } catch (error) {
    return { ok: false, reason: '写入交付事件失败：' + (error && error.message ? error.message : String(error)) }
  }
  if (notice && typeof agent.inject === 'function') {
    try {
      agent.inject({
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: notice }],
        source: {
          kind: 'plugin:dsh-bili-course-notes',
          form: 'notice',
          summary: String(notice).split('\n')[0].slice(0, 80),
        },
      })
    } catch { /* 投递卡片已经成功，消息失败不影响主流程 */ }
  }
  return { ok: true, sessionId: session.header ? session.header.id : undefined }
}
