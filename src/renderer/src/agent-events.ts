// Agent 事件的纯 reducer 逻辑：从 App.tsx 抽离，
// 让块状态机与组件、事件接入代码各自独立，并可直接被 node:test 覆盖。
import type {
  AgentEvent,
  AgentExecutionBlock,
  ChatEvent,
  ChatMessage,
  ImageGenerationEvent
} from '../../shared/types'

export function isToolResultEvent(event: AgentEvent): boolean {
  if (event.phase === 'result') return true
  // skipped 事件没有对应的 start 块，必须走创建分支直接生成 done 块，
  // 否则被跳过的工具调用在界面上完全不可见。
  // 兼容旧版主进程事件：结构化 phase 字段上线前仍按标题判定。
  return (
    event.type === 'tool' &&
    Boolean(
      event.title?.includes('已返回') ||
        event.title?.endsWith(' · 成功') ||
        event.title?.endsWith(' · 失败')
    )
  )
}

export function toolResultFailed(event: AgentEvent): boolean {
  if (typeof event.ok === 'boolean') return !event.ok
  return Boolean(
    event.title?.endsWith(' · 失败') || event.content?.trimStart().startsWith('工具执行失败：')
  )
}

/**
 * 结算一个块本身。
 */
function settleBlock(
  block: AgentExecutionBlock,
  nextStatus: 'done' | 'error',
  completedAt: number,
  alsoThinking: boolean
): AgentExecutionBlock {
  if (block.type === 'operation') {
    if (block.status === 'running' || block.status === 'waiting') {
      return { ...block, status: nextStatus, completedAt }
    }
    return block
  }
  if (alsoThinking && block.type === 'thinking' && block.status !== 'done') {
    return { ...block, status: 'done' as const, updatedAt: completedAt }
  }
  return block
}

export function settleExecutionBlocks(
  blocks: AgentExecutionBlock[] | undefined,
  nextStatus: 'done' | 'error' = 'done',
  completedAt = Date.now()
): AgentExecutionBlock[] | undefined {
  if (!blocks?.length) return blocks
  return blocks.map((block) => settleBlock(block, nextStatus, completedAt, true))
}

export function operationPathFromArgs(args?: Record<string, unknown>): string {
  if (typeof args?.path === 'string' && args.path.trim()) return args.path.trim()
  if (typeof args?.source === 'string' && args.source.trim()) return args.source.trim()
  return ''
}

export function operationLineFromArgs(args?: Record<string, unknown>): number | undefined {
  const value = Number(args?.around_line ?? args?.start_line ?? args?.reference_line ?? 0)
  return Number.isSafeInteger(value) && value >= 1 ? value : undefined
}

// 预展区间：仅当 end_line 大于起始行时展示区间（around_line 等单一锚点不臆测结尾）。
export function operationLineEndFromArgs(
  args?: Record<string, unknown>
): number | undefined {
  const start = Number(args?.start_line ?? 0)
  const end = Number(args?.end_line ?? 0)
  if (Number.isSafeInteger(start) && Number.isSafeInteger(end) && end > start && start >= 1) {
    return end
  }
  return undefined
}

