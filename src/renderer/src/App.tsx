import { useEffect, useRef, useState } from 'react'
import { Info, X } from 'lucide-react'
import type {
  AgentEvent,
  AgentExecutionBlock,
  AgentFilePatch,
  ChatEvent,
  ImageGenerationEvent,
  ChatMessage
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
  applyChatStreamEvents,
  applyImageStreamEvents,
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
  const [aboutOpen, setAboutOpen] = useState(false)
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
    const chatStreamQueues = new Map<string, BufferedStreamEvent<ChatEvent>[]>()
    const agentStreamQueues = new Map<string, BufferedStreamEvent<AgentEvent>[]>()
    const agentFilePatchQueues = new Map<string, AgentFilePatch[]>()
    const agentCheckpointIds = new Map<string, string>()
    const imageStreamQueues = new Map<
      string,
      BufferedStreamEvent<ImageGenerationEvent>[]
    >()
    let streamFlushTimer: number | undefined

    const flushChatRequest = (requestId: string): void => {
      const events = chatStreamQueues.get(requestId)
      if (!events?.length) return
      chatStreamQueues.delete(requestId)
      const state = useAppStore.getState()
      const request = state.pending[requestId]
      if (!request) return
      state.updateMessage(request.conversationId, request.assistantId, (message) =>
        applyChatStreamEvents(message, materializeStreamEvents(events))
      )
    }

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

    const flushImageRequest = (requestId: string): void => {
      const events = imageStreamQueues.get(requestId)
      if (!events?.length) return
      imageStreamQueues.delete(requestId)
      const state = useAppStore.getState()
      const request = state.pending[requestId]
      if (!request) return
      state.updateMessage(request.conversationId, request.assistantId, (message) =>
        applyImageStreamEvents(message, materializeStreamEvents(events))
      )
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
      for (const requestId of [...chatStreamQueues.keys()]) flushChatRequest(requestId)
      const agentRequestIds = new Set([
        ...agentStreamQueues.keys(),
        ...agentFilePatchQueues.keys()
      ])
      for (const requestId of agentRequestIds) flushAgentRequest(requestId)
      for (const requestId of [...imageStreamQueues.keys()]) flushImageRequest(requestId)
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

    const unsubscribeChatScrollActivity = subscribeChatScrollActivity((active) => {
      if (active || streamFlushTimer !== undefined) return
      if (
        chatStreamQueues.size === 0 &&
        agentStreamQueues.size === 0 &&
        agentFilePatchQueues.size === 0 &&
        imageStreamQueues.size === 0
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

    const unsubscribeChat = window.localAgent.chat.onEvent((event) => {
      if (event.type === 'chunk' || event.type === 'reasoning') {
        const queue = chatStreamQueues.get(event.requestId) ?? []
        enqueueStreamEvent(queue, event)
        chatStreamQueues.set(event.requestId, queue)
        scheduleStreamFlush()
        return
      }
      flushChatRequest(event.requestId)
      const state = useAppStore.getState()
      const request = state.pending[event.requestId]
      if (!request) return
      state.updateMessage(request.conversationId, request.assistantId, (message) => {
        if (event.type === 'status' || event.type === 'tool') {
          const agentBlocks = updateAgentBlocks(
            message,
            {
              requestId: event.requestId,
              type: event.type,
              title: event.title,
              content: event.content,
              toolName: event.toolName,
              toolArgs: event.toolArgs,
              images: event.images,
              prompt: event.prompt
            }
          )
          return {
            ...message,
            meta: event.title || event.content || message.meta,
            agentBlocks
          }
        }
        if (event.type === 'context') {
          return {
            ...message,
            contextState: event.contextState ?? message.contextState,
            usage: event.usage ?? message.usage
          }
        }
        if (event.type === 'error') {
          const completedAt = Date.now()
          return {
            ...message,
            status: 'error',
            content: message.content || event.content || '请求失败',
            completedAt,
            agentBlocks: settleExecutionBlocks(message.agentBlocks, 'error', completedAt)
          }
        }
        const completedAt = Date.now()
        return {
          ...message,
          status: 'done',
          meta: event.content || message.meta,
          completedAt,
          usage: event.usage ?? message.usage,
          agentBlocks: settleExecutionBlocks(message.agentBlocks, 'done', completedAt)
        }
      })
      if (event.usage && !event.usage.estimated) {
        state.addTokenUsageRecord({
          id: `chat:${event.requestId}`,
          timestamp: Date.now(),
          model: request.model,
          provider: request.provider,
          kind: 'chat',
          ...event.usage
        })
      }
      if (event.type === 'done' || event.type === 'error') state.clearPending(event.requestId)
    })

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
        scheduleStreamFlush()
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

      if (event.type === 'done' || event.type === 'error' || event.type === 'approval') {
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

    const unsubscribeImage = window.localAgent.image.onEvent((event) => {
      if (event.type === 'chunk' || event.type === 'reasoning') {
        const queue = imageStreamQueues.get(event.requestId) ?? []
        enqueueStreamEvent(queue, event)
        imageStreamQueues.set(event.requestId, queue)
        scheduleStreamFlush()
        return
      }
      flushImageRequest(event.requestId)
      const state = useAppStore.getState()
      const request = state.pending[event.requestId]
      if (!request) return
      state.trackImageBatch(event.requestId, event)
      state.updateMessage(request.conversationId, request.assistantId, (message) => {
        if (event.type === 'status') {
          if (event.content?.includes('图片队列')) {
            return message
          }
          const title = event.content?.includes('扩写')
            ? '扩写英文 Prompt'
            : event.content?.includes('卸载')
              ? '切换图片模型'
              : event.content?.includes('队列')
                ? '图片生成队列'
                : '准备图片生成'
          return {
            ...message,
            meta: event.content || message.meta,
            agentBlocks: updateAgentBlocks(message, {
              requestId: event.requestId,
              type: 'status',
              title,
              content: event.content
            })
          }
        }
        if (event.type === 'progress') {
          const now = Date.now()
          const blocks = message.agentBlocks ?? []
          let runningIndex = -1
          for (let index = blocks.length - 1; index >= 0; index -= 1) {
            const block = blocks[index]
            if (block.type === 'operation' && block.status === 'running') {
              runningIndex = index
              break
            }
          }
          return {
            ...message,
            meta: event.content || message.meta,
            agentBlocks:
              runningIndex >= 0
                ? blocks.map((block, index) =>
                    index === runningIndex && block.type === 'operation'
                      ? { ...block, title: '生成图片', detail: event.content }
                      : block
                  )
                : [
                    ...blocks,
                    {
                      id: crypto.randomUUID(),
                      type: 'operation' as const,
                      title: '生成图片',
                      detail: event.content,
                      status: 'running' as const,
                      startedAt: now
                    }
                  ]
          }
        }
        if (event.type === 'prompt') {
          return {
            ...message,
            meta: event.content || '英文 Prompt 已生成',
            content: message.content || event.enhancedPrompt || '',
            usage: event.usage
          }
        }
        if (event.type === 'error') {
          return {
            ...message,
            status: 'error',
            meta: event.content || '图片生成失败',
            content:
              message.content ||
              (event.enhancedPrompt
                ? `**英文 Prompt**\n\n${event.enhancedPrompt}`
                : event.content || '图片生成失败'),
            completedAt: Date.now(),
            agentBlocks: settleExecutionBlocks(message.agentBlocks, 'error')
          }
        }
        const completedAt = Date.now()
        const settledBlocks = settleExecutionBlocks(
          message.agentBlocks,
          'done',
          completedAt
        ) ?? []
        return {
          ...message,
          status: 'done',
          meta: event.content || '图片生成完成',
          content: [
            event.content ? `**生成配置**：${event.content}` : '',
            event.enhancedPrompt ? `**英文 Prompt**\n\n${event.enhancedPrompt}` : message.content
          ]
            .filter(Boolean)
            .join('\n\n'),
          attachments: event.images ?? [],
          completedAt,
          usage: event.usage,
          agentBlocks: event.images?.length
            ? [
                ...settledBlocks,
                {
                  id: crypto.randomUUID(),
                  type: 'image' as const,
                  images: event.images,
                  title: '生成图片',
                  prompt: event.enhancedPrompt,
                  createdAt: completedAt
                }
              ]
            : settledBlocks
        }
      })
      if (event.type === 'done' || event.type === 'error') {
        state.clearPending(event.requestId)
        state.clearImageBatch(event.requestId)
      }
      if (event.usage && !event.usage.estimated) {
        state.addTokenUsageRecord({
          id: `image:${event.requestId}`,
          timestamp: Date.now(),
          model: request.model,
          provider: request.provider,
          kind: 'image',
          ...event.usage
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
      unsubscribeChat()
      unsubscribeAgent()
      unsubscribeImage()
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
        <button
          className="titlebar-about"
          type="button"
          onClick={() => setAboutOpen(true)}
          title="关于 Lyra"
        >
          <Info size={13} /> About
        </button>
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
      <footer className="statusbar">
        <span className="status-item">
          <i className="status-dot online" />
          本地模式
        </span>
        <span className="status-center">
          {workspaceRoot || '未打开工作区'}
        </span>
        <span className="status-item">数据仅保存在本机</span>
      </footer>
      <SettingsModalGate />
      {aboutOpen && (
        <div
          className="about-modal-backdrop"
          onPointerDown={(event) => {
            if (event.target === event.currentTarget) setAboutOpen(false)
          }}
        >
          <section className="about-modal" role="dialog" aria-modal="true" aria-label="关于 Lyra">
            <button
              className="about-close"
              type="button"
              onClick={() => setAboutOpen(false)}
              title="关闭"
            >
              <X size={15} />
            </button>

            <h2>Lyra</h2>
            <p>你的本地 AI 工作伙伴</p>
            <dl>
              <div><dt>版本</dt><dd>{appVersion || '读取中…'}</dd></div>
              <div><dt>运行方式</dt><dd>本地优先</dd></div>
              <div><dt>数据存储</dt><dd>仅保存在本机</dd></div>
            </dl>
          </section>
        </div>
      )}
      <ConfirmDialogHost />
    </div>
  )
}
