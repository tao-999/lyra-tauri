import { exec, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { app } from 'electron'
import type {
  AgentApproval,
  AgentChange,
  AgentEvent,
  AgentGuideRequest,
  AgentStartRequest,
  AgentTask,
  ChatAttachment,
  ChatContextMessage,
  ChatEvent,
  ComfyWorkflow,
  ImageToolConfig,
  TokenUsage
} from '../shared/types'
import { formatTextAttachmentForModel } from '../shared/attachments'
import { runComfyWorkflow } from './comfy'
import {
  buildFileTree,
  copyWorkspaceEntry,
  createWorkspaceEntry,
  deleteWorkspaceEntry,
  moveWorkspaceEntry,
  readTextFile,
  resolveInWorkspace,
  resolveSecurelyInWorkspace,
  searchWorkspaceDetailed,
  searchWorkspace,
  workspaceEntryInfo,
  writeTextFile,
  type WorkspaceRootRef
} from './files'
import {
  addUsage,
  completeWithTools,
  estimateTextTokens,
  estimateTextTokensSampled,
  usageDelta,
  type LlmMessage,
  type ToolDefinition
} from './models'
import { pinSkillReminder, skillReminderBlock } from './skill-reminder'
import { applyAverageSpeed } from './model-usage'
import {
  ToolArgumentError,
  normalizeGrepPatternArgument,
  normalizePathArgumentAlias,
  validateToolArguments
} from './tool-validation'



import {
  cachePdfResponse,
  formatPaperCacheSummary,
  isPdfWebResponse,
  readPaperCacheText,
  searchPaperCache
} from './paper-cache'
import {
  lastResolvedWebProxy,
  commandEnvironment,
  webSourceKind,
  requestedWebHosts,
  searchPublicWeb,
  fetchWebpageEvidence,
  isWebTool,
  webSearchReturnedNoEvidence,
  webInfrastructureFailed,
  toolResultPreview
} from './web-tools'
import {
  commandContainsDestructiveOperation,
  CONTEXT_COMPACTION_TARGET_RATIO,
  CONTEXT_WINDOW_SLIDE_LIMIT,
  contextCompactionOutputLimit,
  formatEditRanges,
  isContextWindowOverflowError,
  shouldCompactContext,
  shouldRequestToolApproval,
  slideContextWindowAfterOverflow,
  stripOldReasoning,
  summarizeDiffStats,
  TOOL_RESULT_UI_PROGRESS_CHAR_CAP,
  toolResultCharBudget,
  toolResultForModel,
  truncateOutputByLines
} from './agent-workflow'
import { mcpManager, mcpSchemaToToolParameters } from './mcp'
import { collectWorkspaceDiagnostics } from './ts-diagnostics'
import { expandReadFileWindow, outlineCodeLines } from './read-file-window'
import { dedupeToolCalls, toolCallLoopSignature } from './tool-call-dedupe'
import { createLiveFilePatch } from './file-patch.ts'
import { applyTextEdits, legacyWriteToolCall } from './text-edits'
import { findWorkspacePaths } from './path-find'
import { TerminalOutputDecoder } from './terminal-encoding'

// Windows terminal 工具执行 shell：优先 pwsh 7，其次 Windows PowerShell，最后回退 cmd。
// PowerShell 单引号字面量、百分号不展开、引号规则清晰，根治 cmd 的百分号吞并 / 引号截断 / 批处理参数误解析。
let cachedWindowsShell: string | null | undefined
function detectWindowsPowerShell(): string | null {
  if (process.platform !== 'win32') return null
  if (cachedWindowsShell !== undefined) return cachedWindowsShell
  const available = (command: string): boolean =>
    spawnSync('where.exe', [command], { windowsHide: true, stdio: 'ignore' }).status === 0
  cachedWindowsShell = available('pwsh.exe')
    ? 'pwsh.exe'
    : available('powershell.exe')
      ? 'powershell.exe'
      : null
  return cachedWindowsShell
}

type EventSender = (event: AgentEvent) => void

/**
 * Agent 运行期状态。
 */
export type AgentRuntimeState = {
  changes: Map<string, AgentChange>
  readFilePaths: Set<string>
  readFileRanges: Map<string, { startLine: number; endLine: number; totalLines: number }>
  readFileFingerprints: Map<string, string>
  selectedLineRanges: Map<string, LineRange>
  actualReadRanges: Map<string, { start: number; end: number; totalLines: number }>
  actualEditRanges: Map<string, Array<{ start: number; end: number }>>
  /** 用户在本次任务里批准过的完全相同操作，避免同一个写操作反复弹窗。 */
  sessionApprovedKeys: Set<string>
  /** 所有实际测到的 usage 都记在这里，环形图才能看到真实消耗。 */
  usageLedger: { total: TokenUsage; rounds: TokenUsage[]; confirmed: boolean }
}

export const createAgentRuntimeState = (): AgentRuntimeState => ({
  changes: new Map(),
  readFilePaths: new Set(),
  readFileRanges: new Map(),
  readFileFingerprints: new Map(),
  selectedLineRanges: new Map(),
  actualReadRanges: new Map(),
  actualEditRanges: new Map(),
  sessionApprovedKeys: new Set(),
  usageLedger: {
    total: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    rounds: [],
    confirmed: false
  }
})


type ApprovalRequester = (approval: AgentApproval) => Promise<boolean>

export type AgentUserFileEditLock = {
  path: string
  revision: number
  startLine: number
  endLine: number
  saved: boolean
  changedAt: number
}

type RegisteredTool = {
  definition: ToolDefinition
  risk: 'read' | 'write' | 'create' | 'delete' | 'command'
  preview?: (args: Record<string, unknown>) => Promise<AgentChange[]>
  execute: (
    args: Record<string, unknown>,
    preview?: AgentChange[],
    context?: { toolCallId?: string }
  ) => Promise<string>
}

type PendingImageInput = {
  path: string
  dataUrl: string
}

const modelImageMimeTypes = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.jfif', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.gif', 'image/gif']
])

