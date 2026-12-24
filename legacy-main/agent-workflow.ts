export type AgentToolRisk = 'read' | 'write' | 'create' | 'delete' | 'command'
export type AgentPermissionMode = 'no-access' | 'read-only' | 'read-write-manual' | 'read-write-auto' | 'full-access' | 'root-access'

const destructiveCommandPatterns = [
  /(?:^|[;&|]\s*|\s)(?:rm|rmdir|rd|del|erase|unlink|shred|ri)(?:\s|$)/i,
  /\bremove-item\b/i,
  /\bgit\s+clean\b/i,
  /\bgit\s+reset\s+--hard\b/i,
  /\b(?:fs\.(?:rm|rmdir|unlink)|os\.(?:remove|unlink)|shutil\.rmtree)\s*\(/i,
  /\.unlink\s*\(/i
]

export function commandContainsDestructiveOperation(command: string): boolean {
  return destructiveCommandPatterns.some((pattern) => pattern.test(command))
}

export function shouldRequestToolApproval(
  risk: AgentToolRisk,
  permissionMode: AgentPermissionMode,
  commandDeletes = false
): boolean {
  // 完全权限：审批全部跳过；仍锁在工作区内。Root 权限：审批全部跳过且放开工作区沙箱（见 workspace-text）。
  if (permissionMode === 'full-access' || permissionMode === 'root-access') return false
  if (risk === 'read') return false
  if (risk === 'delete') return permissionMode === 'read-write-manual'
  if (risk === 'command') {
    return permissionMode === 'read-write-manual' || commandDeletes
  }
  return permissionMode === 'read-write-manual'
}

export const TOOL_RESULT_UI_PROGRESS_CHAR_CAP = 2_000_000
export const CONTEXT_COMPACTION_TRIGGER_RATIO = 0.85
export const CONTEXT_COMPACTION_TARGET_RATIO = 0.1

export function shouldCompactContext(
  usedTokens: number,
  limitTokens: number,
  willContinueCurrentTask: boolean
): boolean {
  // 估算用量同样触发整理：宁可多整理一次，也不等模型窗口溢出后任务崩溃。
  if (!willContinueCurrentTask) return false
  if (!Number.isFinite(usedTokens) || !Number.isFinite(limitTokens) || limitTokens <= 0) {
    return false
  }
  return usedTokens / limitTokens >= CONTEXT_COMPACTION_TRIGGER_RATIO
}

export function contextCompactionOutputLimit(limitTokens: number): number {
  if (!Number.isFinite(limitTokens) || limitTokens <= 0) return 1
  return Math.max(1, Math.floor(limitTokens * CONTEXT_COMPACTION_TARGET_RATIO))
}

/**
 * 上下文窗口溢出：服务端连「整理请求」本身都放不下，压缩无从发生。
 * 这类错误原样重发必然再撞一次墙，只能由客户端自己滑动窗口。
 * 滑动后保留窗口的一半，给生成与后续工具结果留出余量。
 */
export const CONTEXT_WINDOW_SLIDE_KEEP_RATIO = 0.5

/** 旧思考被清理后留下的占位符：字段保留（部分服务端要求思考开启时 assistant 消息带 reasoning_content），Token 趋零。 */
export const REASONING_DISCARDED_PLACEHOLDER = '（前轮思考已省略）'

/**
 * 只保留最新一条 reasoning_content 全文，更早的思考替换为占位符。
 * 超长思考是上下文膨胀的第一来源，而旧思考对后续推理几乎无价值；
 * 每轮新 assistant 消息落账后调用，账本持续瘦身，不必等 85% 压缩。
 * 返回被清理的条数。不能直接删字段：部分服务端在思考开启时要求
 * assistant 消息（尤其带 tool_calls 的）必须携带 reasoning_content。
 */
export function stripOldReasoning(
  messages: Array<{ role: string; reasoning_content?: string }>
): number {
  let lastAssistant = -1
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].role === 'assistant') {
      lastAssistant = index
      break
    }
  }
  let stripped = 0
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]
    if (message.role === 'assistant' && message.reasoning_content && index !== lastAssistant) {
      message.reasoning_content = REASONING_DISCARDED_PLACEHOLDER
      stripped += 1
    }
  }
  return stripped
}
/** 单次任务里最多连续自救几次；再溢出说明单条消息本身就超窗，交给上层报错。 */
export const CONTEXT_WINDOW_SLIDE_LIMIT = 3

