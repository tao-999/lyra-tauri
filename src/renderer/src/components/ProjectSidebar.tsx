import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  ChevronDown,
  ChevronRight,
  Copy,
  CopyPlus,
  ExternalLink,
  FileCode2,
  FilePlus2,
  FileText,
  Folder,
  FolderOpen,
  FolderPlus,
  FolderSearch,
  Image as ImageIcon,
  Pencil,
  RefreshCw,
  Trash2,
  X
} from 'lucide-react'
import type { FileNode } from '../../../shared/types'
import { isImageFile } from '../file-types'
import { isCodeLikeFile } from '../file-language'
import { useAppStore } from '../store'
import { confirmDialog } from './ConfirmDialog'
import { placeViewportMenu } from '../utils/viewport-menu'
import {
  adjacentVisibleProjectNode,
  flattenVisibleProjectNodes
} from '../utils/project-tree-navigation'
import {
  isWorkspacePathExpanded,
  type WorkspaceExpandedPaths
} from '../utils/project-tree-state'

type ContextMenuState = {
  anchorX: number
  anchorY: number
  left: number
  top: number
  horizontal: 'right' | 'left'
  vertical: 'down' | 'up'
  node: FileNode
}

type CreateState = {
  parent: FileNode
  kind: 'file' | 'directory'
}

type FileClipboardState = {
  node: FileNode
  root: string
}

function normalizedPath(value: string): string {
  return value.replace(/\//g, '\\').replace(/\\+$/, '').toLocaleLowerCase()
}

function parentPath(value: string): string {
  return value.replace(/[\\/][^\\/]+$/, '')
}

function findTreeNode(nodes: FileNode[], targetPath: string): FileNode | null {
  for (const node of nodes) {
    if (normalizedPath(node.path) === normalizedPath(targetPath)) return node
    const child = node.children ? findTreeNode(node.children, targetPath) : null
    if (child) return child
  }
  return null
}

function iconForFile(name: string): React.JSX.Element {
  if (isImageFile(name)) {
    return <ImageIcon size={15} />
  }
  if (isCodeLikeFile(name)) {
    return <FileCode2 size={15} />
  }
  return <FileText size={15} />
}

function InlineRename({
  node,
  onCommit,
  onCancel
}: {
  node: FileNode
  onCommit: (value: string) => Promise<void>
  onCancel: () => void
}): React.JSX.Element {
  const [value, setValue] = useState(node.name)

  return (
    <input
      className="tree-rename-input"
      autoFocus
      value={value}
      onFocus={(event) => {
        const dot = value.lastIndexOf('.')
        event.currentTarget.setSelectionRange(0, node.kind === 'file' && dot > 0 ? dot : value.length)
      }}
      onChange={(event) => setValue(event.target.value)}
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        event.stopPropagation()
        if (event.key === 'Enter') void onCommit(value)
        if (event.key === 'Escape') onCancel()
      }}
      onBlur={() => {
        if (value.trim() && value !== node.name) void onCommit(value)
        else onCancel()
      }}
    />
  )
}

