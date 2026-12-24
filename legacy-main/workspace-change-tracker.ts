import path from 'node:path'

export type WorkspaceChangeKind = 'content' | 'structure'
export type WorkspaceChangeSource = 'agent' | 'user' | 'external'

export type ClassifiedWorkspaceChange = {
  path: string
  kind: WorkspaceChangeKind
  source: WorkspaceChangeSource
}

type ExpectedWorkspaceChange = {
  kind: WorkspaceChangeKind
  source: Exclude<WorkspaceChangeSource, 'external'>
  expiresAt: number
}

function normalizedPath(value: string): string {
  const resolved = path.resolve(value)
  return process.platform === 'win32' ? resolved.toLocaleLowerCase('en-US') : resolved
}

export class WorkspaceChangeTracker {
  private readonly expected = new Map<string, ExpectedWorkspaceChange>()

  note(
    filePath: string,
    kind: WorkspaceChangeKind,
    source: Exclude<WorkspaceChangeSource, 'external'>,
    now = Date.now()
  ): void {
    this.prune(now)
    this.expected.set(normalizedPath(filePath), {
      kind,
      source,
      expiresAt: now + 3_000
    })
  }

  classify(
    root: string,
    eventType: string,
    fileName: string | Buffer | null,
    now = Date.now()
  ): ClassifiedWorkspaceChange | null {
    this.prune(now)
    const relative = typeof fileName === 'string' ? fileName : fileName?.toString() ?? ''
    const absolute = relative ? path.resolve(root, relative) : path.resolve(root)
    const expected = this.expected.get(normalizedPath(absolute))
    if (expected) {
      return { path: absolute, kind: expected.kind, source: expected.source }
    }
    return {
      path: absolute,
      kind: eventType === 'rename' ? 'structure' : 'content',
      source: 'external'
    }
  }

  private prune(now: number): void {
    for (const [filePath, entry] of this.expected) {
      if (entry.expiresAt <= now) this.expected.delete(filePath)
    }
  }
}

export const workspaceChangeTracker = new WorkspaceChangeTracker()
