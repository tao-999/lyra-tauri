import { useEffect, useRef, useState } from 'react'
import type {
  AgentEvent,
  AgentExecutionBlock,
  AgentFilePatch,
  ChatMessage,
  UpdateAvailableInfo
} from '../../shared/types'
import { ActivityBar } from './components/ActivityBar'
import { ChatPanel } from './components/ChatPanel'
import { FileWorkspace } from './components/FileWorkspace'
import { ProjectSidebar } from './components/ProjectSidebar'
import { SearchPanel } from './components/SearchPanel'
import { SettingsPanel } from './components/SettingsPanel'
import { ConfirmDialogHost } from './components/ConfirmDialog'
import { openFileInEditor, openPathFromShell } from './open-file'
import { beginPanelResize, endPanelResize } from './panel-resize'
import { isImageFile } from './file-types'
import { useAppStore } from './store'
import {
  isChatScrollActive,
  subscribeChatScrollActivity
} from './utils/chat-scroll-activity'
import { composerInputIdleDelay } from './utils/composer-input-activity'
import {
  markUiInteractionActive,
  uiInteractionIdleDelay
} from './utils/ui-interaction-activity'
import {
  applyAgentRuntimeEvents,
  enqueueDiscreteEvent,
  enqueueStreamEvent,
  materializeStreamEvents,
  settleExecutionBlocks,
  updateAgentBlocks,
  type BufferedStreamEvent
} from './agent-events'

function LeftPanel({
  onOpenFile
}: {
  onOpenFile: (path: string, line?: number) => Promise<void>
}): React.JSX.Element {
  const section = useAppStore((state) => state.activeSection)
  if (section === 'explorer') return <ProjectSidebar onOpenFile={onOpenFile} />
  if (section === 'search') return <SearchPanel onOpenFile={onOpenFile} />
  return <ProjectSidebar onOpenFile={onOpenFile} />
}

function SettingsModalGate(): React.JSX.Element | null {
  const settingsOpen = useAppStore((state) => state.settingsOpen)
  if (!settingsOpen) return null
  const close = (): void => useAppStore.getState().setSettingsOpen(false)
  return (
    <div
      className="settings-modal-backdrop"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) close()
      }}
    >
      <SettingsPanel onClose={close} />
    </div>
  )
}