function text(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

type LineRange = {
  path: string
  startLine: number
  endLine: number
}

function selectedCodeLineRanges(value: string): LineRange[] {
  const ranges: LineRange[] = []
  for (const match of value.matchAll(/<selected_code\b([^>]*)>/gi)) {
    const attributes = match[1]
    const pathValue = attributes.match(/\bpath\s*=\s*(["'])(.*?)\1/i)?.[2]?.trim() ?? ''
    const lineValue = attributes.match(/\blines\s*=\s*(["'])(\d+)\s*-\s*(\d+)\1/i)
    const startLine = Number(lineValue?.[2])
    const endLine = Number(lineValue?.[3])
    if (
      pathValue &&
      Number.isSafeInteger(startLine) &&
      Number.isSafeInteger(endLine) &&
      startLine >= 1 &&
      endLine >= startLine
    ) {
      ranges.push({ path: pathValue, startLine, endLine })
    }
  }
  return ranges
}

function stringifyResult(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2)
}

/** 按字符估算当前待发送消息集的 Token 量：用于上下文压缩后立即刷新环形指示，而不是等下一轮实测。 */
function estimateMessagesContextTokens(messages: LlmMessage[]): number {
  let total = 0
  for (const message of messages) {
    total += estimateTextTokens(message.content ?? '')
    if (message.tool_calls?.length) total += estimateTextTokens(JSON.stringify(message.tool_calls))
  }
  return total
}

function assertCommandWithinWorkspace(command: string): void {
  const violations = [
    /(?:^|[\s"'=])(?:[a-z]:[\\/]|\\\\)/i,
    /(?:^|[\\/])\.\.(?:[\\/]|$)/,
    /(?:^|[;&|]\s*)(?:cd|chdir|pushd|popd|set-location)\b/i,
    /(?:^|[\s"'=])~[\\/]/,
    /%(?:userprofile|home|appdata|localappdata|temp|tmp)%/i,
    /\$(?:env:)?(?:userprofile|home|appdata|localappdata|temp|tmp)\b/i
  ]
  if (violations.some((pattern) => pattern.test(command))) {
    throw new Error('命令包含可能越出当前 CWD 的路径或目录切换，已拒绝执行')
  }
}

async function commandOrScriptDeletesWorkspace(
  workspaceRoot: string,
  command: string
): Promise<boolean> {
  if (commandContainsDestructiveOperation(command)) return true
  const scriptPattern =
    /(?:"([^"]+\.(?:py|ps1|js|mjs|cjs|sh|bat|cmd))"|'([^']+\.(?:py|ps1|js|mjs|cjs|sh|bat|cmd))'|([^\s"';&|]+\.(?:py|ps1|js|mjs|cjs|sh|bat|cmd)))/gi
  const candidates = [...command.matchAll(scriptPattern)]
    .map((match) => match[1] || match[2] || match[3])
    .filter(Boolean)
  for (const candidate of candidates) {
    try {
      const content = await readTextFile(workspaceRoot, candidate)
      if (commandContainsDestructiveOperation(content)) return true
    } catch {
      // Missing or non-text script arguments are handled by the command itself.
    }
  }
  return false
}

function stripHistoryTags(value: string): string {
  return value
    .replace(/<message_attachments>[\s\S]*?<\/message_attachments>/gi, '')
    .replace(/<selected_code\b[\s\S]*?<\/selected_code>/gi, '')
    .replace(/<current_file\b[\s\S]*?<\/current_file>/gi, '')
    .replace(/<file_reference\b[\s\S]*?<\/file_reference>/gi, '')
    .replace(/<file\b[\s\S]*?<\/file>/gi, '')
    .trim()
}

function historySearchTerms(query: string): string[] {
  const terms = query
    .toLocaleLowerCase()
    .split(/[\s|&,，。、“”"'：:；;！？!?（）()【】[\]\n\r]+/)
    .map((term) => term.trim())
    .filter(
      (term) =>
        term.length >= 2 &&
        !/^(?:帮我|请你|查询|查找|搜索|历史|记录|上文|之前|刚才|这个|这些|继续|根据|需要|内容|消息|资料|一下|什么|怎么|如何)$/.test(
          term
        )
    )
  const pairs = terms.flatMap((term) =>
    /^[\u3400-\u9fff]{4,}$/.test(term)
      ? Array.from({ length: term.length - 1 }, (_, index) => term.slice(index, index + 2))
      : []
  )
  return [...new Set([...terms, ...pairs])].slice(0, 24)
}

const HISTORY_SOURCE_PREFIX = '@history/'
const PAPER_SOURCE_PREFIX = '@papers/'

function historySourcePath(index: number, role: ChatContextMessage['role']): string {
  return `${HISTORY_SOURCE_PREFIX}${String(index + 1).padStart(4, '0')}-${role}.txt`
}

function historySourceIndex(sourcePath: string): number | null {
  const match = sourcePath.match(/^@history\/(\d{4,})-(?:user|assistant)\.txt$/i)
  if (!match) return null
  const index = Number(match[1]) - 1
  return Number.isSafeInteger(index) && index >= 0 ? index : null
}

export async function readLocalSourceContent(
  workspaceRoot: WorkspaceRootRef,
  archive: ChatContextMessage[] | undefined,
  sourcePath: string
): Promise<{ content: string; virtual: boolean }> {
  const historyIndex = historySourceIndex(sourcePath)
  if (historyIndex !== null) {
    const message = archive?.[historyIndex]
    if (!message) throw new Error(`会话历史路径不存在：${sourcePath}`)
    return { content: stripHistoryTags(message.content), virtual: true }
  }
  const paperMatch = sourcePath.match(/^@papers\/([a-f0-9]{24})\.txt$/i)
  if (paperMatch) {
    return { content: await readPaperCacheText(paperMatch[1]), virtual: true }
  }
  return { content: await readTextFile(workspaceRoot, sourcePath), virtual: false }
}

export async function buildLocalResourceIndex(
  workspaceRoot: string,
  archive: ChatContextMessage[] | undefined,
  historyEnabled = true
): Promise<string> {
  const paths: string[] = []
  try {
    const tree = await buildFileTree(workspaceRoot, 7)
    const walk = (nodes: typeof tree): void => {
      for (const node of nodes) {
        paths.push(path.relative(workspaceRoot, node.path) || '.')
        if (paths.length >= 320) return
        if (node.children) walk(node.children)
        if (paths.length >= 320) return
      }
    }
    walk(tree)
  } catch {
    // The CWD path is still reported even when its tree cannot be enumerated.
  }
  const historyPaths = (archive ?? []).slice(-80).map((message, offset, items) => {
    const archiveIndex = (archive?.length ?? items.length) - items.length + offset
    return historySourcePath(archiveIndex, message.role)
  })
  return [
    '<local_resource_index priority="highest" search="grep" read="read_file">',
    `CWD：${workspaceRoot}`,
    '本地资料优先级：最高。必须先 grep 全局检索本地资料；只有本地零命中或读取后证据仍不足，才考虑 search_web。',
    historyEnabled
      ? '默认检索范围：省略 grep.include_pattern 时覆盖 CWD 全部项目文件、会话历史虚拟文件与 60 分钟论文缓存。除非用户明确限定单个文件，禁止先把 grep.include_pattern 收窄到当前文件。'
      : '默认检索范围：省略 grep.include_pattern 时覆盖 CWD 全部项目文件与 60 分钟论文缓存；用户已关闭会话历史读取，@history/ 虚拟文件不可用。除非用户明确限定单个文件，禁止先把 grep.include_pattern 收窄到当前文件。',
    '排序与读取规则：grep.order=desc 用于优先定位文件靠后的最新剧情，grep.order=asc 用于优先定位文件靠前的久远剧情，默认 asc。每个命中只带前后各 1 行窗口；确认相关后，把命中的 path 与 around_line 交给 read_file 继续读取。',
    `项目文件路径（${paths.length}${paths.length >= 320 ? '+' : ''}）：`,
    ...(paths.length ? paths : ['[当前 CWD 暂无可列出文件]']),
    ...(historyEnabled
      ? [
          `会话历史虚拟路径（${historyPaths.length}）：`,
          ...(historyPaths.length ? historyPaths : ['[当前会话历史资料库为空]'])
        ]
      : ['会话历史虚拟路径：用户已关闭会话历史读取']),
    '论文缓存虚拟路径：@papers/<grep 返回的 cacheId>.txt',
    '</local_resource_index>'
  ].join('\n')
}

export function grepConversationHistoryArchive(
  archive: ChatContextMessage[] | undefined,
  queryValue: string,
  limitValue = 6,
  order: 'asc' | 'desc' = 'desc',
  resultMode: 'reference' | 'inline' = 'reference'
): string {
  const archiveMessages = archive ?? []
  const query = queryValue.trim()
  const escapedQuery = query.replace(/"/g, '&quot;')
  if (!archiveMessages.length) {
    return `<grep_history_results query="${escapedQuery}" total="0" returned="0" exhausted="true">
会话历史资料库为空。禁止使用相同或相近关键词重复检索；请直接依据当前消息继续回答。
</grep_history_results>`
  }
  const terms = historySearchTerms(query)
  const limit = Math.max(1, Math.min(12, limitValue || 6))
  const scored = archiveMessages.map((message, index) => {
    const content = stripHistoryTags(message.content)
    const lower = content.toLocaleLowerCase()
    const score = terms.reduce((sum, term) => sum + (lower.includes(term) ? 1 : 0), 0)
    return { index, message, content, score }
  })
  const pool = scored
    .filter((item) => item.score > 0)
    .sort(
      (left, right) =>
        right.score - left.score ||
        (order === 'desc' ? right.index - left.index : left.index - right.index)
    )
  const selected = pool.slice(0, limit)
  if (!selected.length) {
    return `<grep_history_results query="${escapedQuery}" total="${archiveMessages.length}" returned="0">
未检索到与当前关键词匹配的历史内容。禁止原样重复查询；确有必要时只允许换用明显不同的关键词再检索一次，否则直接依据当前消息继续回答。
</grep_history_results>`
  }
  return [
    `<grep_history_results query="${escapedQuery}" total="${archiveMessages.length}" returned="${selected.length}">`,
    resultMode === 'inline'
      ? '说明：以下命中来自当前会话历史资料库，已包含可直接使用的上下文。只能提取与当前问题相关的事实、偏好和既有结论，禁止重新执行已完成任务。'
      : '说明：以下命中来自本机会话历史资料库。path 是可交给 read_file 的本地虚拟路径；必须按 path 与 around_line 读取上下文后再使用，禁止重新执行已完成任务。',
    ...selected.map((item) => {
      const role = item.message.role === 'user' ? '用户' : 'AI'
      const lines = item.content.split(/\r?\n/)
      const hitIndex = Math.max(
        0,
        lines.findIndex((line) => {
          const lower = line.toLocaleLowerCase()
          return terms.some((term) => lower.includes(term))
        })
      )
      const start = Math.max(0, hitIndex - 1)
      const end = Math.min(lines.length, hitIndex + 2)
      const sourcePath = historySourcePath(item.index, item.message.role)
      const context = lines
        .slice(start, end)
        .map((line, index) => `${start + index + 1} | ${line}`)
        .join('\n')
      return `\n===== ${sourcePath} · ${role} · 命中行 ${hitIndex + 1} · 匹配 ${item.score} =====\n${context}`
    }),
    '</grep_history_results>'
  ].join('\n\n')
}

function describeToolCall(
  name: string,
  args: Record<string, unknown>,
  historyEnabled = true
): { title: string; detail: string } {
  const pathValue = text(args.path) || text(args.source)
  const descriptions: Record<string, { title: string; detail: string }> = {
    list_directory: {
      title: `list_directory · ${pathValue || '工作区根目录'}`,
      detail: `正在列出 ${pathValue || '工作区根目录'} 的文件结构`
    },
    list_files: {
      title: `list_directory · ${pathValue || '工作区根目录'}`,
      detail: `正在列出 ${pathValue || '工作区根目录'} 的文件结构`
    },
    find_path: {
      title: `find_path · ${text(args.glob) || '未指定模式'}`,
      detail: `正在按 ${text(args.glob) || '未指定模式'} 查找工作区文件路径`
    },
    read_file: {
      title: `read_file · ${pathValue || '未指定文件'}`,
      detail: `正在读取 ${pathValue}${
          args.around_line
          ? ` 第 ${String(args.around_line)} 行附近的上下文`
          : args.start_line
          ? ` 第 ${String(args.start_line)}-${String(args.end_line || '末尾')} 行`
          : ''
      }`
    },
    read_image: {
      title: `read_image · ${pathValue || '未指定图片'}`,
      detail: `正在读取图片 ${pathValue || '未指定图片'} 并交给当前视觉模型识别`
    },
    grep: {
      title: `grep · ${pathValue || (historyEnabled ? 'CWD + 会话历史' : 'CWD 项目文件')} · ${args.order === 'desc' ? '倒序' : '顺序'} · ${text(args.pattern) || text(args.query) || '未指定关键词'}`,
      detail: `正在${args.order === 'desc' ? '从后向前' : '从前向后'}${pathValue ? `检索 ${pathValue}` : historyEnabled ? '检索当前 CWD 全部文件与本地会话历史' : '检索当前 CWD 全部文件'}中的“${text(args.pattern) || text(args.query)}”`
    },
    search_web: {
      title: `search_web · ${text(args.query) || '未指定关键词'}`,
      detail: `正在搜索“${text(args.query)}”`
    },
    fetch: {
      title: `fetch · ${text(args.url) || '未指定地址'}`,
      detail: `正在读取网页 ${text(args.url) || '未指定地址'} 的正文`
    },
    fetch_webpage: {
      title: `fetch_webpage · ${text(args.url) || '未指定地址'}`,
      detail: `正在读取网页 ${text(args.url) || '未指定地址'} 的正文`
    },

    write_file: {
      title: `write_file · ${pathValue || '未指定文件'}`,
      detail: ''
    },
    create_directory: {
      title: `create_directory · ${pathValue || '未指定目录'}`,
      detail: ''
    },
    delete_path: {
      title: `delete_path · ${pathValue || '未指定路径'}`,
      detail: ''
    },
    move_path: {
      title: `move_path · ${text(args.source_path ?? args.source) || '未指定来源'} → ${text(args.destination_path ?? args.target) || '未指定目标'}`,
      detail: ''
    },
    copy_path: {
      title: `copy_path · ${text(args.source_path ?? args.source) || '未指定来源'} → ${text(args.destination_path ?? args.target) || '未指定目标'}`,
      detail: ''
    },
    file_info: {
      title: `file_info · ${pathValue || '未指定文件'}`,
      detail: `正在检查 ${pathValue}`
    },
    normalize_chinese_quotes: {
      title: `normalize_chinese_quotes · ${pathValue || '未指定文件'}`,
      detail: `正在把 ${pathValue} 中的英文单双引号确定性转换为中文引号`
    },
    edit_file: {
      title: `edit_file · ${pathValue || '未指定文件'} × ${Array.isArray(args.edits) ? args.edits.length : '?'} 处`,
      detail: `正在按原文片段对 ${pathValue || '未指定文件'} 做${Array.isArray(args.edits) && args.edits.length > 1 ? '多处' : '一处'}替换（执行后以实际行号为准）`
    },
    terminal: {
      title: `terminal · ${text(args.command).slice(0, 90) || '未指定命令'}`,
      detail: text(args.command).slice(0, 500)
    },
    generate_image: {
      title: `generate_image · ${normalizeImagePrompts(args.prompts).length || '?'} 张`,
      detail: normalizeImagePrompts(args.prompts).join('\n').slice(0, 500)
    },
    update_tasks: {
      title: `update_tasks · ${Array.isArray(args.tasks) ? args.tasks.length : 0} 项`,
      detail: `正在同步 ${Array.isArray(args.tasks) ? args.tasks.length : 0} 项任务的状态`
    }
  }
  return (
    descriptions[name] ?? {
      title: `执行 ${name}`,
      detail: JSON.stringify(args).slice(0, 500)
    }
  )
}

/**
 * 统一入口：检测不可恢复的 JSON 兜底（parseArguments 的 { value } 出口），
 * 再按工具 JSON Schema 做 required/类型/enum 校验，最后补充跨字段语义规则。
 * 错误信息保持“期望 + 实际收到值 + 下一步建议”的可操作风格，驱动模型自纠错。
 */
function validateToolCallArguments(
  name: string,
  args: Record<string, unknown>,
  toolRegistry: Map<string, RegisteredTool>
): ToolArgumentError | null {
  if (
    Object.keys(args).length === 1 &&
    typeof args.value === 'string' &&
    args.value.trim().length > 0
  ) {
    return new ToolArgumentError(
      'invalid-json',
      `工具参数不是合法 JSON。模型原始参数：${args.value.trim().slice(0, 800)}`
    )
  }

  const tool = toolRegistry.get(name)
  if (!tool) return null
  try {
    validateToolArguments(tool.definition, args)
  } catch (error) {
    return error instanceof ToolArgumentError ? error : null
  }

  switch (name) {
    case 'edit_file': {
      const edits = args.edits
      if (!Array.isArray(edits) || edits.length === 0) {
        return new ToolArgumentError(
          'missing-or-invalid',
          `edit_file 参数错误：edits 必须是非空数组，每项为 {"old_text": 原文片段, "new_text": 新文本}`
        )
      }
      for (const [index, item] of edits.entries()) {
        if (!isPlainObjectArg(item as unknown)) {
          return new ToolArgumentError(
            'missing-or-invalid',
            `edit_file 第 ${index + 1} 项必须是 {"old_text":...,"new_text":...} 对象`
          )
        }
      }
      break
    }
    case 'update_tasks': {
      if (!Array.isArray(args.tasks)) break
      for (const [index, item] of args.tasks.entries()) {
        let record: Record<string, unknown>
        if (!isPlainObjectArg((record = item))) {
          return new ToolArgumentError(
            'missing-or-invalid',
            `update_tasks 参数错误：第 ${index + 1} 项任务必须是对象，实际收到 ${formatToolArgValue(item)}`
          )
        }
        for (const key of ['id', 'content']) {
          if (typeof record[key] !== 'string' || record[key].trim() === '') {
            return new ToolArgumentError(
              'missing-or-invalid',
              `update_tasks 参数错误：第 ${index + 1} 项任务缺少非空字符串字段 ${key}`
            )
          }
        }
        if (!['pending', 'in_progress', 'completed'].includes(record.status as string)) {
          return new ToolArgumentError(
            'missing-or-invalid',
            `update_tasks 参数错误：第 ${index + 1} 项任务 status 必须是 pending、in_progress 或 completed，实际收到 ${formatToolArgValue(record.status)}`
          )
        }
      }
      break
    }
  }
  return null
}

function isPlainObjectArg(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function formatToolArgValue(value: unknown): string {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return `"${trimmed.length > 120 ? `${trimmed.slice(0, 120)}…` : trimmed}"`
  }
  try {
    const serialized = JSON.stringify(value)
    if (serialized !== undefined) return serialized.length > 160 ? `${serialized.slice(0, 160)}…` : serialized
  } catch {
    // Fall through to String().
  }
  return String(value)
}

function hostRuntimeContext(currentTime: string): string {
  return `<host_runtime_context source="host_os_clock" authoritative="true">
宿主系统当前时间：${currentTime}（Asia/Shanghai）。
此时间由正在运行应用的本机时钟直接提供，不是模型推断结果。禁止自行猜测当前日期，禁止使用训练截止日期覆盖此值。
</host_runtime_context>`
}

function serializeContextEpoch(messages: LlmMessage[]): string {
  return messages
    .map((message, index) => {
      const sections = [
        `--- message ${index + 1} · ${message.role} ---`,
        message.content
      ]
      if (message.reasoning_content?.trim()) {
        sections.push(`[reasoning]\n${message.reasoning_content}`)
      }
      if (message.tool_calls?.length) {
        sections.push(`[tool_calls]\n${JSON.stringify(message.tool_calls)}`)
      }
      if (message.tool_call_id) sections.push(`[tool_call_id] ${message.tool_call_id}`)
      return sections.filter(Boolean).join('\n')
    })
    .join('\n\n')
}

/**
 * 上下文整理：不另拼全新 prompt，而是直接在现有对话历史尾部追加整理指令，
 * 让服务端前缀缓存全程命中旧历史；摘要生成后由调用方替换历史，
 * 下一轮请求按压缩后的真实 K 数重新 prefill。
 */
async function compactContextEpoch(
  model: AgentStartRequest['model'],
  messages: LlmMessage[],
  signal: AbortSignal,
  useResponsesApi: boolean
): Promise<{ summary: string; usage: TokenUsage; archive: string }> {
  const limitTokens = model.contextLength || model.maxContextLength || 0
  const archive = serializeContextEpoch(messages)
  const targetTokens = contextCompactionOutputLimit(limitTokens)
  const compactModel: AgentStartRequest['model'] = {
    ...model,
    thinkingMode: 'off'
  }
  const completion = await completeWithTools(
    compactModel,
    [
      ...messages,
      {
        role: 'user',
        content:
          `<runtime_context_compaction>请把上方整段当前任务状态整理为一份可独立接续的中文状态摘要（最多 ${targetTokens} Token）。`
          + '必须纳入当前目标、用户补充、任务清单状态、精确路径与行号、已发生的文件改动、有效工具结果、失败原因、硬约束、已作决定及尚未完成的下一步；删去重复推理、寒暄和失效尝试。'
          + '输出只能包含摘要正文，禁止调用工具、回答用户或补写任务结果。</runtime_context_compaction>'
      }
    ],
    [],
    signal,
    'auto',
    undefined,
    undefined,
    {
      useResponsesApi,
      maxOutputTokens: targetTokens
    }
  )
  const summary = completion.content.trim() || completion.reasoning?.trim() || ''
  if (!summary) throw new Error('上下文整理未返回有效摘要')
  return { summary, usage: completion.usage, archive }
}

/**
 * 模型摘要不可用时的最后降级：程序级硬截断，只保留最近若干条消息，
 * 被丢弃的内容全文归档（可被历史检索命中），保证后续请求不再持续溢出窗口。
 */
function hardTruncateContextEpoch(
  messages: LlmMessage[],
  historyArchive: Array<{ role: string; content: string }>,
  keepTail = 14
): number {
  if (messages.length - 1 <= keepTail) return 0
  let cursor = Math.max(1, messages.length - keepTail)
  // 不能从 tool 结果开始：其对应的 assistant(tool_calls) 已被丢弃，会触发协议错误。
  while (cursor < messages.length && messages[cursor].role === 'tool') cursor += 1
  const removedCount = cursor - 1
  if (removedCount <= 0) return 0
  const removed = messages.splice(1, removedCount)
  // system 段（含 <turn_boundary>）不参与截断：序列化后会合并进首条 system，
  // 丢进归档同样会让前缀少一段、与服务端缓存分叉，和压缩路径保持一致原样保留。
  const removedSystems = removed.filter((message) => message.role === 'system')
  const removedHistory = removed.filter((message) => message.role !== 'system')
  historyArchive.push({
    role: 'assistant',
    content: `<archived_context_epoch source="hard_truncate">\n${removedHistory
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
  const keptTail = Math.min(keepTail, messages.length - 1)
  messages.splice(1, 0, ...removedSystems, {
    role: 'user',
    content:
      `<compacted_context_epoch source="program_hard_truncate">\n` +
      `上下文接近上限且模型摘要不可用，运行时已执行程序级截断：保留最近 ${keptTail} 条消息，被丢弃内容已完整归档。\n` +
      `被丢弃消息摘要：\n${digest}\n</compacted_context_epoch>\n` +
      '请从保留的最新位置继续当前任务；若所需事实不在保留内容中，重新调用对应工具获取。'
  })
  return removedCount
}

/**
 * 整理失败后的兜底：溢出错误说明连整理请求本身都放不下，模型摘要这条路根本走不通，
 * 再问一次只是白撞；此时直接客户端滑动窗口。其余错误才退化为「只留最近若干条」的硬截断。
 */
function shrinkContextAfterCompactionFailure(
  messages: LlmMessage[],
  model: { contextLength?: number; maxContextLength?: number },
  errorMessageText: string,
  archive: Array<{ role: string; content: string }>
): { slid: number; truncated: number } {
  if (isContextWindowOverflowError(errorMessageText)) {
    const { slid } = slideContextWindowAfterOverflow(
      messages,
      model,
      errorMessageText,
      archive,
      estimateTextTokens
    )
    if (slid > 0) return { slid, truncated: 0 }
  }
  return { slid: 0, truncated: hardTruncateContextEpoch(messages, archive) }
}

type ConversationLedgerEntry = {
  messages: LlmMessage[]
  /**
   * 会话级冻结的提示词前缀（首条 system + 工具 schema），作同 sessionID：
   * 本会话首轮生成一次后即永久不变，服务端自动前缀缓存才能逐字节持续命中。
   * 全局指令 / Skill / 权限等配置中途修改不会重建它（只对新会话生效）；
   * CWD 清单、服务端并发数、本轮域名等实时内容一律走尾部消息。
   */
  prefix?: {
    systemContent: string
    tools: ToolDefinition[]
  }
  updatedAt: number
}

const conversationLedgers = new Map<string, ConversationLedgerEntry>()
const CONVERSATION_LEDGER_LIMIT = 50

/** 取出某会话上轮的完整消息数组（就地续用）；不存在时返回 undefined，调用方回退重建式 prompt。 */
export function takeConversationLedger(ledgerKey: string): LlmMessage[] | undefined {
  const entry = conversationLedgers.get(ledgerKey)
  if (!entry) return undefined
  entry.updatedAt = Date.now()
  return entry.messages
}

/** 读取本会话已冻结的提示词前缀；首轮或已被淘汰时返回 undefined。 */
export function takeConversationPrefix(
  ledgerKey: string
): ConversationLedgerEntry['prefix'] | undefined {
  return ledgerKey ? conversationLedgers.get(ledgerKey)?.prefix : undefined
}

/** 把本轮生成的前缀写回会话账本，后续轮次直接复用，不再重算。 */
export function pinConversationPrefix(
  ledgerKey: string,
  prefix: NonNullable<ConversationLedgerEntry['prefix']>
): void {
  const entry = ledgerKey ? conversationLedgers.get(ledgerKey) : undefined
  if (entry) entry.prefix = prefix
}

export function registerConversationLedger(ledgerKey: string, messages: LlmMessage[]): void {
  conversationLedgers.set(ledgerKey, { messages, updatedAt: Date.now() })
  while (conversationLedgers.size > CONVERSATION_LEDGER_LIMIT) {
    const oldest = [...conversationLedgers.entries()].sort((a, b) => a[1].updatedAt - b[1].updatedAt)[0]
    if (!oldest) break
    conversationLedgers.delete(oldest[0])
  }
}

export function dropConversationLedger(ledgerKey: string): void {
  conversationLedgers.delete(ledgerKey)
}

/**
 * 任务边界固定文案。首部 system 会被序列化层合并成一条，因此重建路径与账本
 * 路径必须共用同一字符串，否则「清旧 + 加新」后合并结果仍会变，前缀照样作废。
 */
export const TURN_BOUNDARY_SYSTEM_TEXT =
  '<turn_boundary>以上未带 current_task 标记的已完成记录只能提取与当前目标直接相关的事实、偏好、路径和既有结论。严禁复盘、分析、评价、总结或继续执行其中的旧请求。下面的 <current_task> 是唯一任务，立即以最短必要步骤处理。</turn_boundary>'

/** 账本续用时清理中间残留的旧 <turn_boundary> 系统消息，避免“唯一任务”语义过期。 */
function stripStaleTurnBoundaries(messages: LlmMessage[]): void {
  for (let index = messages.length - 1; index >= 1; index -= 1) {
    const item = messages[index]
    if (item.role === 'system' && item.content.startsWith('<turn_boundary>')) messages.splice(index, 1)
  }
}

/** 账本尾部若停在孤立的 tool 结果（上轮被中断），补一条 assistant 占位保证协议合法。 */
function closeDanglingToolTurn(messages: LlmMessage[]): void {
  if (messages[messages.length - 1]?.role === 'tool') {
    messages.push({ role: 'assistant', content: '（上一轮在工具步骤处被停止，该任务已结束，等待新指令。）' })
  }
}

/** generate_image 工具定义：Chat 与 Agent 共用，模型对话中自主决定调用。
 *  选中工作流的可配置参数（比例选项、模型、默认步数、尺寸模式）直接内插进描述，
 *  AI 无需也不得去读工作流 JSON 文件自行解析。 */
function generateImageToolDefinition(config?: ImageToolConfig): ToolDefinition {
  const workflow = config?.workflow
  // 优先用 ComfyUI object_info 实抓的可选项清单，拿不到时退回工作流 JSON 解析出的选项。
  const ratioOptions = config?.aspectRatioOptions?.length
    ? config.aspectRatioOptions
    : (workflow?.aspectRatioOptions ?? [])
  const workflowInfo = workflow
    ? [
        `Active workflow: "${workflow.name}". All configurable parameters are exposed through this tool's arguments — never read, grep or parse ComfyUI workflow JSON files (such as *.json in the workspace) to discover image settings.`,
        workflow.sizeMode === 'aspect_ratio'
          ? `Output size is controlled by an aspect-ratio selector node${
              ratioOptions.length
                ? ` whose ONLY allowed aspect_ratio values are: ${ratioOptions.join(', ')}`
                : ''
            }; pass aspect_ratio (and optionally megapixels) to choose the output size, and aspect_ratio MUST be one of the allowed values listed above — never invent a ratio.`
          : workflow.sizeMode === 'dimensions'
            ? `Output size is controlled by width/height nodes (workflow default ${workflow.defaultWidth ?? 1024}x${workflow.defaultHeight ?? 1024}).`
            : 'Output size is computed by the workflow node chain; aspect_ratio/megapixels overrides may be ignored.',
        `Checkpoint/model: currently "${workflow.selectedModel ?? workflow.defaultModel}"; pass model to override it for this call.`,
        `Sampling steps: workflow default ${workflow.selectedSteps ?? workflow.defaultSteps} — this is the recommended value; only pass steps when the user explicitly asks for a different step count, otherwise omit it and keep the default.`
      ].join(' ')
    : 'No ComfyUI workflow is selected yet; calling this tool returns a configuration hint telling the user to pick one in Settings.'
  return {
    type: 'function',
    function: {
      name: 'generate_image',
      description:
        'Generates images with the local ComfyUI service. ' +
        workflowInfo +
        ' prompts is required: an array of strings where each element is one complete English Prompt (subject, style, lighting, composition details) and produces one image; when the user asks for multiple images, pass multiple array elements — line breaks inside a single element are allowed and kept as part of that Prompt. The aspect ratio, orientation (landscape/portrait/square) and resolution are controlled ONLY by the aspect_ratio parameter — never describe them with words inside the prompt text (do not write "landscape", "portrait", "wide", "16:9" or any ratio/orientation wording in prompts); put every such requirement into aspect_ratio instead. ' +
        (ratioOptions.length
          ? 'aspect_ratio is a REQUIRED parameter; you must always provide it on every call, choosing one of the allowed values; '
          : 'aspect_ratio is optional; when the user does not specify a ratio, pass "1:1" explicitly; ') +
        'megapixels, steps and model are optional per-call overrides: aspect_ratio accepts common ratios such as 1:1, 16:9, 9:16, 4:3, 3:4, 3:2, 2:3, 21:9; when the user explicitly asks for a specific ratio, pass that ratio, and when the user does not specify one, always pass aspect_ratio as "1:1" explicitly — never omit it and never infer or guess a ratio from the prompt content, because the workflow JSON may have a non-square ratio saved as its own default; megapixels is the total pixel budget, e.g. 1 for 1MP or 4 for 4MP (default 1); steps overrides sampling steps ONLY when the user explicitly requests a specific step count — the workflow default is the recommended value, never change it on your own; model overrides the checkpoint name. Generated images are shown to the user automatically; the tool result only returns saved file names.',
      parameters: {
        type: 'object',
        // 仅当工作流确实带比例选择器（能给出可选清单 enum）时才必填；
        // 没有比例节点的工作流可能用别的尺寸参数，不强求 aspect_ratio。
        required: ratioOptions.length ? ['prompts', 'aspect_ratio'] : ['prompts'],
        properties: {
          prompts: {
            type: 'array',
            items: { type: 'string' },
            description:
              'One or more complete English image Prompts describing ONLY the visual content (subject, style, lighting, composition); each array element is one Prompt and produces one image, so pass multiple elements for multiple images. NEVER include aspect ratio, orientation or resolution info here — do not write "16:9", "landscape", "portrait", "wide", "1920x1080" or any size wording in prompts; put those in the aspect_ratio parameter instead.'
          },
          aspect_ratio: {
            type: 'string',
            description:
              'The image aspect ratio. This is the ONLY way to set orientation/shape — never put ratio or orientation words in prompts. Pick one of the allowed values declared by the workflow; when the user does not specify a ratio, always pass "1:1" explicitly.',
            ...(ratioOptions.length ? { enum: ratioOptions } : {})
          },
          megapixels: {
            type: 'number',
            description:
              'Optional total pixel budget in megapixels, e.g. 1 for 1024x1024-class output, 4 for roughly 2048x2048; default 1'
          },
          steps: {
            type: 'number',
            description: 'Optional sampling steps override (1-200). The workflow default is the recommended value — only pass this when the user explicitly asks for a different step count; otherwise omit it.'
          },
          model: {
            type: 'string',
            description:
              'Optional checkpoint/model name override for this call; defaults to the workflow\'s configured model'
          }
        },
        additionalProperties: false
      }
    }
  }
}

/**
 * 把模型传来的宽高比映射到工作流节点实际接受的选项标签（如 "1:1" → "1:1 (Square)"）。
 * 工作流没有比例选项时原样透传，由 ComfyUI 自行校验。
 */
function resolveWorkflowAspectRatio(options: string[], requested: string): string {
  if (!options.length) return requested
  const normalize = (value: string): string => value.trim().toLocaleLowerCase()
  const target = normalize(requested)
  const exact = options.find((option) => normalize(option) === target)
  if (exact) return exact
  const prefix = target.split(' ')[0]
  const byPrefix = options.find((option) => normalize(option).startsWith(prefix))
  return byPrefix ?? requested
}

/**
 * prompts 参数归一：Schema 声明为字符串数组，每个数组元素即一条完整 Prompt，
 * 元素内部的换行只是排版，原样保留。弱模型仍可能传整段字符串：此时整段
 * 视为单条 Prompt，不再按行拆分——换行从来不是多条 Prompt 的分隔符。
 */
function normalizeImagePrompts(value: unknown): string[] {
  const items = Array.isArray(value) ? value : [value]
  return items
    .map((item) => (typeof item === 'string' ? item : ''))
    .map((item) => item.trim())
    .filter(Boolean)
}

/**
 * 模型常把比例/尺寸词误写进 prompts（如 "16:9 landscape"、"1920x1080"）。
 * 从提示词里兜底提取第一个 W:H / WxH 比例（兼容全角冒号与乘号），
 * 供 aspect_ratio 缺省时还原模型的尺寸意图，避免画布被默认方图吞掉。
 */
function extractAspectRatioFromPrompts(prompts: string[]): string {
  const pattern = /(\d+(?:\.\d+)?)\s*[:：x×✕]\s*(\d+(?:\.\d+)?)/
  for (const prompt of prompts) {
    const match = prompt.match(pattern)
    if (match) return `${match[1]}:${match[2]}`
  }
  return ''
}

/** 按宽高比与像素预算换算实际宽高（与设置界面同一套算法），
 *  保证比例真正落到出图尺寸，而不是沿用工作流 JSON 里存的非方图默认值。 */
function aspectResolution(
  aspectRatio: string,
  megapixels: number,
  multiple: number
): { width: number; height: number } | null {
  const match = aspectRatio.match(/(\d+(?:\.\d+)?)\s*:\s*(\d+(?:\.\d+)?)/)
  if (!match) return null
  const widthRatio = Number(match[1])
  const heightRatio = Number(match[2])
  if (!widthRatio || !heightRatio) return null
  const safeMultiple = Math.max(1, Math.round(multiple) || 8)
  const totalPixels = Math.max(0.1, megapixels || 1) * 1024 * 1024
  const scale = Math.sqrt(totalPixels / (widthRatio * heightRatio))
  return {
    width: Math.max(safeMultiple, Math.round((widthRatio * scale) / safeMultiple) * safeMultiple),
    height: Math.max(safeMultiple, Math.round((heightRatio * scale) / safeMultiple) * safeMultiple)
  }
}

/**
 * generate_image 执行体：按数组元素拆分英文 Prompt，逐张调用 ComfyUI 工作流。
 * 单张失败不拖垮整批；每批成功图片通过 onImages 实时推给渲染层出图。
 */
async function executeGenerateImage(
  config: ImageToolConfig,
  args: Record<string, unknown>,
  signal: AbortSignal,
  onProgress: (message: string) => void,
  onImages: (images: ChatAttachment[], prompt: string) => void
): Promise<string> {
  const prompts = normalizeImagePrompts(args.prompts)
  if (!prompts.length) throw new Error('prompts 不能为空')
  const workflow = config.workflow
  if (!workflow) {
    // 图片配置属于软件层：工具始终暴露给模型，未配置时由这里给出明确提示。
    throw new Error(
      '图片生成尚未配置：请在 设置 → 图片生成 中选中本地 ComfyUI 工作流后重试。'
    )
  }
  // 分辨率参数支持模型逐次覆盖：aspect_ratio / megapixels / steps；
  // 未传时默认 1:1 与 1 百万像素；倍数不暴露给模型，始终跟随工作流配置。
  const requestedSteps = Number(args.steps)
  const steps =
    Number.isFinite(requestedSteps) && requestedSteps > 0
      ? Math.min(200, Math.round(requestedSteps))
      : workflow.selectedSteps ?? workflow.defaultSteps
  const ratioOptions = config.aspectRatioOptions?.length
    ? config.aspectRatioOptions
    : (workflow.aspectRatioOptions ?? [])
  // 模型常把比例/尺寸词误写进 prompts：当 aspect_ratio 缺省或仍是默认 1:1 时，
  // 以提示词里提取到的比例为准，避免画布被默认方图吞掉模型的真实尺寸意图。
  const explicitAspectRatio = text(args.aspect_ratio).trim()
  const promptAspectRatio = extractAspectRatioFromPrompts(prompts)
  const aspectRatio = resolveWorkflowAspectRatio(
    ratioOptions,
    promptAspectRatio && (!explicitAspectRatio || explicitAspectRatio === '1:1')
      ? promptAspectRatio
      : explicitAspectRatio || '1:1'
  )
  const requestedMegapixels = Number(args.megapixels)
  const megapixels =
    Number.isFinite(requestedMegapixels) && requestedMegapixels > 0
      ? requestedMegapixels
      : workflow.selectedMegapixels ?? workflow.defaultMegapixels ?? 1
  const multiple = workflow.selectedMultiple ?? workflow.defaultMultiple ?? 8
  // 工作流带比例节点时，把选项直接写进节点、由节点自行算宽高（不手动换算）；
  // 仅当工作流没有比例节点时，才按比例换算宽高兜底。
  const hasRatioNode = Boolean(workflow.aspectRatioNodeId && workflow.aspectRatioInputName)
  const computedSize = hasRatioNode ? null : aspectResolution(aspectRatio, megapixels, multiple)
  const size = {
    width: computedSize?.width ?? workflow.selectedWidth ?? workflow.defaultWidth ?? 1024,
    height: computedSize?.height ?? workflow.selectedHeight ?? workflow.defaultHeight ?? 1024,
    aspectRatio,
    megapixels,
    multiple
  }
  const checkpoint = text(args.model).trim() || workflow.selectedModel || workflow.defaultModel
  const outputDirectory = path.join(app.getPath('userData'), 'generated-images')
  const generated: ChatAttachment[] = []
  const failures: string[] = []
  for (let index = 0; index < prompts.length; index += 1) {
    const label = prompts.length > 1 ? `（${index + 1}/${prompts.length}）` : ''
    onProgress(`正在生成图片${label}：${prompts[index].slice(0, 60)}`)
    try {
      const images = await runComfyWorkflow(
        config.comfyBaseUrl,
        workflow,
        prompts[index],
        steps,
        size,
        checkpoint,
        outputDirectory,
        signal,
        (message) => onProgress(`${label}${message}`)
      )
      generated.push(...images)
      onImages(images, prompts[index])
    } catch (error) {
      if (signal.aborted) throw error
      failures.push(
        `${label}${prompts[index].slice(0, 60)}：${error instanceof Error ? error.message : String(error)}`
      )
    }
  }
  if (!generated.length) throw new Error(failures.join('\n') || '图片生成失败')
  return [
    `已生成 ${generated.length} 张图片（比例 ${aspectRatio} · ${megapixels} MP · ${steps} Steps · 模型 ${checkpoint}）并自动展示给用户：`,
    ...generated.map((image) => `- ${image.name}`),
    ...(failures.length ? [`以下 Prompt 生成失败：\n${failures.join('\n')}`] : [])
  ].join('\n')
}

export async function runWebChat(
  model: AgentStartRequest['model'],
  messages: LlmMessage[],
  onChunk: (content: string) => void,
  signal: AbortSignal,
  onEvent: (event: Omit<ChatEvent, 'requestId'>) => void = () => undefined,
  workspaceRoot = '',
  historyArchive: ChatContextMessage[] = [],
  allowWebSearch = true,
  allowHistory = true,
  takeManualGenerationInterrupt: () => boolean = () => false,
  skillReminder = '',
  conversationId = '',
  continuousContext = true,
  imageTool?: ImageToolConfig
): Promise<TokenUsage> {
  const runtimeHistoryArchive = [...historyArchive]
  const toolResultBudget = toolResultCharBudget(model.contextLength || model.maxContextLength || 0)
  const currentTime = new Date().toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai',
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  })
  const latestUserIndex = messages.reduce(
    (latest, message, index) => (message.role === 'user' ? index : latest),
    -1
  )
  const latestUserContent = latestUserIndex >= 0 ? messages[latestUserIndex].content : ''
  const restrictedWebHosts = requestedWebHosts(latestUserContent)
  // 域名限定必须跟着本轮新消息走尾部：它是「本轮才有的信息」，写进首部 system
  // 会让上一轮整段前缀当场分叉，服务端只能把全部历史重新 prefill。
  const restrictedWebInstruction = restrictedWebHosts.length
    ? `用户已指定网页来源，程序将严格限制为 ${restrictedWebHosts.join('、')}。禁止搜索、读取、引用或推荐任何其他网站；此任务不执行跨域名凑数核验。`
    : ''
  const runtimeMessages = messages.map((message, index) =>
    index === latestUserIndex
      ? {
          ...message,
          content: `${message.content}\n\n${hostRuntimeContext(currentTime)}${
            restrictedWebInstruction ? `\n\n${restrictedWebInstruction}` : ''
          }`
        }
      : message
  )
  const historyTools: ToolDefinition[] =
  allowHistory && !continuousContext
    ? [
        {
          type: 'function' as const,
          function: {
            name: 'grep',
            description:
              '仅检索当前会话历史内容，用于找回之前聊过的事实、偏好、名称与既有结论。此工具不能访问项目文件、CWD、论文缓存或其他本地文件。',
            parameters: {
              type: 'object',
              required: ['query'],
              properties: {
                query: { type: 'string', description: '要在当前会话历史中检索的关键词' },
                limit: { type: 'number', description: '最多返回的历史命中数，默认 6' },
                order: {
                  type: 'string',
                  enum: ['asc', 'desc'],
                  description: 'asc 优先较早记录，desc 优先较新记录，默认 desc'
                }
              }
            }
          }
        }
      ]
    : []
  const webTools: ToolDefinition[] = allowWebSearch
    ? [
        {
          type: 'function' as const,
          function: {
            name: 'search_web',
            description:
              restrictedWebHosts.length
                ? `只在用户指定的 ${restrictedWebHosts.join('、')} 内搜索，返回排序后的候选清单（标题、地址、摘要），不自动抓取正文；需要时用 fetch_webpage 精读。`
                : '搜索公开网页并返回排序后的候选清单（标题、地址、摘要），不自动抓取正文。先根据摘要判断相关性，再对真正需要的 1～3 条调用 fetch_webpage 精读正文。',
            parameters: {
              type: 'object',
              required: ['query'],
              properties: {
                query: { type: 'string' },
                max_results: { type: 'number' }
              }
            }
          }
        },
        {
          type: 'function' as const,
          function: {
            name: 'fetch_webpage',
            description:
              '按 URL 读取单个网页的实时正文。url 必填，且必须来自 search_web 返回的地址字段或用户提供的链接，一次只读一个页面；需要多个页面时分多次调用。',
            parameters: {
              type: 'object',
              required: ['url'],
              properties: {
                url: { type: 'string', description: '完整 http(s) 网址' }
              },
              additionalProperties: false
            }
          }
        }
      ]
    : []
const chatTools = [...historyTools, ...webTools, generateImageToolDefinition(imageTool)]
  let workingMessages: LlmMessage[] = [
    {
      role: 'system',
      content:
        `你处于普通 Chat 模式，禁止访问、检索或读取本地项目文件，不具备 read_file、编辑与命令工具。${allowHistory && !continuousContext ? '你具备 grep，但它只检索当前会话历史，绝不访问 CWD、项目文件、论文缓存或其他本地文件。用户追问上一句、先前约定、旧偏好或更早对话，而当前请求中缺少对应信息时，必须先调用 grep 找回相关历史，严禁声称遗忘；当前消息已足够时直接回答，不要机械检索。更早的会话历史已归档，随时可通过 grep 检索。' : continuousContext ? '最近若干轮对话已随本上下文连续携带，请直接依据上下文回答，本轮不提供会话历史 grep 工具。' : '用户已关闭会话历史读取，本轮不具备 grep 工具，无法检索更早的历史记录，只能依据当前消息回答。'}回答日期、年龄、时效信息时，必须以最后一条用户消息末尾 <host_runtime_context> 块提供的本机实时时间为准，严禁自行猜测或把训练数据截止日期当作当前日期。${allowWebSearch ? `网页工具已开启。先完整阅读用户本轮问题与现有对话上下文，自主判断是否真的需要联网；问题可由现有上下文可靠回答时严禁联网。只要你判断问题依赖最新信息、用户明确要求搜索，或关键事实无法可靠确定，就必须直接调用 search_web；它只返回候选清单，需再对有价值的结果调用 fetch_webpage 读取正文后才能据此作答。用户未指定来源时才做多网站交叉核验，指定来源时以本轮消息里的限定说明为准。` : '网页工具本轮未开启，只使用当前消息与可检索的会话历史。'} 禁止重新分析已完成任务。搜索与抓页返回的是证据资料，并不代表用户任务已经完成；每次拿到工具结果后，必须重新对照用户的原始问题继续分析、推导、计算或求解。用户要求解题、判断、比较、创作或给方案时，严禁只复述搜索摘要、罗列链接便结束，必须完成用户真正要求的结果。使用网页时，最终回答须依据实际读取内容，并列出来源标题和直接网址；未使用网页时直接回答。证据不足时明确说明无法确认。内部思考与可见推理过程默认使用简体中文，工具 arguments 必须是严格 JSON 对象。图片生成工具 generate_image 始终可用：用户要求画图、生成图片、出图时，必须直接调用它；prompts 是字符串数组，每个元素是一条完整英文 Prompt（主体、风格、光影、构图细节），一个元素生成一张；多张图就传多个数组元素，单条 Prompt 内部可以换行。比例、横竖屏、尺寸一律通过 aspect_ratio 参数设置，严禁把比例或方向词（如 landscape、portrait、16:9、wide）写进 prompts 文本；用户未指定比例时必须显式传 aspect_ratio="1:1"。steps 一律沿用工作流默认值（推荐值），除非用户明确要求特定步数，严禁擅自更改。若工具返回尚未配置工作流的错误，如实告知用户先在 设置 → 图片生成 中选中本地工作流。`
    },
    ...runtimeMessages
  ]
  // 连续上下文账本：命中时直接在上轮完整数组尾部追加，提示词前缀逐字节延续，后端自动前缀缓存全程命中。
  const chatLedgerKey = conversationId ? `chat:${conversationId}` : ''
  if (chatLedgerKey && !continuousContext) dropConversationLedger(chatLedgerKey)
  const continuedChatLedger =
    chatLedgerKey && continuousContext ? takeConversationLedger(chatLedgerKey) : undefined
  if (continuedChatLedger) {
    const newHeadSystems = workingMessages.filter(
      (message) => message.role === 'system' && !message.content.startsWith('<turn_boundary>')
    )
    const newBoundary = workingMessages.find(
      (message) => message.role === 'system' && message.content.startsWith('<turn_boundary>')
    )
    const currentTask = workingMessages[workingMessages.length - 1]
    let staleHead = 0
    while (staleHead < continuedChatLedger.length && continuedChatLedger[staleHead].role === 'system') {
      staleHead += 1
    }
    continuedChatLedger.splice(0, staleHead, ...newHeadSystems)
    stripStaleTurnBoundaries(continuedChatLedger)
    closeDanglingToolTurn(continuedChatLedger)
    if (newBoundary) continuedChatLedger.push(newBoundary)
    continuedChatLedger.push(currentTask)
    workingMessages = continuedChatLedger
  }
  if (chatLedgerKey && continuousContext) registerConversationLedger(chatLedgerKey, workingMessages)
  const verifiedHosts = new Set<string>()
  const referenceHosts = new Set<string>()
  let totalUsage: TokenUsage = {
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0
  }
  // 每轮实测 usage；会话结束时按 Strata 同源口径（总输出 ÷ 总解码时长）加权求平均 tok 速度
  const roundUsages: TokenUsage[] = []
  let hasConfirmedUsage = false
  // 本轮模型请求最近一次实测进度；用户中断时据此补记已处理量（对齐 Strata 的取消记账）。
  let latestProgressUsage: TokenUsage | undefined
  // 实时增量记账基线：本轮流式期间已入账的最近一次实测 usage。
  let recordedRequestUsage: TokenUsage | undefined
  const recordWebUsage = (usage: TokenUsage): void => {
    if (usage.estimated) return
    totalUsage = addUsage(totalUsage, usage)
    roundUsages.push(usage)
    hasConfirmedUsage = true
  }
  const visibleWebUsage = (): TokenUsage =>
    hasConfirmedUsage
      ? applyAverageSpeed(totalUsage, roundUsages)
      : { promptTokens: 0, completionTokens: 0, totalTokens: 0, estimated: true }

  let contextCompactionPending = false
  let latestContextState: ChatEvent['contextState']
  const compactBeforeNextModelRequest = async (): Promise<void> => {
    if (!contextCompactionPending || !latestContextState) return
    contextCompactionPending = false
    onEvent({
      type: 'context',
      usage: visibleWebUsage(),
      contextState: { ...latestContextState, compacting: true, updatedAt: Date.now() }
    })
    onEvent({
      type: 'status',
      title: '正在整理上下文',
      content: '当前任务仍需继续，正在把旧上下文段收束为新的任务状态摘要。'
    })
    try {
      const compacted = await compactContextEpoch(model, workingMessages, signal, false)
      recordWebUsage(compacted.usage)
      runtimeHistoryArchive.push({
        role: 'assistant',
        content: `<archived_context_epoch>\n${compacted.archive}\n</archived_context_epoch>`
      })
      // 同 Agent 路径：压缩只替换历史正文，保留全部 system 段，确保会话前缀逐字节不变。
      const retainedWebSystemSegments = workingMessages
        .slice(1)
        .filter((message) => message.role === 'system')
      workingMessages.splice(1, workingMessages.length - 1, ...retainedWebSystemSegments, {
        role: 'user',
        content: `<compacted_context_epoch source="runtime" target_ratio="${CONTEXT_COMPACTION_TARGET_RATIO}">\n${compacted.summary}\n</compacted_context_epoch>\n请从摘要记录的未完成位置继续当前任务。`
      })
      onEvent({
        type: 'status',
        title: '上下文整理完成，继续思考',
        content: '旧上下文段已归档，后续模型请求只携带新的状态摘要。'
      })
    } catch (error) {
      const errorMessageText = error instanceof Error ? error.message : String(error)
      const recovery = shrinkContextAfterCompactionFailure(
        workingMessages,
        model,
        errorMessageText,
        runtimeHistoryArchive
      )
      onEvent({
        type: 'status',
        title: recovery.slid
          ? '整理请求同样溢出，已客户端滑动窗口'
          : recovery.truncated
            ? '模型整理失败，已执行程序级截断'
            : '上下文整理失败，保留当前状态',
        content: recovery.slid
          ? `${errorMessageText}\n已丢弃并归档最早的 ${recovery.slid} 条消息，保留最近内容后继续，避免继续溢出窗口。`
          : recovery.truncated
            ? `${errorMessageText}\n已丢弃并归档 ${recovery.truncated} 条较早消息，后续请求只携带保留内容，避免继续溢出窗口。`
            : errorMessageText
      })
    } finally {
      onEvent({
        type: 'context',
        usage: visibleWebUsage(),
        contextState: {
          usedTokens: estimateMessagesContextTokens(workingMessages),
          limitTokens: latestContextState.limitTokens,
          estimated: true,
          compacting: false,
          updatedAt: Date.now()
        }
      })
    }
  }

  let forceTool = false
  let webSearchUsed = false
  let fetchNudgeSent = false
  let webRefusedNudged = false
  let invalidRetries = 0
  let contextWindowSlides = 0

  while (!signal.aborted) {
    latestProgressUsage = undefined
    recordedRequestUsage = undefined
    let streamedReasoning = false
    let streamedContent = false
    // 工具结果会不断累到 workingMessages 尾部，提醒块只拼在本次请求副本的末尾，
    // 不反写会话消息，也不会随步数往上下文中部漂。
    const requestMessages = workingMessages.slice()
    pinSkillReminder(requestMessages, skillReminder)
    let completion: Awaited<ReturnType<typeof completeWithTools>>
    try {
      completion = await completeWithTools(
        model,
        requestMessages,
        chatTools,
        signal,
        forceTool ? 'required' : 'auto',
        (content) => {
          streamedReasoning = true
          onEvent({
            type: 'reasoning',
            title: '思考',
            content
          })
        },
        (content) => {
          streamedContent = true
          onChunk(content)
        },
        {
          onUsageProgress: (usage) => {
            if (!usage.estimated) {
              latestProgressUsage = usage
              // 实时增量记账：与基线的增量立即入账，中断或失败时已处理量不丢。
              recordWebUsage(
                recordedRequestUsage ? usageDelta(usage, recordedRequestUsage) : usage
              )
              recordedRequestUsage = usage
            }
            latestContextState = {
              usedTokens: usage.promptTokens + usage.completionTokens,
              limitTokens: model.contextLength || model.maxContextLength || 0,
              estimated: Boolean(usage.estimated),
              compacting: false,
              updatedAt: Date.now()
            }
            onEvent({
              type: 'context',
              usage: visibleWebUsage(),
              contextState: latestContextState
            })
          },
          shouldInterruptGeneration: takeManualGenerationInterrupt
        }
      )
    } catch (error) {
      // 实时增量记账已在流式期间把已处理量入账；中断时只需把最新账本推给界面。
      if (signal.aborted && latestProgressUsage) {
        onEvent({ type: 'context', usage: visibleWebUsage(), contextState: latestContextState })
      }
      const errorText = error instanceof Error ? error.message : String(error)
      // 窗口溢出：服务端连整理请求都放不下，压缩无从发生。客户端自己滑动窗口后原地重发。
      if (
        isContextWindowOverflowError(errorText) &&
        contextWindowSlides < CONTEXT_WINDOW_SLIDE_LIMIT
      ) {
        const { slid, limitTokens } = slideContextWindowAfterOverflow(
          workingMessages,
          model,
          errorText,
          runtimeHistoryArchive,
          estimateTextTokens
        )
        if (slid > 0) {
          contextWindowSlides += 1
          latestContextState = {
            usedTokens: estimateMessagesContextTokens(workingMessages),
            limitTokens,
            estimated: true,
            compacting: false,
            updatedAt: Date.now()
          }
          onEvent({ type: 'context', usage: visibleWebUsage(), contextState: latestContextState })
          onEvent({
            type: 'status',
            title: `上下文超出窗口，已客户端滑动 ${contextWindowSlides}/${CONTEXT_WINDOW_SLIDE_LIMIT}`,
            content:
              `模型服务报告本次请求放不下（${errorText.slice(0, 600)}）。` +
              `运行时已丢弃最早的 ${slid} 条消息并全文归档，保留最近内容后原地重发，不再依赖服务端压缩。`
          })
          forceTool = false
          continue
        }
      }
      throw error
    }
    forceTool = false
    contextWindowSlides = 0
    recordWebUsage(
      recordedRequestUsage ? usageDelta(completion.usage, recordedRequestUsage) : completion.usage
    )
    latestContextState = {
      usedTokens: completion.contextTokens,
      limitTokens: model.contextLength || model.maxContextLength || 0,
      estimated: completion.contextEstimated,
      compacting: false,
      updatedAt: Date.now()
    }
    contextCompactionPending = shouldCompactContext(
      latestContextState.usedTokens,
      latestContextState.limitTokens,
      true
    )
    onEvent({
      type: 'context',
      usage: visibleWebUsage(),
      contextState: latestContextState
    })
    if (!streamedReasoning && completion.reasoning?.trim()) {
      onEvent({
        type: 'reasoning',
        title: '思考',
        content: completion.reasoning
      })
    }
    if (completion.finishReason === 'repetition_interrupt') {
      onEvent({
        type: 'status',
        title: '检测到高重复输出，已自动截断重发',
        content:
          '单个思考或正文模块的滑动区间出现高比例重复 n-gram；当前会话、网页结果与 Token 统计均已保留。'
      })
      const recoveryMessage: LlmMessage = {
        role: 'user',
        content:
          '运行时状态：上一生成段因单模块高重复 n-gram 已被自动截断。当前会话、用户目标与工具结果未变化，被截断文本不作为有效结果。'
      }
      const lastMessage = workingMessages.at(-1)
      if (
        lastMessage?.role === 'user' &&
        lastMessage.content.startsWith('运行时状态：上一生成段因单模块高重复 n-gram')
      ) {
        workingMessages[workingMessages.length - 1] = recoveryMessage
      } else {
        workingMessages.push(recoveryMessage)
      }
      await compactBeforeNextModelRequest()
      continue
    }
    if (completion.finishReason === 'manual_interrupt') {
      onEvent({
        type: 'status',
        title: '已手动截断当前输出，本轮继续',
        content:
          '已保留当前会话、网页结果与服务确认的 Token 统计，将从本轮目标原地继续。'
      })
      const recoveryMessage: LlmMessage = {
        role: 'user',
        content:
          '运行时状态：用户手动截断了当前生成段。保留已有工具结果、当前目标与会话状态，从尚未完成的位置继续；若目标已经完成，直接给出一次简洁结论并结束。'
      }
      const lastMessage = workingMessages.at(-1)
      if (
        lastMessage?.role === 'user' &&
        lastMessage.content.startsWith('运行时状态：用户手动截断了当前生成段')
      ) {
        workingMessages[workingMessages.length - 1] = recoveryMessage
      } else {
        workingMessages.push(recoveryMessage)
      }
      await compactBeforeNextModelRequest()
      continue
    }
    // 手动截断信号在生成期间未被消费（点击落在两次 chunk 之间的空窗）：
    // 本轮已正常完成，把闩锁当作"从当前状态原地重发一次"处理，避免点击被静默丢弃。
    if (takeManualGenerationInterrupt()) {
      onEvent({
        type: 'status',
        title: '生成已完成，已在本会话原地再跑一轮',
        content:
          '手动截断信号在流结束前未被消费；本轮输出已保留为有效结果，将在当前会话中原地继续。'
      })
      const recoveryMessage: LlmMessage = {
        role: 'user',
        content:
          '运行时状态：用户请求了终止重发，但上一生成段已在截断前正常完成并作为有效结果保留。请在当前目标上原地继续；若目标已经完成，直接给出一次简洁结论并结束。'
      }
      const lastMessage = workingMessages.at(-1)
      if (
        lastMessage?.role === 'user' &&
        lastMessage.content.startsWith('运行时状态：用户请求了终止重发')
      ) {
        workingMessages[workingMessages.length - 1] = recoveryMessage
      } else {
        workingMessages.push(recoveryMessage)
      }
      await compactBeforeNextModelRequest()
      continue
    }
    if (!completion.content.trim() && completion.toolCalls.length === 0) {
      invalidRetries += 1
      if (invalidRetries >= 3) {
        throw new Error(completion.toolCallParseError || '本地模型连续生成无效工具调用')
      }
      // 瞬时纠正挂在尾部，不回头改首部 system：改首部等于让整段历史前缀作废。
      workingMessages.push({
        role: 'user',
        content: completion.toolCallParseError
          ? `运行时纠正：上一次工具调用格式无效（${completion.toolCallParseError}）。重新调用时必须同时返回 tools 中的准确函数名与完整 arguments，禁止只输出参数 JSON。`
          : '运行时纠正：上一次输出为空。请重新判断：无需联网就直接给出明确中文回答；确需联网才调用一个有效网页工具。arguments 必须为严格 JSON。'
      })
      await compactBeforeNextModelRequest()
      continue
    }
    invalidRetries = 0
    workingMessages.push(completion.rawMessage)
    // 只保留最新一条思考全文：旧 reasoning_content 换占位符，账本持续瘦身。
    stripOldReasoning(workingMessages)

    if (!completion.toolCalls.length) {
      const refusedAvailableWeb =
        !webSearchUsed &&
        /(?:无法|不能|不具备|没法).{0,18}(?:联网|搜索|网页|调用.{0,8}工具|访问.{0,8}互联网)/i.test(
          completion.content
        )
      if (refusedAvailableWeb && !webRefusedNudged) {
        webRefusedNudged = true
        workingMessages.push({
          role: 'user',
          content:
            '系统纠正：网页工具当前真实可用。你刚才错误地声称无法联网；既然你已经判断需要网页信息，现在必须立即调用 search_web，不要继续解释能力限制。'
        })
        forceTool = true
        await compactBeforeNextModelRequest()
        continue
      }
      if (
        webSearchUsed &&
        !fetchNudgeSent &&
        referenceHosts.size === 0
      ) {
        fetchNudgeSent = true
        workingMessages.push({
          role: 'user',
          content:
            '运行时纠正：你只列出了搜索结果但尚未 fetch_webpage 读取任何真实正文。若结论依赖网页事实，请先 fetch_webpage 再回答；若摘要已足够，直接回答即可。'
        })
        await compactBeforeNextModelRequest()
        continue
      }
      if (!streamedContent) onChunk(completion.content)
      // 回写最终回答，下一轮账本续用时历史才包含本轮结论。
      if (completion.content.trim()) {
        workingMessages.push({ role: 'assistant', content: completion.content })
      }
      return visibleWebUsage()
    }

    const call = completion.toolCalls[0]
    let result = ''
    const toolTitle = `调用函数：${call.name}`
    onEvent({
      type: 'tool',
      title: toolTitle,
      content:
        call.name === 'grep'
          ? `query=${text(call.arguments.query)}`
          : call.name === 'search_web'
          ? `query=${text(call.arguments.query)}`
          : call.name === 'generate_image'
          ? normalizeImagePrompts(call.arguments.prompts).slice(0, 3).join(' / ')
          : `url=${text(call.arguments.url)}`,
      toolName: call.name,
      toolArgs: call.arguments
    })
    try {
      if (call.name === 'grep') {
        result = grepConversationHistoryArchive(
          runtimeHistoryArchive,
          text(call.arguments.query),
          Number(call.arguments.limit) || 6,
          text(call.arguments.order) === 'asc' ? 'asc' : 'desc',
          'inline'
        )
      } else if (call.name === 'search_web') {
        webSearchUsed = true
        result = await searchPublicWeb(
          text(call.arguments.query),
          Number(call.arguments.max_results) || 8,
          signal,
          restrictedWebHosts
        )
      } else if (call.name === 'generate_image') {
        // Chat 路径没有 tool_progress 通道：只发首条状态，
        // 避免 ComfyUI 逐步进度把块列表刷成进度条海洋。
        let chatProgressSent = false
        result = await executeGenerateImage(
          imageTool ?? { comfyBaseUrl: '' },
          call.arguments,
          signal,
          (message) => {
            if (chatProgressSent) return
            chatProgressSent = true
            onEvent({ type: 'status', title: '正在生成图片', content: message })
          },
          (images, prompt) =>
            onEvent({
              type: 'tool',
              title: 'generate_image 已生成图片',
              toolName: 'generate_image',
              images,
              prompt
            })
        )
      } else if (call.name === 'fetch_webpage') {
        webSearchUsed = true
        result = await fetchWebpageEvidence(text(call.arguments.url), signal, restrictedWebHosts)
        for (const match of result.matchAll(/^地址：(.+)$/gm)) {
          try {
            const hostname = new URL(match[1].trim()).hostname.toLocaleLowerCase()
            verifiedHosts.add(hostname)
            if (webSourceKind(match[1].trim()) !== '社区讨论') {
              referenceHosts.add(hostname)
            }
          } catch {
            // Ignore malformed source lines from third-party pages.
          }
        }
      } else {
        result = `未知工具：${call.name}`
      }
    } catch (error) {
      result = `${isWebTool(call.name) ? '网页工具执行失败' : '工具执行失败'}：${
        error instanceof Error ? error.message : String(error)
      }`
    }
    if (isWebTool(call.name) && webInfrastructureFailed(result)) {
      // 网络通道故障时告知实际代理路径，供模型与用户判断是否值得继续重试。
      onEvent({
        type: 'status',
        title: '网页网络故障',
        content: `当前网络通道：${lastResolvedWebProxy}`
      })
    }
    workingMessages.push({
      role: 'tool',
      content: toolResultForModel(call.name, result, toolResultBudget),
      tool_call_id: call.id
    })
    onEvent({
      type: 'tool',
      title: `${call.name} 已返回`,
      content: toolResultPreview(result),
      toolName: call.name
    })
    forceTool = false
    await compactBeforeNextModelRequest()
  }
  throw new Error('任务已停止')
}

/** 无权限档（no-access）唯一允许的工具白名单：仅联网检索与出图，等价旧 Chat 模式的能力面。 */
const NO_ACCESS_TOOL_WHITELIST = new Set(['search_web', 'fetch', 'generate_image'])

export async function runAgent(
  request: AgentStartRequest,
  signal: AbortSignal,
  send: EventSender,
  requestApproval: ApprovalRequester,
  readGuidance: () => AgentGuideRequest[] = () => [],
  readUserFileEditLock: (relative: string) => AgentUserFileEditLock | undefined = () =>
    undefined,
  acknowledgeUserFileEditLock: (relative: string, revision: number) => void = () => undefined,
  takeManualGenerationInterrupt: () => boolean = () => false,
  runtimeState?: AgentRuntimeState
): Promise<void> {
  const state = runtimeState ?? createAgentRuntimeState()
  const { changes, readFilePaths, readFileRanges, readFileFingerprints, selectedLineRanges } = state
  const { actualReadRanges, actualEditRanges, sessionApprovedKeys, usageLedger } = state
  const tools = new Map<string, RegisteredTool>()
  // 后台命令输出队列：terminal 让位给用户引导后命令继续在后台跑，
  // 其结果经此队列在下一个循环边界以 user 消息送达模型。
  const backgroundCommandOutputs: string[] = []
  // 工具结果预算按当前模型窗口计算：小窗口本地模型自动降档，
  // 超预算的截断全部在语义边界（按条/按行）完成并带可续读提示。
  const toolResultBudget = toolResultCharBudget(
    request.model.contextLength || request.model.maxContextLength || 0
  )
  // 用户可配置的最小读取行数：区间不足时以中点为锚自动扩展，0 或缺省保持原样。
  const minimumReadLines = Math.max(0, Math.trunc(Number(request.readMinimumLines) || 0))
  // 用户可配置的 grep 命中上下文行数：每条命中上下各返回这么多行，缺省保持 1 行。
  const grepContextLines = Math.max(0, Math.trunc(Number(request.grepContextLines ?? 1)))
  let pendingImageInput: PendingImageInput | undefined
  // 连续上下文开启时历史已随 prompt 携带，整条 grep 历史检索链路（归档、虚拟文件、工具参数）直接禁用。
  const historySearchEnabled =
    request.historyEnabled !== false && request.continuousContext === false
  let runtimeHistoryArchive = historySearchEnabled
    ? [...(request.historyArchive ?? [])]
    : []
  const historyEnabled = historySearchEnabled
  const permissionMode = request.permissionMode || 'read-write-manual'
  // Root 权限：审批全部免问，且文件工具不再限制在工作区内（path 可用绝对路径）。
  const rootAccess = permissionMode === 'root-access'
  const scopeRoot: WorkspaceRootRef = rootAccess
    ? { workspaceRoot: request.workspaceRoot, rootAccess: true }
    : request.workspaceRoot
  let activeTasks: AgentTask[] = []
  let progressRevision = 0
  // 每轮实测 usage；会话结束时按 Strata 同源口径（总输出 ÷ 总解码时长）加权求平均 tok 速度
  // 本轮模型请求最近一次实测进度；用户中断时据此补记已处理量（对齐 Strata 的取消记账）。
  let latestProgressUsage: TokenUsage | undefined
  // 实时增量记账基线：本轮流式期间已入账的最近一次实测 usage。
  let recordedRequestUsage: TokenUsage | undefined
  const recordAgentUsage = (usage: TokenUsage): void => {
    if (usage.estimated) return
    usageLedger.total = addUsage(usageLedger.total, usage)
    usageLedger.rounds.push(usage)
    usageLedger.confirmed = true
  }
  const visibleAgentUsage = (): TokenUsage | undefined => {
    return usageLedger.confirmed ? applyAverageSpeed(usageLedger.total, usageLedger.rounds) : undefined
  }

  const restrictedWebHosts = requestedWebHosts(request.objective)
  const currentTaskText = request.objective.split(/\n\n<(?:selected_code|current_file|file|attachment)\b/i)[0]
  const requiresWorkspaceEdit =
    request.permissionMode !== 'read-only' &&
    request.permissionMode !== 'no-access' &&
    /(?:修改|修复|改写|润色|替换|编辑|写入|更新|补写|补充|删除|删掉|去掉|添加|新增|实现|调整|纠正|改掉)/i.test(
      currentTaskText
    )
  const restrictedWebInstruction = restrictedWebHosts.length
    ? `用户已指定网页来源，只允许搜索、读取和引用 ${restrictedWebHosts.join('、')}，禁止访问其他网站，也禁止为了凑来源跨站核验。`
    : '用户未指定网页来源时，才执行多网站交叉核验。'
  const modelToolScopeInstruction =
    permissionMode === 'no-access'
      ? '自主模式已开启（无权限）：本会话没有任何本地文件、目录或命令工具；只开放 search_web、fetch 联网检索与 generate_image 出图。禁止尝试读写本地文件或执行命令，任务只能基于联网资料与用户输入完成。'
      : permissionMode === 'read-only'
      ? '自主模式已开启：从首轮开始开放 update_tasks 与全部读取、检索、网页工具，写入类工具不发送给模型；任务清单由模型自主决定是否调用。'
      : permissionMode === 'root-access'
        ? '自主模式已开启（Root 权限）：所有写操作与命令免确认执行；文件工具的 path 除工作区相对路径外，还支持任意绝对路径（如 C:\\Users\\... 或 ~/...），可读写本机任意位置；命令也不受 CWD 路径限制。'
        : '自主模式已开启：从首轮开始开放 update_tasks 与当前权限允许的全部工具，由模型自主决定是否建立任务清单、调用其他工具及调用顺序。'

  /**
   * 工具文案只描述当前配置下真实成立的行为：不成立的部分不写给模型，
   * 必要时连 schema 参数一起不注册（见 grep 的 include_history）。
   */
  const compose = (...parts: Array<string | false | undefined>): string =>
    parts.filter((part): part is string => Boolean(part)).join(' ')
  /** full-access 与 root-access 根本不弹审批；其余模式下删除总是确认。 */
  const deleteNeedsApproval = permissionMode !== 'full-access' && permissionMode !== 'root-access'
  // 同上：命令的确认行为按当前权限模式描述，而不是把三种模式的规则全部堆给模型。
  const commandApprovalNote =
    permissionMode === 'read-write-manual'
      ? 'Because this session uses manual approval, ordinary commands are confirmed before they run.'
      : deleteNeedsApproval
        ? 'Ordinary commands run directly, but a command whose text or an invoked script contains deletion always asks the user for confirmation.'
        : 'Commands run immediately without a confirmation step.'

  const recordChanges = (nextChanges: AgentChange[]): void => {
    for (const change of nextChanges) {
      const existing = changes.get(change.path)
      changes.set(
        change.path,
        existing
          ? {
              ...change,
              before: existing.before,
              beforeExists: existing.beforeExists
            }
          : change
      )
    }
  }

  const fingerprintText = (content: string): string =>
    createHash('sha256').update(content, 'utf8').digest('hex')
  const normalizedWorkspacePath = (relative: string): string =>
    path.resolve(resolveInWorkspace(scopeRoot, relative)).toLocaleLowerCase()
  for (const range of selectedCodeLineRanges(request.objective)) {
    try {
      selectedLineRanges.set(normalizedWorkspacePath(range.path), range)
    } catch {
      // Ignore stale selections that no longer belong to the current workspace.
    }
  }
  const markFileRead = (
    relative: string,
    range: { startLine: number; endLine: number; totalLines: number },
    content: string
  ): void => {
    const normalized = normalizedWorkspacePath(relative)
    readFilePaths.add(normalized)
    readFileRanges.set(normalized, range)
    readFileFingerprints.set(normalized, fingerprintText(content))
  }
  const invalidateFileRead = (normalized: string): void => {
    readFilePaths.delete(normalized)
    readFileRanges.delete(normalized)
    readFileFingerprints.delete(normalized)
  }
  const throwUserEditLock = (
    relative: string,
    userEditLock: AgentUserFileEditLock
  ): never => {
    const saveState = userEditLock.saved
      ? '用户修改已保存'
      : '用户仍在编辑或自动保存尚未完成'
    throw new Error(
      `用户编辑锁：${saveState}，目标为 ${relative} 第 ${userEditLock.startLine}-${userEditLock.endLine} 行。当前 edit 已拒绝；必须重新调用 read_file 读取此区间，确认用户最新内容并重新分析后，才可发起新的 edit。`
    )
  }
  const throwEditConflict = (relative: string, normalized: string): never => {
    const range = readFileRanges.get(normalized)
    const displayPath = path.relative(
      request.workspaceRoot,
      resolveInWorkspace(scopeRoot, relative)
    )
    invalidateFileRead(normalized)
    const rangeInstruction = range
      ? `重新调用 read_file 读取 ${displayPath} 第 ${range.startLine}-${range.endLine} 行`
      : `重新调用 read_file 读取 ${displayPath} 的目标区间`
    throw new Error(
      `编辑冲突：检测到用户在 AI 最近一次读取后修改了 ${displayPath}。本次写入已拒绝，严禁覆盖用户改动；必须${rangeInstruction}，基于最新内容重新分析后再编辑，禁止复用旧 search、replacement 或 content 参数。`
    )
  }
  const requireReadBeforeEdit = async (
    relative: string,
    currentContent?: string
  ): Promise<void> => {
    if (!relative.trim()) throw new Error('编辑目标文件路径不能为空')
    const normalized = normalizedWorkspacePath(relative)
    const userEditLock = readUserFileEditLock(relative)
    if (userEditLock) throwUserEditLock(relative, userEditLock)
    let info: Record<string, unknown>
    try {
      info = await workspaceEntryInfo(scopeRoot, relative)
    } catch {
      if (readFileFingerprints.has(normalized)) throwEditConflict(relative, normalized)
      return
    }
    if (info.kind !== 'file') throw new Error(`编辑目标不是文本文件：${relative}`)
    const expectedFingerprint = readFileFingerprints.get(normalized)
    // 精准编辑可以直接尝试，不再强制要求模型先调用 read_file。
    // 如果本轮确实读取过文件，仍使用指纹保护用户在读取后的并发修改。
    if (!readFilePaths.has(normalized) || !expectedFingerprint) return
    const current = currentContent ?? (await readTextFile(scopeRoot, relative))
    if (fingerprintText(current) === expectedFingerprint) return
    throwEditConflict(relative, normalized)
  }

  const normalizeToolCallArguments = async (
    name: string,
    args: Record<string, unknown>
  ): Promise<{
    arguments: Record<string, unknown>
    note?: string
    presentation?: Record<string, unknown>
  }> => {
    // list_directory/find_path/grep 的作域参数允许“留空=全部/根目录”，
    // 而全局校验器禁止空字符串参数；在归一化层把空串按省略处理，避免每次浪费一轮纠错。
    if (name === 'list_directory' || name === 'find_path' || name === 'grep') {
      const optionalKey = name === 'grep' ? 'include_pattern' : 'path'
      const emptyKey = (['path', optionalKey] as const).find((key) => {
        const value = args[key]
        return typeof value === 'string' && !value.trim()
      })
      if (emptyKey) {
        const nextArguments = { ...args }
        delete nextArguments[emptyKey]
        return {
          arguments: nextArguments,
          note:
            name === 'list_directory'
              ? `${emptyKey} 为空字符串，已按省略处理：列出根目录。`
              : name === 'find_path'
                ? `${emptyKey} 为空字符串，已按省略处理：在整个工作区内查找。`
                : `${emptyKey} 为空字符串，已按省略处理：检索全部本地资料。`,
          presentation: nextArguments
        }
      }
    }
    if (name === 'read_file') {
      const relative = text(args.path).trim()
      if (!relative) return { arguments: args }
      try {
        const selectedRange = selectedLineRanges.get(normalizedWorkspacePath(relative))
        const hasExplicitRange = [
          args.start_line,
          args.end_line,
          args.around_line
        ].some((value) => Number.isSafeInteger(Number(value)) && Number(value) >= 1)
        if (!selectedRange || hasExplicitRange) {
          return {
            arguments: args,
            presentation: requiresWorkspaceEdit ? { ...args, __edit_context: true } : undefined
          }
        }
        const current = await readTextFile(scopeRoot, relative)
        const totalLines = current.split(/\r?\n/).length
        const expanded = requiresWorkspaceEdit
          ? { start: selectedRange.startLine, end: selectedRange.endLine }
          : expandReadFileWindow(totalLines, selectedRange.startLine, selectedRange.endLine)
        const normalizedArguments = {
          ...args,
          start_line: expanded.start,
          end_line: expanded.end
        }
        return {
          arguments: normalizedArguments,
          note: `已根据用户选区自动补充上下文：${relative} 第 ${normalizedArguments.start_line}-${normalizedArguments.end_line} 行；选区仅作为初始锚点，读取后仍需判断是否检索其他文件或网页资料。`,
          presentation: requiresWorkspaceEdit
            ? { ...normalizedArguments, __edit_context: true }
            : normalizedArguments
        }
      } catch {
        return { arguments: args }
      }
    }
    return { arguments: args }
  }

  /**
   * 工具名与参数的确定性归一：把 Zed 化重构前的旧名（run_command/fetch_webpage/list_files/
   * create_file/replace_lines/insert_lines/multi_edit）与旧参数名（grep.query/path）映射到当前
   * 注册名，避免历史会话里沿用旧名的模型白白浪费一轮纠错。行号参数在此按当前文件内容
   * 确定性地转为原文片段，因此不依赖旧行号仍然准确。
   */
  const legacyToolNameHints: Record<string, string> = {
    create_file: 'write_file',
    replace_lines: 'edit_file',
    insert_lines: 'edit_file',
    multi_edit: 'edit_file',
    run_command: 'terminal',
    fetch_webpage: 'fetch',
    list_files: 'list_directory'
  }
  const canonicalizeToolCall = async (
    name: string,
    args: Record<string, unknown>
  ): Promise<{ name: string; arguments: Record<string, unknown>; note?: string }> => {
    let arguments_ = args
    let canonicalName = name
    let note: string | undefined
    // grep 入参名归一：接住旧 query 与 Zed 风 {"regex": "..."} 两种写法。
    if (name === 'grep') {
      const grepArgs = normalizeGrepPatternArgument(args)
      if (grepArgs.alias) {
        arguments_ = grepArgs.arguments
        note = `grep 参数已自动归一：${grepArgs.alias}`
      }
    }
    if (name === 'terminal' && typeof args.cwd === 'string' && args.cwd.trim() && args.cd === undefined) {
      arguments_ = { ...arguments_, cd: args.cwd }
      delete (arguments_ as Record<string, unknown>).cwd
    }
    if (name === 'edit_file' && args.edits === undefined) {
      // 弱模型偶发把旧行号参数直接交给 edit_file：按当前文件内容补成 edits。
      const relative = text(args.path).trim()
      if (relative && Number.isSafeInteger(Number(args.start_line))) {
        try {
          const converted = legacyWriteToolCall(
            'replace_lines',
            await readTextFile(scopeRoot, relative),
            args
          )
          if (converted) {
            arguments_ = converted.arguments
            note = converted.note
          }
        } catch {
          /* 读不到文件时保留原参数，交给校验与执行层报错 */
        }
      }
    }
    if (legacyToolNameHints[name]) {
      try {
        const relative = text(arguments_.path).trim()
        const current =
          relative && name !== 'create_file'
            ? await readTextFile(scopeRoot, relative).catch(() => '')
            : ''
        const converted = legacyWriteToolCall(name, current, arguments_)
        if (converted) {
          canonicalName = converted.toolName
          arguments_ = converted.arguments
          note = [note, converted.note].filter(Boolean).join('；')
        } else {
          canonicalName = legacyToolNameHints[name]
        }
      } catch {
        canonicalName = legacyToolNameHints[name]
      }
    }
    return { name: canonicalName, arguments: arguments_, note }
  }

  const createTextPreview = async (
    relative: string,
    update: (current: string) => string,
    allowMissing = false,
    enforceReadSnapshot = false
  ): Promise<AgentChange[]> => {
    const absolute = resolveInWorkspace(scopeRoot, relative)
    let before = ''
    let beforeExists = true
    try {
      before = await readTextFile(scopeRoot, relative)
    } catch (error) {
      if (!allowMissing) throw error
      beforeExists = false
    }
    if (enforceReadSnapshot && beforeExists) {
      await requireReadBeforeEdit(relative, before)
    }
    return [
      {
        path: absolute,
        before,
        after: update(before),
        beforeExists,
        afterExists: true
      }
    ]
  }

  const applyTextPreview = async (preview: AgentChange[]): Promise<void> => {
    for (const change of preview) {
      const lockBeforeRead = readUserFileEditLock(change.path)
      if (lockBeforeRead) throwUserEditLock(change.path, lockBeforeRead)
      let current = ''
      let currentExists = true
      try {
        current = await readTextFile(scopeRoot, change.path)
      } catch {
        currentExists = false
      }
      const lockAfterRead = readUserFileEditLock(change.path)
      if (lockAfterRead) throwUserEditLock(change.path, lockAfterRead)
      if (currentExists !== (change.beforeExists ?? true) || current !== change.before) {
        const normalized = normalizedWorkspacePath(change.path)
        if (readFileFingerprints.has(normalized)) throwEditConflict(change.path, normalized)
        throw new Error(`文件在写入提交前发生变化，已拒绝覆盖：${change.path}`)
      }
    }
    for (const change of preview) {
      if (change.afterExists === false) {
        await deleteWorkspaceEntry(scopeRoot, change.path)
      } else {
        await writeTextFile(scopeRoot, change.path, change.after, undefined, 'agent')
      }
    }
    for (const change of preview) {
      const normalized = normalizedWorkspacePath(change.path)
      if (!readFileFingerprints.has(normalized)) continue
      if (change.afterExists === false) {
        invalidateFileRead(normalized)
        continue
      }
      const totalLines = change.after.split(/\r?\n/).length
      const previousRange = readFileRanges.get(normalized)
      readFilePaths.add(normalized)
      readFileFingerprints.set(normalized, fingerprintText(change.after))
      readFileRanges.set(normalized, {
        startLine: Math.min(previousRange?.startLine ?? 1, totalLines),
        endLine: Math.min(previousRange?.endLine ?? totalLines, totalLines),
        totalLines
      })
    }
    recordChanges(preview)
    send({
      requestId: request.requestId,
      type: 'file_change',
      filePatches: preview.map(createLiveFilePatch)
    })
  }

  const changedLineWindow = (
    before: string,
    after: string,
    contextLines = 50
  ): { changedStart: number; changedEnd: number; start: number; end: number; total: number } => {
    const beforeLines = before.split(/\r?\n/)
    const afterLines = after.split(/\r?\n/)
    let prefix = 0
    while (
      prefix < beforeLines.length &&
      prefix < afterLines.length &&
      beforeLines[prefix] === afterLines[prefix]
    ) {
      prefix += 1
    }
    let suffix = 0
    while (
      suffix < beforeLines.length - prefix &&
      suffix < afterLines.length - prefix &&
      beforeLines[beforeLines.length - 1 - suffix] === afterLines[afterLines.length - 1 - suffix]
    ) {
      suffix += 1
    }
    const total = Math.max(1, afterLines.length)
    const changedStart = Math.min(total, prefix + 1)
    const changedEnd = Math.max(changedStart, Math.min(total, afterLines.length - suffix))
    return {
      changedStart,
      changedEnd,
      start: Math.max(1, changedStart - contextLines),
      end: Math.min(total, changedEnd + contextLines),
      total
    }
  }

  const appendPostEditReview = async (preview?: AgentChange[]): Promise<void> => {
    const reviewTargets = (preview ?? []).filter((change) => change.afterExists !== false)
    if (!reviewTargets.length) return
    const blocks: string[] = []
    for (const change of reviewTargets.slice(0, 6)) {
      const relative = path.relative(request.workspaceRoot, change.path) || change.path
      const window = changedLineWindow(change.before, change.after)
      send({
        requestId: request.requestId,
        type: 'tool',
        title: `read_file · ${relative}:${window.start}-${window.end}`,
        content: `edit 后自动复查修改行 ${window.changedStart}-${window.changedEnd}，读取附近上下文 ${window.start}-${window.end}`,
        toolName: 'read_file',
        toolArgs: {
          path: relative,
          start_line: window.start,
          end_line: window.end
        }
      })
      try {
        const content = await readTextFile(scopeRoot, change.path)
        const lines = content.split(/\r?\n/)
        const start = Math.min(lines.length, window.start)
        const end = Math.min(lines.length, window.end)
        const visibleContent =
          lines
            .slice(start - 1, end)
            .map((line, index) => `${start + index} | ${line}`)
            .join('\n')
        markFileRead(relative, { startLine: start, endLine: end, totalLines: lines.length }, content)
        blocks.push(
          `<post_edit_file path="${relative}" changed_lines="${window.changedStart}-${window.changedEnd}" read_lines="${start}-${end}">\n${visibleContent}\n</post_edit_file>`
        )
        send({
          requestId: request.requestId,
          type: 'tool',
          title: `read_file · ${relative}:${start}-${end} 已返回`,
          content: visibleContent,
          toolName: 'read_file',
          toolArgs: { path: relative, start_line: start, end_line: end }
        })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        blocks.push(`<post_edit_file path="${relative}" error="${message}" />`)
        send({
          requestId: request.requestId,
          type: 'tool',
          title: `read_file · ${relative}:${window.start}-${window.end} 失败`,
          content: message,
          toolName: 'read_file',
          toolArgs: {
            path: relative,
            start_line: window.start,
            end_line: window.end
          }
        })
      }
    }
    if (!blocks.length) return
    messages.push({
      role: 'user',
      content: [
        '<post_edit_review>',
        '程序已在写入后自动读取修改区间附近的最新上下文。必须只依据以下带行号区间检查刚刚的 edit 与前后逻辑是否符合用户要求；如发现问题，继续调用精准编辑工具修复。未展示的文件区域不属于本次复查范围。',
        ...blocks,
        '</post_edit_review>'
      ].join('\n\n')
    })
  }

  const normalizeChineseQuotes = (
    current: string
  ): { content: string; doubleCount: number; singleCount: number; count: number } => {
    let doubleQuoteOpen = true
    let singleQuoteOpen = true
    let doubleCount = 0
    let singleCount = 0
    let changed = 0
    let inFence = false
    const newline = current.includes('\r\n') ? '\r\n' : '\n'
    const lines = current.split(/\r?\n/)
    const isAsciiWord = (value: string | undefined): boolean =>
      Boolean(value && /[A-Za-z0-9]/.test(value))
    const doubleQuotes = new Set(['"', '“', '”'])
    const singleQuotes = new Set(["'", '‘', '’'])
    const previousVisibleChar = (line: string, index: number): string => {
      for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
        const value = line[cursor]
        if (value && value.trim()) return value
      }
      return ''
    }
    const nextVisibleChar = (line: string, index: number): string => {
      for (let cursor = index + 1; cursor < line.length; cursor += 1) {
        const value = line[cursor]
        if (value && value.trim()) return value
      }
      return ''
    }
    const decideQuoteRole = (
      line: string,
      index: number,
      needsOpen: boolean,
      currentChar: string
    ): 'open' | 'close' => {
      const prev = previousVisibleChar(line, index)
      const next = nextVisibleChar(line, index)
      const explicitClosingQuote = currentChar === '”' || currentChar === '’'
      if (!needsOpen && prev === '' && next !== '' && !explicitClosingQuote) return 'open'
      return needsOpen ? 'open' : 'close'
    }
    const applyQuote = (
      currentChar: string,
      targetChar: string,
      kind: 'double' | 'single'
    ): string => {
      if (currentChar !== targetChar) changed += 1
      if (currentChar === '"' || currentChar === "'" || currentChar !== targetChar) {
        if (kind === 'double') doubleCount += 1
        else singleCount += 1
      }
      return targetChar
    }
    const normalized = lines.map((line) => {
      if (/^\s*```/.test(line)) {
        inFence = !inFence
        return line
      }
      if (inFence) return line
      let inInlineCode = false
      let output = ''
      for (let index = 0; index < line.length; index += 1) {
        const char = line[index]
        if (char === '`') {
          inInlineCode = !inInlineCode
          output += char
          continue
        }
        if (doubleQuotes.has(char) && !inInlineCode && line[index - 1] !== '\\') {
          const role = decideQuoteRole(line, index, doubleQuoteOpen, char)
          const target = role === 'open' ? '“' : '”'
          output += applyQuote(char, target, 'double')
          doubleQuoteOpen = role === 'close'
          continue
        }
        if (
          singleQuotes.has(char) &&
          !inInlineCode &&
          line[index - 1] !== '\\' &&
          !(isAsciiWord(line[index - 1]) && isAsciiWord(line[index + 1]))
        ) {
          const role = decideQuoteRole(line, index, singleQuoteOpen, char)
          const target = role === 'open' ? '‘' : '’'
          output += applyQuote(char, target, 'single')
          singleQuoteOpen = role === 'close'
          continue
        }
        output += char
      }
      return output
    })
    return { content: normalized.join(newline), doubleCount, singleCount, count: changed }
  }

  tools.set('list_directory', {
    risk: 'read',
    definition: {
      type: 'function',
      function: {
        name: 'list_directory',
        description: compose(
          `Lists the workspace directory tree (up to three levels deep). path is workspace-relative${
            rootAccess ? ' or an absolute local path' : ''
          }; to list the root, omit path or pass "." instead of an empty string.`,
          'Use find_path to look files up by name and grep to look content up.'
        ),
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: { path: { type: 'string' } }
        }
      }
    },
    execute: async (args) => {
      const relative = text(args.path, '.')
      const target = await resolveSecurelyInWorkspace(scopeRoot, relative)
      const tree = await buildFileTree(target, 3)
      let entryCount = 0
      let listTruncated = false
      const simplify = (nodes: typeof tree): unknown[] =>
        nodes.flatMap((node) => {
          if (entryCount >= 300) {
            listTruncated = true
            return []
          }
          entryCount += 1
          return [
            {
              name: node.name,
              path: path.relative(request.workspaceRoot, node.path),
              kind: node.kind,
              children: node.children ? simplify(node.children) : undefined
            }
          ]
        })
      const entries = simplify(tree)
      return stringifyResult(
        listTruncated
          ? { entries, truncated: '条目超过 300 已截断；请传入更具体的 path，或用 grep 定位目标文件' }
          : entries
      )
    }
  })

  tools.set('find_path', {
    risk: 'read',
    definition: {
      type: 'function',
      function: {
        name: 'find_path',
        description: compose(
          'Finds workspace paths by file-name glob without reading file contents. glob is required, for example "**/*.ts", "src/**/*.md" or a bare "*.txt" (a pattern without a slash matches at any depth).',
          `path optionally narrows the search to one subdirectory. Use grep instead once you know a content keyword.`
        ),
        parameters: {
          type: 'object',
          required: ['glob'],
          additionalProperties: false,
          properties: {
            glob: { type: 'string', description: 'Required: file-name pattern supporting **, * and ?' },
            path: { type: 'string', description: 'Optional subdirectory to search; defaults to the workspace root' },
            limit: { type: 'integer', minimum: 1, maximum: 1000, description: 'Maximum number of paths to return; default 200' }
          }
        }
      }
    },
    execute: async (args) => {
      const result = await findWorkspacePaths(
        scopeRoot,
        text(args.glob),
        text(args.path),
        Number.isSafeInteger(Number(args.limit)) ? Number(args.limit) : 200
      )
      return stringifyResult({
        glob: text(args.glob),
        scope: text(args.path).trim() || '.',
        paths: result.paths,
        scanned: result.scanned,
        ...(result.truncated
          ? { hint: '结果已达上限或被截断；请收窄 glob 或用 path 限定子目录' }
          : {})
      })
    }
  })

  tools.set('read_file', {
    risk: 'read',
    definition: {
      type: 'function',
      function: {
        name: 'read_file',
        description: compose(
          `Reads text from a file and returns it with line numbers. path is required and takes a CWD-relative path${
            historyEnabled ? ', an @history/ session-history virtual path' : ''
          } or an @papers/ paper-cache virtual path.`,
          minimumReadLines > 1
            ? `A requested range shorter than ${minimumReadLines} lines is expanded around its midpoint automatically.`
            : 'You choose freely between reading the whole file and a precise start_line+end_line or around_line+context_lines range.',
          'When the whole file exceeds the current context budget, only the in-budget head is returned together with the line number to continue from; for large files locate the target with grep first and then read only the needed range.',
          'Code files may pass mode=outline to get the declaration outline (line number plus function/class/export/section) in one call, but it carries no body text, so still read the target range before editing.'
        ),
        parameters: {
          type: 'object',
          required: ['path'],
          properties: {
            path: {
              type: 'string',
              description: historyEnabled
                ? 'A CWD-relative path returned by grep, or an @history/ or @papers/ virtual path'
                : 'A CWD-relative path returned by grep, or an @papers/ virtual path'
            },
            mode: {
              type: 'string',
              enum: ['lines', 'outline'],
              description: 'lines=plain or ranged reading (default); outline=declaration outline with line numbers only, for a one-shot view of a code file'
            },
            start_line: { type: 'integer', minimum: 1, description: 'First line of the range' },
            end_line: { type: 'integer', minimum: 1, description: 'Last line of the range' },
            around_line: {
              type: 'integer',
              minimum: 1,
              description: 'A line to anchor on; the surrounding context is read automatically once it is provided'
            },
            context_lines: {
              type: 'integer',
              minimum: 1,
              description: 'How many lines to read above and below around_line; defaults to 50 when omitted'
            }
          },
          additionalProperties: false
        }
      }
    },
    execute: async (args, _preview, context) => {
      const relative = text(args.path)
      const isVirtualSource =
        relative.startsWith(HISTORY_SOURCE_PREFIX) || relative.startsWith(PAPER_SOURCE_PREFIX)
      if (!isVirtualSource && modelImageMimeTypes.has(path.extname(relative).toLocaleLowerCase())) {
        throw new Error(
          request.model.supportsVision === false
            ? `图片文件不能使用 read_file 文本解码：${relative}。当前模型不支持图片输入，也无法调用 read_image；如需分析图片请先切换到支持视觉的模型。`
            : `图片文件不能使用 read_file 文本解码：${relative}。请调用 read_image，把真实画面交给当前 AI 视觉模型识别。`
        )
      }
      const initialUserEditLock = isVirtualSource ? undefined : readUserFileEditLock(relative)
      if (initialUserEditLock && !initialUserEditLock.saved) {
        throw new Error(
          `用户编辑锁：${relative} 第 ${initialUserEditLock.startLine}-${initialUserEditLock.endLine} 行仍在自动保存，请稍后重新调用 read_file，禁止基于磁盘旧内容继续编辑`
        )
      }
      let content = (
        await readLocalSourceContent(scopeRoot, runtimeHistoryArchive, relative)
      ).content
      let userEditLock = isVirtualSource ? undefined : readUserFileEditLock(relative)
      if (userEditLock) {
        if (!userEditLock.saved) {
          throw new Error(
            `用户编辑锁：${relative} 第 ${userEditLock.startLine}-${userEditLock.endLine} 行仍在自动保存，请稍后重新调用 read_file，禁止基于磁盘旧内容继续编辑`
          )
        }
        content = await readTextFile(scopeRoot, relative)
        const latestLock = readUserFileEditLock(relative)
        if (!latestLock?.saved || latestLock.revision !== userEditLock.revision) {
          throw new Error(
            `用户编辑锁：读取 ${relative} 期间用户再次修改了文件，请重新调用 read_file 获取最终内容`
          )
        }
        userEditLock = latestLock
      }
      const lines = content.split(/\r?\n/)
      if (text(args.mode) === 'outline') {
        // 轮廓模式：只扫声明行，不读正文、不登记 read 指纹（编辑前仍需精读目标区间）。
        const outline = outlineCodeLines(lines)
        if (!outline.entries.length) {
          return `未在 ${relative} 找到常见声明结构（函数/类/导出/章节）。该文件可能是数据或口语正文，请用 mode=lines 按区间读取。`
        }
        const kept: string[] = []
        let usedChars = 0
        for (const entry of outline.entries) {
          const rowChars = `${entry.line} | ${entry.text}`.length + 1
          if (usedChars + rowChars > toolResultBudget - 500 && kept.length) break
          usedChars += rowChars
          kept.push(`${entry.line} | ${entry.text}`)
        }
        return [
          `<file_outline path="${relative}" declarations="${kept.length}" total_lines="${lines.length}">`,
          '以下是该文件的声明结构清单（行号 | 声明），用于快速定位；本次未读取正文，编辑前必须用 mode=lines 精读目标区间。',
          ...kept,
          kept.length < outline.entries.length
            ? `[清单超过本次预算，仅展示前 ${kept.length}/${outline.entries.length} 条]`
            : outline.truncated
              ? `[声明超过 400 条，仅展示前 400 条]`
              : '',
          '</file_outline>'
        ]
          .filter(Boolean)
          .join('\n')
      }
      const aroundLine =
        Number.isSafeInteger(Number(args.around_line)) && Number(args.around_line) >= 1
          ? Math.min(lines.length, Number(args.around_line))
          : 0
      const contextLines =
        Number.isSafeInteger(Number(args.context_lines)) && Number(args.context_lines) >= 1
          ? Number(args.context_lines)
          : 50
      const hasStart = Number.isSafeInteger(Number(args.start_line)) && Number(args.start_line) >= 1
      const hasEnd = Number.isSafeInteger(Number(args.end_line)) && Number(args.end_line) >= 1
      const contextLimit = Math.max(
        1,
        request.model.contextLength || request.model.maxContextLength || 8192
      )
      // 只有整文件读取才需要估算全文规模；定向区间读取不必为一行提示付整文件的扫描代价。
      const wholeFileOversized =
        !aroundLine &&
        !hasStart &&
        !hasEnd &&
        estimateTextTokensSampled(content) > Math.floor(contextLimit * 0.5)
      // 不再对超大文件全文读取硬报错：行预算机制会自然降级为首段返回+续读提示，
      // 避免浪费一轮纠错；估算仅用于在提示里引导模型改用 grep 定位。
      const requestedStart = aroundLine
        ? Math.max(1, aroundLine - contextLines)
        : Math.min(lines.length, hasStart ? Number(args.start_line) : 1)
      const requestedEnd = aroundLine
        ? Math.min(lines.length, aroundLine + contextLines)
        : Math.min(lines.length, hasEnd ? Number(args.end_line) : lines.length)
      const { start, end } = expandReadFileWindow(
        lines.length,
        requestedStart,
        requestedEnd,
        minimumReadLines
      )
      if (end < start) throw new Error(`读取区间无效：${start}-${end}`)
      const minimumExpandNotice =
        start < requestedStart || end > requestedEnd
          ? `[最小读取行数 ${minimumReadLines}：请求区间 ${requestedStart}-${requestedEnd} 已按中点自动扩展为 ${start}-${end}]\n\n`
          : ''
      const userEditNotice = userEditLock
        ? `用户编辑事件：用户刚修改了 ${relative} 第 ${userEditLock.startLine}-${userEditLock.endLine} 行；以下内容已从保存后的最新文件重新读取，本次 read 已解除用户编辑锁，后续 edit 必须基于此内容重新分析。\n\n`
        : ''
      // 按行而非按字符适配预算：截断点永远落在整行边界，并直接给出续读行号。
      const rowBudget = Math.max(60, toolResultBudget - userEditNotice.length - minimumExpandNotice.length - 220)
      let returnedEnd = start - 1
      let usedChars = 0
      for (let line = start; line <= end; line += 1) {
        const rowChars = `${line} | ${lines[line - 1] ?? ''}`.length + 1
        if (usedChars + rowChars > rowBudget && returnedEnd >= start) break
        returnedEnd = line
        usedChars += rowChars
      }
      if (!isVirtualSource) {
        markFileRead(
          relative,
          { startLine: start, endLine: returnedEnd, totalLines: lines.length },
          content
        )
      }
      if (context?.toolCallId) {
        actualReadRanges.set(context.toolCallId, {
          start,
          end: returnedEnd,
          totalLines: lines.length
        })
      }
      if (userEditLock) acknowledgeUserFileEditLock(relative, userEditLock.revision)
      const resumeNotice =
        returnedEnd < end
          ? `\n\n[本次结果预算内只返回第 ${start}-${returnedEnd} 行（文件共 ${lines.length} 行）；如需后续内容，请从 start_line=${returnedEnd + 1}、end_line=${end} 继续调用 read_file。${wholeFileOversized ? '该文件全文估算已超过当前模型窗口的合理比例，后续请优先用 grep 定位目标段落再精读区间，避免逐段盲扫。' : ''}]`
          : ''
      return `${userEditNotice}${minimumExpandNotice}${lines
        .slice(start - 1, returnedEnd)
        .map((line, index) => `${start + index} | ${line}`)
        .join('\n')}${resumeNotice}`
    }
  })

  // 当前模型没有确认的视觉能力时，根本不注册 read_image，而不是靠描述去拦。
  if (request.model.supportsVision !== false) {
    tools.set('read_image', {
    risk: 'read',
    definition: {
      type: 'function',
      function: {
        name: 'read_image',
        description:
          'Reads a local image inside the CWD and passes the actual picture to the current model as visual input. Use it to inspect comic panels, dialogue, screenshots, charts and photos - never decode image bytes with read_file. PNG, JPEG/JPG/JFIF, WebP and GIF are supported, and the current model must be able to see. path (an image path relative to the CWD) is required.',
        parameters: {
          type: 'object',
          required: ['path'],
          properties: {
            path: { type: 'string', description: 'Image path relative to the CWD' }
          },
          additionalProperties: false
        }
      }
    },
    execute: async (args) => {
      const relative = text(args.path).trim()
      if (!relative) throw new Error('read_image 缺少图片路径 path')
      const absolute = await resolveSecurelyInWorkspace(scopeRoot, relative)
      const extension = path.extname(absolute).toLocaleLowerCase()
      const mimeType = modelImageMimeTypes.get(extension)
      if (!mimeType) {
        throw new Error(
          `当前视觉输入暂不支持 ${extension || '无扩展名'}；请使用 PNG、JPEG/JPG/JFIF、WebP 或 GIF`
        )
      }
      const info = await fs.stat(absolute)
      if (!info.isFile()) throw new Error(`图片路径不是文件：${relative}`)
      const maxImageBytes = 25 * 1024 * 1024
      if (info.size > maxImageBytes) {
        throw new Error(
          `图片大小 ${(info.size / 1024 / 1024).toFixed(1)} MB，超过单张 25 MB 视觉输入上限`
        )
      }
      const buffer = await fs.readFile(absolute)
      pendingImageInput = {
        path: relative,
        dataUrl: `data:${mimeType};base64,${buffer.toString('base64')}`
      }
      return `已读取本地图片：${relative}（${mimeType}，${info.size.toLocaleString()} 字节）。真实画面已作为下一轮视觉输入提交，请直接观察图片并完成用户任务。`
    }
  })
  }

  tools.set('grep', {
    risk: 'read',
    definition: {
      type: 'function',
      function: {
        name: 'grep',
        description: compose(
          'The single local search tool, backed by the bundled ripgrep. pattern is required.',
          `By default it searches every project file in the current CWD${
            historyEnabled ? ', the @history/ session-history virtual files' : ''
          } and the @papers/ cache of the last 60 minutes; omit include_pattern (rather than passing an empty string) to keep that full scope.`,
          'Nothing is silently capped: totals reports the overall match and file counts and perFileTop the distribution over the busiest files.',
          `mode=files lists only matching file names and mode=count only per-file counts, both extremely cheap and good for scouting scale; mode=content (default) returns each hit with ${grepContextLines} line(s) of context, and once a hit looks relevant you must call read_file to read further.`,
          'Set regex=true to parse pattern as a regular expression; literal matching is the default and supports a | b (OR) and a & b (both in the same file).',
          'order=desc walks files from their end first and order=asc from their start first; default asc.',
          'Pass include_pattern only when the user explicitly scoped a single file, or to narrow an already global result.',
          'When the total volume exceeds the current context budget, entries are truncated as whole items and paging/truncated report more=true plus how to continue; never guess truncated content.'
        ),
        parameters: {
          type: 'object',
          required: ['pattern'],
          properties: {
            pattern: { type: 'string', description: 'Text or regular expression to search for (supports | and & in literal mode)' },
            include_pattern: {
              type: 'string',
              description: compose(
                'Optional CWD-relative file or directory scope; omit it to search all local material, never pass an empty string.',
                rootAccess ? 'In root-access mode an absolute local path is also accepted.' : ''
              )
            },
            order: {
              type: 'string',
              enum: ['asc', 'desc'],
              description: 'asc searches earlier content first, desc later content first; default asc'
            },
            // 用户关闭会话历史时，这两个参数根本不注册，而不是留着再向模型解释一遍。
            ...(historyEnabled
              ? {
                  include_history: {
                    type: 'boolean',
                    description: 'Whether to also search the local session history; default true'
                  },
                  max_history_results: {
                    type: 'integer',
                    minimum: 1,
                    maximum: 12,
                    description: 'Maximum history hits to return; default 6'
                  }
                }
              : {}),
            include_papers: {
              type: 'boolean',
              description: 'Whether to also search the local paper PDF cache kept for 60 minutes; default true'
            },
            mode: {
              type: 'string',
              enum: ['content', 'files', 'count'],
              description:
                'content=full matches with context (default); files=matching file names only (cheapest for locating definitions); count=per-file match counts only (cheapest for judging query size)'
            },
            regex: {
              type: 'boolean',
              description:
                'When true, pattern is parsed as a regular expression (e.g. function\\s+\\w+, \\bTODO\\b) and the literal | and & combinators no longer apply; default false matches literal text'
            },
            offset: {
              type: 'integer',
              minimum: 0,
              description:
                'Pagination: skip the first N sorted workspace matches, default 0; use it when the previous call returned more=true'
            }
          },
          additionalProperties: false
        }
      }
    },
    execute: async (args) => {
      const scopePath = text(args.include_pattern).trim()
      const query = text(args.pattern)
      const order = args.order === 'desc' ? 'desc' : 'asc'
      const includeHistory =
        typeof args.include_history === 'boolean' ? args.include_history : historyEnabled
      const includePapers =
        typeof args.include_papers === 'boolean' ? args.include_papers : true
      const offset = Math.max(0, Math.trunc(Number(args.offset) || 0))
      const searchMode = ['files', 'count'].includes(text(args.mode))
        ? text(args.mode)
        : 'content'
      const regexMode = args.regex === true
      // 不限量：全部命中都参与排序与分页，真正进入上下文的数量由单条结果预算决定；
      // 无论是否被预算截断，totals/perFileTop 始终如实展示全貌，不允许关键匹配被静默埋掉。
      // 传 scopeRoot 而非纯字符串：root 模式下保留 rootAccess 标记，
      // 绝对路径 / .. 路径的 include_pattern 才能越出工作区检索。
      const [search, paperMatches] = await Promise.all([
        searchWorkspaceDetailed(
          scopeRoot,
          query,
          scopePath,
          Number.MAX_SAFE_INTEGER,
          order,
          searchMode === 'content' ? offset : 0,
          200,
          regexMode,
          grepContextLines
        ),
        includePapers ? searchPaperCache(query) : Promise.resolve([])
      ])
      const relative = (value: string) => path.relative(request.workspaceRoot, value)
      const page = search.results
      const payload: Record<string, unknown> = {
        engine: 'ripgrep',
        scope: scopePath || '当前 CWD 全部文件',
        query,
        order,
        mode: searchMode,
        totals: {
          matches: search.totalMatches,
          files: search.totalFiles,
          ...(search.capped ? { note: '扫描命中超过硬上限，totals 为下限值；请收窄 query' } : {})
        },
        perFileTop: search.perFile.map((entry) => ({
          path: relative(entry.path),
          matches: entry.matches
        })),
        paging:
          searchMode === 'content'
            ? { offset, returned: page.length, more: search.totalMatches > offset + page.length }
            : { offset: 0, returned: search.perFile.length, more: search.totalFiles > search.perFile.length },
        ...(searchMode === 'files'
          ? { files: search.perFile.map((entry) => relative(entry.path)) }
          : searchMode === 'count'
            ? { counts: search.perFile.map((entry) => ({ path: relative(entry.path), matches: entry.matches })) }
            : { workspaceMatches: page.map((result) => ({ ...result, path: relative(result.path) })) }),
        localSources: {
          cwd: request.workspaceRoot,
          history: HISTORY_SOURCE_PREFIX,
          papers: PAPER_SOURCE_PREFIX
        },
        conversationHistory: includeHistory
          ? grepConversationHistoryArchive(
              runtimeHistoryArchive,
              query,
              Number(args.max_history_results) || 6,
              order
            )
          : '未启用会话历史检索',
        paperCache: includePapers
          ? {
              ttlMinutes: 60,
               matches: (order === 'desc' ? [...paperMatches].reverse() : paperMatches).map((match) => ({
                 ...match,
                 path: `${PAPER_SOURCE_PREFIX}${match.cacheId}.txt`
               }))
            }
          : '未启用论文缓存检索'
      }
      // 超出预算时按整条结果裁剪，保持 JSON 合法，并留下机器可读的截断元数据。
      let output = stringifyResult(payload)
      if (searchMode === 'content' && output.length > toolResultBudget) {
        const matches = payload.workspaceMatches as Array<Record<string, unknown>>
        const overhead = output.length - stringifyResult(matches).length
        const capacity = Math.max(0, toolResultBudget - overhead - 420)
        let acc = 0
        let keep = 0
        for (const entry of matches) {
          acc += stringifyResult([entry]).length
          if (acc > capacity) break
          keep += 1
        }
        payload.workspaceMatches = matches.slice(0, keep)
        payload.paging = { offset, returned: keep, more: keep < matches.length }
        payload.truncated = {
          returned: keep,
          totalMatches: search.totalMatches,
          more: keep < matches.length,
          hint: '命中总量超过本次上下文预算，已按整条截断；totals 是全部命中数，perFileTop 是各文件命中分布。需要更多：用 offset 续取、传 path 收窄到具体文件或细化 query，不要猜测被截断的内容。'
        }
        output = stringifyResult(payload)
      }
      return output
    }
  })

  tools.set('search_web', {
    risk: 'read',
    definition: {
      type: 'function',
      function: {
        name: 'search_web',
        // 描述必须与本轮任务无关：工具 schema 会被模板渲染到提示词最前部，
        // 一旦内插本轮域名，整段历史前缀从头分叉。具体限定由尾部任务消息给出。
        description:
          'Searches the public web and returns a ranked candidate list (title, url, snippet) without fetching bodies. Judge relevance from titles and snippets first, then call fetch on the one to three results that really need verification. Do not spread to wikis, forums or unrelated sites just to collect sources. If the current task message restricts the allowed hosts, search only within them. query is required.',
        parameters: {
          type: 'object',
          required: ['query'],
          properties: {
            query: { type: 'string', description: 'Search keywords; including a technical term or a time range helps' },
            mode: {
              type: 'string',
              enum: ['auto', 'general', 'site', 'encyclopedia', 'community', 'news'],
              description:
                'Search intent, default auto; site for one specific host, encyclopedia for reference pages, community for discussions, news for time-sensitive information'
            },
            max_results: { type: 'number', description: 'Number of candidates; default 6, at most 8' }
          },
          additionalProperties: false
        }
      }
    },
    execute: async (args) =>
      searchPublicWeb(
        text(args.query),
        Number(args.max_results) || 6,
        signal,
        restrictedWebHosts,
        args.mode
      )
  })

  // Agent 模式下 fetch 只能读取 search_web 返回的候选地址或用户提供的链接，不能凭空猜测 URL。
  tools.set('fetch', {
    risk: 'read',
    definition: {
      type: 'function',
      function: {
        name: 'fetch',
        description:
          'Fetches the live body of a single web page by URL. url is required and must come from an address returned by search_web or from the user message; one page per call, so fetch several sources with several calls and only those that really need verification.',
        parameters: {
          type: 'object',
          required: ['url'],
          properties: {
            url: { type: 'string', description: 'Full http(s) URL, copied verbatim from the search results or the user message' }
          },
          additionalProperties: false
        }
      }
    },
    execute: async (args) =>
      fetchWebpageEvidence(text(args.url), signal, restrictedWebHosts)
  })

  // generate_image 始终注册给模型：图片配置属于软件层，与模型无关；
  // 未选中工作流时调用返回配置提示，不影响工具暴露。
  // 图片只写 userData/generated-images，不碰工作区，故按 read 级免审批。
  const imageToolConfig: ImageToolConfig = request.imageTool ?? { comfyBaseUrl: '' }
  tools.set('generate_image', {
      risk: 'read',
      definition: generateImageToolDefinition(imageToolConfig),
      execute: async (args, _preview, context) =>
        executeGenerateImage(
          imageToolConfig,
          args,
          signal,
          (message) =>
            send({
              requestId: request.requestId,
              type: 'tool_progress',
              toolName: 'generate_image',
              toolCallId: context?.toolCallId,
              content: message
            }),
          (images, prompt) =>
            send({
              requestId: request.requestId,
              type: 'tool',
              title: 'generate_image 已生成图片',
              toolName: 'generate_image',
              toolCallId: context?.toolCallId,
              images,
              prompt
            })
        )
    })

  tools.set('write_file', {
    risk: 'write',
    definition: {
      type: 'function',
      function: {
        name: 'write_file',
        description: compose(
          `Creates a new text file, or overwrites an existing one with content. Both path and content are required${
            rootAccess ? '; path may be an absolute local path as well as workspace-relative' : ''
          }.`,
          'For local changes prefer edit_file and use this tool only when the whole file really should be rewritten.',
          'If the target already exists and is non-empty but was not read with read_file during this run, pass overwrite=true to confirm the full replacement.'
        ),
        parameters: {
          type: 'object',
          required: ['path', 'content'],
          properties: {
            path: {
              type: 'string',
              description: rootAccess ? 'Absolute or workspace-relative path' : 'Workspace-relative path'
            },
            content: { type: 'string', description: 'Full file content; an empty string clears the file' },
            overwrite: {
              type: 'boolean',
              description: 'Whether to really replace an existing file that was not read during this run; default false'
            }
          },
          additionalProperties: false
        }
      }
    },
    preview: async (args) => {
      const relative = text(args.path)
      await requireReadBeforeEdit(relative)
      const preview = await createTextPreview(relative, () => text(args.content), true, true)
      const existing = preview[0]
      // 防误覆盖但不强迫换工具：本轮读过就可直接覆写，否则显式 overwrite=true 重试即可。
      if (
        existing.beforeExists &&
        existing.before.length > 0 &&
        !readFilePaths.has(normalizedWorkspacePath(relative)) &&
        args.overwrite !== true
      ) {
        throw new Error(
          `write_file 未执行：${relative} 已存在且有 ${existing.before.split(/\r?\n/).length} 行内容，而本轮还未 read_file。整写覆盖请先 read_file 确认内容，或确定要直接覆盖时重调用并传 overwrite=true；若只是局部修改，请改用 edit_file。禁止原样重复本调用。`
        )
      }
      return preview
    },
    execute: async (args, preview) => {
      const relative = text(args.path)
      const resolved =
        preview ?? (await createTextPreview(relative, () => text(args.content), true, true))
      const replacedLines =
        resolved[0]?.beforeExists && resolved[0].before.length > 0
          ? resolved[0].before.split(/\r?\n/).length
          : 0
      await applyTextPreview(resolved)
      return replacedLines
        ? `已整体覆写 ${relative}（原 ${replacedLines} 行）`
        : `已新建 ${relative}`
    }
  })

  tools.set('create_directory', {
    risk: 'create',
    definition: {
      type: 'function',
      function: {
        name: 'create_directory',
        description: compose(
          `Creates a folder${rootAccess ? ' anywhere on this machine' : ' inside the workspace'}. path is required.`
        ),
        parameters: {
          type: 'object',
          required: ['path'],
          additionalProperties: false,
          properties: {
            path: {
              type: 'string',
              description: rootAccess
                ? 'Workspace-relative or absolute local path'
                : 'Workspace-relative path'
            }
          }
        }
      }
    },
    execute: async (args) => {
      const relative = text(args.path)
      const parent = path.dirname(relative)
      const name = path.basename(relative)
      await createWorkspaceEntry(scopeRoot, parent, name, 'directory', true)
      return `已创建文件夹 ${relative}`
    }
  })

  tools.set('delete_path', {
    risk: 'delete',
    definition: {
      type: 'function',
      function: {
        name: 'delete_path',
        description: compose(
          `Deletes a file or folder${rootAccess ? ' anywhere on this machine' : ' inside the workspace'}. path is required.`,
          // 完全权限与 Root 权限根本不弹审批，就不要向模型声明一个不存在的确认环节。
          deleteNeedsApproval
            ? 'Deletion always asks the user for confirmation before anything is removed.'
            : 'The removal happens immediately without a confirmation step.'
        ),
        parameters: {
          type: 'object',
          required: ['path'],
          additionalProperties: false,
          properties: {
            path: {
              type: 'string',
              description: rootAccess
                ? 'Workspace-relative or absolute local path'
                : 'Workspace-relative path'
            }
          }
        }
      }
    },
    preview: async (args) => {
      const relative = text(args.path)
      const info = await workspaceEntryInfo(scopeRoot, relative)
      if (info.kind !== 'file') return []
      const absolute = resolveInWorkspace(scopeRoot, relative)
      const before = await readTextFile(scopeRoot, relative)
      return [
        {
          path: absolute,
          before,
          after: '',
          beforeExists: true,
          afterExists: false
        }
      ]
    },
    execute: async (args, preview) => {
      const relative = text(args.path)
      if (preview?.length) await applyTextPreview(preview)
      else await deleteWorkspaceEntry(scopeRoot, relative)
      return `已删除 ${relative}`
    }
  })

  tools.set('move_path', {
    risk: 'write',
    definition: {
      type: 'function',
      function: {
        name: 'move_path',
        description: `Moves or renames a file or folder${rootAccess ? ' anywhere on this machine' : ' inside the workspace'}. Both source_path and destination_path are required.`,
        parameters: {
          type: 'object',
          required: ['source_path', 'destination_path'],
          additionalProperties: false,
          properties: {
            source_path: { type: 'string', description: 'Required: source file or folder' },
            destination_path: { type: 'string', description: 'Required: destination location' }
          }
        }
      }
    },
    preview: async (args) => {
      const source = text(args.source_path ?? args.source)
      const target = text(args.destination_path ?? args.target)
      const info = await workspaceEntryInfo(scopeRoot, source)
      if (info.kind !== 'file') return []
      const content = await readTextFile(scopeRoot, source)
      return [
        {
          path: resolveInWorkspace(scopeRoot, source),
          before: content,
          after: '',
          beforeExists: true,
          afterExists: false
        },
        {
          path: resolveInWorkspace(scopeRoot, target),
          before: '',
          after: content,
          beforeExists: false,
          afterExists: true
        }
      ]
    },
    execute: async (args, preview) => {
      if (preview?.length) {
        await applyTextPreview(preview)
        return `已移动到 ${text(args.destination_path ?? args.target)}`
      }
      const target = await moveWorkspaceEntry(scopeRoot,
        text(args.source_path ?? args.source),
        text(args.destination_path ?? args.target)
      )
      return `已移动到 ${path.relative(request.workspaceRoot, target)}`
    }
  })

  tools.set('copy_path', {
    risk: 'create',
    definition: {
      type: 'function',
      function: {
        name: 'copy_path',
        description: `Copies a file or folder to another location${rootAccess ? ' anywhere on this machine' : ' inside the workspace'}. Both source_path and destination_path are required.`,
        parameters: {
          type: 'object',
          required: ['source_path', 'destination_path'],
          additionalProperties: false,
          properties: {
            source_path: { type: 'string', description: 'Required: file or folder to copy' },
            destination_path: { type: 'string', description: 'Required: location to copy it to' }
          }
        }
      }
    },
    preview: async (args) => {
      const source = text(args.source_path ?? args.source)
      const target = text(args.destination_path ?? args.target)
      const info = await workspaceEntryInfo(scopeRoot, source)
      if (info.kind !== 'file') return []
      const content = await readTextFile(scopeRoot, source)
      return [
        {
          path: resolveInWorkspace(scopeRoot, target),
          before: '',
          after: content,
          beforeExists: false,
          afterExists: true
        }
      ]
    },
    execute: async (args, preview) => {
      if (preview?.length) {
        await applyTextPreview(preview)
        return `已复制到 ${text(args.destination_path ?? args.target)}`
      }
      const target = await copyWorkspaceEntry(scopeRoot,
        text(args.source_path ?? args.source),
        text(args.destination_path ?? args.target)
      )
      return `已复制到 ${path.relative(request.workspaceRoot, target)}`
    }
  })

  tools.set('file_info', {
    risk: 'read',
    definition: {
      type: 'function',
      function: {
        name: 'file_info',
        description: 'Returns the kind, size and modification time of a file or folder. path is required.',
        parameters: {
          type: 'object',
          required: ['path'],
          properties: { path: { type: 'string', description: 'Required: workspace-relative path' } }
        }
      }
    },
    execute: async (args) =>
      stringifyResult(await workspaceEntryInfo(scopeRoot, text(args.path)))
  })

  tools.set('diagnostics', {
    risk: 'read',
    definition: {
      type: 'function',
      function: {
        name: 'diagnostics',
        description: compose(
          'Returns editor-grade TypeScript/JavaScript errors and warnings from a cached language service, much faster than rerunning the build; call it after a series of edits to verify the result.',
          'Pass path to get every error or warning of one file (with line and column); omit path to get a project-wide error and warning count summary.',
          'If the language service cannot initialize for this project, fall back to the build or test command instead.'
        ),
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            path: {
              type: 'string',
              description: 'Optional: workspace-relative target file; omit it for a project-wide diagnostic summary'
            }
          }
        }
      }
    },
    execute: async (args) => {
      const relative = text(args.path).trim()
      if (relative && !rootAccess) {
        // 与非只读工具一致：非完全权限下路径不得越出工作区。
        await resolveSecurelyInWorkspace(scopeRoot, relative)
      }
      return stringifyResult(await collectWorkspaceDiagnostics(request.workspaceRoot, relative || undefined))
    }
  })

  tools.set('normalize_chinese_quotes', {
    risk: 'write',
    definition: {
      type: 'function',
      function: {
        name: 'normalize_chinese_quotes',
        description:
          'Deterministically fixes English double and single quotes in Chinese prose that was already read with read_file, turning them into Chinese double quotes and Chinese single quotes by context, and repairing reversed Chinese quotes. Markdown code blocks, inline code and apostrophes inside English words are skipped. Intended for quote normalization in novels, essays and Chinese manuscripts. path is required.',
        parameters: {
          type: 'object',
          required: ['path'],
          properties: {
            path: { type: 'string', description: 'Text file to normalize, given as a workspace-relative path' }
          }
        }
      }
    },
    preview: async (args) =>
      requireReadBeforeEdit(text(args.path)).then(() =>
        createTextPreview(
          text(args.path),
          (current) => normalizeChineseQuotes(current).content,
          false,
          true
        )
      ),
    execute: async (args, preview) => {
      const relative = text(args.path)
      const before = preview?.[0]?.before ?? (await readTextFile(scopeRoot, relative))
      const normalized = normalizeChineseQuotes(before)
      if (normalized.count === 0) return `未发现需要转换的英文单双引号：${relative}`
      await applyTextPreview(
        preview ?? (await createTextPreview(relative, () => normalized.content, false, true))
      )
      return `已将 ${relative} 中 ${normalized.doubleCount} 个英文双引号、${normalized.singleCount} 个英文单引号转换为中文引号`
    }
  })

  tools.set('edit_file', {
    risk: 'write',
    definition: {
      type: 'function',
      function: {
        name: 'edit_file',
        description:
          '[Preferred way to change a file] Replaces file content by matching original text, so no line numbers are needed. Pass exactly two top-level parameters: path (the target file) and edits (a required list applied in order and atomically in memory, where one failing item leaves the file untouched). Each edit is {"old_text":"original fragment to replace","new_text":"replacement"}: old_text can be copied straight from read_file output and the tool ignores accidentally copied "N | " line prefixes as well as leading-indent differences, so keep it just long enough to be unique - usually the target line plus one line of context above and below. An empty new_text deletes the matched fragment, and an empty old_text appends to the end of the file. Insertion and deletion also go through this tool, so do not look for a separate insert tool.',
        parameters: {
          type: 'object',
          additionalProperties: false,
          required: ['path', 'edits'],
          properties: {
            path: { type: 'string', description: 'Required: workspace-relative target file' },
            edits: {
              type: 'array',
              description: 'Required: the edits to apply in order, at least one item',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  old_text: {
                    type: 'string',
                    description: 'Original fragment to replace; omit or leave empty to append to the end of the file'
                  },
                  new_text: { type: 'string', description: 'Replacement text; leave empty to delete old_text' }
                }
              }
            }
          }
        }
      }
    },
    preview: async (args) =>
      requireReadBeforeEdit(text(args.path)).then(() =>
        createTextPreview(
          text(args.path),
          (current) => applyTextEdits(current, args),
          false,
          true
        )
      ),
    execute: async (args, preview, context) => {
      const relative = text(args.path)
      const beforeContent =
        preview?.[0]?.before ?? (await readTextFile(scopeRoot, relative))
      const ranges: Array<{ start: number; end: number }> = []
      // 预览阶段不收集区间，这里再跑一遍纯内存变换只为定位行号，不重复写盘。
      applyTextEdits(beforeContent, args, ranges)
      await applyTextPreview(
        preview ??
          (await createTextPreview(relative, (current) => applyTextEdits(current, args), false, true))
      )
      if (context?.toolCallId) actualEditRanges.set(context.toolCallId, ranges)
      const count = Array.isArray(args.edits) ? args.edits.length : 0
      const label = formatEditRanges(ranges)
      return label
        ? `edit_file 已在 ${relative} 按顺序应用 ${count} 处编辑（改动行 ${label}）`
        : `edit_file 已在 ${relative} 按顺序应用 ${count} 处编辑`
    }
  })

  tools.set('terminal', {
    risk: 'command',
    definition: {
      type: 'function',
      function: {
        name: 'terminal',
        description: compose(
          'Runs one system command, useful for installing dependencies, building, testing, running project scripts or batch file work. On Windows the command is interpreted by PowerShell (single quotes are literal; use PowerShell syntax). command is required.',
          `Set the working directory with the cd parameter instead of writing cd inside command; it takes a${rootAccess ? ' workspace-relative or absolute local' : ' workspace-relative'} path and defaults to the workspace root.`,
          'Pass timeout_ms for commands that may run long.',
          'To save tokens do not pipe the output to head or tail; use head_lines or tail_lines instead, while the chat step still streams the full log.',
          commandApprovalNote,
          'File changes produced by commands are refreshed automatically.'
        ),
        parameters: {
          type: 'object',
          required: ['command'],
          additionalProperties: false,
          properties: {
            command: { type: 'string', description: 'Command to run; do not switch directories with cd inside it' },
            cd: {
              type: 'string',
              description: rootAccess
                ? 'Working directory, workspace-relative or absolute; defaults to the workspace root'
                : 'Working directory as a workspace-relative path; defaults to the workspace root'
            },
            timeout_ms: { type: 'integer', minimum: 1000, maximum: 600000, description: 'Optional timeout in milliseconds; default 120000, at most 600000' },
            head_lines: { type: 'integer', minimum: 0, maximum: 100000, description: 'Optional: return only the first N output lines to the model instead of piping to head' },
            tail_lines: { type: 'integer', minimum: 0, maximum: 100000, description: 'Optional: return only the last N output lines; when both are set, the head and tail segments are kept with the omitted middle annotated' }
          }
        }
      }
    },
    execute: async (args, _preview, context) => {
      const command = text(args.command)
      const cwdArg = text(args.cd).trim()
      const cwd = cwdArg ? await resolveSecurelyInWorkspace(scopeRoot, cwdArg) : request.workspaceRoot
      let timeoutMs = 120000
      if (typeof args.timeout_ms === 'number') {
        timeoutMs = Math.max(1000, Math.min(600000, Math.round(args.timeout_ms)))
      }
      if (!rootAccess) assertCommandWithinWorkspace(command)
      // Windows 下改用 PowerShell 执行（根治 cmd 的百分号吞并 / 引号截断 / 批处理参数误解析）；
      // 前缀让 .NET 按 UTF-8 解码原生命令输出，中文不走 GBK 回退。缺 PowerShell 时回退 cmd + chcp。
      // 校验针对原始 command，前缀只加在执行层。
      const windowsShell = detectWindowsPowerShell()
      const execCommand =
        windowsShell
          ? `[Console]::OutputEncoding=[Text.Encoding]::UTF8; $OutputEncoding=[Text.Encoding]::UTF8; ${command}`
          : process.platform === 'win32'
            ? `chcp 65001 >nul & ${command}`
            : command
      const headLines = typeof args.head_lines === 'number' ? Math.max(0, Math.min(100000, Math.round(args.head_lines))) : undefined
      const tailLines = typeof args.tail_lines === 'number' ? Math.max(0, Math.min(100000, Math.round(args.tail_lines))) : undefined
      const env = await commandEnvironment()
      return await new Promise<string>((resolve) => {
        const outputLimit = 4 * 1024 * 1024
        let stdout = ''
        let stderr = ''
        let processError = ''
        let settled = false
        let earlyReturned = false
        let guidanceWaitTimer: ReturnType<typeof setInterval> | undefined
        // UI 侧进度也有上限：超长命令不能让操作块 output 无限增长。
        let uiSentChars = 0
        const appendOutput = (kind: 'stdout' | 'stderr', content: string): void => {
          if (!content) return
          if (kind === 'stdout') {
            if (stdout.length < outputLimit) stdout += content.slice(0, outputLimit - stdout.length)
          } else if (stderr.length < outputLimit) {
            stderr += content.slice(0, outputLimit - stderr.length)
          }
          if (uiSentChars >= TOOL_RESULT_UI_PROGRESS_CHAR_CAP) return
          const remaining = TOOL_RESULT_UI_PROGRESS_CHAR_CAP - uiSentChars
          const visible = content.length > remaining ? content.slice(0, remaining) : content
          uiSentChars += visible.length
          send({
            requestId: request.requestId,
            type: 'tool_progress',
            toolName: 'terminal',
            toolCallId: context?.toolCallId,
            streamKind: kind,
            content: visible
          })
        }
        const child = exec(execCommand, {
          cwd,
          timeout: timeoutMs,
          maxBuffer: outputLimit,
          windowsHide: true,
          env,
          ...(windowsShell ? { shell: windowsShell } : {})
        })
        // 不设 setEncoding：保留原始字节交给逐行解码器。chcp 65001 之后 cmd 自身
        // 输出即 UTF-8，GB18030 回退只作 node 系工具偶发非 UTF-8 时的兜底。
        const stdoutDecoder = new TerminalOutputDecoder()
        const stderrDecoder = new TerminalOutputDecoder()
        child.stdout?.on('data', (chunk: Buffer) => appendOutput('stdout', stdoutDecoder.push(chunk)))
        child.stderr?.on('data', (chunk: Buffer) => appendOutput('stderr', stderrDecoder.push(chunk)))
        child.on('error', (error) => {
          processError = error.message
        })
        const buildResult = (
          exitCode: number | null,
          signalName: NodeJS.Signals | null
        ): string =>
          stringifyResult({
            exitCode: exitCode ?? -1,
            killed: child.killed,
            signal: signalName ?? null,
            ...(processError ? { error: processError } : {}),
            // UI 已经通过 tool_progress 收到全量流；这里只按 head/tail 截给模型。
            stdout: truncateOutputByLines(stdout, headLines, tailLines),
            stderr: truncateOutputByLines(stderr, headLines, tailLines)
          })
        child.on('close', (exitCode, signalName) => {
          appendOutput('stdout', stdoutDecoder.flush())
          appendOutput('stderr', stderrDecoder.flush())
          if (earlyReturned) {
            // 工具已让位给用户引导；命令输出改经后台队列送达。
            backgroundCommandOutputs.push(buildResult(exitCode, signalName))
            return
          }
          if (settled) return
          settled = true
          if (guidanceWaitTimer) clearInterval(guidanceWaitTimer)
          resolve(buildResult(exitCode, signalName))
        })
        // terminal 不阻塞主循环：命令运行期间用户发补充消息（或手动截断）时，
        // 让出等待并提前返回工具结果，主循环先处理用户引导；命令继续在后台运行，
        // 结束后其输出经 backgroundCommandOutputs 送达。
        guidanceWaitTimer = setInterval(() => {
          if (settled || earlyReturned) {
            if (guidanceWaitTimer) clearInterval(guidanceWaitTimer)
            return
          }
          if (!takeManualGenerationInterrupt()) return
          earlyReturned = true
          if (guidanceWaitTimer) clearInterval(guidanceWaitTimer)
          resolve(
            stringifyResult({
              stillRunning: true,
              command: command.slice(0, 500),
              cwd,
              note:
                '命令仍在后台运行（尚未结束）。用户补充消息已到达，主循环将先处理用户引导；命令输出将在结束后随后续消息送达。可先按用户新要求继续推理，或自行决定是否等待命令结果。'
            })
          )
        }, 250)
      })
    }
  })

  tools.set('update_tasks', {
    risk: 'read',
    definition: {
      type: 'function',
      function: {
        name: 'update_tasks',
        description:
          'Creates or updates the visible task list of the current Agent task; you decide entirely on your own whether to keep one, when to update it and how far. Pass the full current list every time, because the program replaces the previous list wholesale, so every item must carry its id, content and status. tasks is required and must not be an empty array.',
        parameters: {
          type: 'object',
          required: ['tasks'],
          properties: {
            tasks: {
              type: 'array',
              description: 'Required: the full current task list, which replaces the previous one, with at least one item carrying id, content and status',
              items: {
                type: 'object',
                required: ['id', 'content', 'status'],
                properties: {
                  id: { type: 'string', description: 'Required: a short stable task identifier that stays the same across updates' },
                  content: { type: 'string', description: 'Required: a clear, verifiable task description' },
                  status: {
                    type: 'string',
                    enum: ['pending', 'in_progress', 'completed'],
                    description: 'Required: pending=not started; in_progress=running now; completed=actually finished and verified'
                  }
                }
              }
            }
          }
        }
      }
    },
    execute: async (args) => {
      if (!Array.isArray(args.tasks)) throw new Error('tasks 必须是数组')
      if (args.tasks.length === 0) throw new Error('Agent 任务清单至少需要一项任务')
      const seen = new Set<string>()
      const tasks: AgentTask[] = args.tasks.map((value, index) => {
        if (!value || typeof value !== 'object') throw new Error(`第 ${index + 1} 项任务格式无效`)
        const item = value as Record<string, unknown>
        const id = text(item.id).trim()
        const content = text(item.content).trim()
        const status = text(item.status)
        if (!id || !content) throw new Error(`第 ${index + 1} 项任务缺少 id 或 content`)
        if (seen.has(id)) throw new Error(`任务 id 重复：${id}`)
        if (!['pending', 'in_progress', 'completed'].includes(status)) {
          throw new Error(`第 ${index + 1} 项任务状态无效`)
        }
        seen.add(id)
        return {
          id,
          content,
          status: status as AgentTask['status']
        }
      })
      activeTasks = tasks
      progressRevision += 1
      send({
        requestId: request.requestId,
        type: 'tasks',
        tasks
      })
      const completed = tasks.filter((task) => task.status === 'completed').length
      return `任务清单已更新：${completed}/${tasks.length} 项完成\n${tasks
        .map((task) => `- [${task.status}] ${task.id}: ${task.content}`)
        .join('\n')}`
    }
  })

  // MCP 工具：把已连接且启用的 MCP 服务提供的工具注入工具表。
  // 风险统一记 'write'：只读模式不展示、手动模式需审批、full/root 权限直接执行。
  for (const mcpTool of mcpManager.getAvailableTools()) {
    tools.set(mcpTool.namespacedName, {
      risk: 'write',
      definition: {
        type: 'function',
        function: {
          name: mcpTool.namespacedName,
          description: `[MCP 服务「${mcpTool.serverName}」] ${mcpTool.description ?? mcpTool.name}`,
          parameters: mcpSchemaToToolParameters(mcpTool.inputSchema)
        }
      },
      execute: async (args) => mcpManager.callTool(mcpTool.namespacedName, args)
    })
  }

  const currentTime = new Date().toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai',
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  })
  const localResourceIndex = await buildLocalResourceIndex(
    request.workspaceRoot,
    runtimeHistoryArchive,
    historyEnabled
  )
  // 账本键先算：前缀冻结同样按会话维度存放。
  const agentLedgerKey = request.session?.conversationId
    ? `agent:${request.session.conversationId}`
    : ''
  const pinnedPrefix = takeConversationPrefix(agentLedgerKey)
  const systemPrompt = [
    request.instructions,
    '你是运行在个人电脑中的 Lyra。当前为自主 Agent 模式：程序不规定理解、Tasks 或执行阶段，也不强制建立任务清单。update_tasks 与当前权限允许的其他工具从首轮起全部开放，请依据用户目标自行决定是否建立清单、调用顺序和结束时机。',
    '只处理最后一个 <current_task>；紧随其后的 <user_guidance>（用户补充）与它同属当前任务，必须一并处理，不得当作已完成旧请求搁置。更早的已完成记录仅作参考，禁止重新执行已经完成的旧任务。',
    request.continuousContext !== false
      ? '最近若干轮对话与工具记录已随上下文连续携带在 <current_task> 之前，请直接依据上下文引用，无需 grep 会话历史。'
      : '',
    `当前工作区：${request.workspaceRoot}`,
    // 分钟级时间戳与实时文件清单都不得写入 system 消息：它们会破坏后端逐位比较的
    // 自动前缀缓存，实时时间与 CWD 资料索引一律由尾部消息提供（Strata env_to_user 同源设计）。
    '系统当前时间以最后一条用户消息末尾的 <host_runtime_context> 块（本机时钟注入）为准，回答时效信息时严禁自行猜测。',
    '本地资料索引（CWD 项目文件路径清单）随每次请求的最后一条消息单独给出，检索前请先读它。',
    '工具调用必须使用工具列表中的真实函数名与符合 JSON Schema 的参数。工具执行结果属于当前任务上下文，请结合结果自主继续或结束。',
    `当前权限模式：${permissionMode}。${modelToolScopeInstruction}`,
    compose(
      rootAccess
        ? '文件工具可用绝对路径读写本机任意位置，命令也不受 CWD 限制。'
        : '全部文件与命令工具只能在当前 CWD 内运行。',
      deleteNeedsApproval
        ? '删除文件、删除目录及包含删除逻辑的命令始终需要用户确认。'
        : '当前权限下所有操作直接执行，不会弹出确认。'
    ),
    '用户未表达写入意图时不得修改文件。文件工具路径使用工作区相对路径。',
    '任务完成后直接给出简洁结果并结束，禁止等待下一个任务。'
  ]
    .filter(Boolean)
    .join('\n')

  const skillInstructions = request.skills
    .filter((skill) => skill.enabled)
    .map(
      (skill) =>
        `\n<skill name="${skill.name}">\n说明：${skill.description}\n${skill.instructions}\n</skill>`
    )
    .join('\n')
  const skillReminder = skillReminderBlock(request.skills)

  const attachmentText = request.attachments
    .filter((attachment) => attachment.kind === 'text' && (attachment.text || attachment.path))
    .map((attachment) => `\n\n${formatTextAttachmentForModel(attachment)}`)
    .join('')
  const attachmentFiles = request.attachments
    .filter((attachment) => attachment.kind === 'file')
    .map((attachment) => `\n\n附件：${attachment.name}`)
    .join('')
  const attachmentImages = request.attachments
    .filter((attachment) => attachment.kind === 'image' && attachment.data)
    .map((attachment) => attachment.data!)
  // 前缀即会话身份（session-scoped）：本会话首轮生成一次后即永久冻结，后续轮次无条件复用。
  // 全局指令 / Skill / 权限等配置中途修改不参与前缀重建（否则每改一次就全量重 prefill），
  // 只对新窗口新会话生效；实时文件清单、服务端并发数等易变信息一律走尾部消息。
  const systemContent = pinnedPrefix?.systemContent ?? `${systemPrompt}\n${skillInstructions}`.trim()
  const currentTaskMessage: LlmMessage = {
    role: 'user',
    content:
      `<current_task>\n${request.objective}\n</current_task>` +
      attachmentText +
      attachmentFiles +
      // 域名限定只写在本轮任务尾部：它随本轮 objective 变化，不能进冻结前缀。
      (restrictedWebInstruction ? `\n\n${restrictedWebInstruction}` : '') +
      `\n\n${hostRuntimeContext(currentTime)}`,
    images: attachmentImages
  }
  // 连续上下文账本：命中账本时只在尾部追加本轮任务，
  // 旧消息文本逐字节不变，后端逐位比较的自动前缀缓存可持续命中。
  if (agentLedgerKey && request.continuousContext === false) dropConversationLedger(agentLedgerKey)
  const continuedAgentLedger =
    agentLedgerKey && request.continuousContext !== false
      ? takeConversationLedger(agentLedgerKey)
      : undefined
  const messages: LlmMessage[] = continuedAgentLedger ?? [
    { role: 'system', content: systemContent },
    ...request.contextMessages
      .filter((message) => message.role !== 'system')
      .map((message, index) => ({
        ...message,
        content:
          message.role === 'user'
            ? `<completed_history_input index="${message.historyIndex ?? index + 1}" status="completed">\n${message.content}\n</completed_history_input>`
            : `<completed_history_result index="${message.historyIndex ?? index + 1}" status="completed">\n${message.content}\n</completed_history_result>`
      })),
    {
      role: 'system',
      content: TURN_BOUNDARY_SYSTEM_TEXT
    },
    currentTaskMessage
  ]
  if (continuedAgentLedger) {
    // 就地刷新首部 system：文本未变时仍命中缓存，权限/Skill/工作区变化时又能即时生效。
    continuedAgentLedger[0] = { role: 'system', content: systemContent }
    stripStaleTurnBoundaries(continuedAgentLedger)
    closeDanglingToolTurn(continuedAgentLedger)
    // 边界块同样只在尾部新增。system 角色会被序列化层统一合并进首条 system，
    // 因此「清掉旧的 + 追加同文案新的」合并结果逐字节不变，历史前缀不受影响；
    // 若只清不加，首条 system 反而会少一段，整轮前缀当场作废。
    continuedAgentLedger.push({
      role: 'system',
      content: TURN_BOUNDARY_SYSTEM_TEXT
    })
    continuedAgentLedger.push(currentTaskMessage)
  }
  if (agentLedgerKey) registerConversationLedger(agentLedgerKey, messages)
  let contextCompactionPending = false
  let latestContextState: AgentEvent['contextState']
  const compactBeforeNextModelRequest = async (): Promise<void> => {
    if (!contextCompactionPending || !latestContextState) return
    contextCompactionPending = false
    send({
      requestId: request.requestId,
      type: 'context',
      usage: visibleAgentUsage(),
      contextState: { ...latestContextState, compacting: true, updatedAt: Date.now() }
    })
    send({
      requestId: request.requestId,
      type: 'status',
      title: '正在整理上下文',
      content: '当前任务仍需继续，正在把旧上下文段收束为新的任务状态摘要。'
    })
    try {
      const compacted = await compactContextEpoch(request.model, messages, signal, true)
      recordAgentUsage(compacted.usage)
      runtimeHistoryArchive.push({
        role: 'assistant',
        content: `<archived_context_epoch>\n${compacted.archive}\n</archived_context_epoch>`
      })
      // 摘要只替换历史正文，不碰会话级前缀：首部 system 与 <turn_boundary> 段必须原样保留。
      // 序列化时所有 system 会合并进首条 system，一旦这里把边界段连同旧历史清掉，
      // 合并后的前缀就与服务端已缓存前缀分叉，压缩后的每一轮请求都会全量重新 prefill。
      const retainedSystemSegments = messages.slice(1).filter((message) => message.role === 'system')
      messages.splice(1, messages.length - 1, ...retainedSystemSegments, {
        role: 'user',
        content: `<compacted_context_epoch source="runtime" target_ratio="${CONTEXT_COMPACTION_TARGET_RATIO}">\n${compacted.summary}\n</compacted_context_epoch>\n请从摘要记录的未完成位置继续当前任务。`
      })
      send({
        requestId: request.requestId,
        type: 'status',
        title: '上下文整理完成，继续思考',
        content: '旧上下文段已归档，后续模型请求只携带新的状态摘要。'
      })
    } catch (error) {
      const errorMessageText = error instanceof Error ? error.message : String(error)
      const recovery = shrinkContextAfterCompactionFailure(
        messages,
        request.model,
        errorMessageText,
        runtimeHistoryArchive
      )
      send({
        requestId: request.requestId,
        type: 'status',
        title: recovery.slid
          ? '整理请求同样溢出，已客户端滑动窗口'
          : recovery.truncated
            ? '模型整理失败，已执行程序级截断'
            : '上下文整理失败，保留当前状态',
        content: recovery.slid
          ? `${errorMessageText}\n已丢弃并归档最早的 ${recovery.slid} 条消息，保留最近内容后继续，避免继续溢出窗口。`
          : recovery.truncated
            ? `${errorMessageText}\n已丢弃并归档 ${recovery.truncated} 条较早消息，后续请求只携带保留内容，避免继续溢出窗口。`
            : errorMessageText
      })
    } finally {
      send({
        requestId: request.requestId,
        type: 'context',
        usage: visibleAgentUsage(),
        contextState: {
          usedTokens: estimateMessagesContextTokens(messages),
          limitTokens: latestContextState.limitTokens,
          estimated: true,
          compacting: false,
          updatedAt: Date.now()
        }
      })
    }
  }
  const appendQueuedGuidance = (): boolean => {
    const queued = readGuidance()
    for (const guidance of queued) {
      const textAttachments = guidance.attachments
        .filter((attachment) => attachment.kind === 'text' && (attachment.text || attachment.path))
        .map((attachment) => `\n\n${formatTextAttachmentForModel(attachment)}`)
        .join('')
      const fileAttachments = guidance.attachments
        .filter((attachment) => attachment.kind === 'file')
        .map((attachment) => `\n\n补充附件：${attachment.name}`)
        .join('')
      messages.push({
        role: 'user',
        content: `<user_guidance>\n${guidance.content}${textAttachments}${fileAttachments}\n</user_guidance>\n请优先按此补充要求重新评估当前方向；若任务清单受影响，先更新任务清单再继续。`,
        images: guidance.attachments
          .filter((attachment) => attachment.kind === 'image' && attachment.data)
          .map((attachment) => attachment.data!)
      })
    }
    return queued.length > 0
  }

  const isToolContextProtocolError = (modelError: string): boolean => {
    const normalized = modelError.replace(/\s+/g, ' ').toLowerCase()
    return [
      /assistant message with ['"]?tool_calls['"]? must be followed by tool messages/,
      /tool_call_ids?.{0,120}(?:did not have|missing).{0,40}(?:response|tool) messages?/,
      /tool messages?.{0,120}(?:missing|required|invalid|unexpected|must follow|must be followed)/,
      /(?:invalid|unsupported).{0,80}(?:tool role|role ['"]?tool|tool messages?)/,
      /messages?.{0,80}role.{0,30}tool.{0,80}(?:invalid|unsupported|unexpected)/,
      /tool_calls?.{0,120}(?:incompatible|must be followed|missing response)/,
      /no tool output found for function call/,
      /thinking enabled.{0,100}reasoning_content is missing/,
      /reasoning_content is missing.{0,100}tool/
    ].some((pattern) => pattern.test(normalized))
  }

  const collapseLatestToolExchangeForRetry = (modelError: string): boolean => {
    let cursor = messages.length - 1
    while (
      cursor >= 0 &&
      messages[cursor].role === 'user' &&
      messages[cursor].content.trimStart().startsWith('<runtime_web_status')
    ) {
      cursor -= 1
    }
    if (cursor < 0 || messages[cursor].role !== 'tool') return false
    const toolResults: LlmMessage[] = []
    while (cursor >= 0 && messages[cursor].role === 'tool') {
      toolResults.unshift(messages[cursor])
      cursor -= 1
    }
    const assistantMessage = messages[cursor]
    if (!assistantMessage || assistantMessage.role !== 'assistant' || !assistantMessage.tool_calls?.length) {
      return false
    }
    const callNames = assistantMessage.tool_calls
      .map((call) => {
        const item = call as { function?: { name?: unknown } }
        return typeof item.function?.name === 'string' ? item.function.name : ''
      })
      .filter(Boolean)
      .join('、')
    const collapsed = [
      '<tool_runtime_observation recovered_from_tool_role="true">',
      '模型服务拒绝继续读取上一轮结构化 tool 消息，程序已把工具结果转换为普通运行时观察继续任务。',
      callNames ? `上一轮工具：${callNames}` : '',
      `模型服务错误：${modelError.slice(0, 1200)}`,
      assistantMessage.content.trim()
        ? `工具调用前模型输出：\n${assistantMessage.content.slice(0, 4000)}`
        : '',
      ...toolResults.map(
        (message, index) => `工具结果 ${index + 1}：\n${message.content.slice(0, 8000)}`
      ),
      '请基于以上真实工具结果分析问题，修正参数或改用更稳的工具路径继续，禁止原样重复失败调用。',
      '</tool_runtime_observation>'
    ]
      .filter(Boolean)
      .join('\n\n')
    messages.splice(cursor, messages.length - cursor, {
      role: 'user',
      content: collapsed
    })
    return true
  }

  let invalidToolCallRetries = 0
  let invalidToolArgumentRetries = 0
  let invalidToolCorrection = ''
  let lastToolCallSignature = ''
  let modelRequestFailures = 0
  // 上下文窗口溢出的客户端自救次数；成功一轮后归零，避免整任务只能救一次。
  let contextWindowSlides = 0
  // finish_reason=length 时自动抬高本次生成的 max_tokens 重试；缺失 finish_reason 时有限重试而非盲止结束。
  let escalatedMaxOutputTokens: number | undefined
  let abnormalFinishRetries = 0
  let webSearchUsed = false
  let forceToolNext = false
  const toolPriority = new Map([
    ['grep', 0],
    ['read_file', 1],
    ['edit_file', 2],
    ['write_file', 3],
    ['find_path', 4],
    ['list_directory', 5],
    ['read_image', 6],
    ['terminal', 7],
    ['normalize_chinese_quotes', 8],
    ['file_info', 9],
    ['search_web', 10],
    ['fetch', 11],
    ['diagnostics', 12],
    ['generate_image', 13]
  ])
  const buildModelToolDefinitions = (): ToolDefinition[] => {
    // 工具 schema 会被模板渲染到提示词最前部，属于前缀的一部分：
    // 同样随会话终身冻结，首轮生成就不再重建，禁止每轮重新拼装。
    if (pinnedPrefix) return pinnedPrefix.tools
    return [...tools.entries()]
      .filter(([, tool]) =>
        permissionMode === 'no-access'
          ? NO_ACCESS_TOOL_WHITELIST.has(tool.definition.function.name)
          : permissionMode !== 'read-only' || tool.risk === 'read'
      )
      .sort(
        ([leftName], [rightName]) =>
          (toolPriority.get(leftName) ?? 20) - (toolPriority.get(rightName) ?? 20)
      )
      .map(([, tool]) => {
        // conditionalRequired 是客户端自有的校验关键字（非标准 JSON Schema），
        // 发给模型只会成为噪声；条件必填规则保留在字段 description 里即可。
        const { conditionalRequired: _omitted, ...modelParameters } = tool.definition.function.parameters
        return { ...tool.definition, function: { ...tool.definition.function, parameters: modelParameters } }
      })
  }
  // 本轮前缀立即冻结到会话账本：下一轮只要配置指纹不变，system 与工具 schema
  // 都直接复用这份文本，磁盘增删文件、服务端并发变化、本轮指定域名都不再影响前缀。
  if (agentLedgerKey) {
    pinConversationPrefix(agentLedgerKey, {
      systemContent,
      tools: buildModelToolDefinitions()
    })
  }
  while (!signal.aborted) {
    if (signal.aborted) throw new Error('任务已停止')
    if (appendQueuedGuidance()) {
      progressRevision += 1
    }
    // terminal 让位给用户引导后继续在后台跑的命令：结束后把完整结果送达模型。
    if (backgroundCommandOutputs.length) {
      const outputs = backgroundCommandOutputs.splice(0)
      for (const output of outputs) {
        messages.push({
          role: 'user',
          content: `<background_command_output>\n此前让位给用户引导的后台命令已运行结束，以下是它的完整结果：\n${output}\n</background_command_output>\n请把它纳入后续推理；若用户引导已使该命令结果不再相关，按用户新要求继续即可。`
        })
      }
      progressRevision += 1
    }
    const toolChoice = forceToolNext ? 'required' : 'auto'
    forceToolNext = false
    // 瞬时纠正也必须放在尾部：system 角色会被 normalizeSystemMessageOrder 合并进
    // 首条消息，插到开头会让整段历史前缀当场失效，服务端只能重新 prefill。
    const requestMessages: LlmMessage[] = messages.slice()
    if (invalidToolCorrection) {
      requestMessages.push({ role: 'user', content: invalidToolCorrection })
    }
    // 本地资料索引是实时扫盘结果，只要 CWD 增删一个文件文本就会变。它只挂本次
    // 请求副本的尾部、不写回账本，否则首条 system 一变，整段会话前缀全部重算。
    requestMessages.push({ role: 'user', content: localResourceIndex })
    pinSkillReminder(requestMessages, skillReminder)
    const modelToolDefinitions = buildModelToolDefinitions()
    latestProgressUsage = undefined
    recordedRequestUsage = undefined
    let streamedReasoning = false
    let streamedContent = false
    let completion: Awaited<ReturnType<typeof completeWithTools>>
    try {
      completion = await completeWithTools(
        request.model,
        requestMessages,
        modelToolDefinitions,
        signal,
        toolChoice,
        (content) => {
          streamedReasoning = true
          send({
            requestId: request.requestId,
            type: 'reasoning',
            title: '思考',
            content
          })
        },
        (content) => {
          streamedContent = true
          send({
            requestId: request.requestId,
            type: 'chunk',
            content
          })
        },
        {
          useResponsesApi: true,
          ...(escalatedMaxOutputTokens ? { maxOutputTokens: escalatedMaxOutputTokens } : {}),
          stopStrings:
            activeTasks.length > 0 &&
            activeTasks.every((task) => task.status === 'completed')
              ? ['等待用户下一个任务', '等待下一个任务']
              : undefined,
          shouldInterruptGeneration: takeManualGenerationInterrupt,
          onUsageProgress: (usage) => {
            // 估算进度（流式兑底）也刷新环形，但标 estimated，真实 usage 到达后自动覆盖。
            if (!usage.estimated) {
              latestProgressUsage = usage
              // 实时增量记账：与基线的增量立即入账，中断或失败时已处理量不丢。
              recordAgentUsage(
                recordedRequestUsage ? usageDelta(usage, recordedRequestUsage) : usage
              )
              recordedRequestUsage = usage
            }
            latestContextState = {
              usedTokens: usage.promptTokens + usage.completionTokens,
              limitTokens: request.model.contextLength || request.model.maxContextLength || 0,
              estimated: Boolean(usage.estimated),
              compacting: false,
              updatedAt: Date.now()
            }
            send({
              requestId: request.requestId,
              type: 'context',
              usage: visibleAgentUsage(),
              contextState: latestContextState
            })
          }
        }
      )
      modelRequestFailures = 0
      contextWindowSlides = 0
    } catch (error) {
      if (signal.aborted) {
        // 实时增量记账已在流式期间把已处理量入账；中断时只需把最新账本推给界面。
        if (latestProgressUsage) {
          send({
            requestId: request.requestId,
            type: 'context',
            usage: visibleAgentUsage(),
            contextState: latestContextState
          })
        }
        throw error
      }
      const message = error instanceof Error ? error.message : String(error)
      // 窗口溢出：服务端连整理请求本身都放不下，压缩无从发生。
      // 原样重发必然再撞一次墙，直接在客户端滑动窗口丢掉最早的一半历史后重发。
      if (
        isContextWindowOverflowError(message) &&
        contextWindowSlides < CONTEXT_WINDOW_SLIDE_LIMIT
      ) {
        const { slid, limitTokens } = slideContextWindowAfterOverflow(
          messages,
          request.model,
          message,
          runtimeHistoryArchive,
          estimateTextTokens
        )
        if (slid > 0) {
          contextWindowSlides += 1
          latestContextState = {
            usedTokens: estimateMessagesContextTokens(messages),
            limitTokens,
            estimated: true,
            compacting: false,
            updatedAt: Date.now()
          }
          send({
            requestId: request.requestId,
            type: 'context',
            usage: visibleAgentUsage(),
            contextState: latestContextState
          })
          send({
            requestId: request.requestId,
            type: 'status',
            title: `上下文超出窗口，已客户端滑动 ${contextWindowSlides}/${CONTEXT_WINDOW_SLIDE_LIMIT}`,
            content:
              `模型服务报告本次请求放不下（${message.slice(0, 600)}）。` +
              `运行时已丢弃最早的 ${slid} 条消息并全文归档，保留最近内容后原地重发，不再依赖服务端压缩。`
          })
          forceToolNext = false
          continue
        }
      }
      modelRequestFailures += 1
      if (
        modelRequestFailures <= 2 &&
        isToolContextProtocolError(message) &&
        collapseLatestToolExchangeForRetry(message)
      ) {
        send({
          requestId: request.requestId,
          type: 'status',
          title: `模型服务拒绝工具上下文，转换后重试 ${modelRequestFailures}/2`,
          content: `检测到明确的工具协议兼容错误，已把上一轮工具结果转换为普通运行时观察后重试。\n\n原始错误：${message.slice(0, 1600)}`
        })
        forceToolNext = false
        continue
      }
      if (modelRequestFailures <= 2) {
        messages.push({
          role: 'user',
          content: `<runtime_model_error>\n模型服务本轮请求失败：${message.slice(0, 2000)}\n请缩短思考，避免重复失败格式；若刚才工具失败，请修正参数或改用更稳路径继续。\n</runtime_model_error>`
        })
        send({
          requestId: request.requestId,
          type: 'status',
          title: `错误：模型请求失败 · 重试 ${modelRequestFailures}/2`,
          content: message.slice(0, 2000)
        })
        forceToolNext = false
        continue
      }
      send({
        requestId: request.requestId,
        type: 'message',
        content: `模型服务连续失败，任务已安全停止。最后错误：${message.slice(0, 2000)}`
      })
      send({
        requestId: request.requestId,
        type: 'done',
        title: '模型连续失败，已安全终止',
        changes: [...changes.values()],
        usage: visibleAgentUsage()
      })
      return
    }
    recordAgentUsage(
      recordedRequestUsage ? usageDelta(completion.usage, recordedRequestUsage) : completion.usage
    )
    latestContextState = {
      usedTokens: completion.contextTokens,
      limitTokens: request.model.contextLength || request.model.maxContextLength || 0,
      estimated: completion.contextEstimated,
      compacting: false,
      updatedAt: Date.now()
    }
    contextCompactionPending = shouldCompactContext(
      latestContextState.usedTokens,
      latestContextState.limitTokens,
      true
    )
    send({
      requestId: request.requestId,
      type: 'context',
      usage: visibleAgentUsage(),
      contextState: latestContextState
    })
    if (!streamedReasoning && completion.reasoning?.trim()) {
      send({
        requestId: request.requestId,
        type: 'reasoning',
        title: '思考',
        content: completion.reasoning
      })
    }
    if (completion.finishReason === 'repetition_interrupt') {
      send({
        requestId: request.requestId,
        type: 'status',
        title: '检测到高重复输出，已自动截断重发',
        content:
          '单个思考或正文模块的滑动区间出现高比例重复 n-gram；Tasks、工具结果、文件改动与 Token 统计均已保留。'
      })
      // 运行时快照用 user 而不是 system：两种序列化入口都会把 system 片段合并到
      // 开头，中途新增 system 会改动首段 token，让服务端前缀缓存全量失效。
      const recoveryMessage: LlmMessage = {
        role: 'user',
        content: [
          '运行时状态快照：上一生成段因单模块高重复 n-gram 已被自动截断。',
          `任务清单：${activeTasks.length ? activeTasks.map((task) => `${task.id}=${task.status}`).join('；') : '尚未建立'}。`,
          `已记录文件改动：${changes.size} 个。`,
          '当前会话、用户目标、工具结果与文件状态未变化，被截断文本不作为有效结果。'
        ].join('\n')
      }
      const lastMessage = messages.at(-1)
      if (
        lastMessage?.role === 'user' &&
        lastMessage.content.startsWith(
          '运行时状态快照：上一生成段因单模块高重复 n-gram'
        )
      ) {
        messages[messages.length - 1] = recoveryMessage
      } else {
        messages.push(recoveryMessage)
      }
      forceToolNext = false
      await compactBeforeNextModelRequest()
      continue
    }
    if (completion.finishReason === 'manual_interrupt') {
      send({
        requestId: request.requestId,
        type: 'status',
        title: '已手动截断当前输出，本轮继续',
        content:
          '已保留 Tasks、工具结果、文件改动与服务确认的 Token 统计，将在当前会话和当前任务中原地继续。'
      })
      // 保留已生成的半截正文（不含未完成的工具调用）：它已经占用了一次生成，
      // 回到上下文后模型能接着自己的思路走，服务端也能复用这部分已 decode 的 KV。
      if (completion.toolCalls.length === 0 && completion.content.trim()) {
        messages.push({ role: 'assistant', content: completion.content })
      }
      const recoveryMessage: LlmMessage = {
        role: 'user',
        content: [
          '运行时状态快照：用户手动截断了当前生成段。',
          '本条状态不是新任务，也没有创建新会话。',
          `任务清单：${activeTasks.length ? activeTasks.map((task) => `${task.id}=${task.status}`).join('；') : '尚未建立'}。`,
          `已记录文件改动：${changes.size} 个。`,
          '上一条未完成输出仅作思路参考，不是最终结论；保留已取得的有效结果，从当前任务尚未完成的位置继续；若目标已经完成，直接给出一次简洁结论并结束。'
        ].join('\n')
      }
      const lastMessage = messages.at(-1)
      if (
        lastMessage?.role === 'user' &&
        lastMessage.content.startsWith('运行时状态快照：用户手动截断了当前生成段')
      ) {
        messages[messages.length - 1] = recoveryMessage
      } else {
        messages.push(recoveryMessage)
      }
      forceToolNext = false
      await compactBeforeNextModelRequest()
      continue
    }
    // 手动截断信号在生成期间未被消费（点击落在两次 chunk 之间的空窗）：
    // 本轮已正常完成，把闩锁当作"从当前状态原地重发一次"处理，避免点击被静默丢弃。
    if (takeManualGenerationInterrupt()) {
      send({
        requestId: request.requestId,
        type: 'status',
        title: '生成已完成，已在本会话原地再跑一轮',
        content:
          '手动截断信号在流结束前未被消费；本轮输出已保留为有效结果，将在当前任务中原地继续。'
      })
      const recoveryMessage: LlmMessage = {
        role: 'user',
        content: [
          '运行时状态快照：用户请求了终止重发，但上一生成段已在截断前正常完成并作为有效结果保留。',
          `任务清单：${activeTasks.length ? activeTasks.map((task) => `${task.id}=${task.status}`).join('；') : '尚未建立'}。`,
          `已记录文件改动：${changes.size} 个。`,
          '从当前任务尚未完成的位置继续；若目标已经完成，直接给出一次简洁结论并结束。'
        ].join('\n')
      }
      const lastMessage = messages.at(-1)
      if (
        lastMessage?.role === 'user' &&
        lastMessage.content.startsWith('运行时状态快照：用户请求了终止重发')
      ) {
        messages[messages.length - 1] = recoveryMessage
      } else {
        messages.push(recoveryMessage)
      }
      forceToolNext = false
      await compactBeforeNextModelRequest()
      continue
    }
    const missingStructuredToolCall =
      completion.finishReason === 'tool_calls' && completion.toolCalls.length === 0
    const emptyCompletion =
      completion.toolCalls.length === 0 &&
      completion.content.trim().length === 0 &&
      (completion.reasoning?.trim().length ?? 0) === 0
    if (missingStructuredToolCall || emptyCompletion) {
      invalidToolCallRetries += 1
      const finishReason = completion.finishReason || '未提供'
      const directError =
        completion.toolCallParseError ||
        (missingStructuredToolCall
          ? `模型接口返回 finish_reason=${finishReason}，但 tool_calls 数组为空，无法取得函数名与参数`
          : `模型接口返回空响应：finish_reason=${finishReason}，正文 0 字符，工具调用 0 项`)
      send({
        requestId: request.requestId,
        type: 'status',
        title: `${missingStructuredToolCall ? '错误：模型返回空工具调用' : '错误：模型返回空响应'} · 重试 ${invalidToolCallRetries}/3`,
        content: `${directError}\n正文字符：${completion.content.length}；思考字符：${completion.reasoning?.length ?? 0}。程序将要求模型重新生成合法函数名与完整 JSON 参数。`
      })
      if (invalidToolCallRetries >= 3) {
        send({
          requestId: request.requestId,
          type: 'message',
          content:
            'Agent 连续三次生成无效工具调用，已停止继续尝试，避免陷入重复循环。当前任务未能完成；请检查 LM Studio 的工具调用模板，或调整目标后重试。'
        })
        send({
          requestId: request.requestId,
          type: 'done',
          title: '连续失败，任务已安全终止',
          changes: [...changes.values()],
          usage: visibleAgentUsage()
        })
        return
      }
      invalidToolCorrection = `纠错要求：上一次模型响应失败，具体错误为“${directError}”。必须只调用一个最相关工具，函数名必须来自 tools，arguments 必须是严格 JSON 对象并完全符合参数定义。若任务无需工具，必须输出明确中文结论，禁止返回空内容。`
      forceToolNext = true
      await compactBeforeNextModelRequest()
      continue
    }
    if (appendQueuedGuidance()) {
      progressRevision += 1
      forceToolNext = false
      await compactBeforeNextModelRequest()
      continue
    }
    invalidToolCallRetries = 0
    invalidToolCorrection = ''
    const toolArgumentNotes = new Map<string, string>()
    const toolPresentationArguments = new Map<string, Record<string, unknown>>()
    for (const call of completion.toolCalls) {
      const canonical = await canonicalizeToolCall(call.name, call.arguments)
      call.name = canonical.name
      const canonicalNote = canonical.note ?? ''
      const toolDefinition = tools.get(call.name)
      let callArguments = canonical.arguments
      let aliasNote = ''
      if (toolDefinition) {
        const aliasFixed = normalizePathArgumentAlias(toolDefinition.definition, callArguments)
        if (aliasFixed.alias) {
          callArguments = aliasFixed.arguments
          aliasNote = `已把 ${call.name} 的参数 ${aliasFixed.alias} 自动识别为 path`
        }
      }
      const normalized = await normalizeToolCallArguments(call.name, callArguments)
      call.arguments = normalized.arguments
      const argumentNote = [canonicalNote, aliasNote, normalized.note].filter(Boolean).join('；')
      if (argumentNote) toolArgumentNotes.set(call.id, argumentNote)
      toolPresentationArguments.set(call.id, normalized.presentation ?? normalized.arguments)
    }
    completion.toolCalls = dedupeToolCalls(completion.toolCalls)
    // 跨轮工具调用死循环：连续两轮产生逐字相同的一组调用（例如重复 grep 同一内容、
    // 连续 read 同一文件相同行数区间）时，截断丢弃本轮调用且不执行，
    // 以运行时快照警告模型，并在当前会话原地重发。
    const repeatedToolCallSignature = toolCallLoopSignature(completion.toolCalls)
    if (repeatedToolCallSignature && repeatedToolCallSignature === lastToolCallSignature) {
      const repeatedNames = completion.toolCalls.map((call) => call.name).join('、')
      send({
        requestId: request.requestId,
        type: 'status',
        title: '重复工具调用 · 截断重发',
        content: `本轮工具调用（${repeatedNames}）与上一轮逐字相同，已截断丢弃、未执行；将在当前会话中原地重发，并警告模型改变策略。`
      })
      const recoveryMessage: LlmMessage = {
        role: 'user',
        content: [
          '运行时状态快照：上一轮与本轮完全相同的工具调用已被程序截断丢弃，未执行。',
          `重复调用：${repeatedNames}（参数逐字相同）。`,
          '警告：禁止原样重复同一组工具调用；请改变检索词、范围或参数，或基于已有结果直接给出结论。',
          `任务清单：${activeTasks.length ? activeTasks.map((task) => `${task.id}=${task.status}`).join('；') : '尚未建立'}。`,
          `已记录文件改动：${changes.size} 个。`
        ].join('\n')
      }
      const lastMessage = messages.at(-1)
      if (
        lastMessage?.role === 'user' &&
        lastMessage.content.startsWith('运行时状态快照：上一轮与本轮完全相同的工具调用已被程序截断丢弃')
      ) {
        messages[messages.length - 1] = recoveryMessage
      } else {
        messages.push(recoveryMessage)
      }
      forceToolNext = false
      await compactBeforeNextModelRequest()
      continue
    }
    lastToolCallSignature = repeatedToolCallSignature
    if (completion.toolCalls.length > 0) {
      completion.rawMessage.tool_calls = completion.toolCalls.map((call) => ({
        id: call.id,
        type: 'function',
        function: { name: call.name, arguments: JSON.stringify(call.arguments) }
      }))
    }
    messages.push(completion.rawMessage)
    // 只保留最新一条思考全文：旧 reasoning_content 换占位符，账本持续瘦身。
    stripOldReasoning(messages)

    if (completion.toolCalls.length === 0) {
      const refusedAvailableWeb =
        !webSearchUsed &&
        /(?:无法|不能|不具备|没法).{0,18}(?:联网|搜索|网页|调用.{0,8}工具|访问.{0,8}互联网)/i.test(
          completion.content
        )
      if (refusedAvailableWeb) {
        messages.push({
          role: 'user',
          content:
            '系统纠正：网页工具当前真实可用。你刚才错误地声称无法联网；既然你已经判断需要网页信息，现在必须立即调用 search_web，不要继续解释能力限制。'
        })
        forceToolNext = true
        await compactBeforeNextModelRequest()
        continue
      }
      if (completion.content.trim() && !streamedContent) {
        send({
          requestId: request.requestId,
          type: 'message',
          content: completion.content
        })
      }
      // 严格按 API 的 finish_reason 分支处理，前端不自行猜测终止。
      if (completion.finishReason === 'length') {
        // length 不是终止：未超续写上限则保留已生成文本续写，并同步抬高生成上限；超限则标记截断结束。
        if (abnormalFinishRetries < 3) {
          abnormalFinishRetries += 1
          escalatedMaxOutputTokens = escalatedMaxOutputTokens
            ? Math.min(escalatedMaxOutputTokens * 2, 131_072)
            : 32_768
          send({
            requestId: request.requestId,
            type: 'status',
            title: `输出被 max_tokens 截断 · 自动续写 ${abnormalFinishRetries}/3`,
            content: `已生成文本保留在历史中，下一轮从截断处继续写；本次续写请求的 max_tokens 已提升至 ${escalatedMaxOutputTokens}。`
          })
          await compactBeforeNextModelRequest()
          continue
        }
        send({
          requestId: request.requestId,
          type: 'done',
          title: '模型输出连续截断，已标记截断结束',
          changes: [...changes.values()],
          usage: visibleAgentUsage()
        })
        return
      }
      if (!completion.finishReason) {
        // 缺失 finish_reason 不是明确终止信号：先丢弃本次未完成输出有限重试，仍缺失才按协议异常结束。
        if (abnormalFinishRetries < 3) {
          abnormalFinishRetries += 1
          if (messages.at(-1) === completion.rawMessage) messages.pop()
          send({
            requestId: request.requestId,
            type: 'status',
            title: `模型未返回 finish_reason · 重试 ${abnormalFinishRetries}/3`,
            content: '未取到明确的响应结束标志，程序不把它当作正常终止；已丢弃本次未完成输出并按原请求重试。'
          })
          await compactBeforeNextModelRequest()
          continue
        }
        send({
          requestId: request.requestId,
          type: 'done',
          title: '服务端持续缺失 finish_reason，已按协议异常结束',
          changes: [...changes.values()],
          usage: visibleAgentUsage()
        })
        return
      }
      send({
        requestId: request.requestId,
        type: 'done',
        title: completion.finishReason === 'content_filter' ? '内容被服务端过滤，本轮提前结束' : '任务完成',
        changes: [...changes.values()],
        usage: visibleAgentUsage()
      })
      return
    }
    abnormalFinishRetries = 0

    if (completion.content.trim() && !streamedContent) {
      send({
        requestId: request.requestId,
        type: 'message',
        content: completion.content
      })
    }

    type ToolCallLike = { id: string; name: string; arguments: Record<string, unknown> }
    type ToolExecutionOutcome = { result: string; toolSucceeded: boolean; preview?: AgentChange[] }
    const argumentErrorCache = new Map<string, ToolArgumentError | null>()
    const argumentErrorFor = (toolCall: ToolCallLike): ToolArgumentError | null => {
      const cached = argumentErrorCache.get(toolCall.id)
      if (cached !== undefined) return cached
      let argumentError: ToolArgumentError | null
      try {
        argumentError = validateToolCallArguments(toolCall.name, toolCall.arguments, tools)
      } catch (error) {
        argumentError =
          error instanceof ToolArgumentError
            ? error
            : new ToolArgumentError('missing-or-invalid', String(error))
      }
      argumentErrorCache.set(toolCall.id, argumentError)
      return argumentError
    }
    // 只读工具无副作用，可并行；read_image 有 pendingImageInput 共享槽、update_tasks 有共享清单状态，保持串行。
    const isParallelReadTool = (toolCall: ToolCallLike): boolean => {
      const registered = tools.get(toolCall.name)
      if (!registered || registered.risk !== 'read') return false
      if (toolCall.name === 'read_image' || toolCall.name === 'update_tasks') return false
      return true
    }
    const runToolExecution = async (
      call: ToolCallLike,
      argumentError: ToolArgumentError | null
    ): Promise<ToolExecutionOutcome> => {
      const registeredTool = tools.get(call.name)
      let result = ''
      let toolSucceeded = false
      let preview: AgentChange[] | undefined
      if (call.name === 'read_image') pendingImageInput = undefined
      try {
        if (argumentError) throw new Error(argumentError.message)
        {
          if (!registeredTool)
            throw new Error(
              legacyToolNameHints[call.name]
                ? `未知工具：${call.name}。该工具已重构，请改用 ${legacyToolNameHints[call.name]}（参数见其 schema）重新调用`
                : `未知工具：${call.name}`
            )
          const executeWithSnapshot = async (): Promise<string> => {
            // 命令是副作用最强的步骤：执行前把已累积的文件改动落成检查点，
            // 即使命令弄砸或进程中断，已有改动仍可审查回滚。
            if (call.name === 'terminal' && changes.size > 0) {
              send({
                requestId: request.requestId,
                type: 'checkpoint',
                changes: [...changes.values()]
              })
            }
            return registeredTool.execute(call.arguments, preview, { toolCallId: call.id })
          }
          if (
            permissionMode === 'no-access' &&
            !NO_ACCESS_TOOL_WHITELIST.has(call.name)
          ) {
            // 双层防护：schema 已不发送该工具，这里再拦幻觉调用，绝不落到本地执行。
            result =
              '权限状态：当前会话为无权限模式，该工具未向模型开放，未执行任何本地操作。请仅使用 search_web、fetch 联网检索与 generate_image 出图完成任务。'
            toolSucceeded = true
          } else if (permissionMode === 'read-only' && registeredTool.risk !== 'read') {
            result =
              '权限状态：当前会话为只读模式，该工具未向模型开放，写入未执行。请停止尝试写入，仅使用当前可见的读取与检索工具完成分析。'
            toolSucceeded = true
          } else {
            const commandDeletes =
              registeredTool.risk === 'command' &&
              permissionMode !== 'full-access' &&
              permissionMode !== 'root-access'
                ? await commandOrScriptDeletesWorkspace(
                    request.workspaceRoot,
                    text(call.arguments.command)
                  )
                : false
            const needsApproval = shouldRequestToolApproval(
              registeredTool.risk,
              permissionMode,
              commandDeletes
            )
            preview = registeredTool.preview
              ? await registeredTool.preview(call.arguments)
              : undefined
            const approvalMemoryKey = `${call.name}\u0000${JSON.stringify(call.arguments)}`
            if (
              needsApproval &&
              registeredTool.risk !== 'delete' &&
              sessionApprovedKeys.has(approvalMemoryKey)
            ) {
              result = await executeWithSnapshot()
              toolSucceeded = true
              send({
                requestId: request.requestId,
                type: 'status',
                title: `按本会话审批记忆自动执行：${call.name}`,
                content: '用户此前已批准过完全相同的操作，本次未再次请求确认。'
              })
            } else if (needsApproval) {
              const approvalRisk = registeredTool.risk as 'write' | 'create' | 'delete' | 'command'
              const approvalTitle = {
                write: '确认文件修改',
                create: '确认创建内容',
                delete: '确认删除内容',
                command: '确认执行命令'
              }[approvalRisk]
              const approvalDescription = {
                write: `修改范围：${preview?.length || 0} 个文件`,
                create: `创建范围：${preview?.length || 0} 个路径`,
                delete: `删除范围：${preview?.length || 0} 个路径`,
                command: `待确认命令：${text(call.arguments.command).slice(0, 500) || call.name}`
              }[approvalRisk]
              const approval: AgentApproval = {
                requestId: request.requestId,
                approvalId: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
                title: approvalTitle,
                description: approvalDescription,
                toolName: call.name,
                toolArgs: call.arguments,
                risk: approvalRisk,
                changes: preview
              }
              const approved = await requestApproval(approval)
              if (!approved) {
                result = '用户拒绝了本次操作，请调整方案或跳过此步骤'
              } else {
                sessionApprovedKeys.add(approvalMemoryKey)
                result = await executeWithSnapshot()
                toolSucceeded = true
              }
            } else {
              result = await executeWithSnapshot()
              toolSucceeded = true
            }
          }
        }
      } catch (error) {
        if (argumentError?.kind === 'invalid-json') {
          invalidToolArgumentRetries += 1
          result = `工具参数格式无效：${argumentError}`
          invalidToolCorrection = `工具参数 JSON 纠错：${call.name} 上一次参数缺少必要的对象花括号或引号，程序无法安全恢复。请严格依据该工具 JSON Schema 重新生成完整 arguments 对象；数组中的每一项都必须使用 { } 包裹。禁止原样重复。`
          forceToolNext = true
        } else {
          result = `工具执行失败：${error instanceof Error ? error.message : String(error)}`
        }
      }
      return { result, toolSucceeded, preview }
    }
    // 已并行启动但尚未消费结果的只读调用。
    const prefetchedExecutions = new Map<string, Promise<ToolExecutionOutcome>>()
    for (let callIndex = 0; callIndex < completion.toolCalls.length; callIndex += 1) {
      const call = completion.toolCalls[callIndex]
      if (signal.aborted) throw new Error('任务已停止')
      const tool = tools.get(call.name)
      const argumentError = argumentErrorFor(call)
      const presentationArguments = toolPresentationArguments.get(call.id) ?? call.arguments
      const description = argumentError
        ? {
            title: `${call.name || '未知工具'} · 参数缺失`,
            detail: argumentError.message
          }
        : describeToolCall(call.name, presentationArguments, historyEnabled)
      const argumentNote = toolArgumentNotes.get(call.id)
      send({
        requestId: request.requestId,
        type: 'tool',
        phase: 'start',
        toolCallId: call.id,
        title: description.title,
        content: argumentNote ? `${argumentNote}\n${description.detail}` : description.detail,
        toolName: call.name,
        toolArgs: call.arguments
      })
      if (!argumentError && isParallelReadTool(call) && !prefetchedExecutions.has(call.id)) {
        let groupEnd = callIndex
        while (
          groupEnd + 1 < completion.toolCalls.length &&
          !prefetchedExecutions.has(completion.toolCalls[groupEnd + 1].id) &&
          !argumentErrorFor(completion.toolCalls[groupEnd + 1]) &&
          isParallelReadTool(completion.toolCalls[groupEnd + 1])
        ) {
          groupEnd += 1
        }
        if (groupEnd > callIndex) {
          for (let groupCursor = callIndex; groupCursor <= groupEnd; groupCursor += 1) {
            const groupCall = completion.toolCalls[groupCursor]
            prefetchedExecutions.set(
              groupCall.id,
              runToolExecution(groupCall, argumentErrorFor(groupCall))
            )
          }
        }
      }
      const prefetched = prefetchedExecutions.get(call.id)
      prefetchedExecutions.delete(call.id)
      const { result, toolSucceeded, preview } = await (prefetched ??
        runToolExecution(call, argumentError))
      const searchReturnedNoEvidence =
        call.name === 'search_web' && webSearchReturnedNoEvidence(result)
      if (toolSucceeded && call.name !== 'terminal') {
        // 失败原因已随工具结果回传模型自行处理；这里只重置参数格式纠错计数。
        invalidToolArgumentRetries = 0
      }
      if (
        toolSucceeded &&
        tool &&
        ['write', 'create', 'delete', 'command'].includes(tool.risk)
      ) {
        progressRevision += 1
      }
      if (toolSucceeded && (call.name === 'search_web' || call.name === 'fetch')) {
        webSearchUsed = true
      }
      if (isWebTool(call.name) && webInfrastructureFailed(result)) {
        // 网络通道故障时告知实际代理路径，是否继续重试由模型自行判断。
        send({
          requestId: request.requestId,
          type: 'status',
          title: '网页网络故障',
          content: `当前网络通道：${lastResolvedWebProxy}`
        })
      }
      messages.push({
        role: 'tool',
        content: toolResultForModel(call.name, result, toolResultBudget),
        tool_call_id: call.id
      })
      if (toolSucceeded && call.name === 'read_image' && pendingImageInput) {
        messages.push({
          role: 'user',
          content: `AI 视觉输入：${pendingImageInput.path}\n请直接识别画面、对白与用户关心的细节；不要把图片当作文本二进制读取。`,
          images: [pendingImageInput.dataUrl]
        })
        pendingImageInput = undefined
      }
      const toolCallFailed =
        result.startsWith('工具执行失败：') || result.startsWith('工具参数格式无效：')
      if (toolCallFailed) {
        const skippedCalls = completion.toolCalls.slice(callIndex + 1)
        let actuallySkippedCount = 0
        for (const skippedCall of skippedCalls) {
          const started = prefetchedExecutions.get(skippedCall.id)
          if (started) {
            // 只读并行预取已启动：回收真实结果而非“未执行”占位，读操作无副作用可安全保留。
            prefetchedExecutions.delete(skippedCall.id)
            const executed = await started
            messages.push({
              role: 'tool',
              content: toolResultForModel(skippedCall.name, executed.result, toolResultBudget),
              tool_call_id: skippedCall.id
            })
            const executedDescription = describeToolCall(
              skippedCall.name,
              toolPresentationArguments.get(skippedCall.id) ?? skippedCall.arguments,
              historyEnabled
            )
            const harvestedRange =
              skippedCall.name === 'read_file' ? actualReadRanges.get(skippedCall.id) : undefined
            send({
              requestId: request.requestId,
              type: 'tool',
              phase: 'result',
              ok: executed.toolSucceeded,
              toolCallId: skippedCall.id,
              title: `${executedDescription.title} · ${executed.toolSucceeded ? '成功' : '失败'}`,
              toolName: skippedCall.name,
              content: toolResultPreview(executed.result),
              ...(harvestedRange ? { lineRange: harvestedRange } : {})
            })
            continue
          }
          actuallySkippedCount += 1
          messages.push({
            role: 'tool',
            content:
              '本次工具未执行：同批次中前一个工具已经失败，程序已停止继续执行旧方案，等待模型读取失败原因后重新规划。',
            tool_call_id: skippedCall.id
          })
          const skippedDescription = describeToolCall(
            skippedCall.name,
            toolPresentationArguments.get(skippedCall.id) ?? skippedCall.arguments,
            historyEnabled
          )
          send({
            requestId: request.requestId,
            type: 'tool',
            phase: 'skipped',
            ok: false,
            toolCallId: skippedCall.id,
            title: `${skippedDescription.title} · 未执行`,
            toolName: skippedCall.name,
            content: '同批次前一个工具失败，已取消旧方案并交回模型重新判断'
          })
        }
        messages.push({
          role: 'user',
          content: [
            '工具失败运行时反馈：',
            result,
            actuallySkippedCount
              ? `同批次其余 ${actuallySkippedCount} 个工具调用均未执行。`
              : '',
            '请先读取并理解真实失败原因，再重新选择参数、补充读取最新文件内容或改用合适工具。禁止继续沿用本轮尚未执行的旧调用。'
          ]
            .filter(Boolean)
            .join('\n')
        })
        send({
          requestId: request.requestId,
          type: 'tool',
          phase: 'result',
          ok: false,
          toolCallId: call.id,
          title: `${description.title} · 失败`,
          toolName: call.name,
          content: toolResultPreview(result)
        })
        if (invalidToolArgumentRetries >= 3) {
          send({
            requestId: request.requestId,
            type: 'message',
            content:
              '模型连续三次生成无法安全恢复的工具参数 JSON，任务已停止。工具本身没有执行失败；请检查该模型的 Harmony 聊天模板或换用兼容模板后重试。'
          })
          send({
            requestId: request.requestId,
            type: 'done',
            title: '模型工具参数格式连续错误',
            changes: [...changes.values()],
            usage: visibleAgentUsage()
          })
          return
        }
        break
      }
      if (toolSucceeded && call.name === 'search_web') {
        messages.push({
          role: 'user',
          content: searchReturnedNoEvidence
            ? '<runtime_web_status evidence="empty">网络入口正常，但本次查询未获得可用证据，不属于网络故障。可拆分实体与事实后换用不同关键词重试，或回到本地资料继续。</runtime_web_status>'
            : `<runtime_web_status fetched_at="${currentTime}">search_web 已由程序真实执行成功。上一条 tool 消息是实时候选清单，不是页面正文；如需引用具体事实，请先对候选调用 fetch。禁止用训练截止日期质疑或覆盖工具结果。</runtime_web_status>`
        })
      }
      if (toolSucceeded && (tool?.risk === 'write' || tool?.risk === 'create')) {
        await appendPostEditReview(preview)
      }
      const successReadRange =
        call.name === 'read_file' ? actualReadRanges.get(call.id) : undefined
      const successEditRanges = toolSucceeded ? actualEditRanges.get(call.id) : undefined
      send({
        requestId: request.requestId,
        type: 'tool',
        phase: 'result',
        ok: toolSucceeded,
        toolCallId: call.id,
        title: `${description.title} · ${toolSucceeded ? '成功' : '失败'}`,
        toolName: call.name,
        content: toolResultPreview(result),
        ...(toolSucceeded && preview?.length ? { diffStats: summarizeDiffStats(preview) } : {}),
        ...(successReadRange ? { lineRange: successReadRange } : {}),
        ...(successEditRanges?.length ? { editRanges: successEditRanges } : {})
      })
      if (invalidToolArgumentRetries >= 3) {
        send({
          requestId: request.requestId,
          type: 'message',
          content:
            '模型连续三次生成无法安全恢复的工具参数 JSON，任务已停止。工具本身没有执行失败；请检查该模型的 Harmony 聊天模板或换用兼容模板后重试。'
        })
        send({
          requestId: request.requestId,
          type: 'done',
          title: '模型工具参数格式连续错误',
          changes: [...changes.values()],
          usage: visibleAgentUsage()
        })
        return
      }
    }
    await compactBeforeNextModelRequest()
  }

  throw new Error('任务已停止')
}