const contextWindowOverflowPatterns = [
  /exceeds the context window/i,
  /leaves no room to answer/i,
  /context[_ ]?(?:length|window)[_ ]?(?:exceeded|overflow|too long)/i,
  /maximum context length/i,
  /prompt is too long/i,
  /too many tokens/i,
  /reduce the length of the messages/i,
  /上下文(?:窗口|长度).{0,8}(?:超出|超过|溢出)/,
  /(?:超出|超过|溢出).{0,8}上下文(?:窗口|长度)/
]

export function isContextWindowOverflowError(message: string): boolean {
  if (!message) return false
  return contextWindowOverflowPatterns.some((pattern) => pattern.test(message))
}

/**
 * 从报错文本里抠出服务端真实窗口大小。
 * 本地模型常常没配 contextLength，此时报错里的数字是唯一可靠来源。
 */
export function parseContextWindowTokens(message: string): number {
  const patterns = [
    /in the context \((\d[\d,_]*)\)/i,
    /maximum context length is (\d[\d,_]*)/i,
    /context window(?: size)?(?: of|:|=)?\s*(\d[\d,_]*)/i,
    /context[_ ]?length[:\s]+(\d[\d,_]*)/i
  ]
  for (const pattern of patterns) {
    const value = Number(message.match(pattern)?.[1]?.replace(/[, _]/g, ''))
    if (Number.isFinite(value) && value > 0) return value
  }
  return 0
}

export type SlidableContextMessage = {
  role: string
  content: string
  tool_calls?: unknown[]
}

/**
 * 客户端滑动窗口：从最早的历史开始丢弃，直到剩余量落进预算。
 *
 * 与 hardTruncateContextEpoch 的「只留最近 N 条」不同，这里按 Token 预算裁剪：
 * 大窗口模型多留、小窗口模型少留，且完全不需要再问一次模型——
 * 模型整理失败的原因正是它自己也放不下，再发一次只是白撞。
 * 被丢弃的内容全文归档，仍可被历史检索命中。返回实际丢弃条数，0 表示无从滑动。
 */
