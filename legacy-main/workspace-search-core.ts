import { promises as fs } from 'node:fs'
import { spawn } from 'node:child_process'
import path from 'node:path'
import { rgPath } from '@vscode/ripgrep'
import type { SearchResult } from '../shared/types'
import {
  decodeBuffer,
  ignoredNames,
  resolveSecurelyInWorkspace,
  type WorkspaceRootRef
} from './workspace-text.ts'

/**
 * 工作区全文检索的可移植实现。
 *
 * 这里刻意不依赖 `electron` 或主进程单例状态，既能被 `workspace-search.ts`
 * 直接调用（worker 启动失败时的兜底），也能在 `node:worker_threads` 里运行，
 * 从而把 JSON 解析、聚合与排序从 Electron 主进程事件循环上摘下来。
 */

export type SearchOrder = 'asc' | 'desc'

export type SearchRequest = {
  /** 工作区根；Root 权限下为携带 rootAccess 标记的包装对象，可越出工作区检索。 */
  root: WorkspaceRootRef
  query: string
  scopePath?: string
  limit?: number
  order?: SearchOrder
  offset?: number
  summaryFileLimit?: number
  regex?: boolean
  /** 每条命中上下各返回多少行上下文；缺省 1。 */
  contextRadius?: number
}

export type WorkspaceSearchSummary = {
  results: SearchResult[]
  /** 全部命中数（不受分页/页大小影响，扫描完成后精确统计；capped=true 时为下限）。 */
  totalMatches: number
  totalFiles: number
  /** 扫描命中总数超过硬上限时为 true：totals 实为“至少这么多”。 */
  capped: boolean
  /** 命中量最高的前 N 个文件及各自命中数，让截断后的分布仍可见。 */
  perFile: Array<{ path: string; matches: number }>
}

export type SearchJobMessage =
  | { kind: 'start'; id: number; request: SearchRequest }
  | { kind: 'cancel'; id: number }

export type SearchReplyMessage = {
  kind: 'done'
  id: number
  ok: boolean
  summary?: WorkspaceSearchSummary
  code?: typeof SEARCH_ABORTED | 'ERROR'
  error?: string
}

type FileIndex = {
  /** 该文件内任意一行命中过的关键词，用于判定 `a & b` 的同文件 AND 语义。 */
  terms: Set<string>
  lines: Map<number, { preview: string; matches: string[] }>
}

/** 检索中间态：按文件聚合的行级命中索引，尚未物化成 SearchResult。 */
type MatchIndex = Map<string, FileIndex>

const MAX_FILE_BYTES = 8 * 1024 * 1024
// 编码感知兜底扫描的文件数量上限，避免在未命中 ripgrep 时退化成全仓遍历。
const FALLBACK_FILE_CAP = 2500
// 单次扫描的硬上限：防止宽泛查询（如单字母）把所有命中物化到内存。
const SCAN_RESULT_CAP = 20_000
const PREVIEW_LENGTH = 220

/** worker 回包里的取消哨兵码，用于区分「用户取消」与「检索出错」。 */
export const SEARCH_ABORTED = 'ABORTED'

// 必须复用实例：`String#localeCompare(x, undefined, opts)` 每次调用都会重新构造
// 一个 Intl.Collator，2 万条命中排序即约 30 万次构造，耗时远超 ripgrep 本身。
const searchCollator = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: 'base'
})

export class SearchAbortedError extends Error {
  constructor() {
    super('检索已取消')
    this.name = 'SearchAbortedError'
  }
}

/** 跨线程边界后只能靠 name 识别，不能依赖 instanceof。 */
export function isSearchAborted(error: unknown): boolean {
  return (error as Error | undefined)?.name === 'SearchAbortedError'
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new SearchAbortedError()
}

