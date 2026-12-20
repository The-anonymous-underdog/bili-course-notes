/**
 * Markdown → Word（.docx）：调用捆绑 Python + python-docx 的 md2docx.py。
 *
 * 优先用 DSH 自带的 Python 运行时（声明了 python-docx，环境稳定），找不到
 * 才回退到 PATH 上的 python/python3。转换失败会把 stderr 带进异常，日志里
 * 能直接看到是哪一行出的问题。
 */

import { spawnSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'md2docx.py')

let cachedPython = null

/** 找一个可用的 Python：优先 DSH 捆绑运行时，其次 PATH。 */
export function findPython() {
  if (cachedPython) return cachedPython
  const candidates = []
  const runtimesDir = join(homedir(), '.dsh', 'dsh-runtimes')
  try {
    for (const runtime of readdirSync(runtimesDir)) {
      candidates.push(join(runtimesDir, runtime, 'dependencies', 'python', 'python.exe'))
    }
  } catch { /* 没有运行时目录 */ }
  candidates.push('python', 'python3')
  for (const candidate of candidates) {
    try {
      const result = spawnSync(candidate, ['--version'], { timeout: 8000, windowsHide: true })
      if (result.status === 0) {
        cachedPython = candidate
        return candidate
      }
    } catch { /* 试下一个 */ }
  }
  cachedPython = 'python'
  return cachedPython
}

/**
 * 把 Markdown 转成 Word。
 * @param {{log: Function}} runtime
 * @param {string} mdPath 输入 Markdown
 * @param {string} docxPath 输出 docx
 * @param {string} title 文档标题（写入 core properties）
 * @returns {void}
 */
export function toDocx(runtime, mdPath, docxPath, title) {
  const python = findPython()
  const result = spawnSync(python, [SCRIPT, mdPath, docxPath, '--title', String(title || '')], {
    timeout: 120000,
    windowsHide: true,
    encoding: 'utf8',
  })
  if (result.status !== 0) {
    const detail = String(result.stderr || result.stdout || '').trim().slice(0, 600)
    throw new Error('md2docx 转换失败（' + python + '）：' + detail)
  }
  runtime.log('已生成 Word：' + docxPath)
}