export function updateAgentBlocks(
  message: ChatMessage,
  event: AgentEvent
): AgentExecutionBlock[] {
  const now = Date.now()
  const current = message.agentBlocks ?? []
  const settleOpenBlocks = (
    blocks: AgentExecutionBlock[],
    nextStatus: 'done' | 'error' = 'done'
  ): AgentExecutionBlock[] =>
    blocks.map((block) => settleBlock(block, nextStatus, now, true))
  const settleThinkingBlocks = (blocks: AgentExecutionBlock[]): AgentExecutionBlock[] =>
    blocks.map((block) =>
      block.type === 'thinking' && block.status !== 'done'
        ? { ...block, status: 'done' as const, updatedAt: now }
        : block
    )

  // checkpoint 只携带变更快照，不产生执行块；登记检查点由 App.tsx 的事件接入层处理。
  if (event.type === 'checkpoint') return current

  // generate_image 工具产出：直接插入图片块，复用现有图片渲染组件（预览/右键菜单）。
  if (event.type === 'tool' && event.images?.length) {
    return [
      ...settleThinkingBlocks(current),
      {
        id: crypto.randomUUID(),
        type: 'image',
        images: event.images,
        title: event.title || '生成图片',
        prompt: event.prompt,
        createdAt: now
      }
    ]
  }

  if (event.type === 'tool_progress' && event.content) {
    let updated = false
    return [...current].reverse().map((block) => {
      if (
        !updated &&
        block.type === 'operation' &&
        block.status === 'running' &&
        (event.toolCallId
          ? block.operationId === event.toolCallId
          : block.toolName === event.toolName)
      ) {
        updated = true
        return { ...block, output: `${block.output ?? ''}${event.content}` }
      }
      return block
    }).reverse()
  }

  if (event.type === 'reasoning' && event.content?.trim()) {
    const last = current[current.length - 1]
    if (last?.type === 'thinking' && last.status !== 'done') {
      return current.map((block, index) =>
        index === current.length - 1 && block.type === 'thinking'
          ? {
              ...block,
              content: `${block.content}${event.content}`,
              updatedAt: now
            }
          : block
      )
    }
    return [
      ...current,
      {
        id: crypto.randomUUID(),
        type: 'thinking',
        content: event.content,
        status: 'running',
        createdAt: now,
        updatedAt: now
      }
    ]
  }

  if (event.type === 'guidance' && event.content?.trim()) {
    return [
      ...settleThinkingBlocks(current),
      {
        id: crypto.randomUUID(),
        type: 'guidance',
        content: event.content,
        createdAt: now
      }
    ]
  }

  if (event.type === 'tasks' && event.tasks) {
    const settled = settleThinkingBlocks(current)
    const existingIndex = settled.findIndex((block) => block.type === 'tasks')
    if (existingIndex >= 0) {
      return settled.map((block, index) =>
        index === existingIndex && block.type === 'tasks'
          ? { ...block, items: event.tasks!, updatedAt: now }
          : block
      )
    }
    return [
      ...settled,
      {
        id: crypto.randomUUID(),
        type: 'tasks',
        title: '任务清单',
        items: event.tasks,
        createdAt: now,
        updatedAt: now
      }
    ]
  }

  if (isToolResultEvent(event)) {
    let updated = false
    return [...settleThinkingBlocks(current)].reverse().map((block) => {
      if (
        !updated &&
        block.type === 'operation' &&
        // 审批卡已内嵌到对应操作块，带 approvalId 的 pending 块只由审批/停止事件结算，
        // 避免后续同名的普通工具事件误关闭仍待确认的操作。
        !block.approvalId &&
        (event.toolCallId
          ? block.operationId === event.toolCallId
          : block.toolName === event.toolName || block.title === '等待确认') &&
        (block.status === 'running' || block.status === 'waiting')
      ) {
        updated = true
        return {
          ...block,
          title: event.title || block.title,
          status: toolResultFailed(event) ? ('error' as const) : ('done' as const),
          detail: event.content || block.detail,
          completedAt: now,
          // 写类工具的行级增量统计随结果事件结算到块上，成功与失败都保留。
          ...(event.diffStats ? { diffStats: event.diffStats } : {}),
          // 写类工具用实际改动区间覆盖请求参数，并把第一段作为点击跳转目标。
          ...(event.editRanges?.length
            ? { editRanges: event.editRanges, line: event.editRanges[0].start, lineEnd: event.editRanges[0].end }
            : {}),
          // read_file 用实际返回区间覆盖开始时的预展值（含扩展/裁剪）。
          ...(event.lineRange
            ? {
                line: event.lineRange.start,
                lineEnd: event.lineRange.end,
                lineTotal: event.lineRange.totalLines
              }
            : {})
        }
      }
      return block
    }).reverse()
  }

  if (event.type === 'message' && event.content?.trim()) {
    return [
      ...settleOpenBlocks(current),
      {
        id: crypto.randomUUID(),
        type: 'response',
        content: event.content,
        createdAt: now
      }
    ]
  }

  if (event.type === 'chunk' && event.content) {
    return appendStreamingResponseBlock(message, event.content) ?? current
  }

  if (event.type === 'status' || event.type === 'tool' || event.type === 'approval') {
    const status =
      event.type === 'approval' || event.title === '等待确认'
        ? 'waiting'
        : event.phase === 'skipped'
          ? 'done'
          : 'running'
    const completed = settleOpenBlocks(current)
    const toolArgs = event.toolArgs ?? event.approval?.toolArgs
    const operationPath = operationPathFromArgs(toolArgs)
    const operationLine = operationLineFromArgs(toolArgs)
    const operationLineEnd = operationLineEndFromArgs(toolArgs)
    return [
      ...completed,
      {
        id: crypto.randomUUID(),
        type: 'operation',
        title: event.title || event.toolName || '处理中',
        detail: event.content || event.approval?.description,
        toolName: event.toolName,
        ...(event.toolName === 'terminal' && typeof toolArgs?.command === 'string'
          ? { command: toolArgs.command }
          : {}),
        ...(operationPath ? { path: operationPath } : {}),
        ...(operationLine !== undefined ? { line: operationLine } : {}),
        ...(operationLineEnd !== undefined ? { lineEnd: operationLineEnd } : {}),
        status,
        startedAt: now,
        ...(event.phase === 'skipped' ? { completedAt: now } : {}),
        ...(event.toolCallId ? { operationId: event.toolCallId } : {}),
        // 审批事件在操作块上携带 approvalId，渲染层据此内嵌审批卡；
        // 审批完成后由 tool/done/error 事件结算该块。
        ...(event.type === 'approval' && event.approval
          ? { approvalId: event.approval.approvalId }
          : {})
      }
    ]
  }

  if (event.type === 'error') {
    // 任务异常结束时若仍有未决审批（通常是被停止），把 pending 块结算为错误并标注原因，
    // 避免内嵌审批卡在已结束的消息里永久处于“等待确认”状态。
    const completed = settleOpenBlocks(current, 'error').map((block) =>
      block.type === 'operation' && block.approvalId
        ? {
            ...block,
            detail: [block.detail, '任务已结束，待确认操作未执行。'].join('\n')
          }
        : block
    )
    if (!event.content?.trim()) return completed
    return [
      ...completed,
      {
        id: crypto.randomUUID(),
        type: 'response',
        content: event.content,
        createdAt: now
      }
    ]
  }

  if (event.type === 'done') {
    // 正常完成时若仍有未决审批（被停止/拒绝后模型收尾），同样结算并标注原因。
    // 禁止把未完成任务伪装成已完成：任务清单保留 update_tasks 的真实状态。
    const completed = settleOpenBlocks(current, 'error').map((block) =>
      block.type === 'operation' && block.approvalId
        ? {
            ...block,
            detail: [block.detail, '任务已结束，待确认操作未执行。'].join('\n')
          }
        : block
    )
    if (completed.some((block) => block.type === 'response')) return completed
    // 正文已在 message.content（直接回复、未产生响应块时由主内容分支渲染），
    // 禁止把“任务完成”这类结束标题当作响应块正文，否则会覆盖真实回复。
    const fallback = event.content?.trim() || (message.content.trim() ? '' : '任务已完成。')
    if (!fallback) return completed
    return [
      ...completed,
      {
        id: crypto.randomUUID(),
        type: 'response',
        content: fallback,
        createdAt: now
      }
    ]
  }

  return current
}

