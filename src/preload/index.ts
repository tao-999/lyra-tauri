// Tauri 版 preload：与 Electron 版保持完全相同的 window.localAgent API 面，
// 渲染层（src/renderer）零改动。ipcRenderer.invoke → @tauri-apps/api invoke，
// ipcRenderer.on → listen；命令名从冒号风格映射为下划线风格。
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import type {
  AgentEvent,
  AgentGuideRequest,
  AgentStartRequest,
  ChatEvent,
  ChatStartRequest,
  CodeRunRequest,
  CommandEvent,
  CommandRequest,
  FileEncoding,
  FileNode,
  SearchResult,
  ModelOption,
  ModelConfig,
  ComfyWorkflow,
  ImageGenerationEvent,
  ImageGenerationRequest,
  LiveAgentSessionMeta,
  TerminalCreateRequest,
  PersistedConversation,
  ChatMessage,
  WorkspaceChangePayload,
  McpServerConfig,
  McpServerSnapshot
} from '../shared/types'

/** Tauri listen 的异步取消包装：立即返回同步退订函数。 */
function subscribe<T>(channel: string, callback: (payload: T) => void): () => void {
  let disposed = false
  let unlisten: (() => void) | null = null
  void listen<T>(channel, (event) => {
    if (!disposed) callback(event.payload)
  }).then((fn) => {
    if (disposed) fn()
    else unlisten = fn
  })
  return () => {
    disposed = true
    unlisten?.()
  }
}

/**
 * 与 Electron 版逐字等价的流事件缓冲：48ms 窗口内合并同 requestId 的
 * chunk/reasoning/tool_progress，避免渲染层被高频小分片打爆。
 */
function bufferedEvents<
  T extends { requestId: string; type: string; content?: string }
>(
  channel: string,
  callback: (event: T) => void,
  streamingTypes: Set<string>
): () => void {
  const buffers = new Map<string, T[]>()
  const timers = new Map<string, ReturnType<typeof setTimeout>>()
  const flush = (requestId: string): void => {
    const timer = timers.get(requestId)
    if (timer) clearTimeout(timer)
    timers.delete(requestId)
    const events = buffers.get(requestId) ?? []
    buffers.delete(requestId)
    events.forEach(callback)
  }
  const listener = (payload: T): void => {
    if (!streamingTypes.has(payload.type)) {
      flush(payload.requestId)
      callback(payload)
      return
    }
    const events = buffers.get(payload.requestId) ?? []
    const last = events[events.length - 1]
    // tool_progress 必须同工具同流（stdout/stderr）才能合并，
    // 否则并发交替的命令输出会被串进同一个块。
    const mergeable =
      last?.type === payload.type &&
      (payload.type !== 'tool_progress' ||
        ((last as { toolName?: string }).toolName ===
          (payload as { toolName?: string }).toolName &&
          (last as { streamKind?: string }).streamKind ===
            (payload as { streamKind?: string }).streamKind))
    if (mergeable) {
      last.content = `${last.content ?? ''}${payload.content ?? ''}`
    } else {
      events.push({ ...payload })
    }
    buffers.set(payload.requestId, events)
    if (!timers.has(payload.requestId)) {
      timers.set(payload.requestId, setTimeout(() => flush(payload.requestId), 48))
    }
  }
  const unsubscribe = subscribe<T>(channel, listener)
  return () => {
    unsubscribe()
    timers.forEach(clearTimeout)
    timers.clear()
    buffers.clear()
  }
}