// 归一化统一用 toLowerCase（而非 ICU 的 toLocaleLowerCase）：它既快，又能保证
// 关键词侧与行文本侧的语义完全一致。
function parseSearchGroups(query: string): string[][] {
  return query
    .split('|')
    .map((group) =>
      group
        .split('&')
        .map((term) => term.trim().replace(/^(?:"|')|(?:"|')$/g, '').toLowerCase())
        .filter(Boolean)
    )
    .filter((group) => group.length > 0)
}

function compilePattern(query: string, regex: boolean): RegExp | null {
  if (!regex) return null
  try {
    return new RegExp(query, 'i')
  } catch (error) {
    throw new Error(`正则表达式无效：${error instanceof Error ? error.message : String(error)}`)
  }
}

function recordHit(index: MatchIndex, fullPath: string, lineNumber: number, hit: { preview: string; matches: string[] }): void {
  let fileEntry = index.get(fullPath)
  if (!fileEntry) {
    fileEntry = { terms: new Set<string>(), lines: new Map() }
    index.set(fullPath, fileEntry)
  }
  fileEntry.terms.add(hit.matches[0])
  fileEntry.lines.set(lineNumber, hit)
}

type RipgrepJsonMatch = {
  type?: string
  data?: {
    path?: { text?: string }
    lines?: { text?: string }
    line_number?: number
  }
}

function scanWithRipgrep(
  root: string,
  target: string,
  terms: string[],
  query: string,
  regex: boolean,
  pattern: RegExp | null,
  signal?: AbortSignal
): Promise<{ index: MatchIndex; capped: boolean }> {
  const args = [
    '--json',
    '--line-number',
    '--with-filename',
    '--ignore-case',
    '--hidden',
    '--no-messages',
    '--max-filesize',
    '8M'
  ]
  if (regex) args.push('-e', query)
  else {
    args.push('--fixed-strings')
    for (const term of terms) args.push('-e', term)
  }
  for (const ignoredName of ignoredNames) args.push('--glob', `!${ignoredName}/**`)
  args.push(target)

  // 只有一个关键词时，ripgrep 报出的 match 必然命中该词，无需在 JS 侧再逐行小写比对。
  const soleTerm = regex || terms.length !== 1 ? null : terms[0]

  return new Promise<{ index: MatchIndex; capped: boolean }>((resolve, reject) => {
    const index: MatchIndex = new Map()
    let capped = false
    let recorded = 0
    let stderr = ''
    let stdoutBuffer = ''
    let settled = false

    const child = spawn(rgPath, args, {
      cwd: root,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    })

    const onAbort = (): void => {
      try {
        child.kill()
      } catch {
        /* 进程可能已经退出 */
      }
    }

    const consumeLine = (rawLine: string): void => {
      if (!rawLine.trim()) return
      let event: RipgrepJsonMatch
      try {
        event = JSON.parse(rawLine) as RipgrepJsonMatch
      } catch {
        return
      }
      if (event.type !== 'match') return
      const rawPath = event.data?.path?.text
      const lineNumber = Number(event.data?.line_number)
      const lineText = event.data?.lines?.text ?? ''
      if (!rawPath || !Number.isSafeInteger(lineNumber) || lineNumber < 1) return
      const fullPath = path.isAbsolute(rawPath) ? rawPath : path.resolve(root, rawPath)

      // soleTerm 分支：ripgrep 已经确认该行命中，直接归属即可，省掉逐行小写化。
      const matches = soleTerm
        ? [soleTerm]
        : pattern
          ? pattern.test(lineText) ? [query] : []
          : terms.filter((term) => lineText.toLowerCase().includes(term))
      if (!matches.length) return

      recordHit(index, fullPath, lineNumber, {
        preview: lineText.trim().slice(0, PREVIEW_LENGTH),
        matches
      })
      recorded += 1
      if (recorded >= SCAN_RESULT_CAP) {
        capped = true
        onAbort()
      }
    }

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      stdoutBuffer += chunk
      const lines = stdoutBuffer.split(/\r?\n/)
      stdoutBuffer = lines.pop() ?? ''
      for (const line of lines) consumeLine(line)
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk
    })
    signal?.addEventListener('abort', onAbort, { once: true })

    child.on('error', (error) => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', onAbort)
      reject(signal?.aborted ? new SearchAbortedError() : error)
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', onAbort)
      if (signal?.aborted) {
        reject(new SearchAbortedError())
        return
      }
      consumeLine(stdoutBuffer)
      // capped 时子进程被主动 kill（退出码非 0/1），仍视为成功扫描。
      if (code === 0 || code === 1 || capped) resolve({ index, capped })
      else reject(new Error(`ripgrep 执行失败（退出码 ${String(code)}）：${stderr.trim()}`))
    })
  })
}