export function appendStreamingResponseBlock(
  message: ChatMessage,
  content: string
): AgentExecutionBlock[] | undefined {
  if (!content) return message.agentBlocks
  const now = Date.now()
  const current = message.agentBlocks ?? []
  const last = current[current.length - 1]
  if (!content.trim() && last?.type !== 'response') return current
  if (last?.type === 'response') {
    return current.map((block, index) =>
      index === current.length - 1 && block.type === 'response'
        ? { ...block, content: `${block.content}${content}` }
        : block
    )
  }
  return [
    ...current.map((block) => {
      if (block.type === 'operation' && block.status === 'running') {
        return { ...block, status: 'done' as const, completedAt: now }
      }
      if (block.type === 'thinking' && block.status !== 'done') {
        return { ...block, status: 'done' as const, updatedAt: now }
      }
      return block
    }),
    {
      id: crypto.randomUUID(),
      type: 'response',
      content,
      createdAt: now
    }
  ]
}

export type StreamEvent = { requestId: string; type: string; content?: string }
export type BufferedStreamEvent<T extends StreamEvent> = {
  event: T
  contentParts: string[]
}

export function enqueueStreamEvent<T extends StreamEvent>(
  queue: BufferedStreamEvent<T>[],
  event: T
): void {
  const last = queue[queue.length - 1]
  if (last?.event.type === event.type) {
    if (event.content) last.contentParts.push(event.content)
    return
  }
  queue.push({
    event,
    contentParts: event.content ? [event.content] : []
  })
}