function ProjectTreeNode({
  node,
  depth,
  selectedPath,
  renamingPath,
  creating,
  onCreateCommit,
  onCreateCancel,
  onOpenFile,
  onSelect,
  onContextMenu,
  onRename,
  onRenameCancel,
  draggingPath,
  dropTargetPath,
  onDragStart,
  onDragEnd,
  onDragOver,
  onDragLeave,
  onDrop,
  expandedPaths,
  onExpandedChange
}: {
  node: FileNode
  depth: number
  selectedPath: string
  renamingPath: string
  creating: CreateState | null
  onCreateCommit: (value: string) => Promise<void>
  onCreateCancel: () => void
  onOpenFile: (path: string, line?: number) => Promise<void>
  onSelect: (node: FileNode) => void
  onContextMenu: (event: React.MouseEvent<HTMLButtonElement>, node: FileNode) => void
  onRename: (node: FileNode, value: string) => Promise<void>
  onRenameCancel: () => void
  draggingPath: string
  dropTargetPath: string
  onDragStart: (event: React.DragEvent<HTMLButtonElement>, node: FileNode) => void
  onDragEnd: () => void
  onDragOver: (event: React.DragEvent<HTMLButtonElement>, node: FileNode) => boolean
  onDragLeave: (event: React.DragEvent<HTMLButtonElement>, node: FileNode) => void
  onDrop: (event: React.DragEvent<HTMLButtonElement>, node: FileNode) => void
  expandedPaths: WorkspaceExpandedPaths
  onExpandedChange: (path: string, expanded: boolean) => void
}): React.JSX.Element {
  const expanded = isWorkspacePathExpanded(expandedPaths, node.path, depth < 1)
  const selected = selectedPath === node.path
  const renaming = renamingPath === node.path
  // 新建目标目录即使处于收起状态也要展开，让内联输入框可见。
  const isCreateParent =
    Boolean(creating) && normalizedPath(creating!.parent.path) === normalizedPath(node.path)

  if (node.kind === 'directory') {
    return (
      <div className="tree-group">
        <button
          className={`tree-row directory ${selected ? 'selected' : ''} ${
            draggingPath === node.path ? 'dragging' : ''
          } ${dropTargetPath === node.path ? 'drop-target' : ''}`}
          style={{ paddingLeft: 7 + depth * 12 }}
          draggable={!renaming && depth > 0}
          onClick={() => {
            onSelect(node)
            onExpandedChange(node.path, !expanded)
          }}
          onContextMenu={(event) => onContextMenu(event, node)}
          onDragStart={(event) => onDragStart(event, node)}
          onDragEnd={onDragEnd}
          onDragEnter={(event) => {
            if (onDragOver(event, node)) onExpandedChange(node.path, true)
          }}
          onDragOver={(event) => onDragOver(event, node)}
          onDragLeave={(event) => onDragLeave(event, node)}
          onDrop={(event) => onDrop(event, node)}
          title={node.path}
          data-tree-path={node.path}
        >
          {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          {expanded ? <FolderOpen size={15} /> : <Folder size={15} />}
          {renaming ? (
            <InlineRename
              node={node}
              onCommit={(value) => onRename(node, value)}
              onCancel={onRenameCancel}
            />
          ) : (
            <span>{node.name}</span>
          )}
        </button>
        {isCreateParent ? (
          <div
            className="tree-row file creating"
            style={{ paddingLeft: 22 + (depth + 1) * 12 }}
            title={`在 ${node.path} 下新建${creating!.kind === 'file' ? '文件' : '文件夹'}`}
          >
            {creating!.kind === 'directory' ? <Folder size={15} /> : <FileText size={15} />}
            <input
              className="tree-rename-input"
              autoFocus
              defaultValue=""
              placeholder={creating!.kind === 'file' ? '文件名，如 main.ts' : '文件夹名称'}
              onClick={(event) => event.stopPropagation()}
              onKeyDown={(event) => {
                event.stopPropagation()
                const value = event.currentTarget.value
                if (event.key === 'Enter') {
                  if (value.trim()) void onCreateCommit(value)
                  else onCreateCancel()
                }
                if (event.key === 'Escape') onCreateCancel()
              }}
              onBlur={(event) => {
                if (event.currentTarget.value.trim()) void onCreateCommit(event.currentTarget.value)
                else onCreateCancel()
              }}
            />
          </div>
        ) : null}
        {expanded &&
          node.children?.map((child) => (
            <ProjectTreeNode
              key={child.path}
              node={child}
              depth={depth + 1}
              selectedPath={selectedPath}
              renamingPath={renamingPath}
              creating={creating}
              onCreateCommit={onCreateCommit}
              onCreateCancel={onCreateCancel}
              onOpenFile={onOpenFile}
              onSelect={onSelect}
              onContextMenu={onContextMenu}
              onRename={onRename}
              onRenameCancel={onRenameCancel}
              draggingPath={draggingPath}
              dropTargetPath={dropTargetPath}
              onDragStart={onDragStart}
              onDragEnd={onDragEnd}
              onDragOver={onDragOver}
              onDragLeave={onDragLeave}
              onDrop={onDrop}
              expandedPaths={expandedPaths}
              onExpandedChange={onExpandedChange}
            />
          ))}
      </div>
    )
  }

  return (
    <button
      className={`tree-row file ${selected ? 'selected' : ''} ${
        draggingPath === node.path ? 'dragging' : ''
      }`}
      style={{ paddingLeft: 22 + depth * 12 }}
      draggable={!renaming}
      onClick={() => {
        onSelect(node)
        if (!renaming) void onOpenFile(node.path)
      }}
      onContextMenu={(event) => onContextMenu(event, node)}
      onDragStart={(event) => onDragStart(event, node)}
      onDragEnd={onDragEnd}
      title={node.path}
      data-tree-path={node.path}
    >
      {iconForFile(node.name)}
      {renaming ? (
        <InlineRename
          node={node}
          onCommit={(value) => onRename(node, value)}
          onCancel={onRenameCancel}
        />
      ) : (
        <span>{node.name}</span>
      )}
    </button>
  )
}

export function ProjectSidebar({
  onOpenFile
}: {
  onOpenFile: (path: string, line?: number) => Promise<void>
}): React.JSX.Element {
  const root = useAppStore((state) => state.workspaceRoot)
  const workspaceRoots = useAppStore((state) => state.workspaceRoots)
  const workspaceTrees = useAppStore((state) => state.workspaceTrees)
  const setWorkspace = useAppStore((state) => state.setWorkspace)
  const setFileTreeForRoot = useAppStore((state) => state.setFileTreeForRoot)
  const expandedWorkspacePaths = useAppStore((state) => state.expandedWorkspacePaths)
  const setWorkspacePathExpanded = useAppStore((state) => state.setWorkspacePathExpanded)
  const setActiveWorkspace = useAppStore((state) => state.setActiveWorkspace)
  const renameWorkspaceRoot = useAppStore((state) => state.renameWorkspaceRoot)
  const closeWorkspace = useAppStore((state) => state.closeWorkspace)
  const renameOpenPath = useAppStore((state) => state.renameOpenPath)
  const removeOpenPath = useAppStore((state) => state.removeOpenPath)
  const activeEditorFilePath = useAppStore((state) => state.activeFilePath)
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [selectedNode, setSelectedNode] = useState<FileNode | null>(null)
  const [renamingPath, setRenamingPath] = useState('')
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null)
  const [creating, setCreating] = useState<CreateState | null>(null)
  const [fileClipboard, setFileClipboard] = useState<FileClipboardState | null>(null)
  const [dragSource, setDragSource] = useState<FileClipboardState | null>(null)
  const [dropTargetPath, setDropTargetPath] = useState('')
  const contextMenuRef = useRef<HTMLDivElement>(null)
  const sidebarRef = useRef<HTMLElement>(null)

  const openWorkspace = async (): Promise<void> => {
    const result = await window.localAgent.workspace.open()
    if (result) {
      setWorkspace(result.root, result.tree)
      setSelectedNode(null)
    }
  }

  const findRoot = (targetPath: string): string =>
    [...workspaceRoots]
      .sort((left, right) => right.length - left.length)
      .find(
        (item) =>
          targetPath === item ||
          targetPath.startsWith(`${item}\\`) ||
          targetPath.startsWith(`${item}/`)
      ) ?? ''

  const refreshRoot = async (targetRoot: string): Promise<void> => {
    if (!targetRoot) return
    setLoading(true)
    setLoadError('')
    try {
      setFileTreeForRoot(targetRoot, await window.localAgent.workspace.tree(targetRoot))
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : String(error))
    } finally {
      setLoading(false)
    }
  }

  const renameNode = async (node: FileNode, value: string): Promise<void> => {
    const nodeRoot = findRoot(node.path)
    if (!nodeRoot || value.trim() === node.name) {
      setRenamingPath('')
      return
    }
    try {
      if (node.path === nodeRoot) {
        const renamed = await window.localAgent.workspace.rename(nodeRoot, value.trim())
        renameWorkspaceRoot(nodeRoot, renamed.root, renamed.tree)
        setSelectedNode({
          ...node,
          name: renamed.root.split(/[\\/]/).pop() || value.trim(),
          path: renamed.root,
          children: renamed.tree
        })
        return
      }
      const nextPath = await window.localAgent.files.rename(nodeRoot, node.path, value.trim())
      renameOpenPath(node.path, nextPath)
      setSelectedNode({ ...node, name: value.trim(), path: nextPath })
      await refreshRoot(nodeRoot)
    } finally {
      setRenamingPath('')
    }
  }

  const deleteNode = async (node: FileNode): Promise<void> => {
    const nodeRoot = findRoot(node.path)
    if (!nodeRoot || node.path === nodeRoot) return
    const accepted = await confirmDialog(
      `确定删除${node.kind === 'directory' ? '文件夹' : '文件'}“${node.name}”吗？`
    )
    if (!accepted) return
    try {
      await window.localAgent.files.delete(nodeRoot, node.path)
      removeOpenPath(node.path)
      setSelectedNode(null)
      await refreshRoot(nodeRoot)
    } catch (error) {
      // 删除失败（最常见：文件夹内有文件被其他程序占用，fs.rm 抛 EPERM/EBUSY）
      // 之前被 void 静默吞掉，用户只看到「没反应」。这里给出明确提示。
      const detail = error instanceof Error ? error.message : String(error)
      const hint = /EPERM|EBUSY|ENOTEMPTY/i.test(detail)
        ? '可能有文件正被其他程序占用，请关闭后重试。'
        : ''
      await confirmDialog(`删除“${node.name}”失败：${detail}${hint ? ` ${hint}` : ''}`)
      await refreshRoot(nodeRoot)
    }
  }

  const createEntry = async (value: string): Promise<void> => {
    const name = value.trim()
    if (!creating || !name) return
    const parentRoot = findRoot(creating.parent.path)
    if (!parentRoot) return
    const target = await window.localAgent.files.create(
      parentRoot,
      creating.parent.path,
      name,
      creating.kind
    )
    const kind = creating.kind
    setCreating(null)
    await refreshRoot(parentRoot)
    if (kind === 'file') await onOpenFile(target)
  }

  const canTransferTo = (source: FileClipboardState, target: FileNode): boolean => {
    if (target.kind !== 'directory') return false
    const sourcePath = normalizedPath(source.node.path)
    const targetPath = normalizedPath(target.path)
    if (source.node.kind === 'directory' && targetPath.startsWith(`${sourcePath}\\`)) return false
    if (sourcePath === targetPath) return false
    return normalizedPath(`${target.path}\\${source.node.name}`) !== sourcePath
  }

  const transferEntry = async (
    source: FileClipboardState,
    target: FileNode,
    mode: 'copy' | 'move'
  ): Promise<void> => {
    if (!canTransferTo(source, target)) return
    const targetRoot = findRoot(target.path)
    if (!targetRoot) return
    setLoadError('')
    setLoading(true)
    try {
      const executeTransfer = (overwrite = false): Promise<string> =>
        mode === 'copy'
          ? window.localAgent.files.copyToDirectory(
              source.root,
              source.node.path,
              targetRoot,
              target.path,
              overwrite
            )
          : window.localAgent.files.moveToDirectory(
              source.root,
              source.node.path,
              targetRoot,
              target.path,
              overwrite
            )
      let nextPath: string
      try {
        nextPath = await executeTransfer()
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (!message.includes('目标目录已存在')) throw error
        const accepted = await confirmDialog(
          `目标位置已存在“${source.node.name}”，是否替换？${
            source.node.kind === 'directory' ? '\n替换会移除目标文件夹中的旧内容。' : ''
          }`
        )
        if (!accepted) return
        nextPath = await executeTransfer(true)
      }
      if (mode === 'move') {
        renameOpenPath(source.node.path, nextPath)
        setSelectedNode({ ...source.node, path: nextPath })
      }
      await Promise.all(
        [...new Set([source.root, targetRoot])].map(async (workspaceRoot) => {
          setFileTreeForRoot(workspaceRoot, await window.localAgent.workspace.tree(workspaceRoot))
        })
      )
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : String(error))
    } finally {
      setLoading(false)
      setDropTargetPath('')
      setDragSource(null)
    }
  }

  const copyNode = (node: FileNode): void => {
    const nodeRoot = findRoot(node.path)
    if (!nodeRoot || normalizedPath(node.path) === normalizedPath(nodeRoot)) return
    setFileClipboard({ node, root: nodeRoot })
    setSelectedNode(node)
  }

  const pasteInto = (target: FileNode): void => {
    if (!fileClipboard) return
    void transferEntry(fileClipboard, target, 'copy')
  }

  const beginDrag = (event: React.DragEvent<HTMLButtonElement>, node: FileNode): void => {
    const nodeRoot = findRoot(node.path)
    if (!nodeRoot || normalizedPath(node.path) === normalizedPath(nodeRoot)) {
      event.preventDefault()
      return
    }
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData('text/plain', node.path)
    setSelectedNode(node)
    setDragSource({ node, root: nodeRoot })
  }

  const dragOverDirectory = (
    event: React.DragEvent<HTMLButtonElement>,
    target: FileNode
  ): boolean => {
    if (!dragSource || !canTransferTo(dragSource, target)) return false
    event.preventDefault()
    event.stopPropagation()
    event.dataTransfer.dropEffect = 'move'
    setDropTargetPath(target.path)
    return true
  }

  const leaveDropTarget = (
    event: React.DragEvent<HTMLButtonElement>,
    target: FileNode
  ): void => {
    if (
      event.relatedTarget instanceof Node &&
      event.currentTarget.contains(event.relatedTarget)
    ) {
      return
    }
    setDropTargetPath((current) => (current === target.path ? '' : current))
  }

  const dropIntoDirectory = (
    event: React.DragEvent<HTMLButtonElement>,
    target: FileNode
  ): void => {
    event.preventDefault()
    event.stopPropagation()
    if (dragSource) void transferEntry(dragSource, target, 'move')
  }

  const rootNodes: FileNode[] = workspaceRoots.map((item) => ({
    name: item.split(/[\\/]/).pop() || item,
    path: item,
    kind: 'directory',
    children: workspaceTrees[item] ?? []
  }))

  // 树内始终只保留一个高亮：优先高亮编辑器当前打开的文件；
  // 若该文件所在层级尚未展开（或不在可见节点中），则回退高亮最近的已展开祖先目录。
  const highlightedTreePath = useMemo(() => {
    if (!activeEditorFilePath) return ''
    const visible = new Set(
      flattenVisibleProjectNodes(rootNodes, expandedWorkspacePaths).map((node) =>
        normalizedPath(node.path)
      )
    )
    const self = normalizedPath(activeEditorFilePath)
    if (visible.has(self)) return activeEditorFilePath
    let ancestor = parentPath(activeEditorFilePath)
    while (ancestor) {
      if (visible.has(normalizedPath(ancestor))) return ancestor
      const next = parentPath(ancestor)
      if (next === ancestor) break
      ancestor = next
    }
    return ''
  }, [activeEditorFilePath, rootNodes, expandedWorkspacePaths])

  // 切换编辑器当前文件时，自动展开该文件在资源管理器中所处的目录链。
  useEffect(() => {
    if (!activeEditorFilePath) return
    if (!findTreeNode(rootNodes, activeEditorFilePath)) return
    const expandedPaths = useAppStore.getState().expandedWorkspacePaths
    let ancestor = parentPath(activeEditorFilePath)
    while (ancestor) {
      const isRootDir = workspaceRoots.some((item) => normalizedPath(item) === normalizedPath(ancestor))
      if (
        !isRootDir &&
        findTreeNode(rootNodes, ancestor) &&
        !isWorkspacePathExpanded(expandedPaths, ancestor)
      ) {
        setWorkspacePathExpanded(ancestor, true)
      }
      const next = parentPath(ancestor)
      if (next === ancestor) break
      ancestor = next
    }
  }, [activeEditorFilePath, rootNodes])

  useEffect(() => {
    workspaceRoots.forEach((item) => void refreshRoot(item))
  }, [workspaceRoots.join('|')])

  useEffect(() => {
    if (!contextMenu) return
    const close = (): void => setContextMenu(null)
    const closeOnScroll = (event: Event): void => {
      if (event.target instanceof Node) {
        // 只有菜单自身、或树列表所在容器滚动才会使锁定点失效；
        // 聊天区流式回复的自动吸底滚动（capture 会捕到所有元素）绝不能误关菜单。
        if (contextMenuRef.current?.contains(event.target)) return
        if (event.target !== document && !sidebarRef.current?.contains(event.target)) return
      }
      close()
    }
    window.addEventListener('pointerdown', close)
    window.addEventListener('resize', close)
    window.addEventListener('scroll', closeOnScroll, true)
    return () => {
      window.removeEventListener('pointerdown', close)
      window.removeEventListener('resize', close)
      window.removeEventListener('scroll', closeOnScroll, true)
    }
  }, [contextMenu])

  useLayoutEffect(() => {
    if (!contextMenu || !contextMenuRef.current) return
    const menu = contextMenuRef.current
    const placement = placeViewportMenu({
      anchorX: contextMenu.anchorX,
      anchorY: contextMenu.anchorY,
      menuWidth: menu.offsetWidth,
      menuHeight: menu.offsetHeight,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight
    })
    if (
      placement.left === contextMenu.left &&
      placement.top === contextMenu.top &&
      placement.horizontal === contextMenu.horizontal &&
      placement.vertical === contextMenu.vertical
    ) {
      return
    }
    setContextMenu((current) => (current ? { ...current, ...placement } : current))
  }, [contextMenu])

  useEffect(() => {
    const handleKeys = (event: KeyboardEvent): void => {
      if (
        event.target instanceof HTMLInputElement ||
        event.target instanceof HTMLTextAreaElement ||
        (event.target instanceof HTMLElement && event.target.isContentEditable)
      ) return
      if (!sidebarRef.current?.contains(document.activeElement)) return
      const selectedRoot = selectedNode ? findRoot(selectedNode.path) : ''
      const modifier = event.ctrlKey || event.metaKey
      if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
        const visibleNodes = flattenVisibleProjectNodes(rootNodes, expandedWorkspacePaths)
        const target = adjacentVisibleProjectNode(
          visibleNodes,
          selectedNode?.path ?? '',
          event.key === 'ArrowDown' ? 1 : -1
        )
        if (target) {
          event.preventDefault()
          setContextMenu(null)
          setSelectedNode(target)
          if (target.kind === 'file') void onOpenFile(target.path)
          requestAnimationFrame(() => {
            const row = [...(sidebarRef.current?.querySelectorAll<HTMLButtonElement>('[data-tree-path]') ?? [])]
              .find((item) => item.dataset.treePath === target.path)
            row?.focus({ preventScroll: true })
            row?.scrollIntoView({ block: 'nearest' })
          })
        }
        return
      }
      if (modifier && event.key.toLocaleLowerCase() === 'c' && selectedNode) {
        if (window.getSelection()?.toString()) return
        event.preventDefault()
        copyNode(selectedNode)
        return
      }
      if (modifier && event.key.toLocaleLowerCase() === 'v' && fileClipboard) {
        const fallbackRoot = rootNodes.find((node) => node.path === root) ?? rootNodes[0]
        const target =
          selectedNode?.kind === 'directory'
            ? selectedNode
            : selectedNode
              ? findTreeNode(rootNodes, parentPath(selectedNode.path))
              : fallbackRoot
        if (target?.kind === 'directory') {
          event.preventDefault()
          pasteInto(target)
        }
        return
      }
      if (event.key === 'F2' && selectedNode) {
        event.preventDefault()
        setRenamingPath(selectedNode.path)
      }
      if (event.key === 'Delete' && selectedNode && selectedNode.path !== selectedRoot) {
        event.preventDefault()
        void deleteNode(selectedNode)
      }
    }
    window.addEventListener('keydown', handleKeys)
    return () => window.removeEventListener('keydown', handleKeys)
  }, [
    selectedNode,
    root,
    workspaceRoots.join('|'),
    fileClipboard,
    workspaceTrees,
    expandedWorkspacePaths,
    onOpenFile
  ])

  const showContextMenu = (
    event: React.MouseEvent<HTMLButtonElement>,
    node: FileNode
  ): void => {
    event.preventDefault()
    event.stopPropagation()
    setSelectedNode(node)
    setContextMenu({
      anchorX: event.clientX,
      anchorY: event.clientY,
      left: event.clientX,
      top: event.clientY,
      horizontal: 'right',
      vertical: 'down',
      node
    })
  }
  const contextRoot = contextMenu ? findRoot(contextMenu.node.path) : ''
  const contextIsRoot = Boolean(contextMenu && contextMenu.node.path === contextRoot)

  return (
    <section ref={sidebarRef} className="project-sidebar">
      <header className="project-sidebar-head">
        <span title={root}>
          {workspaceRoots.length
            ? workspaceRoots.length === 1
              ? rootNodes[0].name
              : `${workspaceRoots.length} 个项目`
            : '未打开文件夹'}
        </span>
        <div className="header-actions">
          <button
            className="icon-button"
            onClick={() => workspaceRoots.forEach((item) => void refreshRoot(item))}
            disabled={!workspaceRoots.length}
            title="刷新全部项目"
          >
            <RefreshCw size={14} className={loading ? 'spin' : ''} />
          </button>
          <button className="icon-button prominent" onClick={() => void openWorkspace()} title="添加项目">
            <FolderPlus size={16} />
          </button>
        </div>
      </header>


      <div className="project-tree">
        {rootNodes.length ? (
          <>
            {rootNodes.map((rootNode) => (
              <div className={`workspace-root-node ${rootNode.path === root ? 'cwd' : ''}`} key={rootNode.path}>
                <ProjectTreeNode
                  node={rootNode}
                  depth={0}
                  selectedPath={highlightedTreePath}
                  renamingPath={renamingPath}
                  creating={creating}
                  onCreateCommit={createEntry}
                  onCreateCancel={() => setCreating(null)}
                  onOpenFile={onOpenFile}
                  onSelect={setSelectedNode}
                  onContextMenu={showContextMenu}
                  onRename={renameNode}
                  onRenameCancel={() => setRenamingPath('')}
                  draggingPath={dragSource?.node.path ?? ''}
                  dropTargetPath={dropTargetPath}
                  onDragStart={beginDrag}
                  onDragEnd={() => {
                    setDragSource(null)
                    setDropTargetPath('')
                  }}
                  onDragOver={dragOverDirectory}
                  onDragLeave={leaveDropTarget}
                  onDrop={dropIntoDirectory}
                  expandedPaths={expandedWorkspacePaths}
                  onExpandedChange={setWorkspacePathExpanded}
                />
                {rootNode.path === root && <span className="cwd-badge">CWD</span>}
              </div>
            ))}
            {loadError && <div className="project-tree-error">{loadError}</div>}
          </>
        ) : (
          <button className="project-open-empty" onClick={() => void openWorkspace()}>
            <FolderOpen size={28} />
            <strong>打开文件夹</strong>
            <span>项目目录会以树型结构显示</span>
          </button>
        )}
      </div>

      {contextMenu && createPortal(
        <div
          ref={contextMenuRef}
          className="project-context-menu"
          data-horizontal={contextMenu.horizontal}
          data-vertical={contextMenu.vertical}
          style={{ left: contextMenu.left, top: contextMenu.top }}
          onPointerDown={(event) => event.stopPropagation()}
        >
          {contextMenu.node.kind === 'file' && (
            <button
              onClick={() => {
                void onOpenFile(contextMenu.node.path)
                setContextMenu(null)
              }}
            >
              <FileText size={14} /> 打开
            </button>
          )}
          {contextMenu.node.kind === 'directory' && (
            <>
              <button
                onClick={() => {
                  setCreating({ parent: contextMenu.node, kind: 'file' })
                  setContextMenu(null)
                }}
              >
                <FilePlus2 size={14} /> 新建文件
              </button>
              <button
                onClick={() => {
                  setCreating({ parent: contextMenu.node, kind: 'directory' })
                  setContextMenu(null)
                }}
              >
                <FolderPlus size={14} /> 新建文件夹
              </button>
              {fileClipboard && (
                <button
                  disabled={!canTransferTo(fileClipboard, contextMenu.node)}
                  onClick={() => {
                    pasteInto(contextMenu.node)
                    setContextMenu(null)
                  }}
                >
                  <CopyPlus size={14} /> 粘贴
                  <kbd>Ctrl+V</kbd>
                </button>
              )}
            </>
          )}
          <button
            onClick={() => {
              setRenamingPath(contextMenu.node.path)
              setContextMenu(null)
            }}
          >
            <Pencil size={14} /> 重命名
            <kbd>F2</kbd>
          </button>
          {!contextIsRoot && (
            <button
              onClick={() => {
                copyNode(contextMenu.node)
                setContextMenu(null)
              }}
            >
              <Copy size={14} /> 复制
              <kbd>Ctrl+C</kbd>
            </button>
          )}
          <button
            onClick={() => {
              void navigator.clipboard.writeText(contextMenu.node.path)
              setContextMenu(null)
            }}
          >
            <Copy size={14} /> 复制路径
          </button>
          <button
            onClick={() => {
              void window.localAgent.files.openExternal(contextMenu.node.path)
              setContextMenu(null)
            }}
          >
            <ExternalLink size={14} /> 使用系统程序打开
          </button>
          <button
            onClick={() => {
              void window.localAgent.files.reveal(contextMenu.node.path)
              setContextMenu(null)
            }}
          >
            <FolderSearch size={14} /> 在资源管理器中显示
          </button>
          {!contextIsRoot ? (
            <button
              className="danger"
              onClick={() => {
                setContextMenu(null)
                void deleteNode(contextMenu.node)
              }}
            >
              <Trash2 size={14} /> 删除
              <kbd>Del</kbd>
            </button>
          ) : (
            <>
              {contextRoot !== root && (
                <button
                  onClick={() => {
                    setActiveWorkspace(contextRoot)
                    setContextMenu(null)
                  }}
                >
                  <FolderOpen size={14} /> 设为当前 CWD
                </button>
              )}
              <button
                className="danger"
                onClick={() => {
                  closeWorkspace(contextRoot)
                  setContextMenu(null)
                }}
              >
                <X size={14} /> 移除项目
              </button>
            </>
          )}
        </div>,
        document.body
      )}
    </section>
  )
}
