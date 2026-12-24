import { useAppStore } from './store'
import { isImageFile } from './file-types'

const normalizeSeparators = (value: string): string => value.split('/').join('\\')

export async function openFileInEditor(
  filePath: string,
  line?: number,
  lineEnd?: number
): Promise<void> {
  const state = useAppStore.getState()
  const target = normalizeSeparators(filePath)
  const fileRoot = [...state.workspaceRoots]
    .sort((left, right) => right.length - left.length)
    .find(
      (root) =>
        target === root ||
        target.startsWith(`${root}\\`) ||
        target.startsWith(`${root}/`)
    )
  if (!fileRoot) return
  const existing = state.openFiles.find((file) => normalizeSeparators(file.path) === target)
  // A fresh reveal token on every click lets the editor re-run the line reveal even when
  // the file is already open and active (its Monaco instance does not remount).
  const revealToken = Date.now()
  if (existing) {
    state.openFile({ ...existing, revealLine: line, revealLineEnd: lineEnd, revealToken })
    return
  }
  const name = target.split(/[\\/]/).pop() ?? target
  if (isImageFile(name)) {
    state.openFile({
      path: target,
      name,
      kind: 'image',
      content: '',
      savedContent: '',
      encoding: 'utf8',
      revealToken
    })
    return
  }
  try {
    const result = await window.localAgent.files.readDetailed(fileRoot, target)
    state.openFile({
      path: target,
      name,
      kind: 'text',
      content: result.content,
      savedContent: result.content,
      encoding: result.encoding,
      revealLine: line,
      revealLineEnd: lineEnd,
      revealToken
    })
  } catch (error) {
    console.error(error)
  }
}

// 右键“打开方式”可能选中工作区之外的文件：此时用文件所在目录作为读取根目录。
export async function openPathFromShell(filePath: string): Promise<void> {
  const state = useAppStore.getState()
  const target = normalizeSeparators(filePath)
  const insideWorkspace = [...state.workspaceRoots].some(
    (root) =>
      target === normalizeSeparators(root) ||
      target.startsWith(`${normalizeSeparators(root)}\\`)
  )
  if (insideWorkspace) {
    await openFileInEditor(target)
    return
  }
  const name = target.split(/[\\/]/).pop() ?? target
  const parent = target.slice(0, target.lastIndexOf('\\'))
  const revealToken = Date.now()
  if (isImageFile(name)) {
    state.openFile({
      path: target,
      name,
      kind: 'image',
      content: '',
      savedContent: '',
      encoding: 'utf8',
      revealToken
    })
    return
  }
  try {
    const result = await window.localAgent.files.readDetailed(parent, target)
    state.openFile({
      path: target,
      name,
      kind: 'text',
      content: result.content,
      savedContent: result.content,
      encoding: result.encoding,
      revealToken
    })
  } catch (error) {
    console.error(error)
  }
}