export function enqueueDiscreteEvent<T extends StreamEvent>(
  queue: BufferedStreamEvent<T>[],
  event: T
): void {
  queue.push({
    event,
    contentParts: event.content ? [event.content] : []
  })
}

export function materializeStreamEvents<T extends StreamEvent>(
  queue: BufferedStreamEvent<T>[]
): T[] {
  return queue.map(({ event, contentParts }) => ({
    ...event,
    content: contentParts.join('')
  }))
}

export function applyChatStreamEvents(message: ChatMessage, events: ChatEvent[]): ChatMessage {
  return events.reduce((current, event) => {
    if (event.type === 'chunk') {
      return {
        ...current,
        content: `${current.content}${event.content ?? ''}`,
        agentBlocks: appendStreamingResponseBlock(current, event.content ?? '')
      }
    }
    if (event.type === 'reasoning') {
      return {
        ...current,
        meta: event.title || event.content || current.meta,
        agentBlocks: updateAgentBlocks(current, {
          requestId: event.requestId,
          type: 'reasoning',
          title: event.title,
          content: event.content
        })
      }
    }
    return current
  }, message)
}

export function applyAgentStreamEvents(
  message: ChatMessage,
  events: AgentEvent[]
): ChatMessage {
  return events.reduce((current, event) => {
    const agentBlocks = updateAgentBlocks(current, event)
    if (event.type === 'chunk') {
      return {
        ...current,
        content: `${current.content}${event.content ?? ''}`,
        agentBlocks
      }
    }
    if (event.type === 'reasoning') {
      return {
        ...current,
        meta: event.title || '思考',
        agentBlocks
      }
    }
    if (event.type === 'tool_progress') {
      return { ...current, agentBlocks }
    }
    return current
  }, message)
}

export function applyAgentRuntimeEvents(
  message: ChatMessage,
  events: AgentEvent[],
  checkpointId?: string
): ChatMessage {
  return events.reduce((current, event) => {
    if (event.type === 'chunk' || event.type === 'reasoning' || event.type === 'tool_progress') {
      return applyAgentStreamEvents(current, [event])
    }

    const agentBlocks = updateAgentBlocks(current, event)
    if (event.type === 'message') {
      return {
        ...current,
        content: [current.content, event.content].filter(Boolean).join('\n\n'),
        agentBlocks
      }
    }
    if (event.type === 'context') {
      return {
        ...current,
        contextState: event.contextState ?? current.contextState,
        usage: event.usage ?? current.usage,
        agentBlocks
      }
    }
    if (event.type === 'status') {
      return {
        ...current,
        meta: event.title || event.content || '处理中',
        agentBlocks
      }
    }
    if (event.type === 'tool') {
      return {
        ...current,
        meta: event.toolName ? `工具：${event.toolName}` : event.title,
        agentBlocks
      }
    }
    if (event.type === 'approval') return { ...current, meta: '等待确认', agentBlocks }
    if (event.type === 'tasks') return { ...current, meta: '任务清单已更新', agentBlocks }
    if (event.type === 'guidance') {
      return { ...current, meta: '已接收运行中引导', agentBlocks }
    }
    if (event.type === 'error') {
      return {
        ...current,
        status: 'error',
        content: [current.content, event.content || '任务失败'].filter(Boolean).join('\n\n'),
        meta: event.title,
        completedAt: Date.now(),
        agentBlocks,
        checkpointId: checkpointId ?? current.checkpointId,
        usage: event.usage ?? current.usage
      }
    }
    if (event.type === 'done') {
      return {
        ...current,
        status: 'done',
        meta: event.title || '任务完成',
        content: current.content || '任务已完成。',
        completedAt: Date.now(),
        agentBlocks,
        checkpointId: checkpointId ?? current.checkpointId,
        usage: event.usage ?? current.usage
      }
    }
    return current
  }, message)
}

export function applyImageStreamEvents(
  message: ChatMessage,
  events: ImageGenerationEvent[]
): ChatMessage {
  return events.reduce((current, event) => {
    if (event.type === 'reasoning') {
      return {
        ...current,
        agentBlocks: updateAgentBlocks(current, {
          requestId: event.requestId,
          type: 'reasoning',
          content: event.content
        })
      }
    }
    if (event.type === 'chunk') {
      return {
        ...current,
        content: `${current.content}${event.content ?? ''}`,
        agentBlocks: updateAgentBlocks(current, {
          requestId: event.requestId,
          type: 'chunk',
          content: event.content
        })
      }
    }
    return current
  }, message)
}
