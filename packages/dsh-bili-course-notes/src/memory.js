/**
 * 长期记忆沉淀：直接调用 dsh-memory-evolve 注册的 memory 工具。
 *
 * 走官方工具而不是自己改记忆文件，好处是格式、去重、长度上限、写入看门狗
 * 全部由该插件负责；本应用只提供「写什么」。工具不存在（插件未安装/停用）
 * 时静默降级，不影响主流程。
 */

/**
 * 写入一次学习记录（项目日志 + 今日日志）。
 * @param {{ctx: object, log: Function}} runtime
 * @param {{agent?: object, projectEntry?: string, dailyEntry?: string}} input
 * @returns {Promise<{ok: boolean, reason?: string}>}
 */
export async function remember(runtime, input) {
  const { agent, projectEntry, dailyEntry } = input || {}
  const tools = runtime.ctx && runtime.ctx.tools
  const definition = tools && typeof tools.get === 'function' ? tools.get('memory') : null
  if (!definition || typeof definition.execute !== 'function') {
    return { ok: false, reason: 'dsh-memory-evolve 的 memory 工具不可用' }
  }
  if (!agent) return { ok: false, reason: '没有可用的会话，无法确定项目记忆归属' }
  const entries = []
  if (projectEntry) entries.push({ target: 'project', content: projectEntry })
  if (dailyEntry) entries.push({ target: 'daily', content: dailyEntry })
  if (!entries.length) return { ok: false, reason: '没有要写入的内容' }
  try {
    await definition.execute({ action: 'add', entries }, { agent })
    return { ok: true }
  } catch (error) {
    return { ok: false, reason: error && error.message ? error.message : String(error) }
  }
}