async function scanWithFallback(
  root: string,
  target: string,
  query: string,
  groups: string[][],
  regex: boolean,
  pattern: RegExp | null,
  signal?: AbortSignal
): Promise<{ index: MatchIndex; capped: boolean }> {
  const index: MatchIndex = new Map()
  let scanned = 0
  let recorded = 0
  let capped = false

  const searchFile = async (fullPath: string): Promise<void> => {
    if (scanned >= FALLBACK_FILE_CAP || recorded >= SCAN_RESULT_CAP) return
    scanned += 1
    const stat = await fs.stat(fullPath)
    if (stat.size > MAX_FILE_BYTES) return
    let content: string
    try {
      content = decodeBuffer(await fs.readFile(fullPath)).content
    } catch {
      return
    }
    if (content.includes('\u0000')) return
    const loweredContent = content.toLowerCase()
    const matchedGroups = pattern
      ? pattern.test(content)
        ? groups
        : []
      : groups.filter((group) => group.every((term) => loweredContent.includes(term)))
    if (!matchedGroups.length) return
    const activeTerms = [...new Set(matchedGroups.flat())]
    const lines = content.split(/\r?\n/)
    for (let offset = 0; offset < lines.length; offset += 1) {
      if (recorded >= SCAN_RESULT_CAP) {
        capped = true
        return
      }
      const line = lines[offset]
      const loweredLine = line.toLowerCase()
      const matches = pattern
        ? pattern.test(line)
          ? [query]
          : []
        : activeTerms.filter((term) => loweredLine.includes(term))
      if (!matches.length) continue
      recordHit(index, fullPath, offset + 1, {
        preview: line.trim().slice(0, PREVIEW_LENGTH),
        matches
      })
      recorded += 1
    }
  }

  const walk = async (directory: string): Promise<void> => {
    if (scanned >= FALLBACK_FILE_CAP || recorded >= SCAN_RESULT_CAP) return
    throwIfAborted(signal)
    const entries = await fs.readdir(directory, { withFileTypes: true })
    entries.sort((left, right) => searchCollator.compare(left.name, right.name))
    for (const entry of entries) {
      if (scanned >= FALLBACK_FILE_CAP || recorded >= SCAN_RESULT_CAP) return
      if (ignoredNames.has(entry.name)) continue
      const fullPath = path.join(directory, entry.name)
      if (entry.isDirectory()) {
        await walk(fullPath)
        continue
      }
      if (!entry.isFile()) continue
      await searchFile(fullPath)
    }
  }

  const targetStat = await fs.stat(target)
  if (targetStat.isFile()) await searchFile(target)
  else if (targetStat.isDirectory()) await walk(target)
  else throw new Error(`检索路径既非文件也非目录：${target}`)
  return { index, capped }
}

/**
 * 直接把命中索引投影成某一页的结果，避免先物化再整体排序。
 *
 * 全局顺序为「路径有序 → 路径内行号有序」，因此只需对**去重后的文件路径**排序，
 * 再按序展开行号即可，命中行数再多也不会引入额外的 O(N log N) 对象排序。
 */
function projectIndex(
  index: MatchIndex,
  groups: string[][],
  order: SearchOrder,
  offset: number,
  limit: number,
  summaryFileLimit: number
): { results: SearchResult[]; totalMatches: number; totalFiles: number; perFile: WorkspaceSearchSummary['perFile'] } {
  const orderedPaths = [...index.keys()]
  if (orderedPaths.length > 1) {
    orderedPaths.sort((left, right) => searchCollator.compare(left, right))
    if (order === 'desc') orderedPaths.reverse()
  }

  const results: SearchResult[] = []
  const counts: Array<{ path: string; matches: number }> = []
  let position = 0
  let totalMatches = 0
  for (const filePath of orderedPaths) {
    const fileEntry = index.get(filePath)
    if (!fileEntry) continue
    const matchedGroups = groups.filter((group) => group.every((term) => fileEntry.terms.has(term)))
    if (!matchedGroups.length) continue
    const activeTerms = new Set(matchedGroups.flat())
    const soleActiveTerm = activeTerms.size === 1 ? [...activeTerms][0] : null

    const lineNumbers = [...fileEntry.lines.keys()]
    lineNumbers.sort((left, right) => (order === 'desc' ? right - left : left - right))

    let fileCount = 0
    for (const lineNumber of lineNumbers) {
      const lineEntry = fileEntry.lines.get(lineNumber)
      if (!lineEntry) continue
      const matches = soleActiveTerm
        ? lineEntry.matches.includes(soleActiveTerm)
          ? [soleActiveTerm]
          : []
        : lineEntry.matches.filter((term) => activeTerms.has(term))
      if (!matches.length) continue
      fileCount += 1
      if (position >= offset && results.length < limit) {
        results.push({ path: filePath, line: lineNumber, preview: lineEntry.preview, matches })
      }
      position += 1
    }
    if (!fileCount) continue
    totalMatches += fileCount
    counts.push({ path: filePath, matches: fileCount })
  }

  counts.sort((left, right) => right.matches - left.matches || searchCollator.compare(left.path, right.path))
  return {
    results,
    totalMatches,
    totalFiles: counts.length,
    perFile: counts.slice(0, summaryFileLimit)
  }
}

