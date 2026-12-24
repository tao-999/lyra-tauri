import fs from 'node:fs/promises'
import path from 'node:path'
import { ignoredNames, resolveSecurelyInWorkspace } from './workspace-text.ts'

/**
 * 按文件名 glob 查找工作区路径（不读文件内容）：
 * 依赖内置目录遍历而非 ripgrep，因此即便内容检索不可用也能定位文件。
 */

const SEARCH_FILE_CAP = 60000

/** glob → RegExp：支持 `**`、`*`、`?`，其余字符按字面转义；大小写不敏感。 */
export const globToRegExp = (glob: string): RegExp => {
  const normalized = glob.trim().replace(/\\/g, '/').replace(/^\.\/+/, '')
  // 不含 `/` 的模式（如 `*.ts`）按用户直觉视为任意层级匹配。
  const anchored = normalized.includes('/') ? normalized : `**/${normalized}`
  let source = '^'
  for (let index = 0; index < anchored.length; index += 1) {
    const char = anchored[index]
    if (char === '*') {
      if (anchored[index + 1] === '*') {
        if (anchored[index + 2] === '/') {
          source += '(?:[^/]+/)*'
          index += 2
        } else {
          source += '.*'
          index += 1
        }
      } else source += '[^/]*'
    } else if (char === '?') source += '[^/]'
    else source += char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`${source}$`, 'i')
}

export type FindPathResult = {
  paths: string[]
  scanned: number
  truncated: boolean
}

export const findWorkspacePaths = async (
  root: Parameters<typeof resolveSecurelyInWorkspace>[0],
  glob: string,
  scopePath = '',
  limit = 200
): Promise<FindPathResult> => {
  const pattern = glob.trim()
  if (!pattern) throw new Error('find_path 缺少 glob 参数')
  const expression = globToRegExp(pattern)
  const scope = await resolveSecurelyInWorkspace(root, scopePath.trim() || '.')
  const relativeOf = (absolute: string): string => path.relative(scope, absolute) || '.'
  const paths: string[] = []
  let scanned = 0
  let truncated = false
  const walk = async (directory: string): Promise<void> => {
    if (truncated) return
    const entries = await fs.readdir(directory, { withFileTypes: true }).catch(() => [])
    entries.sort((left, right) => left.name.localeCompare(right.name))
    for (const entry of entries) {
      if (ignoredNames.has(entry.name)) continue
      if (scanned >= SEARCH_FILE_CAP) {
        truncated = true
        return
      }
      scanned += 1
      const fullPath = path.join(directory, entry.name)
      const relative = relativeOf(fullPath)
      if (expression.test(relative) || expression.test(entry.name)) {
        paths.push(entry.isDirectory() ? `${relative}/` : relative)
        if (paths.length >= limit) {
          truncated = true
          return
        }
      }
      if (entry.isDirectory()) await walk(fullPath)
    }
  }
  const scopeStat = await fs.stat(scope)
  if (scopeStat.isFile()) {
    const relative = relativeOf(scope)
    if (expression.test(relative) || expression.test(path.basename(scope))) paths.push(relative)
  } else {
    await walk(scope)
  }
  return { paths, scanned, truncated }
}
