import { promises as fs } from 'node:fs'
import path from 'node:path'
import iconv from 'iconv-lite'
import type { FileEncoding } from '../shared/types'

/**
 * 工作区文件访问的共享原语（路径安全 + 文本编码探测）。
 * 单独成模块是为了让 `node:worker_threads` 里的检索 worker 也能复用，
 * 而不必把整个 `files.ts`（含变更追踪等主进程状态）拖进 worker 包。
 */

export const ignoredNames = new Set([
  '.git',
  'node_modules',
  'out',
  'release',
  'dist',
  'build',
  '.next',
  '.cache',
  '.idea'
])

export const fileNameCollator = new Intl.Collator('zh-CN', {
  numeric: true,
  sensitivity: 'base'
})

export function compareWorkspaceEntries(
  left: { name: string; isDirectory(): boolean },
  right: { name: string; isDirectory(): boolean }
): number {
  if (left.isDirectory() !== right.isDirectory()) return left.isDirectory() ? -1 : 1
  const naturalOrder = fileNameCollator.compare(left.name, right.name)
  return naturalOrder || left.name.localeCompare(right.name, 'zh-CN')
}

/**
 * 路径解析根。普通模式为工作区字符串；Root 权限（root-access）传包装对象，
 * 相对路径仍以工作区为基准，但允许绝对路径访问全盘任意位置。
 */
export type WorkspaceRootRef = string | { workspaceRoot: string; rootAccess: true }

function normalizeRootRef(root: WorkspaceRootRef): { base: string; rootAccess: boolean } {
  return typeof root === 'string'
    ? { base: path.resolve(root), rootAccess: false }
    : { base: path.resolve(root.workspaceRoot), rootAccess: true }
}

export function resolveInWorkspace(root: WorkspaceRootRef, inputPath: string): string {
  const { base, rootAccess } = normalizeRootRef(root)
  const absolute = path.resolve(base, inputPath)
  if (rootAccess) return absolute
  const relative = path.relative(base, absolute)
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error('目标路径超出当前工作区')
  }
  return absolute
}

function assertContainedPath(root: string, candidate: string): void {
  const relative = path.relative(root, candidate)
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error('工具路径越出当前 CWD，已拒绝执行')
  }
}

export async function resolveSecurelyInWorkspace(
  root: WorkspaceRootRef,
  inputPath: string,
  allowMissing = false
): Promise<string> {
  const { base, rootAccess } = normalizeRootRef(root)
  const candidate = resolveInWorkspace(root, inputPath)
  // Root 权限：不再做 CWD 包含与符号链接回溯检查，任意绝对路径直接放行。
  if (rootAccess) return candidate
  const realRoot = await fs.realpath(base)
  let probe = candidate
  while (true) {
    let exists = false
    try {
      await fs.lstat(probe)
      exists = true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    if (exists) {
      const realProbe = await fs.realpath(probe)
      assertContainedPath(realRoot, realProbe)
      return candidate
    }
    if (!allowMissing) {
      await fs.realpath(candidate)
      return candidate
    }
    const parent = path.dirname(probe)
    if (parent === probe) throw new Error('无法确认工具目标位于当前 CWD')
    probe = parent
  }
}

function hasUtf8Bom(buffer: Buffer): boolean {
  return buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf
}

function hasUtf16LeBom(buffer: Buffer): boolean {
  return buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe
}

function hasUtf16BeBom(buffer: Buffer): boolean {
  return buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff
}

function looksLikeUtf16(buffer: Buffer): FileEncoding | null {
  const sampleLength = Math.min(buffer.length, 4096)
  if (sampleLength < 4) return null
  let evenZeros = 0
  let oddZeros = 0
  for (let index = 0; index < sampleLength; index += 1) {
    if (buffer[index] !== 0) continue
    if (index % 2 === 0) evenZeros += 1
    else oddZeros += 1
  }
  const pairs = Math.floor(sampleLength / 2)
  if (oddZeros / pairs > 0.25 && evenZeros / pairs < 0.08) return 'utf16le'
  if (evenZeros / pairs > 0.25 && oddZeros / pairs < 0.08) return 'utf16be'
  return null
}

function isValidUtf8(buffer: Buffer): boolean {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buffer)
    return true
  } catch {
    return false
  }
}

export function detectTextEncoding(buffer: Buffer): FileEncoding {
  if (hasUtf8Bom(buffer)) return 'utf8bom'
  if (hasUtf16LeBom(buffer)) return 'utf16le'
  if (hasUtf16BeBom(buffer)) return 'utf16be'
  const utf16 = looksLikeUtf16(buffer)
  if (utf16) return utf16
  if (isValidUtf8(buffer)) return 'utf8'
  // GB18030 is a strict superset of GBK and is the safest automatic fallback
  // for legacy Simplified Chinese text. Users can manually reopen as Big5.
  return 'gb18030'
}

// 复用同一个 fatal TextDecoder：它能在解码的同时校验 UTF-8，避免先整轮校验再解码一遍。
const utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true })

/**
 * 一趟完成「编码探测 + 解码」。
 *
 * `detectTextEncoding()` 内部其实已经把整个 buffer 解过一次 UTF-8 却只返回布尔值，
 * 紧接着 `decodeText()` 又用 iconv 重解一遍；对几 MB 的中文稿这趟重复解码占了主过
 * 于一半的读取耗时。UTF-8 分支直接返回 fatal TextDecoder 的结果即可。它在
 * `ignoreBOM` 默认值下会顺带剥掉 BOM，与原来的 `iconv.decode(buf, 'utf8')` 完全一致。
 */
export function decodeBuffer(buffer: Buffer): { content: string; encoding: FileEncoding } {
  if (hasUtf16LeBom(buffer)) return { content: iconv.decode(buffer, 'utf16le'), encoding: 'utf16le' }
  if (hasUtf16BeBom(buffer)) return { content: iconv.decode(buffer, 'utf16be'), encoding: 'utf16be' }
  const utf16 = looksLikeUtf16(buffer)
  if (utf16) return { content: iconv.decode(buffer, utf16), encoding: utf16 }
  try {
    return {
      content: utf8FatalDecoder.decode(buffer),
      encoding: hasUtf8Bom(buffer) ? 'utf8bom' : 'utf8'
    }
  } catch {
    return { content: iconv.decode(buffer, 'gb18030'), encoding: 'gb18030' }
  }
}

export function decodeText(buffer: Buffer, encoding: FileEncoding): string {
  if (encoding === 'utf8bom') return iconv.decode(buffer, 'utf8')
  return iconv.decode(buffer, encoding)
}

export function encodeText(content: string, encoding: FileEncoding): Buffer {
  if (encoding === 'utf8bom') return iconv.encode(content, 'utf8', { addBOM: true })
  return iconv.encode(content, encoding)
}