/**
 * 为当页命中补上前后各 `radius` 行上下文。
 *
 * 先按路径分组再并发读取：此前的 `Promise.all(results.map(...))` 会在任何一次
 * `set` 之前就让所有回调挂起在 `await` 上，导致同一文件被完整重复读取 N 遍。
 */
async function addSearchContexts(
  results: SearchResult[],
  radius = 1,
  signal?: AbortSignal
): Promise<SearchResult[]> {
  if (!results.length) return results
  const positionsByPath = new Map<string, number[]>()
  results.forEach((result, position) => {
    const bucket = positionsByPath.get(result.path)
    if (bucket) bucket.push(position)
    else positionsByPath.set(result.path, [position])
  })

  const output = results.slice()
  await Promise.all(
    [...positionsByPath].map(async ([filePath, positions]) => {
      let lines: string[]
      try {
        lines = decodeBuffer(await fs.readFile(filePath)).content.split(/\r?\n/)
      } catch {
        return
      }
      for (const position of positions) {
        const result = output[position]
        const contextStart = Math.max(1, result.line - radius)
        const contextEnd = Math.min(lines.length, result.line + radius)
        output[position] = {
          ...result,
          contextStart,
          contextEnd,
          context: lines
            .slice(contextStart - 1, contextEnd)
            .map((line, index) => `${contextStart + index} | ${line}`)
            .join('\n')
        }
      }
    })
  )
  throwIfAborted(signal)
  return output
}

export async function searchWorkspaceCore(
  request: SearchRequest,
  signal?: AbortSignal
): Promise<WorkspaceSearchSummary> {
  const {
    root,
    query,
    scopePath = '',
    limit = 160,
    order = 'asc',
    offset = 0,
    summaryFileLimit = 40,
    regex = false,
    contextRadius = 1
  } = request
  throwIfAborted(signal)
  const pattern = compilePattern(query, regex)
  const groups = regex ? [[query]] : parseSearchGroups(query)
  if (!groups.length) {
    return { results: [], totalMatches: 0, totalFiles: 0, capped: false, perFile: [] }
  }
  const terms = [...new Set(groups.flat())]

  // rootAccess 包装对象不能直接交给 ripgrep 的 cwd 与 path.resolve，取基准字符串。
  const base = typeof root === 'string' ? root : root.workspaceRoot

  const target = scopePath.trim()
    ? await resolveSecurelyInWorkspace(root, scopePath.trim())
    : await resolveSecurelyInWorkspace(root, '.')
  const targetStat = await fs.stat(target)
  if (!targetStat.isFile() && !targetStat.isDirectory()) {
    throw new Error(`检索路径既非文件也非目录：${scopePath}`)
  }

  let index: MatchIndex
  let capped = false
  try {
    const rg = await scanWithRipgrep(base, target, terms, query, regex, pattern, signal)
    index = rg.index
    capped = rg.capped
    if (!index.size && !capped) {
      // ripgrep 正常扫描但零命中（如非 UTF-8 文本）时，同样走编码感知兜底。
      const fb = await scanWithFallback(base, target, query, groups, regex, pattern, signal)
      index = fb.index
      capped = fb.capped
    }
  } catch (error) {
    if (error instanceof SearchAbortedError) throw error
    // 安装包缺少平台二进制、进程启动失败或输出异常时，继续使用内置文本扫描兜底；
    // 正则语法错误会在兜底里同样报出友好错误。
    const fb = await scanWithFallback(base, target, query, groups, regex, pattern, signal)
    index = fb.index
    capped = fb.capped
  }

  const projected = projectIndex(index, groups, order, offset, limit, summaryFileLimit)
  return {
    results: await addSearchContexts(projected.results, contextRadius, signal),
    totalMatches: projected.totalMatches,
    totalFiles: projected.totalFiles,
    capped,
    perFile: projected.perFile
  }
}
