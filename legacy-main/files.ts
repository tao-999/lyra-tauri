import { promises as fs } from 'node:fs'
import path from 'node:path'
import type {
  FileEncoding,
  FileNode,
  TextFileReadResult
} from '../shared/types'
import { workspaceChangeTracker, type WorkspaceChangeSource } from './workspace-change-tracker.ts'
import {
  compareWorkspaceEntries,
  decodeBuffer,
  decodeText,
  detectTextEncoding,
  encodeText,
  ignoredNames,
  resolveInWorkspace,
  resolveSecurelyInWorkspace,
  type WorkspaceRootRef
} from './workspace-text.ts'

export { detectTextEncoding, resolveInWorkspace, resolveSecurelyInWorkspace } from './workspace-text.ts'
export type { WorkspaceRootRef } from './workspace-text.ts'
export {
  searchWorkspace,
  searchWorkspaceDetailed,
  terminateSearchWorkers
} from './workspace-search.ts'

export async function buildFileTree(
  root: string,
  maxDepth = Number.POSITIVE_INFINITY
): Promise<FileNode[]> {
  const walk = async (directory: string, depth: number): Promise<FileNode[]> => {
    if (depth > maxDepth) return []
    const entries = await fs.readdir(directory, { withFileTypes: true })
    const visible = entries
      .filter((entry) => !ignoredNames.has(entry.name))
      .sort(compareWorkspaceEntries)

    const nodes: FileNode[] = []
    for (const entry of visible) {
      const fullPath = path.join(directory, entry.name)
      if (entry.isDirectory()) {
        nodes.push({
          name: entry.name,
          path: fullPath,
          kind: 'directory',
          children: await walk(fullPath, depth + 1)
        })
      } else if (entry.isFile()) {
        nodes.push({ name: entry.name, path: fullPath, kind: 'file' })
      }
    }
    return nodes
  }

  return walk(path.resolve(root), 0)
}

export async function readTextFileDetailed(
  root: WorkspaceRootRef,
  filePath: string,
  requestedEncoding?: FileEncoding
): Promise<TextFileReadResult> {
  const absolute = await resolveSecurelyInWorkspace(root, filePath)
  const stat = await fs.stat(absolute)
  if (stat.size > 8 * 1024 * 1024) throw new Error('文件超过 8MB，请使用外部程序打开')
  const buffer = await fs.readFile(absolute)
  if (requestedEncoding) {
    return { content: decodeText(buffer, requestedEncoding), encoding: requestedEncoding }
  }
  // 不指定编码时走单趟探测+解码，避免对整文件重复解码两次。
  return decodeBuffer(buffer)
}

export async function readTextFile(root: WorkspaceRootRef, filePath: string): Promise<string> {
  return (await readTextFileDetailed(root, filePath)).content
}

export async function writeTextFile(
  root: WorkspaceRootRef,
  filePath: string,
  content: string,
  requestedEncoding?: FileEncoding,
  source: Exclude<WorkspaceChangeSource, 'external'> = 'user'
): Promise<void> {
  const absolute = await resolveSecurelyInWorkspace(root, filePath, true)
  await fs.mkdir(path.dirname(absolute), { recursive: true })
  let encoding = requestedEncoding
  let existed = true
  if (!encoding) {
    try {
      encoding = detectTextEncoding(await fs.readFile(absolute))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      existed = false
      encoding = 'utf8'
    }
  } else {
    try {
      await fs.access(absolute)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      existed = false
    }
  }
  workspaceChangeTracker.note(absolute, existed ? 'content' : 'structure', source)
  await fs.writeFile(absolute, encodeText(content, encoding))
}

export async function renameWorkspaceEntry(
  root: string,
  sourcePath: string,
  nextName: string
): Promise<string> {
  const cleanName = nextName.trim()
  if (!cleanName || cleanName.includes('/') || cleanName.includes('\\')) {
    throw new Error('文件名无效')
  }
  const source = await resolveSecurelyInWorkspace(root, sourcePath)
  const target = await resolveSecurelyInWorkspace(
    root,
    path.join(path.dirname(source), cleanName),
    true
  )
  await fs.rename(source, target)
  return target
}