export function slideContextWindowToBudget(
  messages: SlidableContextMessage[],
  budgetTokens: number,
  estimateTokens: (value: string) => number,
  archive: Array<{ role: string; content: string }>
): number {
  if (messages.length <= 2 || !Number.isFinite(budgetTokens) || budgetTokens <= 0) return 0
  const sizes = messages.map((message) => {
    let tokens = estimateTokens(message.content ?? '')
    if (message.tool_calls?.length) tokens += estimateTokens(JSON.stringify(message.tool_calls))
    return tokens
  })
  let total = sizes.reduce((sum, value) => sum + value, 0)
  if (total <= budgetTokens) return 0

  // 首条 system 是整段前缀缓存的锚点，永远钉在原位；末尾至少留一条，避免滑成空壳。
  let cursor = 1
  while (cursor < messages.length - 1 && total > budgetTokens) {
    total -= sizes[cursor]
    cursor += 1
  }
  // 首条保留消息不能是孤立 tool：它对应的 assistant(tool_calls) 已被丢弃，
  // 服务端会直接报协议错误，所以整组 tool 结果跟着一起走。
  while (cursor < messages.length && messages[cursor].role === 'tool') {
    total -= sizes[cursor]
    cursor += 1
  }
  const removedCount = cursor - 1
  if (removedCount <= 0) return 0

  const removed = messages.splice(1, removedCount)
  const keptCount = messages.length - 1
  const removedSystems = removed.filter((message) => message.role === 'system')
  const removedHistory = removed.filter((message) => message.role !== 'system')
  archive.push({
    role: 'assistant',
    content: `<archived_context_epoch source="client_window_slide">\n${removedHistory
      .map((message, index) => `--- message ${index + 1} · ${message.role} ---\n${message.content}`)
      .join('\n\n')}\n</archived_context_epoch>`
  })
  const digest = removedHistory
    .slice(-8)
    .map((message) => {
      const firstLine = message.content.trim().split('\n')[0] ?? ''
      return `- [${message.role}] ${firstLine.slice(0, 160)}`
    })
    .join('\n')
  // 与压缩路径同构：被丢弃的 system 段原样挪回前部，合并后的前缀才不会与服务端缓存分叉。
  messages.splice(1, 0, ...removedSystems, {
    role: 'user',
    content:
      `<compacted_context_epoch source="client_window_slide" keep_ratio="${CONTEXT_WINDOW_SLIDE_KEEP_RATIO}">\n` +
      `模型服务报告本次请求放不下上下文窗口，整理请求同样放不下，运行时已在客户端直接滑动窗口：` +
      `丢弃最早的 ${removedCount} 条消息，保留最近 ${keptCount} 条（约 ${Math.round(total)} Token）。\n` +
      `被丢弃消息摘要：\n${digest}\n</compacted_context_epoch>\n` +
      '请从保留的最新位置继续当前任务；若所需事实不在保留内容中，重新调用对应工具获取。'
  })
  return removedCount
}

/**
 * 溢出自救的统一入口：窗口大小优先取模型配置，取不到就从报错文本里抠。
 * 返回丢弃条数，0 表示不是溢出错误或无从滑动，调用方按普通失败处理。
 */
export function slideContextWindowAfterOverflow(
  messages: SlidableContextMessage[],
  model: { contextLength?: number; maxContextLength?: number },
  errorMessageText: string,
  archive: Array<{ role: string; content: string }>,
  estimateTokens: (value: string) => number
): { slid: number; limitTokens: number } {
  const limitTokens =
    model.contextLength || model.maxContextLength || parseContextWindowTokens(errorMessageText)
  if (!isContextWindowOverflowError(errorMessageText) || limitTokens <= 0) {
    return { slid: 0, limitTokens }
  }
  return {
    slid: slideContextWindowToBudget(
      messages,
      Math.floor(limitTokens * CONTEXT_WINDOW_SLIDE_KEEP_RATIO),
      estimateTokens,
      archive
    ),
    limitTokens
  }
}

/**
 * 工具结果预算：按当前模型上下文窗口计算，而非全局常数。
 * 单条工具结果控制在窗口约三分之一（中英混排粗略按 0.6 字符/Token 折算），
 * 小窗口本地模型自动降档，大窗口模型放宽；未知窗口时取保守值。
 */
export function toolResultCharBudget(contextLimitTokens: number): number {
  if (!Number.isFinite(contextLimitTokens) || contextLimitTokens <= 0) return 12_000
  return Math.max(6_000, Math.floor(contextLimitTokens * 0.6))
}

/**
 * 诚实截断：任何裁剪都附带省略量提示，禁止静默腰斩。
 * head-tail 用于命令输出这类关键信息（报错）在末尾的文本。
 */
export function fitTextToBudget(
  text: string,
  budget: number,
  strategy: 'head' | 'head-tail' = 'head'
): string {
  if (text.length <= budget) return text
  const omitted = text.length - budget
  const notice = `\n\n[…工具输出超过本次结果预算，已省略 ${omitted.toLocaleString()} 字符；不要基于片段猜测省略内容，可收窄查询、分页续取或改读指定区间…]`
  const contentBudget = Math.max(0, budget - notice.trimStart().length)
  if (strategy === 'head') return `${text.slice(0, contentBudget)}${notice}`
  const headLen = Math.max(1, Math.floor(contentBudget * 0.62))
  const tailLen = Math.max(1, contentBudget - headLen)
  return `${text.slice(0, headLen)}${notice}\n${text.slice(text.length - tailLen)}`
}

