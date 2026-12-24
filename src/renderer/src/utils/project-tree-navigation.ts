import type { FileNode } from '../../../shared/types'
import {
  isWorkspacePathExpanded,
  type WorkspaceExpandedPaths
} from './project-tree-state'

export function flattenVisibleProjectNodes(
  nodes: FileNode[],
  expandedPaths: WorkspaceExpandedPaths,
  depth = 0
): FileNode[] {
  const visible: FileNode[] = []
  for (const node of nodes) {
    visible.push(node)
    if (
      node.kind === 'directory' &&
      node.children?.length &&
      isWorkspacePathExpanded(expandedPaths, node.path, depth < 1)
    ) {
      visible.push(...flattenVisibleProjectNodes(node.children, expandedPaths, depth + 1))
    }
  }
  return visible
}

export function adjacentVisibleProjectNode(
  nodes: FileNode[],
  selectedPath: string,
  direction: -1 | 1
): FileNode | null {
  if (!nodes.length) return null
  const currentIndex = nodes.findIndex((node) => node.path === selectedPath)
  const nextIndex = currentIndex < 0
    ? direction > 0 ? 0 : nodes.length - 1
    : Math.min(nodes.length - 1, Math.max(0, currentIndex + direction))
  return nodes[nextIndex] ?? null
}