const api = {
  system: {
    takeOpenPaths: () => invoke<string[]>('app_take_open_paths'),
    onOpenPaths: (callback: (paths: string[]) => void) => subscribe<string[]>('app:openPaths', callback)
  },
  workspace: {
    open: () => invoke<{ root: string; tree: FileNode[] } | null>('workspace_open'),
    tree: (root: string) => invoke<FileNode[]>('workspace_tree', { root }),
    rename: (root: string, nextName: string) =>
      invoke<{ root: string; tree: FileNode[] }>('workspace_rename', { root, nextName }),
    watch: (root: string) => invoke<boolean>('workspace_watch', { root }),
    unwatch: (root: string) => invoke<boolean>('workspace_unwatch', { root }),
    onChanged: (callback: (payload: WorkspaceChangePayload) => void) =>
      subscribe<WorkspaceChangePayload>('workspace:changed', callback)
  },
  files: {
    read: (root: string, filePath: string) => invoke<string>('files_read', { root, filePath }),
    readDetailed: (root: string, filePath: string, encoding?: FileEncoding) =>
      invoke<{ content: string; encoding: FileEncoding }>('files_read_detailed', {
        root,
        filePath,
        encoding: encoding ?? null
      }),
    write: (
      root: string,
      filePath: string,
      content: string,
      metadata?: { source?: 'user'; revision?: number; encoding?: FileEncoding }
    ) => invoke<boolean>('files_write', { root, filePath, content, metadata: metadata ?? null }),
    search: (root: string, query: string) => invoke<SearchResult[]>('files_search', { root, query }),
    rename: (root: string, filePath: string, nextName: string) =>
      invoke<string>('files_rename', { root, filePath, nextName }),
    delete: (root: string, filePath: string) => invoke<boolean>('files_delete', { root, filePath }),
    create: (root: string, parentPath: string, name: string, kind: 'file' | 'directory') =>
      invoke<string>('files_create', { root, parentPath, name, kind }),
    duplicate: (root: string, filePath: string) => invoke<string>('files_duplicate', { root, filePath }),
    copyToDirectory: (
      sourceRoot: string,
      sourcePath: string,
      targetRoot: string,
      targetDirectory: string,
      overwrite = false
    ) =>
      invoke<string>('files_copy_to_directory', {
        sourceRoot,
        sourcePath,
        targetRoot,
        targetDirectory,
        overwrite
      }),
    moveToDirectory: (
      sourceRoot: string,
      sourcePath: string,
      targetRoot: string,
      targetDirectory: string,
      overwrite = false
    ) =>
      invoke<string>('files_move_to_directory', {
        sourceRoot,
        sourcePath,
        targetRoot,
        targetDirectory,
        overwrite
      }),
    reveal: (filePath: string) => invoke<boolean>('files_reveal', { filePath }),
    openExternal: (filePath: string) => invoke<boolean>('files_open_external', { filePath }),
    /** WebView2 的 File 对象同样不暴露磁盘路径；有 path 属性时取用，否则回退空串。 */
    pathForFile: (file: File) => {
      try {
        return (file as File & { path?: string }).path ?? ''
      } catch {
        return ''
      }
    }
  },
  app: {
    getVersion: () => invoke<string>('app_get_version'),
    openConversationCache: () => invoke<string>('app_open_conversation_cache'),
    openExternal: (url: string) => invoke<boolean>('app_open_external', { url })
  },
  persistence: {
    get: (name: string) => invoke<string | null>('persistence_get', { name }),
    set: (name: string, value: string) => invoke<boolean>('persistence_set', { name, value }),
    remove: (name: string) => invoke<boolean>('persistence_remove', { name }),
    /** Electron 版是 sendSync；Tauri 无同步 IPC，改为即发即忘（渲染层不消费返回值）。 */
    flush: (name: string, value: string): true | string => {
      void invoke('persistence_flush', { name, value }).catch(() => undefined)
      return true
    }
  },
  conversations: {
    upsertMetadata: (conversation: Omit<PersistedConversation, 'messages'>) =>
      invoke<boolean>('conversations_upsert_metadata', { conversation }),
    upsertMessage: (conversationId: string, message: ChatMessage, updatedAt: number) =>
      invoke<boolean>('conversations_upsert_message', { conversationId, message, updatedAt }),
    delete: (conversationId: string) => invoke<boolean>('conversations_delete', { conversationId })
  },
  window: {
    minimize: () => invoke<void>('window_minimize'),
    toggleMaximize: () => invoke<void>('window_toggle_maximize'),
    close: () => invoke<void>('window_close')
  },
  model: {
    discover: () => invoke<ModelOption[]>('model_discover'),
    context: (model: ModelConfig) =>
      invoke<{ contextLength: number; maxContextLength: number; source?: string }>('model_context', { model }),
    checkOnline: (targets: Array<{ baseUrl: string; model: string; connectionId?: string }>) =>
      invoke<Record<string, boolean>>('model_check_online', { targets })
  },
  credentials: {
    getModelApiKey: (connectionId: string) => invoke<string>('credentials_get_model_api_key', { connectionId }),
    setModelApiKey: (connectionId: string, apiKey: string) =>
      invoke<boolean>('credentials_set_model_api_key', { connectionId, apiKey })
  },
  skills: {
    import: () =>
      invoke<{ name: string; description: string; instructions: string; sourcePath?: string } | null>(
        'skills_import'
      )
  },
  comfy: {
    discoverWorkflows: () => invoke<ComfyWorkflow[]>('comfy_discover_workflows'),
    inspect: (baseUrl: string, workflow: ComfyWorkflow) =>
      invoke<{ connected: boolean; message: string; models: string[]; aspectRatios?: string[] }>(
        'comfy_inspect',
        { baseUrl, workflow }
      ),
    free: (baseUrl: string) => invoke<boolean>('comfy_free', { baseUrl })
  },
  images: {
    open: (source: string) => invoke<boolean>('images_open', { source }),
    reveal: (source: string) => invoke<boolean>('images_reveal', { source }),
    saveAs: (source: string, suggestedName: string) => invoke<boolean>('images_save_as', { source, suggestedName })
  },
  image: {
    start: (request: ImageGenerationRequest) => invoke<boolean>('image_start', { request }),
    stop: (requestId: string, baseUrl: string) => invoke<boolean>('image_stop', { requestId, baseUrl }),
    onEvent: (callback: (event: ImageGenerationEvent) => void) =>
      bufferedEvents('image:event', callback, new Set(['chunk', 'reasoning']))
  },
  chat: {
    start: (request: ChatStartRequest) => invoke<boolean>('chat_start', { request }),
    stop: (requestId: string) => invoke<boolean>('chat_stop', { requestId }),
    interruptRepetition: (requestId: string) => invoke<boolean>('chat_interrupt_repetition', { requestId }),
    onEvent: (callback: (event: ChatEvent) => void) =>
      bufferedEvents('chat:event', callback, new Set(['chunk', 'reasoning']))
  },
  agent: {
    start: (request: AgentStartRequest) => invoke<boolean>('agent_start', { request }),
    guide: (request: AgentGuideRequest) => invoke<boolean>('agent_guide', { request }),
    noteUserFileEdit: (root: string, filePath: string, revision: number, startLine: number, endLine: number) => {
      void invoke('agent_user_file_edit', { root, filePath, revision, startLine, endLine }).catch(
        () => undefined
      )
    },
    stop: (requestId: string) => invoke<boolean>('agent_stop', { requestId }),
    sessions: () => invoke<LiveAgentSessionMeta[]>('agent_sessions'),
    replay: (requestId: string) => invoke<boolean>('agent_replay', { requestId }),
    interruptRepetition: (requestId: string) => invoke<boolean>('agent_interrupt_repetition', { requestId }),
    approve: (requestId: string, approvalId: string, approved: boolean) =>
      invoke<boolean>('agent_approve', { requestId, approvalId, approved }),
    onEvent: (callback: (event: AgentEvent) => void) =>
      bufferedEvents('agent:event', callback, new Set(['chunk', 'reasoning', 'tool_progress']))
  },
  command: {
    run: (request: CommandRequest) => invoke<boolean>('command_run', { request }),
    stop: (id: string) => invoke<boolean>('command_stop', { id }),
    onEvent: (callback: (event: CommandEvent) => void) => subscribe<CommandEvent>('command:event', callback)
  },
  code: {
    run: (request: CodeRunRequest) => invoke<{ stdout: string; stderr: string; exitCode: number; timedOut: boolean }>(
      'code_run',
      { request }
    )
  },
  terminal: {
    create: (request: TerminalCreateRequest) => invoke<boolean>('terminal_create', { request }),
    write: (id: string, data: string) => invoke<boolean>('terminal_write', { id, data }),
    resize: (id: string, cols: number, rows: number) => invoke<boolean>('terminal_resize', { id, cols, rows }),
    close: (id: string) => invoke<boolean>('terminal_close', { id }),
    onEvent: (callback: (event: { id: string; type: 'data' | 'exit'; data: string }) => void) =>
      subscribe<{ id: string; type: 'data' | 'exit'; data: string }>('terminal:event', callback)
  },
  mcp: {
    list: () => invoke<McpServerSnapshot>('mcp_list'),
    save: (config: Omit<McpServerConfig, 'id'> & { id?: string }) =>
      invoke<McpServerConfig>('mcp_save', { config }),
    delete: (id: string) => invoke<void>('mcp_delete', { id }),
    connect: (id: string) => invoke<void>('mcp_connect', { id }),
    disconnect: (id: string) => invoke<void>('mcp_disconnect', { id }),
    restart: (id: string) => invoke<void>('mcp_restart', { id }),
    call: (namespacedName: string, args: Record<string, unknown>) =>
      invoke<string>('mcp_call', { namespacedName, args }),
    onStatus: (callback: (snapshot: McpServerSnapshot) => void) => subscribe<McpServerSnapshot>('mcp:status', callback)
  }
}