export function toolResultForModel(
  toolName: string,
  result: string,
  budget: number
): string {
  if (result.length <= budget) return result

  if (toolName === 'read_file') {
    // read_file 内部已按行精确裁剪；这里是兜底，并明确告知续读方式。
    return `${result.slice(0, Math.max(0, budget - 160))}\n\n[read_file 返回内容超过本次上下文预算，内容不完整；请从已返回的最后一行之后继续按行号区间调用 read_file。]`
  }

  return fitTextToBudget(result, budget, toolName === 'terminal' ? 'head-tail' : 'head')
}

/**
 * terminal 的 head_lines / tail_lines：在工具层就按行截好给模型的返回，
 * 而不是靠事后字符级裁剪。UI 侧的 tool_progress 流不受影响，仍展示全量日志。
 */
export function truncateOutputByLines(
  output: string,
  headLines?: number,
  tailLines?: number
): string {
  if (headLines === undefined && tailLines === undefined) return output
  const lines = output.split('\n')
  if (headLines !== undefined && tailLines !== undefined) {
    if (lines.length <= headLines + tailLines) return output
    const omitted = lines.length - headLines - tailLines
    const head = headLines > 0 ? lines.slice(0, headLines).join('\n') : ''
    const tail = tailLines > 0 ? lines.slice(lines.length - tailLines).join('\n') : ''
    return [head, `…[中间 ${omitted} 行已省略]…`, tail].filter(Boolean).join('\n\n')
  }
  if (headLines !== undefined) {
    if (lines.length <= headLines) return output
    const head = headLines > 0 ? lines.slice(0, headLines).join('\n') : ''
    return `${head}\n\n…[尾部 ${lines.length - headLines} 行已省略]…`
  }
  const tailOnly = tailLines ?? 0
  if (lines.length <= tailOnly) return output
  const tail = tailOnly > 0 ? lines.slice(lines.length - tailOnly).join('\n') : ''
  return `…[开头 ${lines.length - tailOnly} 行已省略]…\n\n${tail}`
}

/**
 * 行级增量统计（快粗版 diff）：去掉首尾相同行后，统计中段差异行数。
 * 用于在操作块上显示 +a/−r，不要求与 git diff 逐行一致。
 */
export function summarizeDiffStats(
  changes: Array<{ before?: string; after?: string; beforeExists?: boolean; afterExists?: boolean }>
): { added: number; removed: number } {
  let added = 0
  let removed = 0
  for (const change of changes) {
    const before = !change.beforeExists || change.before === undefined ? [] : change.before.split(/\r?\n/)
    const after = !change.afterExists || change.after === undefined ? [] : change.after.split(/\r?\n/)
    let head = 0
    while (head < before.length && head < after.length && before[head] === after[head]) head += 1
    let beforeTail = before.length - 1
    let afterTail = after.length - 1
    while (beforeTail >= head && afterTail >= head && before[beforeTail] === after[afterTail]) {
      beforeTail -= 1
      afterTail -= 1
    }
    removed += Math.max(0, beforeTail - head + 1)
    added += Math.max(0, afterTail - head + 1)
  }
  return { added, removed }
}

/**
 * 把写类工具实际改动的行区间格式化为可读短标签（如 “58200-58210、58300”）。
 * 段数过多时只展前 6 段并给出总数，避免撑爆操作块标题。
 */
export function formatEditRanges(ranges: Array<{ start: number; end: number }>): string {
  if (!ranges.length) return ''
  const visible = ranges
    .slice(0, 6)
    .map((range) => (range.end > range.start ? `${range.start}-${range.end}` : `${range.start}`))
  const more = ranges.length > 6 ? ` 等 ${ranges.length} 段` : ''
  return `${visible.join('、')}${more}`
}