export default function App(): React.JSX.Element {
  const workspaceRoot = useAppStore((state) => state.workspaceRoot)
  const workspaceRoots = useAppStore((state) => state.workspaceRoots)
  const [updateMenuOpen, setUpdateMenuOpen] = useState(false)
  const [updateInfo, setUpdateInfo] = useState<UpdateAvailableInfo | null>(null)
  const [updateProgress, setUpdateProgress] = useState<number | null>(null)
  const [installing, setInstalling] = useState(false)
  const [versionList, setVersionList] = useState<string[]>([])
  const [versionsLoading, setVersionsLoading] = useState(false)
  const [versionsError, setVersionsError] = useState<string | null>(null)
  const [appVersion, setAppVersion] = useState('')
  const [projectWidth, setProjectWidth] = useState(() =>
    Number(localStorage.getItem('layout-project-width') || 260)
  )
  const [chatWidth, setChatWidth] = useState(() =>
    Number(localStorage.getItem('layout-chat-width') || 420)
  )
  const appContentRef = useRef<HTMLDivElement>(null)

  const clampProjectWidth = (value: number): number =>
    Math.round(Math.max(180, Math.min(460, value)))
  const clampChatWidth = (value: number): number =>
    Math.round(Math.max(220, Math.min(720, value)))

  const beginResize = (
    target: 'project' | 'chat',
    event: React.PointerEvent<HTMLDivElement>
  ): void => {
    event.preventDefault()
    const startX = event.clientX
    const startWidth = target === 'project' ? projectWidth : chatWidth
    const widthVariable = target === 'project' ? '--project-width' : '--chat-width'
    beginPanelResize()
    // 拖拽期间只写 CSS 变量：每帧 setState 会重渲染整棵 App 树（编辑器、消息
    // 列表、文件工作区）并落一次 localStorage，表现就是整个应用闪烁。
    // 宽度在抬起指针时才提交给 React，因此布局结果与以前一致。
    let pendingWidth = startWidth
    let frame = 0
    const flush = (): void => {
      frame = 0
      appContentRef.current?.style.setProperty(widthVariable, `${pendingWidth}px`)
    }
    const move = (pointerEvent: PointerEvent): void => {
      const delta = pointerEvent.clientX - startX
      pendingWidth =
        target === 'project'
          ? clampProjectWidth(startWidth + delta)
          : clampChatWidth(startWidth + delta)
      if (!frame) frame = window.requestAnimationFrame(flush)
    }
    const stop = (): void => {
      if (frame) window.cancelAnimationFrame(frame)
      endPanelResize()
      document.removeEventListener('pointermove', move)
      document.removeEventListener('pointerup', stop)
      document.removeEventListener('pointercancel', stop)
      window.removeEventListener('blur', stop)
      if (target === 'project') setProjectWidth(pendingWidth)
      else setChatWidth(pendingWidth)
    }
    document.addEventListener('pointermove', move)
    document.addEventListener('pointerup', stop)
    document.addEventListener('pointercancel', stop)
    window.addEventListener('blur', stop)
  }

  useEffect(() => {
    localStorage.setItem('layout-project-width', String(projectWidth))
  }, [projectWidth])

  useEffect(() => {
    localStorage.setItem('layout-chat-width', String(chatWidth))
  }, [chatWidth])

  useEffect(() => {
    let active = true
    void window.localAgent.app.getVersion().then((version) => {
      if (active) setAppVersion(version)
    })
    return () => {
      active = false
    }
  }, [])

  // 自动更新：订阅后端更新事件（后端已按版本去重）。
  useEffect(() => {
    const offAvailable = window.localAgent.app.onUpdateAvailable((info) => {
      setUpdateInfo(info)
    })
    const offProgress = window.localAgent.app.onUpdateProgress((info) => {
      setUpdateProgress(info.percent)
    })
    return () => {
      offAvailable()
      offProgress()
    }
  }, [])

  // 打开版本下拉时拉取可更新版本列表（GitHub releases，仅新于当前版本）。
  useEffect(() => {
    if (!updateMenuOpen) return
    let active = true
    setVersionsLoading(true)
    setVersionsError(null)
    void window.localAgent.app
      .getUpdateVersions()
      .then((versions) => {
        if (active) {
          setVersionList(versions)
          setVersionsError(null)
        }
      })
      .catch((error) => {
        if (active) {
          setVersionList([])
          setVersionsError(String(error))
        }
      })
      .finally(() => {
        if (active) setVersionsLoading(false)
      })
    return () => {
      active = false
    }
  }, [updateMenuOpen])

  // 点击版本下拉外部时关闭菜单（document 级监听，兼容两套主题的定位上下文）。
  useEffect(() => {
    if (!updateMenuOpen) return
    const onDocMouseDown = (event: MouseEvent) => {
      const target = event.target
      if (target instanceof Element && !target.closest('.titlebar-update')) setUpdateMenuOpen(false)
    }
    document.addEventListener('mousedown', onDocMouseDown)
    return () => document.removeEventListener('mousedown', onDocMouseDown)
  }, [updateMenuOpen])

  // 事件驱动上下文窗口：设置改窗口立即推送主进程，运行中的触发器 f(used, limit) 读活值。
  const modelContextLimit = useAppStore((state) => state.model.contextLength || state.model.maxContextLength || 0)
  useEffect(() => {
    void window.localAgent.agent.setContextLimit(modelContextLimit)
  }, [modelContextLimit])

  useEffect(() => {
    const state = useAppStore.getState()
    const restoredFiles = [...state.openFiles]
    if (!restoredFiles.length) return
    restoredFiles.forEach((file) => {
      const target = file.path.replace(/\//g, '\\')
      const root = [...state.workspaceRoots]
        .sort((left, right) => right.length - left.length)
        .find((candidate) => {
          const normalized = candidate.replace(/\//g, '\\')
          return target === normalized || target.startsWith(`${normalized}\\`)
        })
      if (!root) {
        useAppStore.getState().removeOpenPath(file.path)
        return
      }
      if (file.kind === 'image' || isImageFile(file.name)) {
        useAppStore.getState().openFile({ ...file, kind: 'image' })
        return
      }
      void window.localAgent.files
        .readDetailed(root, file.path, file.encoding)
        .then((result) => {
          const latest = useAppStore.getState()
          if (!latest.openFiles.some((item) => item.path === file.path)) return
          latest.updateFileContent(file.path, result.content)
          latest.setFileEncoding(file.path, result.encoding)
          latest.markFileSaved(file.path)
        })
        .catch(() => useAppStore.getState().removeOpenPath(file.path))
    })
  }, [])

  // 接管右键“打开方式”传入的文件：先订阅再领取启动时暂存的路径。
  useEffect(() => {
    const unsubscribe = window.localAgent.system.onOpenPaths((paths) => {
      paths.forEach((filePath) => void openPathFromShell(filePath))
    })
    void window.localAgent.system
      .takeOpenPaths()
      .then((paths) => paths.forEach((filePath) => void openPathFromShell(filePath)))
    return unsubscribe
  }, [])

  useEffect(() => {
    useAppStore.getState().settleInterruptedConversations()
    // 重载前若有 agent 仍在主进程运行：按会话锚点重建 pending，并重放事件接回 UI。
    void (async () => {
      try {
        const sessions = await window.localAgent.agent.sessions()
        for (const session of sessions) {
          const state = useAppStore.getState()
          if (state.pending[session.requestId]) continue
          const conversation = state.conversations.find(
            (item) => item.id === session.conversationId
          )
          if (!conversation) continue
          if (!conversation.messages.some((message) => message.id === session.assistantMessageId)) {
            state.addMessageWithId(session.conversationId, {
              id: session.assistantMessageId,
              role: 'assistant',
              content: '',
              createdAt: Date.now(),
              status: 'streaming',
              meta: '重新接回运行中的 Agent'
            })
          }
          state.registerPending(session.requestId, {
            conversationId: session.conversationId,
            assistantId: session.assistantMessageId,
            kind: 'agent',
            model: session.modelLabel,
            provider: session.provider
          })
          await window.localAgent.agent.replay(session.requestId)
        }
      } catch {
        // 旧版主进程没有 sessions API 时保持原行为。
      }
    })()
    const state = useAppStore.getState()
    if (state.model.connectionId && !state.model.apiKey) {
      const connectionId = state.model.connectionId
      void window.localAgent.credentials.getModelApiKey(connectionId).then((apiKey) => {
        const latest = useAppStore.getState()
        if (
          apiKey &&
          latest.model.connectionId === connectionId &&
          !latest.model.apiKey
        ) {
          latest.setModel({ ...latest.model, apiKey })
        }
      })
    }
  }, [])

  useEffect(() => {
    if (!workspaceRoots.length) return
    workspaceRoots.forEach((root) => {
      void window.localAgent.workspace.watch(root)
      void window.localAgent.workspace
        .tree(root)
        .then((tree) => useAppStore.getState().setFileTreeForRoot(root, tree))
        .catch(() => undefined)
    })
    return () => {
      workspaceRoots.forEach((root) => void window.localAgent.workspace.unwatch(root))
    }
  }, [workspaceRoots.join('|')])

  useEffect(() => {
    return window.localAgent.workspace.onChanged((payload) => {
      const state = useAppStore.getState()
      if (!state.workspaceRoots.includes(payload.root)) return
      if (payload.kind === 'structure') {
        void window.localAgent.workspace
          .tree(payload.root)
          .then((tree) => useAppStore.getState().setFileTreeForRoot(payload.root, tree))
      }
      // Agent 写入已通过 file_change 局部补丁同步到编辑器；监听器不再为同一次
      // 内容修改整文件读取和刷新。结构变化仍会在上方重建目录树。
      if (payload.source === 'agent') return
      const normalizedChangedPaths = new Set(
        payload.paths.map((value) => value.replace(/\\/g, '/').toLocaleLowerCase())
      )
      const cleanOpenFiles = state.openFiles.filter(
        (file) =>
          file.content === file.savedContent &&
          (file.path === payload.root ||
            file.path.startsWith(`${payload.root}\\`) ||
            file.path.startsWith(`${payload.root}/`)) &&
          (payload.kind === 'structure' ||
            normalizedChangedPaths.has(file.path.replace(/\\/g, '/').toLocaleLowerCase()))
      )
      for (const file of cleanOpenFiles) {
        if (file.kind === 'image' || isImageFile(file.name)) {
          useAppStore.getState().openFile({
            ...file,
            kind: 'image',
            revealToken: Date.now()
          })
          continue
        }
        void window.localAgent.files
          .readDetailed(payload.root, file.path, file.encoding)
          .then((result) => {
            const latest = useAppStore.getState()
            const current = latest.openFiles.find((item) => item.path === file.path)
            if (!current || current.content !== current.savedContent) return
            if (
              current.content === result.content &&
              current.savedContent === result.content
            ) return
            latest.updateFileContent(file.path, result.content)
            latest.setFileEncoding(file.path, result.encoding)
            latest.markFileSaved(file.path)
          })
          .catch(() => undefined)
      }
    })
  }, [])

  useEffect(() => {
    const agentStreamQueues = new Map<string, BufferedStreamEvent<AgentEvent>[]>()
    const agentFilePatchQueues = new Map<string, AgentFilePatch[]>()
    const agentCheckpointIds = new Map<string, string>()
    let streamFlushTimer: number | undefined

    const flushAgentRequest = (requestId: string, checkpointId?: string): void => {
      const events = agentStreamQueues.get(requestId)
      const filePatches = agentFilePatchQueues.get(requestId)
      if (!events?.length && !filePatches?.length) return
      agentStreamQueues.delete(requestId)
      agentFilePatchQueues.delete(requestId)
      const state = useAppStore.getState()
      const request = state.pending[requestId]
      if (!request) {
        agentCheckpointIds.delete(requestId)
        return
      }
      const runtimeEvents = events?.length ? materializeStreamEvents(events) : []
      const resolvedCheckpointId = checkpointId ?? agentCheckpointIds.get(requestId)
      // 文件补丁与工具事件共享同一条低优先级刷新通道，滚动、输入、点击期间
      // 只在内存队列累积，绝不由子进程事件同步抢占 UI 交互。
      if (filePatches?.length) state.applyLiveAgentPatches(filePatches)
      if (runtimeEvents.length) {
        state.updateMessage(request.conversationId, request.assistantId, (message) =>
          applyAgentRuntimeEvents(message, runtimeEvents, resolvedCheckpointId)
        )
      }
      const approvalEvent = [...runtimeEvents]
        .reverse()
        .find((event) => event.type === 'approval' && event.approval)
      if (approvalEvent?.approval) {
        state.setAgentApproval(approvalEvent.approval.requestId, approvalEvent.approval)
      }
      const terminalEvent = [...runtimeEvents]
        .reverse()
        .find((event) => event.type === 'done' || event.type === 'error')
      if (terminalEvent) {
        state.clearPending(requestId)
        agentCheckpointIds.delete(requestId)
        state.setAgentApproval(requestId, null)
      }
    }

    const flushStreamQueues = (force = false): void => {
      streamFlushTimer = undefined
      if (!force && isChatScrollActive()) return
      const interactionDelay = Math.max(composerInputIdleDelay(), uiInteractionIdleDelay())
      if (!force && interactionDelay > 0) {
        streamFlushTimer = window.setTimeout(
          flushStreamQueues,
          Math.ceil(interactionDelay) + 16
        )
        return
      }
      const agentRequestIds = new Set([
        ...agentStreamQueues.keys(),
        ...agentFilePatchQueues.keys()
      ])
      for (const requestId of agentRequestIds) flushAgentRequest(requestId)
    }

    const scheduleStreamFlush = (): void => {
      if (streamFlushTimer !== undefined) return
      if (isChatScrollActive()) return
      const inputDelay = Math.max(composerInputIdleDelay(), uiInteractionIdleDelay())
      streamFlushTimer = window.setTimeout(
        flushStreamQueues,
        inputDelay > 0 ? Math.ceil(inputDelay) + 16 : 260
      )
    }

    // 流式文本快车道：chunk/reasoning/tool_progress 是用户的主体视觉反馈，
    // 按 ~15fps 合并直写 store，不再让位滚动/输入/交互门（否则正文冻结后
    // 一次性 dump，视觉上就是闪现）。滚动冲突由 ChatPanel 一侧兜底：底部
    // 锚定自动跟随 + userScrolling 期间严禁程序写 scrollTop。离散事件
    // （工具结果/文件补丁/终态）仍走 scheduleStreamFlush 的低优先级通道。
    const scheduleTextFlush = (): void => {
      if (streamFlushTimer !== undefined) return
      streamFlushTimer = window.setTimeout(() => flushStreamQueues(true), 64)
    }

    const unsubscribeChatScrollActivity = subscribeChatScrollActivity((active) => {
      if (active || streamFlushTimer !== undefined) return
      if (
        agentStreamQueues.size === 0 &&
        agentFilePatchQueues.size === 0
      ) {
        return
      }
      streamFlushTimer = window.setTimeout(flushStreamQueues, 0)
    })

    const markPointerInteraction = (): void => markUiInteractionActive(320)
    const markKeyboardInteraction = (): void => markUiInteractionActive(420)
    const markWheelInteraction = (): void => markUiInteractionActive(240)
    window.addEventListener('pointerdown', markPointerInteraction, true)
    window.addEventListener('keydown', markKeyboardInteraction, true)
    window.addEventListener('wheel', markWheelInteraction, { capture: true, passive: true })

    const unsubscribeAgent = window.localAgent.agent.onEvent((event) => {
      if (event.type === 'file_change' && event.filePatches?.length) {
        const patches = agentFilePatchQueues.get(event.requestId) ?? []
        patches.push(...event.filePatches)
        agentFilePatchQueues.set(event.requestId, patches)
        scheduleStreamFlush()
        return
      }

      const state = useAppStore.getState()
      const request = state.pending[event.requestId]
      if (!request) return
      const checkpointId =
        event.type === 'done' && event.changes?.length ? crypto.randomUUID() : undefined
      if (checkpointId) agentCheckpointIds.set(event.requestId, checkpointId)

      if (event.type === 'chunk' || event.type === 'reasoning' || event.type === 'tool_progress') {
        const queue = agentStreamQueues.get(event.requestId) ?? []
        enqueueStreamEvent(queue, event)
        agentStreamQueues.set(event.requestId, queue)
        scheduleTextFlush()
        return
      }

      // checkpoint 事件只登记文件变更快照，不参与块 reducer（updateAgentBlocks 直接返回原块）；
      // 与 done+changes 一样属于控制事件，绕过流式节流立即处理。
      if (event.type === 'checkpoint' && event.changes?.length) {
        flushAgentRequest(event.requestId)
        state.addAgentCheckpoint({
          id: crypto.randomUUID(),
          conversationId: request.conversationId,
          messageId: request.assistantId,
          changes: event.changes,
          createdAt: Date.now()
        })
        return
      }

      const queue = agentStreamQueues.get(event.requestId) ?? []
      enqueueDiscreteEvent(queue, event)
      agentStreamQueues.set(event.requestId, queue)

      // context 事件同样立即刷新：上下文环必须随服务端实测用量实时更新，
      // 否则后端已触发压缩而环仍停留在上一轮百分比。
      if (event.type === 'done' || event.type === 'error' || event.type === 'approval' || event.type === 'context') {
        // 终态与审批属于控制事件，必须绕过滚动和输入节流。先提交当前请求
        // 已缓冲的正文/思考，再在同一轮更新中清除 pending，避免后端结束后
        // 输入框仍停留在红色“思考中”状态。
        flushAgentRequest(event.requestId, checkpointId)
      } else {
        scheduleStreamFlush()
      }
      if (event.usage && !event.usage.estimated) {
        state.addTokenUsageRecord({
          id: `agent:${event.requestId}`,
          timestamp: Date.now(),
          model: request.model,
          provider: request.provider,
          kind: 'agent',
          ...event.usage
        })
      }
      if (event.type === 'done' && event.changes?.length) {
        state.addAgentCheckpoint({
          id: checkpointId!,
          conversationId: request.conversationId,
          messageId: request.assistantId,
          changes: event.changes,
          createdAt: Date.now()
        })
      }
    })

    return () => {
      if (streamFlushTimer !== undefined) window.clearTimeout(streamFlushTimer)
      flushStreamQueues(true)
      unsubscribeChatScrollActivity()
      window.removeEventListener('pointerdown', markPointerInteraction, true)
      window.removeEventListener('keydown', markKeyboardInteraction, true)
      window.removeEventListener('wheel', markWheelInteraction, true)
      unsubscribeAgent()
    }
  }, [])

  useEffect(() => {
    const handleKeys = (event: KeyboardEvent): void => {
      const state = useAppStore.getState()
      if (event.ctrlKey && event.key.toLowerCase() === 'n') {
        event.preventDefault()
        state.createConversation()
      }
      if (event.ctrlKey && event.shiftKey && event.key.toLowerCase() === 'f') {
        event.preventDefault()
        state.setSection('search')
      }
      if (event.key === 'Escape' && state.settingsOpen) {
        state.setSettingsOpen(false)
      }
    }
    window.addEventListener('keydown', handleKeys)
    return () => window.removeEventListener('keydown', handleKeys)
  }, [])

  return (
    <div className="app-shell">
      <header className="titlebar">
        <div className="mac-traffic-lights" aria-label="窗口控制">
          <button
            className="mac-traffic-light close"
            type="button"
            aria-label="关闭窗口"
            onClick={() => void window.localAgent.window.close()}
          />
          <button
            className="mac-traffic-light minimize"
            type="button"
            aria-label="最小化窗口"
            onClick={() => void window.localAgent.window.minimize()}
          />
          <button
            className="mac-traffic-light maximize"
            type="button"
            aria-label="缩放窗口"
            onClick={() => void window.localAgent.window.toggleMaximize()}
          />
        </div>
        <div className="titlebar-brand">
          <strong>Lyra</strong>
          {workspaceRoot && (
            <span className="titlebar-brand-path" title={workspaceRoot}>
              {workspaceRoot.split(/[\\/]/).pop()}
            </span>
          )}
        </div>
        <div className="titlebar-update">
          <button
            className="titlebar-version"
            type="button"
            onClick={() => setUpdateMenuOpen((open) => !open)}
            title="版本与更新">
            {installing
              ? updateProgress !== null && updateProgress > 0
                ? `下载中 ${updateProgress}%`
                : "准备中…"
              : appVersion
                ? `v${appVersion}`
                : "…"}
            {!installing && updateInfo && <span className="titlebar-version-dot" />}
            <span className="titlebar-version-caret">▾</span>
          </button>
          {installing && (
            <div className="titlebar-progress">
              <div style={{ width: `${updateProgress ?? 0}%` }} />
            </div>
          )}
          {updateMenuOpen && (
            <div className="update-menu" role="listbox">
              {versionsLoading && (
                <div className="update-version-empty">加载版本列表…</div>
              )}
              {!versionsLoading && versionsError && (
                <div className="update-version-empty">{versionsError}</div>
              )}
              {!versionsLoading && !versionsError && versionList.length === 0 && (
                <div className="update-version-empty">已是最新版本</div>
              )}
              {versionList.map((version) => (
                <button
                  key={version}
                  className="update-version-row"
                  type="button"
                  disabled={installing}
                  onClick={() => {
                    setUpdateMenuOpen(false)
                    setInstalling(true)
                    setUpdateProgress(0)
                    void window.localAgent.app
                      .installVersion(version)
                      .then((ok) => {
                        if (!ok) {
                          setInstalling(false)
                          setUpdateProgress(null)
                        }
                      })
                      .catch(() => {
                        setInstalling(false)
                        setUpdateProgress(null)
                      })
                  }}
                >
                  v{version}
                </button>
              ))}
            </div>
          )}
        </div>
      </header>
      <div
        ref={appContentRef}
        className="app-content"
        style={
          {
            '--project-width': `${projectWidth}px`,
            '--chat-width': `${chatWidth}px`,
            gridTemplateColumns:
              'calc(var(--project-width) + 58px) 1px var(--chat-width) 1px minmax(260px, 1fr)'
          } as React.CSSProperties
        }
      >
        <aside className="navigation-shell">
          <ActivityBar />
          <section className="left-panel">
            <LeftPanel onOpenFile={openFileInEditor} />
          </section>
        </aside>
        <div
          className="resize-handle vertical"
          onPointerDown={(event) => beginResize('project', event)}
          title="拖动调整项目栏宽度"
        />

        <aside className="chat-column">
          <ChatPanel />
        </aside>
        <div
          className="resize-handle vertical"
          onPointerDown={(event) => beginResize('chat', event)}
          title="拖动调整聊天栏宽度"
        />

        <FileWorkspace />
      </div>
      <SettingsModalGate />
      <ConfirmDialogHost />
    </div>
  )
}