/** 无边框窗口拖拽兼容：Electron 用 -webkit-app-region，Tauri 需显式 startDragging。 */
function installDragShim(): void {
  const apply = (): void => {
    document.querySelectorAll<HTMLElement>('.titlebar').forEach((bar) => {
      if (bar.dataset.dragShim === '1') return
      bar.dataset.dragShim = '1'
      bar.addEventListener('mousedown', (event) => {
        if (event.button !== 0) return
        const target = event.target as HTMLElement | null
        if (target?.closest('button, a, input, select, textarea, [data-no-drag]')) return
        void import('@tauri-apps/api/window').then(({ getCurrentWindow }) => {
          void getCurrentWindow().startDragging()
        })
      })
    })
  }
  apply()
  new MutationObserver(apply).observe(document.documentElement, { childList: true, subtree: true })
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', installDragShim, { once: true })
} else {
  installDragShim()
}

/** Tauri 无 contextBridge.exposeInMainWorld：渲染层入口（main.tsx）副作用导入本模块，
 *  由这里把同一份 API 挂到 window.localAgent，保持渲染层调用面与 Electron 版一致。 */
;(globalThis as { localAgent?: typeof api }).localAgent = api

/** 供渲染层 env.d.ts 引用：window.localAgent 的完整类型。 */
export type LocalAgentApi = typeof api