export async function renameWorkspaceRoot(root: string, nextName: string): Promise<string> {
  const cleanName = nextName.trim()
  if (!cleanName || cleanName.includes('/') || cleanName.includes('\\')) {
    throw new Error('文件夹名称无效')
  }
  const source = path.resolve(root)
  const sourceStat = await fs.stat(source)
  if (!sourceStat.isDirectory()) throw new Error('项目根路径不是文件夹')
  const target = path.join(path.dirname(source), cleanName)
  if (path.resolve(target) === source) return source
  try {
    await fs.access(target)
    throw new Error('同级目录中已存在同名文件或文件夹')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  await fs.rename(source, target)
  return target
}

export async function deleteWorkspaceEntry(root: WorkspaceRootRef, targetPath: string): Promise<void> {
  const target = await resolveSecurelyInWorkspace(root, targetPath)
  const base = typeof root === 'string' ? root : root.workspaceRoot
  if (path.resolve(target) === path.resolve(base)) throw new Error('不能删除工作区根目录')
  await fs.rm(target, { recursive: true, force: false })
}

export async function createWorkspaceEntry(
  root: WorkspaceRootRef,
  parentPath: string,
  name: string,
  kind: 'file' | 'directory',
  recursive = false
): Promise<string> {
  const cleanName = name.trim()
  if (!cleanName || cleanName.includes('/') || cleanName.includes('\\')) {
    throw new Error('名称无效')
  }
  const parent = resolveInWorkspace(root, parentPath)
  const target = await resolveSecurelyInWorkspace(root, path.join(parent, cleanName), true)
  if (kind === 'directory') await fs.mkdir(target, { recursive })
  else await fs.writeFile(target, '', { encoding: 'utf8', flag: 'wx' })
  return target
}

export async function duplicateWorkspaceEntry(root: string, sourcePath: string): Promise<string> {
  const source = await resolveSecurelyInWorkspace(root, sourcePath)
  const parsed = path.parse(source)
  let index = 1
  let target = ''
  while (true) {
    const suffix = index === 1 ? ' - 副本' : ` - 副本 ${index}`
    target = await resolveSecurelyInWorkspace(
      root,
      path.join(parsed.dir, `${parsed.name}${suffix}${parsed.ext}`),
      true
    )
    try {
      await fs.access(target)
      index += 1
    } catch {
      break
    }
  }
  await fs.cp(source, target, { recursive: true, errorOnExist: true })
  return target
}

export async function copyWorkspaceEntry(
  root: WorkspaceRootRef,
  sourcePath: string,
  targetPath: string
): Promise<string> {
  const source = await resolveSecurelyInWorkspace(root, sourcePath)
  const target = await resolveSecurelyInWorkspace(root, targetPath, true)
  await fs.mkdir(path.dirname(target), { recursive: true })
  await fs.cp(source, target, { recursive: true, errorOnExist: true })
  return target
}

export async function moveWorkspaceEntry(
  root: WorkspaceRootRef,
  sourcePath: string,
  targetPath: string
): Promise<string> {
  const source = await resolveSecurelyInWorkspace(root, sourcePath)
  const target = await resolveSecurelyInWorkspace(root, targetPath, true)
  await fs.mkdir(path.dirname(target), { recursive: true })
  await fs.rename(source, target)
  return target
}

async function resolveWorkspaceTransfer(
  sourceRoot: string,
  sourcePath: string,
  targetRoot: string,
  targetDirectory: string,
  overwrite = false
): Promise<{ source: string; target: string; targetExists: boolean }> {
  const source = await resolveSecurelyInWorkspace(sourceRoot, sourcePath)
  const directory = await resolveSecurelyInWorkspace(targetRoot, targetDirectory)
  const directoryStat = await fs.stat(directory)
  if (!directoryStat.isDirectory()) throw new Error('粘贴或拖拽目标必须是文件夹')
  const sourceStat = await fs.stat(source)
  const target = await resolveSecurelyInWorkspace(
    targetRoot,
    path.join(directory, path.basename(source)),
    true
  )
  const sourceToDirectory = path.relative(source, directory)
  if (
    sourceStat.isDirectory() &&
    (sourceToDirectory === '' ||
      (!sourceToDirectory.startsWith('..') && !path.isAbsolute(sourceToDirectory)))
  ) {
    throw new Error('不能把文件夹移动或复制到自身内部')
  }
  if (path.resolve(source) === path.resolve(target)) {
    throw new Error('来源与目标位置相同')
  }
  let targetExists = false
  try {
    await fs.access(target)
    targetExists = true
  } catch {
    targetExists = false
  }
  if (targetExists && !overwrite) {
    throw new Error(`目标目录已存在“${path.basename(source)}”`)
  }
  return { source, target, targetExists }
}

export async function copyWorkspaceEntryToDirectory(
  sourceRoot: string,
  sourcePath: string,
  targetRoot: string,
  targetDirectory: string,
  overwrite = false
): Promise<string> {
  const { source, target, targetExists } = await resolveWorkspaceTransfer(
    sourceRoot,
    sourcePath,
    targetRoot,
    targetDirectory,
    overwrite
  )
  if (targetExists) await fs.rm(target, { recursive: true, force: false })
  await fs.cp(source, target, { recursive: true, errorOnExist: true, force: false })
  return target
}

export async function moveWorkspaceEntryToDirectory(
  sourceRoot: string,
  sourcePath: string,
  targetRoot: string,
  targetDirectory: string,
  overwrite = false
): Promise<string> {
  const { source, target, targetExists } = await resolveWorkspaceTransfer(
    sourceRoot,
    sourcePath,
    targetRoot,
    targetDirectory,
    overwrite
  )
  if (targetExists) await fs.rm(target, { recursive: true, force: false })
  try {
    await fs.rename(source, target)
  } catch (error) {
    if (!(error && typeof error === 'object' && 'code' in error && error.code === 'EXDEV')) {
      throw error
    }
    await fs.cp(source, target, { recursive: true, errorOnExist: true, force: false })
    await fs.rm(source, { recursive: true })
  }
  return target
}

export async function workspaceEntryInfo(
  root: WorkspaceRootRef,
  targetPath: string
): Promise<Record<string, unknown>> {
  const target = await resolveSecurelyInWorkspace(root, targetPath)
  const stat = await fs.stat(target)
  return {
    path: target,
    kind: stat.isDirectory() ? 'directory' : stat.isFile() ? 'file' : 'other',
    size: stat.size,
    createdAt: stat.birthtime.toISOString(),
    modifiedAt: stat.mtime.toISOString()
  }
}
