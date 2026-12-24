import {
  Children,
  isValidElement,
  memo,
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from 'react'
import { createPortal } from 'react-dom'
import {
  AtSign,
  Bot,
  BrainCircuit,
  Check,
  ChevronDown,
  Circle,
  Clock3,
  Code2,
  Copy,
  Download,
  ExternalLink,
  File,
  FilePlus2,
  FolderOpen,
  GitCompareArrows,
  History,
  Image as ImageIcon,
  Link2,
  ListChecks,
  LoaderCircle,
  MessageSquareText,
  Paperclip,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Send,
  Search as SearchIcon,
  Settings2,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Square,
  SquareTerminal,
  Trash2,
  X
} from 'lucide-react'
import ReactMarkdown from 'react-markdown'
import { Virtuoso, type ListRange, type VirtuosoHandle } from 'react-virtuoso'
import rehypeHighlight from 'rehype-highlight'
import rehypeKatex from 'rehype-katex'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import 'highlight.js/styles/github-dark.css'
import 'katex/dist/katex.min.css'
import { openFileInEditor } from '../open-file'
import { confirmDialog } from './ConfirmDialog'
import { setChatScrollActive } from '../utils/chat-scroll-activity'

import { markComposerInputActive } from '../utils/composer-input-activity'
import { applyMessagePrefix } from '../utils/message-prefix'
import {
  CHAT_BOTTOM_RESUME_TOLERANCE_PX,
  CHAT_BOTTOM_TOLERANCE_PX,
  isScrollViewportAtBottom
} from '../utils/scroll-position'
import type {
  AgentApproval,
  ChatContextMessage,
  AgentExecutionBlock,
  AgentPermissionMode,
  ChatAttachment,
  ChatMessage,
  ComfyWorkflowInspection,
  ConversationMode,
  FileNode,
  ModelConfig,
  ModelOption,
  PublicReasoningOption,
  ReasoningEffort,
  ThinkingMode
} from '../../../shared/types'
import { formatTextAttachmentForModel } from '../../../shared/attachments'
import {
  inferThinkingCapability,
  isQwenModel,
  serverReasoningOptions,
  thinkingModelKey
} from '../../../shared/thinking'
import { onlineModelKey, shouldShowSavedModelFallback } from '../../../shared/model-options'
import { MacSelect } from './MacSelect'
import { markdownKatexOptions, normalizeMarkdownMath } from '../markdown'
import { useAppStore } from '../store'
import {
  enabledSkills as filterEnabledSkills,
  selectedEnabledSkills
} from '../utils/skill-selection'
import { countWords } from '../utils/text-count'

const uid = (): string => crypto.randomUUID()
const HISTORY_ARCHIVE_MESSAGE_LIMIT = 200
const HISTORY_ARCHIVE_CONTENT_LIMIT = 12000
// 连续上下文模式下随新消息一并重放的最近对话条数上限。
const RECENT_CONTEXT_MESSAGE_LIMIT = 40
const USER_MESSAGE_COLLAPSE_CHARACTERS = 720
const USER_MESSAGE_COLLAPSE_HEIGHT = 280
const LONG_PASTE_ATTACHMENT_THRESHOLD = 4_000
const MAX_MESSAGE_ATTACHMENTS = 12
type MentionEntry = {
  path: string
  root: string
  name: string
  label: string
}

type MessageAttachment = NonNullable<ChatMessage['attachments']>[number]

function flattenFiles(root: string, nodes: FileNode[], prefix = ''): MentionEntry[] {
  const result: MentionEntry[] = []
  const rootName = root.split(/[\\/]/).pop() || root
  for (const node of nodes) {
    const relative = prefix ? `${prefix}/${node.name}` : node.name
    if (node.kind === 'file') {
      result.push({
        path: node.path,
        root,
        name: node.name,
        label: `${rootName}/${relative}`
      })
    } else {
      result.push(...flattenFiles(root, node.children ?? [], relative))
    }
  }
  return result
}

function formatDuration(milliseconds: number): string {
  if (milliseconds < 1000) return `${milliseconds} 毫秒`
  const totalSeconds = Math.floor(milliseconds / 1000)
  if (totalSeconds < 60) {
    return `${(milliseconds / 1000).toFixed(milliseconds < 10000 ? 1 : 0)} 秒`
  }
  const seconds = totalSeconds % 60
  const totalMinutes = Math.floor(totalSeconds / 60)
  if (totalMinutes < 60) return `${totalMinutes} 分 ${seconds} 秒`
  const hours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  return `${hours} 时 ${minutes} 分 ${seconds} 秒`
}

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
    width: Math.max(
      safeMultiple,
      Math.round((widthRatio * scale) / safeMultiple) * safeMultiple
    ),
    height: Math.max(
      safeMultiple,
      Math.round((heightRatio * scale) / safeMultiple) * safeMultiple
    )
  }
}

function attachmentContextText(attachments?: MessageAttachment[]): string {
  if (!attachments?.length) return ''
  const parts = attachments.map((attachment) => {
    if (attachment.kind === 'text' && (attachment.text || attachment.path)) {
      return formatTextAttachmentForModel(attachment)
    }
    if (attachment.kind === 'image') {
      return `<attachment name="${attachment.name}" type="image">${
        attachment.data || attachment.thumbnail ? '图像数据已随本条消息传入' : '仅保留图片预览记录'
      }</attachment>`
    }
    return `<attachment name="${attachment.name}" type="${attachment.kind}">仅保留文件名，未读取正文</attachment>`
  })
  return `\n\n<message_attachments>\n${parts.join('\n')}\n</message_attachments>`
}

function attachmentImages(attachments?: MessageAttachment[]): string[] | undefined {
  const images =
    attachments
      ?.filter((attachment) => attachment.kind === 'image')
      .map((attachment) => attachment.data || attachment.thumbnail || '')
      .filter(Boolean) ?? []
  return images.length ? images : undefined
}

function buildContextMessage(
  message: ChatMessage,
  latestTaskMessageId?: string
): ChatContextMessage {
  const taskBlock =
    message.id === latestTaskMessageId
      ? message.agentBlocks?.find((block) => block.type === 'tasks')
      : undefined
  const taskContext =
    taskBlock?.type === 'tasks'
      ? `\n\n<task_state>\n${taskBlock.items
          .map((task) => `${task.status} | ${task.id} | ${task.content}`)
          .join('\n')}\n</task_state>`
      : ''
  const guidanceContext = (message.agentBlocks ?? [])
    .filter((block) => block.type === 'guidance')
    .map((block) => (block.type === 'guidance' ? block.content : ''))
    .filter(Boolean)
    .join('\n')
  return {
    role: message.role,
    content:
      message.content +
      attachmentContextText(message.attachments) +
      taskContext +
      (guidanceContext
        ? `\n\n<user_guidance_history>\n${guidanceContext}\n</user_guidance_history>`
        : '') +
      (message.stoppedByUser
        ? '\n\n<interaction_event type="user_stopped">用户主动终止了本轮生成或任务。后续回复必须把此操作视为会话历史事实，不得假装上一轮正常完成。</interaction_event>'
        : ''),
    images: message.role === 'user' ? attachmentImages(message.attachments) : undefined
  }
}

function buildArchivedHistoryMessage(message: ChatContextMessage): ChatContextMessage {
  return {
    role: message.role,
    content:
      message.content.length > HISTORY_ARCHIVE_CONTENT_LIMIT
        ? `${message.content.slice(0, HISTORY_ARCHIVE_CONTENT_LIMIT)}\n\n[历史记录已截断]`
        : message.content
  }
}

function splitContextHistory(
  messages: ChatContextMessage[],
  continuous = false
): { recent: ChatContextMessage[]; archive: ChatContextMessage[] } {
  const archive = messages
    .slice(-HISTORY_ARCHIVE_MESSAGE_LIMIT)
    .map(buildArchivedHistoryMessage)
  const recentSource = continuous ? messages.slice(-RECENT_CONTEXT_MESSAGE_LIMIT) : []
  const recent = recentSource.map((message, index) => ({
    ...buildArchivedHistoryMessage(message),
    // 绝对序号：窗口向后滑动时旧消息 index 不变，提示词前缀可逐位命中 KV 缓存。
    historyIndex: messages.length - recentSource.length + index + 1
  }))
  return { recent, archive }
}

function ResponseTimer({ message }: { message: ChatMessage }): React.JSX.Element | null {
  const [elapsedMilliseconds, setElapsedMilliseconds] = useState(() =>
    message.startedAt
      ? Math.max(0, (message.completedAt ?? Date.now()) - message.startedAt)
      : 0
  )
  useEffect(() => {
    if (!message.startedAt) {
      setElapsedMilliseconds(0)
      return
    }
    if (message.status !== 'streaming') {
      setElapsedMilliseconds(Math.max(0, (message.completedAt ?? Date.now()) - message.startedAt))
      return
    }

    const elapsedBeforeMount = Math.max(0, Date.now() - message.startedAt)
    const monotonicStartedAt = performance.now()
    const syncElapsed = (): void => {
      setElapsedMilliseconds(
        Math.max(0, elapsedBeforeMount + performance.now() - monotonicStartedAt)
      )
    }
    syncElapsed()
    const timer = window.setInterval(syncElapsed, 1000)
    return () => window.clearInterval(timer)
  }, [message.completedAt, message.startedAt, message.status])
  if (!message.startedAt) return null
  return (
    <span
      className={`response-timer ${message.status === 'streaming' ? 'running' : ''}`}
      title="从发送消息开始计算整轮任务耗时，包含模型装载、排队、上下文处理、工具执行与生成输出"
    >
      <Clock3 size={11} />
      {message.status === 'streaming' ? '已处理 ' : '用时 '}
      {formatDuration(elapsedMilliseconds)}
    </span>
  )
}

function AgentTimeline({ message }: { message: ChatMessage }): React.JSX.Element | null {
  if (!message.agentSteps?.length) return null
  return (
    <details className="agent-timeline" open={message.status === 'streaming'}>
      <summary>
        <span>执行流程 · {message.agentSteps.length} 步</span>
        <ChevronDown size={13} />
      </summary>
      <div className="agent-step-list">
        {message.agentSteps.map((step) => (
          <div className={`agent-step ${step.status}`} key={step.id}>
            <i>{step.status === 'done' ? <Check size={10} /> : null}</i>
            <div>
              <strong>{step.title}</strong>
              {step.detail && <span>{step.detail.slice(0, 220)}</span>}
            </div>
            {step.completedAt && (
              <small>{formatDuration(step.completedAt - step.startedAt)}</small>
            )}
          </div>
        ))}
      </div>
    </details>
  )
}

function reactNodeText(value: React.ReactNode): string {
  if (typeof value === 'string' || typeof value === 'number') return String(value)
  if (Array.isArray(value)) return value.map(reactNodeText).join('')
  if (isValidElement(value)) {
    return reactNodeText((value.props as { children?: React.ReactNode }).children)
  }
  return ''
}

const runnableLanguages = new Set([
  'javascript',
  'js',
  'node',
  'python',
  'py',
  'powershell',
  'ps1',
  'shell',
  'cmd',
  'bat',
  'bash',
  'sh'
])

function MarkdownPre({ children }: { children?: React.ReactNode }): React.JSX.Element {
  const root = useAppStore((state) => state.workspaceRoot)
  const [copied, setCopied] = useState(false)
  const [running, setRunning] = useState(false)
  const [result, setResult] = useState<{
    stdout: string
    stderr: string
    exitCode: number
    timedOut: boolean
  } | null>(null)
  const child = Children.toArray(children)[0]
  const className =
    isValidElement(child) && typeof child.props === 'object'
      ? String((child.props as { className?: string }).className ?? '')
      : ''
  const language = className.match(/language-([\w+-]+)/)?.[1]?.toLocaleLowerCase() ?? ''
  const code = reactNodeText(child).replace(/\n$/, '')
  const runnable = runnableLanguages.has(language)

  const copyCode = async (): Promise<void> => {
    await navigator.clipboard.writeText(code)
    setCopied(true)
    window.setTimeout(() => setCopied(false), 1200)
  }

  const runCode = async (): Promise<void> => {
    if (!runnable || running) return
    // 代码片段直接在工作区执行，先让用户确认目标语言与范围。
    if (!(await confirmDialog(`将在工作区执行该 ${language} 代码片段，确认？`))) return
    setRunning(true)
    setResult(null)
    try {
      setResult(await window.localAgent.code.run({ language, code, cwd: root }))
    } catch (error) {
      setResult({
        stdout: '',
        stderr: error instanceof Error ? error.message : String(error),
        exitCode: -1,
        timedOut: false
      })
    } finally {
      setRunning(false)
    }
  }

  return (
    <div className="markdown-code-block">
      <header>
        <span>{language || '代码'}</span>
        <div>
          {runnable && (
            <button onClick={() => void runCode()} disabled={running}>
              {running ? <LoaderCircle size={12} className="spin" /> : <Play size={12} />}
              {running ? '运行中' : '运行'}
            </button>
          )}
          <button onClick={() => void copyCode()}>
            {copied ? <Check size={12} /> : <Copy size={12} />}
            {copied ? '已复制' : '复制'}
          </button>
        </div>
      </header>
      <pre>{children}</pre>
      {result && (
        <div className={`code-run-result ${result.exitCode === 0 ? 'success' : 'error'}`}>
          <header>
            <span>
              {result.timedOut ? '运行超时' : `进程结束 · 退出码 ${result.exitCode}`}
            </span>
            <button onClick={() => setResult(null)}>
              <X size={11} /> 关闭
            </button>
          </header>
          {result.stdout && <pre>{result.stdout}</pre>}
          {result.stderr && <pre className="stderr">{result.stderr}</pre>}
        </div>
      )}
    </div>
  )
}

const MarkdownContent = memo(function MarkdownContent({
  content
}: {
  content: string
}): React.JSX.Element {
  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm, remarkMath]}
      rehypePlugins={[[rehypeKatex, markdownKatexOptions], rehypeHighlight]}
      components={{
        pre: MarkdownPre,
        a: ({ children, href, ...props }) => (
          <a
            {...props}
            href={href}
            target="_blank"
            rel="noreferrer"
            onClick={(event) => {
              if (!href) return
              event.preventDefault()
              void window.localAgent.app.openExternal(href)
            }}
          >
            {children}
          </a>
        )
      }}
    >
      {normalizeMarkdownMath(content)}
    </ReactMarkdown>
  )
})

function normalizeUserMessageMarkdown(content: string): string {
  const proseLanguages = new Set(['', 'text', 'txt', 'plaintext', '正文', '小说', '文本', '代码'])
  return content.replace(
    /(^|\n)```([^\n`]*)\n([\s\S]*?)\n```(?=\n|$)/g,
    (match, prefix: string, languageValue: string, body: string) => {
      const language = languageValue.trim().toLocaleLowerCase()
      if (!proseLanguages.has(language)) return match
      const hanCharacters = body.match(/[\u3400-\u9fff]/g)?.length ?? 0
      const looksLikeSourceCode =
        /(?:^|\n)\s*(?:const|let|var|function|class|interface|type|import|export|return|if|for|while|def|from|public|private|package)\b|[{};]\s*(?:\n|$)|<\/?[A-Za-z][^>]*>/m.test(
          body
        )
      if (hanCharacters < 12 || looksLikeSourceCode) return match
      return `${prefix}\n${body.trim()}\n`
    }
  )
}

function useThrottledText(content: string, streaming: boolean): string {
  const [displayContent, setDisplayContent] = useState(content)
  const lastRenderAtRef = useRef(0)

  useEffect(() => {
    if (!streaming) {
      setDisplayContent(content)
      lastRenderAtRef.current = performance.now()
      return
    }
    const elapsed = performance.now() - lastRenderAtRef.current
    const delay = Math.max(0, 260 - elapsed)
    const timer = window.setTimeout(() => {
      setDisplayContent((current) => (current === content ? current : content))
      lastRenderAtRef.current = performance.now()
    }, delay)
    return () => window.clearTimeout(timer)
  }, [content, streaming])

  return displayContent
}

function ThrottledMarkdownContent({
  content
}: {
  content: string
  streaming: boolean
}): React.JSX.Element {
  // App 层已对增量片段做 260ms 批处理；组件内不再叠加第二层节流，
  // 避免双重节流只增加渲染延迟。
  return <MarkdownContent content={content} />
}

function OperationStatusIcon({
  status
}: {
  status: Extract<AgentExecutionBlock, { type: 'operation' }>['status']
}): React.JSX.Element {
  if (status === 'running') return <LoaderCircle size={11} className="spin" />
  if (status === 'waiting') return <ShieldCheck size={11} />
  if (status === 'error') return <X size={11} />
  return <Check size={11} />
}

function taskStatusIcon({
  status,
  messageStatus
}: {
  status: 'pending' | 'in_progress' | 'completed'
  messageStatus?: ChatMessage['status']
}): React.JSX.Element {
  if (status === 'completed') return <Check size={12} />
  if (status === 'in_progress' && messageStatus === 'streaming') {
    return <LoaderCircle size={12} className="spin" />
  }
  return <Square size={11} />
}

function FloatingTaskProgress({
  block,
  messageStatus
}: {
  block: Extract<AgentExecutionBlock, { type: 'tasks' }>
  messageStatus?: ChatMessage['status']
}): React.JSX.Element {
  const total = Math.max(1, block.items.length)
  const completed = block.items.filter((item) => item.status === 'completed').length
  const progress = Math.round((completed / total) * 100)
  const running =
    messageStatus === 'streaming' && block.items.some((item) => item.status === 'in_progress')
  const circumference = 2 * Math.PI * 18
  return (
    <div className={`floating-task-progress ${running ? 'running' : ''}`}>
      <button
        className="task-progress-orb"
        type="button"
        aria-label={`任务进度 ${completed}/${total}`}
      >
        <svg viewBox="0 0 44 44" aria-hidden="true">
          <circle className="track" cx="22" cy="22" r="18" />
          <circle
            className="value"
            cx="22"
            cy="22"
            r="18"
            style={{
              strokeDasharray: circumference,
              strokeDashoffset: circumference * (1 - progress / 100)
            }}
          />
        </svg>
        <span>{completed}/{total}</span>
      </button>
      <section className="task-progress-popover">
        <header>
          <strong>任务进度</strong>
          <span>{progress}%</span>
        </header>
        <div>
          {block.items.map((item) => (
            <article className={item.status} key={item.id}>
              <i>{taskStatusIcon({ status: item.status, messageStatus })}</i>
              <span>{item.content}</span>
            </article>
          ))}
        </div>
      </section>
    </div>
  )
}

function AssistantResponseBlock({
  content,
  footerExtra,
  streaming = false
}: {
  content: string
  footerExtra?: React.ReactNode
  streaming?: boolean
}): React.JSX.Element {
  return (
    <section className="assistant-content-wrap agent-response-block">
      <ThrottledMarkdownContent content={content} streaming={streaming} />
      <footer className="message-result-actions response-actions">
        {footerExtra}
        <button
          className="result-icon-button"
          onClick={() => void navigator.clipboard.writeText(content)}
          title="复制正文"
        >
          <Copy size={13} />
        </button>
      </footer>
    </section>
  )
}

function formatThinkingMarkdown(value: string): string {
  return value
    .replace(/\r\n?/g, '\n')
    .replace(/<\/?(?:think|thinking|thought|analysis|reasoning)\b[^>]*>/gi, '')
    .trim()
    .replace(/([^\n])\s+(\*\*[^*\n]{1,80}\*\*:)/g, '$1\n\n$2')
    .replace(/([^\n])\s+(\d+\.\s+\*\*[^*\n]+?\*\*)/g, '$1\n\n$2')
    .replace(/([^\n])\s+(-\s+\*\*[^*\n]+?\*\*)/g, '$1\n$2')
}

function splitThinkingContent(content: string): string[] {
  const minimumSegmentLength = 2_800
  const targetSegmentLength = 3_600
  const maximumSegmentLength = 4_600
  if (content.length <= maximumSegmentLength) return [content]

  const segments: string[] = []
  let start = 0
  while (content.length - start > maximumSegmentLength) {
    const target = start + targetSegmentLength
    let end = content.lastIndexOf('\n\n', target)
    if (end < start + minimumSegmentLength) {
      const forward = content.indexOf('\n\n', target)
      end = forward >= 0 && forward <= start + maximumSegmentLength ? forward : target
    }
    if (end <= start) end = target
    else end += 2
    segments.push(content.slice(start, end))
    start = end
  }
  if (start < content.length) segments.push(content.slice(start))
  return segments
}

const ThinkingMarkdownSegment = memo(function ThinkingMarkdownSegment({
  content
}: {
  content: string
}): React.JSX.Element {
  return (
    <div className="thinking-markdown-segment">
      <MarkdownContent content={formatThinkingMarkdown(content)} />
    </div>
  )
})

function CollapsibleStep({
  className,
  initiallyOpen = false,
  openWhen = false,
  closeWhen = false,
  children
}: {
  className: string
  initiallyOpen?: boolean
  openWhen?: boolean
  closeWhen?: boolean
  children: React.ReactNode | ((open: boolean) => React.ReactNode)
}): React.JSX.Element {
  const [open, setOpen] = useState(initiallyOpen)

  useEffect(() => {
    if (openWhen) setOpen(true)
  }, [openWhen])

  // closeWhen 翻真时自动收起；只在翻转瞬间触发，用户手动重开不会被反复压回。
  useEffect(() => {
    if (closeWhen) setOpen(false)
  }, [closeWhen])

  return (
    <details
      className={className}
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      {typeof children === 'function' ? children(open) : children}
    </details>
  )
}

function StreamingThinkingContent({
  content
}: {
  content: string
  streaming: boolean
}): React.JSX.Element {
  // 不再叠加组件层节流：文本更新频率由 App 层批处理控制。
  const segments = useMemo(() => splitThinkingContent(content), [content])

  // 思考过程不做虚拟滚动：固定高度容器 + 双轴滚动条会在流式输出时频繁出现
  // 水平滚动条。改为普通自适应渲染，由外层消息列表统一负责纵向滚动。
  return (
    <div className="thinking-markdown">
      {segments.map((segment, index) => (
        <ThinkingMarkdownSegment
          content={segment}
          key={`${index}-${index < segments.length - 1 ? segment.length : 'tail'}`}
        />
      ))}
    </div>
  )
}

const OPERATION_VERB_LABELS: Record<string, string> = {
  read_file: '读取',
  write_file: '写入',
  edit_file: '编辑',
  find_path: '查找路径',
  normalize_chinese_quotes: '整理引号',
  list_directory: '列出目录',
  grep: '搜索',
  file_info: '查看信息',
  create_directory: '创建目录',
  delete_path: '删除',
  move_path: '移动',
  copy_path: '复制',
  terminal: '执行命令',
  search_web: '搜索网页',
  fetch: '读取网页',
  update_tasks: '同步任务',
  // 旧会话历史里的工具名仍需要中文标签
  create_file: '创建',
  replace_lines: '替换行',
  multi_edit: '多处编辑',
  insert_lines: '插入',
  list_files: '列出目录',
  run_command: '执行命令',
  fetch_webpage: '读取网页'
}

// 写类工具实际改动的行区间标签；段数过多时只列前 4 段并给出总数。
function formatEditRangeLabel(ranges: Array<{ start: number; end: number }>): string {
  const visible = ranges
    .slice(0, 4)
    .map((range) => (range.end > range.start ? `${range.start}-${range.end}` : `${range.start}`))
  return `${visible.join('、')}${ranges.length > 4 ? ` 等${ranges.length}段` : ''}`
}

const FILE_OPEN_TOOLS = new Set([
  'read_file',
  'write_file',
  'edit_file',
  'normalize_chinese_quotes',
  'file_info',
  // 旧会话历史里的写类工具名
  'create_file',
  'replace_lines',
  'multi_edit',
  'insert_lines'
])

type AgentStepBlockProps = {
  block: AgentExecutionBlock
  messageStatus?: ChatMessage['status']
  responseFooterExtra?: React.ReactNode
  lastResponseBlockId?: string
  pendingApproval?: AgentApproval | null
  approvalBlocked?: boolean
  workspaceRoot?: string
  onResolveApproval?: (approved: boolean) => void
  onPreviewImage: (image: { src: string; name: string }) => void
  onImageContextMenu: (
    event: React.MouseEvent,
    image: MessageAttachment
  ) => void
}

const AgentStepBlock = memo(function AgentStepBlock({
  block,
  messageStatus,
  responseFooterExtra,
  lastResponseBlockId,
  pendingApproval = null,
  approvalBlocked = false,
  workspaceRoot: workspaceRootProp = '',
  onResolveApproval,
  onPreviewImage,
  onImageContextMenu
}: AgentStepBlockProps): React.JSX.Element | null {
  const running = messageStatus === 'streaming'
  const storeWorkspaceRoot = useAppStore((state) => state.workspaceRoot)
  const workspaceRoot = workspaceRootProp || storeWorkspaceRoot
  if (block.type === 'operation') {
    const title = block.title || block.toolName || '执行操作'
    const rawPath = block.path ?? ''
    const verbLabel = OPERATION_VERB_LABELS[block.toolName ?? '']
    const rootPrefix = workspaceRoot.replace(/[\\\/]+$/, '')
    const normalizedPath = rawPath.split('/').join('\\')
    const absolutePath = !rawPath
      ? ''
      : /^[a-zA-Z]:[\\/]/.test(normalizedPath) || normalizedPath.startsWith('\\')
        ? normalizedPath
        : rootPrefix
          ? `${rootPrefix}\\${normalizedPath}`
          : ''
    const isVirtualSource = rawPath.startsWith('@')
    const isFileTool = FILE_OPEN_TOOLS.has(block.toolName ?? '')
    const canOpenFile = isFileTool && !isVirtualSource && Boolean(absolutePath)
    const displayPath = (() => {
      if (!rawPath) return ''
      if (rootPrefix && normalizedPath.startsWith(`${rootPrefix}\\`)) {
        return normalizedPath.slice(rootPrefix.length + 1).split('\\').join('/')
      }
      return rawPath.split('\\').join('/')
    })()
    const lineSuffix = block.editRanges?.length
      ? `:${formatEditRangeLabel(block.editRanges)}`
      : block.line
        ? block.lineEnd && block.lineEnd > block.line
          ? `:${block.line}-${block.lineEnd}`
          : `:${block.line}`
        : ''
    const lineTotalNote = block.lineTotal ? `（共 ${block.lineTotal.toLocaleString()} 行）` : ''
    const pendingDeleteApproval = Boolean(
      pendingApproval &&
      block.approvalId === pendingApproval.approvalId &&
      pendingApproval.risk === 'delete'
    )
    const runningCommand = block.toolName === 'terminal' && block.status === 'running'
    return (
      <CollapsibleStep
        className={`agent-step-card operation ${block.status}`}
        initiallyOpen={pendingDeleteApproval || runningCommand}
        openWhen={pendingDeleteApproval || runningCommand}
      >
        {(open) => (
          <>
            <summary>
              <i>
                <OperationStatusIcon status={block.status} />
              </i>
              {isFileTool && rawPath ? (
                <span className="operation-label">
                  <span className="operation-verb">{verbLabel || block.toolName}</span>
                  {canOpenFile ? (
                    <button
                      type="button"
                      className="operation-path"
                      title={`${absolutePath}${lineSuffix}${lineTotalNote}\n点击在编辑器中打开`}
                      onClick={(event) => {
                        event.preventDefault()
                        event.stopPropagation()
                        void openFileInEditor(absolutePath, block.line, block.lineEnd)
                      }}
                    >
                      {displayPath}
                      {lineSuffix}
                    </button>
                  ) : (
                    <span className="operation-path plain">{displayPath}{lineSuffix}</span>
                  )}
                </span>
              ) : (
                <span>{title}</span>
              )}
              {pendingDeleteApproval && (
                <span className="operation-delete-badge" title="删除操作待确认">
                  <Trash2 size={10} />
                  待确认
                </span>
              )}
              {block.completedAt && <small>{formatDuration(block.completedAt - block.startedAt)}</small>}
              {block.diffStats && (
                <span
                  className="operation-diff-stats"
                  title={`本次写入：+${block.diffStats.added} 行 / −${block.diffStats.removed} 行`}
                >
                  <span className="added">+{block.diffStats.added}</span>
                  <span className="removed">−{block.diffStats.removed}</span>
                </span>
              )}
              {(block.detail || block.output) && (
                <button
                  type="button"
                  className="ghost-copy-icon operation-copy"
                  title={block.toolName === 'terminal' ? '复制完整命令与输出' : '复制工具结果'}
                  aria-label={block.toolName === 'terminal' ? '复制完整命令与输出' : '复制工具结果'}
                  onClick={(event) => {
                    event.preventDefault()
                    event.stopPropagation()
                    void navigator.clipboard.writeText(
                      `${block.command || title}\n\n${block.output || block.detail || ''}`.trim()
                    )
                  }}
                >
                  <Copy size={13} />
                </button>
              )}
              <ChevronDown size={13} />
            </summary>
            {open &&
              (block.toolName === 'terminal' ? (
                <div className="agent-command-terminal" role="region" aria-label="命令运行过程">
                  <div className="agent-command-line">
                    <span aria-hidden="true">$</span>
                    <code>{block.command || block.detail || title}</code>
                  </div>
                  <pre className={block.status === 'error' ? 'stderr' : undefined}>
                    {block.output || (block.status === 'running' ? '等待进程输出…' : block.detail || '')}
                    {block.status === 'running' && <i className="agent-command-cursor" aria-hidden="true" />}
                  </pre>
                </div>
              ) : block.detail ? (
                <div className="agent-step-detail">{block.detail}</div>
              ) : null)}
            {/* 审批内嵌在对应操作块中：与 AI 回复流同一位置、同一风格，
                不再浮到输入框上方。 */}
            {pendingApproval && block.approvalId === pendingApproval.approvalId && (
              <InlineApprovalCard
                approval={pendingApproval}
                blocked={approvalBlocked}
                workspaceRoot={workspaceRoot}
                onResolve={(value) => onResolveApproval?.(value)}
              />
            )}
          </>
        )}
      </CollapsibleStep>
    )
  }
  if (block.type === 'tasks') {
    if (!block.items.length) return null
    const completedCount = block.items.filter((item) => item.status === 'completed').length
    return (
      <CollapsibleStep className="agent-step-card tasks" initiallyOpen>
        <summary>
          <i>
            <ListChecks size={12} />
          </i>
          <span>任务清单</span>
          <small>
            {completedCount}/{block.items.length}
          </small>
          <ChevronDown size={13} />
        </summary>
        <div className="agent-tasks-list">
          {block.items.map((item) => (
            <div className={`agent-task-row ${item.status}`} key={item.id}>
              <i>
                {item.status === 'completed' ? (
                  <Check size={12} />
                ) : item.status === 'in_progress' ? (
                  <LoaderCircle size={12} className={running ? 'spin' : undefined} />
                ) : (
                  <Circle size={11} />
                )}
              </i>
              <span>{item.content}</span>
            </div>
          ))}
        </div>
      </CollapsibleStep>
    )
  }
  if (block.type === 'response') {
    if (!block.content.trim()) return null
    return (
      <AssistantResponseBlock
        content={block.content}
        streaming={running && block.id === lastResponseBlockId}
        footerExtra={block.id === lastResponseBlockId ? responseFooterExtra : undefined}
      />
    )
  }
  if (block.type === 'image') {
    return (
      <section className="generated-image-block">
        <header>
          <span><ImageIcon size={13} /> {block.title || '生成图片'}</span>
          <small>{block.images.length} 张</small>
        </header>
        {block.prompt && (
          <div className="generated-image-prompt">
            <code>{block.prompt}</code>
            <button
              type="button"
              className="ghost-copy-icon"
              title="复制 Prompt"
              aria-label="复制 Prompt"
              onClick={(event) => {
                event.preventDefault()
                event.stopPropagation()
                void navigator.clipboard.writeText(block.prompt!)
              }}
            >
              <Copy size={12} />
            </button>
          </div>
        )}
        <div className="generated-image-grid">
          {block.images.map((image, index) => {
            const source = image.data || image.thumbnail || ''
            if (!source) return null
            return (
              <button
                key={`${image.name}-${index}`}
                className="generated-image-item"
                onClick={() => onPreviewImage({ src: source, name: image.name })}
                onContextMenu={(event) => onImageContextMenu(event, image)}
                title="点击查看大图，右键打开更多操作"
              >
                <img src={image.thumbnail || source} alt={image.name} />
                <span>{image.name}</span>
              </button>
            )
          })}
        </div>
      </section>
    )
  }
  if (block.type === 'guidance') {
    return (
      <CollapsibleStep className="agent-step-card guidance">
        <summary>
          <i>
            <MessageSquareText size={12} />
          </i>
          <span>你的补充</span>
          <button
            className="ghost-copy-icon"
            onClick={(event) => {
              event.preventDefault()
              event.stopPropagation()
              void navigator.clipboard.writeText(block.content)
            }}
            title="复制补充"
          >
            <Copy size={12} />
          </button>
          <ChevronDown size={13} />
        </summary>
        <div className="thinking-markdown">
          <MarkdownContent content={formatThinkingMarkdown(block.content)} />
        </div>
      </CollapsibleStep>
    )
  }
  if (block.type === 'thinking') {
    const thinking = messageStatus === 'streaming' && block.status !== 'done'
    return (
      <CollapsibleStep className="agent-step-card thinking" initiallyOpen={thinking} closeWhen={!thinking}>
        <summary>
          <i>
            {thinking ? <LoaderCircle size={12} className="spin" /> : <Check size={12} />}
          </i>
          <span>思考</span>
          <button
            className="ghost-copy-icon"
            onClick={(event) => {
              event.preventDefault()
              event.stopPropagation()
              void navigator.clipboard.writeText(block.content)
            }}
            title="复制思考"
          >
            <Copy size={12} />
          </button>
          <ChevronDown size={13} />
        </summary>
        <StreamingThinkingContent content={block.content} streaming={thinking} />
      </CollapsibleStep>
    )
  }
  return null
}, (previous, next) =>
  previous.block === next.block &&
  previous.messageStatus === next.messageStatus &&
  previous.lastResponseBlockId === next.lastResponseBlockId &&
  previous.pendingApproval === next.pendingApproval &&
  previous.approvalBlocked === next.approvalBlocked &&
  (previous.block.type !== 'response' || previous.responseFooterExtra === next.responseFooterExtra)
)

function AgentExecutionStream({
  blocks,
  messageStatus,
  responseFooterExtra,
  pendingApproval = null,
  approvalBlocked = false,
  workspaceRoot = '',
  onResolveApproval,
  onPreviewImage,
  onImageContextMenu
}: {
  blocks: AgentExecutionBlock[]
  messageStatus?: ChatMessage['status']
  responseFooterExtra?: React.ReactNode
  pendingApproval?: AgentApproval | null
  approvalBlocked?: boolean
  workspaceRoot?: string
  onResolveApproval?: (approved: boolean) => void
  onPreviewImage: (image: { src: string; name: string }) => void
  onImageContextMenu: (
    event: React.MouseEvent,
    image: MessageAttachment
  ) => void
}): React.JSX.Element {
  const lastResponseBlockId = [...blocks]
    .reverse()
    .find((block) => block.type === 'response' && Boolean(block.content.trim()))?.id
  // 巨型消息性能折叠：历史轮次超过 30 块时，只展开尾部 24 块，
  // 前部聚合为可展开的摘要区；审批块与任务清单永不折叠。
  const keepAlwaysVisible = new Set(
    blocks
      .filter(
        (block) =>
          block.type === 'tasks' ||
          (block.type === 'operation' && Boolean(block.approvalId))
      )
      .map((block) => block.id)
  )
  const foldCandidates = blocks.filter((block) => !keepAlwaysVisible.has(block.id))
  const foldableCount =
    messageStatus !== 'streaming' && blocks.length > 30
      ? Math.max(0, foldCandidates.length - 24)
      : 0
  const foldedIds = new Set(
    foldCandidates.slice(0, foldableCount).map((block) => block.id)
  )
  // 折叠区展开状态受控：展开后摘要文案要从「已折叠」改成「收起」。
  const [foldOpen, setFoldOpen] = useState(false)
  const renderBlock = (block: AgentExecutionBlock): React.JSX.Element => (
    <AgentStepBlock
      block={block}
      key={block.id}
      messageStatus={messageStatus}
      responseFooterExtra={responseFooterExtra}
      lastResponseBlockId={lastResponseBlockId}
      pendingApproval={pendingApproval}
      approvalBlocked={approvalBlocked}
      workspaceRoot={workspaceRoot}
      onResolveApproval={onResolveApproval}
      onPreviewImage={onPreviewImage}
      onImageContextMenu={onImageContextMenu}
    />
  )
  return (
    <div className="agent-execution-stream">
      {foldedIds.size > 0 && (
        <details
          className="agent-step-fold"
          open={foldOpen}
          onToggle={(event) => setFoldOpen(event.currentTarget.open)}
        >
          <summary>
            <ChevronDown size={13} />
            <span>
              {foldOpen
                ? `收起更早的 ${foldedIds.size} 个步骤`
                : `更早的 ${foldedIds.size} 个步骤已折叠`}
            </span>
          </summary>
          {blocks
            .filter((block) => foldedIds.has(block.id))
            .map((block) => renderBlock(block))}
        </details>
      )}
      {blocks.filter((block) => !foldedIds.has(block.id)).map((block) => renderBlock(block))}
    </div>
  )
}

function ThinkingPreview({ message }: { message: ChatMessage }): React.JSX.Element {
  const meta = message.meta?.trim() ?? ''
  // 复用现有思考模块（agent-step-card thinking）的无边框样式，
  // 避免首帧占位出现矩形卡片边框。
  return (
    <details className="agent-step-card thinking" open>
      <summary>
        <i>
          <LoaderCircle size={12} className="spin" />
        </i>
        <span>思考</span>
      </summary>
      <p>{meta || '等待模型自己决定下一步'}</p>
    </details>
  )
}

function AssistantMessageMetaActions({
  message,
  onReview,
  onRetry
}: {
  message: ChatMessage
  onReview: (checkpointId: string) => void
  onRetry: () => void
}): React.JSX.Element {
  const exactUsage = message.usage && !message.usage.estimated ? message.usage : null
  const usageUnavailable =
    message.status !== 'streaming' && !exactUsage
  const usageText = exactUsage
    ? `输入 ${exactUsage.promptTokens.toLocaleString()} · 缓存命中 ${(exactUsage.cachedPromptTokens ?? 0).toLocaleString()} · 输出 ${exactUsage.completionTokens.toLocaleString()} · 合计 ${exactUsage.totalTokens.toLocaleString()} Token${exactUsage.tokensPerSecond ? ` · 解码 ${exactUsage.tokensPerSecond.toFixed(2)} Tok/s` : ''}${exactUsage.prefillTokensPerSecond ? ` · 预填充 ${exactUsage.prefillTokensPerSecond.toFixed(0)} Tok/s` : ''}`
    : ''

  return (
    <>
      {exactUsage && (
        <span
          className="token-usage"
          title={usageText}
        >
          {usageText}
        </span>
      )}
      {usageUnavailable && (
        <span
          className="token-usage unavailable"
          title="当前模型服务未在本轮响应中返回真实 Token 用量"
        >
          Token 未返回
        </span>
      )}
      <ResponseTimer message={message} />
      {message.status === 'error' && (
        <button onClick={onRetry}>
          <RotateCcw size={12} /> 重试任务
        </button>
      )}
      {message.checkpointId && (
        <button
          className="result-icon-button"
          onClick={() => onReview(message.checkpointId!)}
          title="查看行级 Diff"
          aria-label="查看行级 Diff"
        >
          <GitCompareArrows size={13} />
        </button>
      )}
    </>
  )
}

function isLocalInferenceModel(baseUrl: string): boolean {
  // 本地推理服务端口并不固定（LM Studio 默认 1234、llama.cpp 常用 8080、也可自定义端口），
  // 因此只要是回环地址就允许实时回读上下文大小，避免缓存值一直停留在选模型那一刻。
  try {
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(baseUrl)
      ? baseUrl
      : `http://${baseUrl}`
    const host = new URL(withScheme).hostname.toLocaleLowerCase().replace(/^\[|\]$/g, '')
    return host === 'localhost' || host === '::1' || host.startsWith('127.')
  } catch {
    return false
  }
}

function ContextRing({
  used,
  limit,
  compacting = false,
  estimated = false
}: {
  used: number
  limit: number
  compacting?: boolean
  estimated?: boolean
}): React.JSX.Element {
  const ratio = Math.min(1, Math.max(0, used / limit))
  const percent = Math.round(ratio * 100)
  const size = 26
  const stroke = 3
  const radius = (size - stroke) / 2
  const circumference = 2 * Math.PI * radius
  return (
    <span
      className={`context-ring ${percent >= 95 ? 'danger' : percent >= 80 ? 'warn' : ''} ${
        compacting ? 'compacting' : ''
      }`}
    >
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden="true">
        <circle
          className="context-ring-track"
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="none"
          strokeWidth={stroke}
        />
        <circle
          className="context-ring-arc"
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="none"
          strokeWidth={stroke}
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={circumference * (1 - ratio)}
          transform={`rotate(-90 ${size / 2} ${size / 2})`}
        />
      </svg>
      <span className="context-ring-value">{percent}</span>
      <span className="context-ring-tip" role="tooltip">
        <strong>上下文占用 {percent}%{estimated ? '（估算）' : ''}</strong>
        {compacting && <span className="context-ring-compacting">正在整理上下文…</span>}
        <span>{estimated ? '≈' : ''}已用 {used.toLocaleString()} Token</span>
        <span>总量 {limit.toLocaleString()} Token（{Math.round(limit / 1024)}K）</span>
      </span>
    </span>
  )
}

type MessageCardProps = {
  message: ChatMessage
  onReview: (checkpointId: string) => void
  onRetry: () => void
  userContentExpanded: boolean
  onToggleUserContent: () => void
  pendingApproval?: AgentApproval | null
  approvalBlocked?: boolean
  workspaceRoot?: string
  onResolveApproval?: (approved: boolean) => void
  onPreviewImage: (image: { src: string; name: string }) => void
  onImageContextMenu: (
    event: React.MouseEvent,
    image: MessageAttachment
  ) => void
}

function completeAssistantTranscript(message: ChatMessage): string {
  const sections: string[] = []
  let responseIncluded = false
  for (const block of message.agentBlocks ?? []) {
    if (block.type === 'thinking') {
      sections.push(`【思考】\n${block.content}`)
      continue
    }
    if (block.type === 'operation') {
      sections.push(
        [`【操作】${block.title}`, block.detail || '', `状态：${block.status}`]
          .filter(Boolean)
          .join('\n')
      )
      continue
    }
    if (block.type === 'tasks') {
      sections.push(
        `【任务清单】\n${block.items
          .map((item) => `- [${item.status}] ${item.content}`)
          .join('\n')}`
      )
      continue
    }
    if (block.type === 'guidance') {
      sections.push(`【用户补充】\n${block.content}`)
      continue
    }
    if (block.type === 'response') {
      if (block.content.trim()) {
        sections.push(`【回复】\n${block.content}`)
        responseIncluded = true
      }
      continue
    }
    if (block.type === 'image') {
      sections.push(`【生成图片】\n${block.images.map((image) => image.name).join('\n')}`)
    }
  }
  if (!responseIncluded && message.content.trim()) {
    sections.push(`【回复】\n${message.content}`)
  }
  return sections.join('\n\n').trim()
}

const MessageCard = memo(function MessageCard({
  message,
  onReview,
  onRetry,
  userContentExpanded,
  onToggleUserContent,
  pendingApproval = null,
  approvalBlocked = false,
  workspaceRoot = '',
  onResolveApproval,
  onPreviewImage,
  onImageContextMenu
}: MessageCardProps): React.JSX.Element {
  const isUser = message.role === 'user'
  const userContentRef = useRef<HTMLDivElement>(null)
  const [userMessageCopied, setUserMessageCopied] = useState(false)
  const likelyLongUserMessage =
    isUser &&
    (message.content.length > USER_MESSAGE_COLLAPSE_CHARACTERS ||
      message.content.split(/\r?\n/).length > 12)
  const [userContentCollapsible, setUserContentCollapsible] = useState(likelyLongUserMessage)
  const userDisplayContent = useMemo(
    () => (isUser ? normalizeUserMessageMarkdown(message.content) : message.content),
    [isUser, message.content]
  )
  const executionBlocks = !isUser ? (message.agentBlocks ?? []) : []
  const hasExecutionBlocks = executionBlocks.length > 0
  const hasResponseBlocks = executionBlocks.some(
    (block) => block.type === 'response' && Boolean(block.content.trim())
  )
  const assistantMetaActions = !isUser ? (
    <AssistantMessageMetaActions
      message={message}
      onReview={onReview}
      onRetry={onRetry}
    />
  ) : null
  const showMeta = Boolean(
    message.meta &&
      (isUser || !hasExecutionBlocks) &&
      !(message.status === 'streaming' && !message.content)
  )
  useEffect(() => {
    setUserContentCollapsible(likelyLongUserMessage)
  }, [message.id, likelyLongUserMessage])
  useLayoutEffect(() => {
    if (!isUser || !message.content.trim()) return
    const element = userContentRef.current
    if (!element) return
    const measure = (): void => {
      setUserContentCollapsible(
        likelyLongUserMessage || element.scrollHeight > USER_MESSAGE_COLLAPSE_HEIGHT
      )
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [isUser, likelyLongUserMessage, message.content])
  const userContentCollapsed = userContentCollapsible && !userContentExpanded
  return (
    <article className={`message-card ${isUser ? 'user' : 'assistant'}`}>
      <div className="message-avatar">
        {isUser ? <MessageSquareText size={16} /> : <Bot size={16} />}
      </div>
      <div className="message-body">
        <div className="message-role">
          <span>{isUser ? '你' : 'Lyra'}</span>
          {isUser ? (
            <button
              className="message-complete-copy user-message-copy"
              type="button"
              onClick={() => {
                void navigator.clipboard.writeText(message.content).then(() => {
                  setUserMessageCopied(true)
                  window.setTimeout(() => setUserMessageCopied(false), 1200)
                })
              }}
              title={userMessageCopied ? '已复制用户消息' : '复制用户消息'}
              aria-label="复制用户消息"
            >
              {userMessageCopied ? <Check size={13} /> : <Copy size={13} />}
            </button>
          ) : (
            <button
              className="message-complete-copy"
              onClick={() =>
                void navigator.clipboard.writeText(completeAssistantTranscript(message))
              }
              title="复制本轮完整思考、工具操作与回复"
              aria-label="复制本轮完整过程"
            >
              <Copy size={13} />
            </button>
          )}
        </div>
        {showMeta && <div className="message-meta">{message.meta}</div>}
        {!hasExecutionBlocks && <AgentTimeline message={message} />}
        {isUser && message.attachments?.length ? (
          <div className="message-attachments">
            {message.attachments.map((attachment, index) => (
              attachment.kind === 'image' && attachment.thumbnail ? (
                <button
                  className="message-image-thumbnail"
                  key={`${attachment.name}-${index}`}
                  onClick={() =>
                    onPreviewImage({
                      src: attachment.data || attachment.thumbnail!,
                      name: attachment.name
                    })
                  }
                  title={`查看大图：${attachment.name}`}
                >
                  <img src={attachment.thumbnail} alt={attachment.name} />
                  <span>{attachment.name}</span>
                </button>
              ) : (
                <span key={`${attachment.name}-${index}`}>
                  {attachment.kind === 'image' ? <ImageIcon size={12} /> : <File size={12} />}
                  {attachment.name}
                </span>
              )
            ))}
          </div>
        ) : null}
        {hasExecutionBlocks && (
          <AgentExecutionStream
            blocks={executionBlocks}
            messageStatus={message.status}
            pendingApproval={pendingApproval}
            approvalBlocked={approvalBlocked}
            workspaceRoot={workspaceRoot}
            onResolveApproval={onResolveApproval}
            onPreviewImage={onPreviewImage}
            onImageContextMenu={onImageContextMenu}
          />
        )}
        {!isUser &&
        !executionBlocks.some((block) => block.type === 'image') &&
        message.attachments?.length ? (
          <div className="message-attachments legacy-generated-images">
            {message.attachments.map((attachment, index) => {
              const source = attachment.data || attachment.thumbnail || ''
              return attachment.kind === 'image' && source ? (
                <button
                  className="generated-image-item"
                  key={`${attachment.name}-${index}`}
                  onClick={() => onPreviewImage({ src: source, name: attachment.name })}
                  onContextMenu={(event) => onImageContextMenu(event, attachment)}
                >
                  <img src={attachment.thumbnail || source} alt={attachment.name} />
                  <span>{attachment.name}</span>
                </button>
              ) : null
            })}
          </div>
        ) : null}
        {message.content.trim() && (isUser || !hasResponseBlocks) ? (
          isUser ? (
            <div
              ref={userContentRef}
              className={`assistant-content-wrap user-message-content ${
                userContentCollapsed ? 'collapsed' : ''
              }`}
            >
              <MarkdownContent content={userDisplayContent} />
            </div>
          ) : (
            <AssistantResponseBlock
              content={message.content}
              streaming={message.status === 'streaming'}
            />
          )
        ) : !hasExecutionBlocks && message.status === 'streaming' ? (
          <ThinkingPreview message={message} />
        ) : null}
        {isUser && userContentCollapsible && message.content.trim() ? (
          <button
            className="user-message-collapse-toggle"
            type="button"
            aria-expanded={userContentExpanded}
            onClick={onToggleUserContent}
          >
            <ChevronDown className={userContentExpanded ? 'expanded' : ''} size={13} />
            {userContentExpanded
              ? '收起消息'
              : `展开全文 · ${countWords(message.content).toLocaleString()} 字`}
          </button>
        ) : null}
        {message.status === 'error' && <div className="inline-error">请求失败</div>}
        {!isUser && (
          <div className="message-result-actions assistant-message-footer">
            {assistantMetaActions}
          </div>
        )}
      </div>
    </article>
  )
}, (previous, next) =>
  previous.message === next.message &&
  previous.userContentExpanded === next.userContentExpanded &&
  previous.pendingApproval === next.pendingApproval &&
  previous.approvalBlocked === next.approvalBlocked
)

function InlineApprovalCard({
  approval,
  blocked,
  workspaceRoot,
  onResolve
}: {
  approval: AgentApproval
  blocked: boolean
  workspaceRoot: string
  onResolve: (approved: boolean) => void
}): React.JSX.Element {
  const command = typeof approval.toolArgs.command === 'string' ? approval.toolArgs.command : ''
  const isCommandApproval = approval.risk === 'command'

  return (
    // 审批内嵌在 AI 回复流的操作块中，沿用无边框简约风格：
    // 没有卡片边框/背景块，只有轻量提示与行内按钮。
    <section
      className={`inline-approval ${isCommandApproval ? 'command' : ''}`}
      aria-label="Agent 操作审批"
    >
      <div className="inline-approval-head">
        {isCommandApproval ? <SquareTerminal size={12} /> : <ShieldCheck size={12} />}
        <span>{approval.title}</span>
        <small>等待确认</small>
      </div>
      {isCommandApproval ? (
        <div className="inline-command-terminal" role="region" aria-label="待执行命令">
          <header>
            <span className="terminal-lights" aria-hidden="true">
              <i />
              <i />
              <i />
            </span>
            <strong>
              <SquareTerminal size={12} />
              工作区终端
            </strong>
            <span>等待执行</span>
          </header>
          <div className="inline-command-terminal-body">
            <div className="inline-command-cwd" title={workspaceRoot}>
              CWD&nbsp; {workspaceRoot || '未打开工作区'}
            </div>
            <pre>
              <span className="inline-command-prompt">$</span>
              <code>{command || '未提供命令'}</code>
              <span className="inline-command-cursor" aria-hidden="true" />
            </pre>
          </div>
        </div>
      ) : (
        <>
          <p>{approval.description}</p>
          <details className="inline-approval-detail">
            <summary>
              <span>
                <Code2 size={12} />
                {approval.toolName}
              </span>
              <ChevronDown size={13} />
            </summary>
            <pre>{JSON.stringify(approval.toolArgs, null, 2)}</pre>
          </details>
        </>
      )}
      {approval.changes?.length ? (
        <div className="inline-approval-files">
          <strong>将修改 {approval.changes.length} 个文件</strong>
          <span>{approval.changes.map((change) => change.path).join(' · ')}</span>
          <small>右侧编辑器已打开逐行 Diff，可先检查再决定。</small>
        </div>
      ) : null}
      {approval.risk === 'delete' && approval.changes?.length ? (
        // 删除不可逆：直接展示每个文件被删前的前 3 行，让用户先看到将删什么。
        <div className="inline-approval-delete-preview" aria-label="删除前内容预览">
          {approval.changes.map((change) => {
            const headLines = change.before
              ? change.before.replace(/\r\n?/g, '\n').split('\n').slice(0, 3)
              : []
            return (
              <div className="delete-preview-file" key={change.path}>
                <span>{change.path}</span>
                {headLines.length > 0 && <pre>{headLines.join('\n')}</pre>}
              </div>
            )
          })}
        </div>
      ) : null}
      {blocked && (
        <div className="inline-approval-warning">
          当前文件内容已经变化，请先处理编辑器中的冲突再允许修改。
        </div>
      )}
      <div className="inline-approval-actions">
        <button
          type="button"
          className="ghost-button danger"
          title="拒绝该操作（Alt+R）"
          onClick={() => onResolve(false)}
        >
          <X size={12} /> 拒绝
        </button>
        <button
          type="button"
          disabled={blocked}
          title="允许该操作（Alt+A）"
          onClick={() => onResolve(true)}
        >
          <Check size={12} /> 允许执行
        </button>
      </div>
    </section>
  )
}

function ChatMinimap({
  messages,
  range,
  onJump
}: {
  messages: ChatMessage[]
  range: ListRange
  onJump: (index: number) => void
}): React.JSX.Element {
  const [hovered, setHovered] = useState<number | null>(null)
  const [expanded, setExpanded] = useState(false)
  const listRef = useRef<HTMLDivElement>(null)
  const userIndexes = useMemo(() => {
    return messages
      .map((message, index) => ({ message, index }))
      .filter(({ message }) => message.role === 'user')
      .map(({ index }) => index)
  }, [messages.length, messages[0]?.id, messages.at(-1)?.id])
  const visibleCenter = Math.round((range.startIndex + range.endIndex) / 2)
  const currentIndex =
    [...userIndexes].reverse().find((index) => index <= visibleCenter) ?? userIndexes[0]

  // 点击标记列空白处：按实际渲染位置就近吸附到某个标记，而不是按容器高度
  // 比例反推（标记是固定间距堆叠的，比例反推会错位到另一条消息）。
  const jumpByPointer = (event: React.PointerEvent<HTMLDivElement>): void => {
    if (!userIndexes.length) return
    let nearest: number | null = null
    let nearestDistance = Number.POSITIVE_INFINITY
    for (const button of Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>('button[data-marker-index]')
    )) {
      const rect = button.getBoundingClientRect()
      const distance = Math.abs(event.clientY - (rect.top + rect.height / 2))
      if (distance < nearestDistance) {
        nearestDistance = distance
        nearest = Number(button.dataset.markerIndex)
      }
    }
    const messageIndex = nearest === null ? undefined : userIndexes[nearest]
    if (messageIndex === undefined) return
    onJump(messageIndex)
  }

  useEffect(() => {
    if (!expanded) return
    listRef.current
      ?.querySelector<HTMLElement>('[data-current="true"]')
      ?.scrollIntoView({ block: 'nearest' })
  }, [expanded, currentIndex])

  if (!userIndexes.length) return <></>

  return (
    <div
      className={`chat-minimap ${expanded ? 'expanded' : ''}`}
      aria-label="聊天快捷导航"
      onMouseEnter={() => setExpanded(true)}
      onMouseLeave={() => {
        setExpanded(false)
        setHovered(null)
      }}
      onWheel={(event) => event.stopPropagation()}
    >
      <div className="chat-minimap-markers" onPointerDown={jumpByPointer}>
        {userIndexes.map((messageIndex, markerIndex) => {
          const message = messages[messageIndex]
          const title = message.content.trim().slice(0, 140) || '空消息'
          return (
            <button
              key={message.id}
              className={`user ${messageIndex === currentIndex ? 'current' : ''}`}
              onPointerDown={(event) => {
                event.stopPropagation()
                onJump(messageIndex)
              }}
              onMouseEnter={() => setHovered(messageIndex)}
              title={title}
              data-marker-index={markerIndex}
            />
          )
        })}
      </div>
      {expanded && (
        <section
          className="chat-minimap-panel"
          onPointerDown={(event) => event.stopPropagation()}
        >
          <header>
            <strong>对话导航</strong>
            <span>{userIndexes.length} 条用户消息</span>
          </header>
          <div ref={listRef} className="chat-minimap-list">
            {userIndexes.map((messageIndex, markerIndex) => {
              const message = messages[messageIndex]
              const content =
                message.content.trim().replace(/\s+/g, ' ') ||
                message.attachments?.map((attachment) => attachment.name).join('、') ||
                '空消息'
              return (
                <button
                  key={message.id}
                  className={`${messageIndex === currentIndex ? 'current' : ''} ${
                    messageIndex === hovered ? 'hovered' : ''
                  }`}
                  data-current={messageIndex === currentIndex}
                  onMouseEnter={() => setHovered(messageIndex)}
                  onClick={() => {
                    onJump(messageIndex)
                    setExpanded(false)
                  }}
                  title={content}
                >
                  <span className="chat-minimap-number">{markerIndex + 1}</span>
                  <span className="chat-minimap-message">
                    <strong>{content}</strong>
                    <small>
                      {new Date(message.createdAt).toLocaleTimeString('zh-CN', {
                        hour: '2-digit',
                        minute: '2-digit'
                      })}
                      {message.attachments?.length
                        ? ` · ${message.attachments.length} 个附件`
                        : ''}
                    </small>
                  </span>
                </button>
              )
            })}
          </div>
        </section>
      )}
    </div>
  )
}

async function createImageThumbnail(file: globalThis.File): Promise<string> {
  try {
    const bitmap = await createImageBitmap(file)
    const maxSide = 112
    const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height))
    const width = Math.max(1, Math.round(bitmap.width * scale))
    const height = Math.max(1, Math.round(bitmap.height * scale))
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const context = canvas.getContext('2d')
    if (!context) return ''
    context.drawImage(bitmap, 0, 0, width, height)
    bitmap.close()
    return canvas.toDataURL('image/webp', 0.78)
  } catch {
    return ''
  }
}

async function attachmentFromFile(file: globalThis.File): Promise<ChatAttachment> {
  const mimeType = file.type || 'application/octet-stream'
  const image = mimeType.startsWith('image/')
  const text =
    mimeType.startsWith('text/') ||
    /\.(md|txt|json|ya?ml|xml|csv|ts|tsx|js|jsx|css|html|py|cs|go|rs|java|cpp|c|h|sh|ps1)$/i.test(
      file.name
    )
  if (image) {
    const thumbnail = await createImageThumbnail(file)
    const data = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve(String(reader.result))
      reader.onerror = () => reject(reader.error)
      reader.readAsDataURL(file)
    })
    return { name: file.name, kind: 'image', mimeType, size: file.size, data, thumbnail }
  }
  if (text) {
    return {
      name: file.name,
      kind: 'text',
      mimeType,
      size: file.size,
      text: (await file.text()).slice(0, 600000),
      path: window.localAgent.files.pathForFile(file) || undefined
    }
  }
  return { name: file.name, kind: 'file', mimeType, size: file.size }
}

function ComposerAttachmentStrip({
  hasAttachments,
  children
}: {
  hasAttachments: boolean
  children: React.ReactNode
}): React.JSX.Element | null {
  const editorSelection = useAppStore((state) => state.editorSelection)
  if (!hasAttachments && !editorSelection?.text) return null
  return (
    <div className="attachment-strip">
      {editorSelection?.text && (
        <span
          className="selection-chip"
          title={`${editorSelection.path} 第 ${editorSelection.startLine}-${editorSelection.endLine} 行，共 ${countWords(editorSelection.text).toLocaleString()} 字`}
        >
          <Code2 size={12} />
          {editorSelection.path.split(/[\\/]/).pop()}：第 {editorSelection.startLine}-
          {editorSelection.endLine} 行 · {countWords(editorSelection.text).toLocaleString()} 字
        </span>
      )}
      {children}
    </div>
  )
}

export function ChatPanel(): React.JSX.Element {
  const model = useAppStore((state) => state.model)
  const setModel = useAppStore((state) => state.setModel)
  const customModels = useAppStore((state) => state.customModels)
  const modelThinkingModes = useAppStore((state) => state.modelThinkingModes)
  const globalInstructions = useAppStore((state) => state.globalInstructions)
  const messagePrefix = useAppStore((state) => state.messagePrefix)
  const readMinimumLines = useAppStore((state) => state.readMinimumLines)
  const grepContextLines = useAppStore((state) => state.grepContextLines)
  const modelParams = useAppStore((state) => state.modelParams)
  const skills = useAppStore((state) => state.skills)
  const agentPermissionMode = useAppStore((state) => state.agentPermissionMode)
  const setAgentPermissionMode = useAppStore((state) => state.setAgentPermissionMode)
  const agentApprovals = useAppStore((state) => state.agentApprovals)
  const setAgentApproval = useAppStore((state) => state.setAgentApproval)
  const workspaceRoot = useAppStore((state) => state.workspaceRoot)
  const workspaceRoots = useAppStore((state) => state.workspaceRoots)
  const workspaceTrees = useAppStore((state) => state.workspaceTrees)
  const activeFilePath = useAppStore((state) => state.activeFilePath)
  const conversations = useAppStore((state) => state.conversations)
  const activeConversationId = useAppStore((state) => state.activeConversationId)
  const pending = useAppStore((state) => state.pending)
  const comfyBaseUrl = useAppStore((state) => state.comfyBaseUrl)
  const setComfyBaseUrl = useAppStore((state) => state.setComfyBaseUrl)
  const comfyWorkflows = useAppStore((state) => state.comfyWorkflows)
  const setComfyWorkflows = useAppStore((state) => state.setComfyWorkflows)
  const selectedComfyWorkflowId = useAppStore((state) => state.selectedComfyWorkflowId)
  const setSelectedComfyWorkflowId = useAppStore(
    (state) => state.setSelectedComfyWorkflowId
  )
  const updateComfyWorkflow = useAppStore((state) => state.updateComfyWorkflow)
  const createConversation = useAppStore((state) => state.createConversation)
  const setConversationMode = useAppStore((state) => state.setConversationMode)
  const setConversationSkillIds = useAppStore((state) => state.setConversationSkillIds)
  const setConversationThinkingMode = useAppStore(
    (state) => state.setConversationThinkingMode
  )
  const setConversationReasoningEffort = useAppStore(
    (state) => state.setConversationReasoningEffort
  )
  const setActiveConversation = useAppStore((state) => state.setActiveConversation)
  const deleteConversation = useAppStore((state) => state.deleteConversation)
  const addMessage = useAppStore((state) => state.addMessage)
  const updateMessage = useAppStore((state) => state.updateMessage)
  const registerPending = useAppStore((state) => state.registerPending)
  const clearPending = useAppStore((state) => state.clearPending)
  const inputValueRef = useRef('')
  const [hasInput, setHasInput] = useState(false)
  const [mentionQuery, setMentionQuery] = useState<string | null>(null)
  const [attachCurrent, setAttachCurrent] = useState(false)
  const [historyEnabled, setHistoryEnabled] = useState(false)
  const [continuousContext, setContinuousContext] = useState(true)
  const [attachments, setAttachments] = useState<ChatAttachment[]>([])
  const [modelOptions, setModelOptions] = useState<ModelOption[]>([])
  const [modelOnline, setModelOnline] = useState<Record<string, boolean>>({})
  const [actionNotice, setActionNotice] = useState('')
  const [restartingAfterLoopStop, setRestartingAfterLoopStop] = useState(false)
  const [showSessions, setShowSessions] = useState(false)
  const [showSkills, setShowSkills] = useState(false)
  const [skillMenuPosition, setSkillMenuPosition] = useState<{
    left: number
    top?: number
    bottom?: number
  } | null>(null)
  const [expandedUserMessageIds, setExpandedUserMessageIds] = useState<Set<string>>(
    () => new Set()
  )
  const [sessionQuery, setSessionQuery] = useState('')
  const [previewImage, setPreviewImage] = useState<{ src: string; name: string } | null>(null)
  const [comfyInspection, setComfyInspection] = useState<ComfyWorkflowInspection | null>(null)
  const [inspectingComfy, setInspectingComfy] = useState(false)
  const [freeingComfy, setFreeingComfy] = useState(false)
  const [imageSettingsOpen, setImageSettingsOpen] = useState(false)
  const [discoveringWorkflows, setDiscoveringWorkflows] = useState(false)
  const [imageQueueOpen, setImageQueueOpen] = useState(false)
  const [imageContextMenu, setImageContextMenu] = useState<{
    x: number
    y: number
    image: MessageAttachment
  } | null>(null)
  const deferredSessionQuery = useDeferredValue(sessionQuery)
  const [visibleRange, setVisibleRange] = useState<ListRange>({ startIndex: 0, endIndex: -1 })
  const [atBottom, setAtBottom] = useState(true)
  const [chatScrollerElement, setChatScrollerElement] = useState<HTMLElement | null>(null)
  const atBottomRef = useRef(true)
  // 用户操作期间，内容长高只能更新尺寸快照，严禁程序写入 scrollTop。
  // 操作结束后仅当滚动条真正停在底部时恢复自动跟随。
  const userScrollingRef = useRef(false)
  const scrollbarDraggingRef = useRef(false)
  const userScrollTimerRef = useRef<number | null>(null)
  const stickyLayoutFrameRef = useRef<number | null>(null)
  const latestMessageIndexRef = useRef(-1)
  const chatScrollerRef = useRef<HTMLElement | null>(null)
  const virtuosoRef = useRef<VirtuosoHandle>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const scrollRegionRef = useRef<HTMLDivElement>(null)
  const composerWrapRef = useRef<HTMLDivElement>(null)
  const sessionPanelRef = useRef<HTMLDivElement>(null)
  const comfyScanStartedRef = useRef(false)
  const skillButtonRef = useRef<HTMLButtonElement>(null)
  const skillMenuRef = useRef<HTMLDivElement>(null)

  const conversation =
    conversations.find((item) => item.id === activeConversationId) ?? conversations[0]
  const renderedConversations = useDeferredValue(conversations)
  const messages = conversation?.messages ?? []
  const renderedMessages = useDeferredValue(messages)
  latestMessageIndexRef.current = renderedMessages.length - 1
  // Virtuoso 以 conversation.id 为 key 重建，首次挂载时记录当前消息数：
  // initialTopMostItemIndex 只在挂载时生效，必须用稳定的初始值（流式期间变化的 length 无效）。
  const [initialMessageCount] = useState(renderedMessages.length)
  const mode = conversation?.mode ?? 'agent'
  const enabledSkills = useMemo(() => filterEnabledSkills(skills), [skills])
  const enabledSelectedSkillIds = useMemo(
    () => selectedEnabledSkills(skills, conversation?.skillIds).map((skill) => skill.id),
    [skills, conversation?.skillIds]
  )
  const thinkingMode = conversation?.thinkingMode ?? 'auto'
  const reasoningEffort = conversation?.reasoningEffort ?? 'xhigh'
  const lmContextState = useMemo(() => {
    // 取最新一条 contextState：估算值（如刚压缩完上下文）也展示，避免环形指示长期停在旧的实测值上。
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const state = messages[index].contextState
      if (!state) continue
      const currentModelLimit = model.contextLength || model.maxContextLength || 0
      const limit = currentModelLimit > 0 ? currentModelLimit : state.limitTokens
      if (limit > 0) {
        return {
          usedTokens: state.usedTokens,
          limitTokens: limit,
          compacting: Boolean(state.compacting),
          estimated: Boolean(state.estimated)
        }
      }
    }
    return null
  }, [messages, model])
  const thinkingCapability = inferThinkingCapability(model)
  const qwenReasoning = isQwenModel(model)
  // 服务端 chat template 声明的思考档位：原样展示原始值，不做中文映射。
  const serverEffortOptions = serverReasoningOptions(model)
  const requestModel = { ...model, thinkingMode, reasoningEffort, sampling: modelParams }
  const withLatestLocalContext = useCallback(
    async (target: ModelConfig): Promise<ModelConfig> => {
      if (!isLocalInferenceModel(target.baseUrl) || !target.model) return target
      try {
        const inspected = (await window.localAgent.model.context(target)) as {
          contextLength?: number
          maxContextLength?: number
          source?: string
          supportsVision?: boolean
          reasoningOptions?: PublicReasoningOption[]
        }
        const contextLength = Number(inspected.contextLength || 0)
        // 上下文拿不到有效值时不再整体丢弃探测结果：reasoningOptions / supportsVision
        // 仍要回写，否则自定义模型永远拿不到服务端 chat template 声明的思考档位。
        // 保守默认值（8192）不得覆盖已探测到的真实窗口：Basalt 加载期间
        // /v1/models 省略 context_length，探测会落回默认值。
        const conservative = inspected.source === '保守默认值'
        const hasValidContext =
          Number.isFinite(contextLength) &&
          contextLength > 0 &&
          (!conservative || !(Number(target.contextLength || 0) > 0))
        const maxContextLength = Number(inspected.maxContextLength || contextLength)
        return {
          ...target,
          ...(hasValidContext
            ? {
                contextLength,
                maxContextLength: Number.isFinite(maxContextLength)
                  ? Math.max(contextLength, maxContextLength)
                  : contextLength
              }
            : {}),
          // 服务端没报告时保持未知（undefined），不要把未知当成不支持而误禁图片。
          supportsVision: inspected.supportsVision,
          // 服务端没报告时保持已有配置，不要清掉已识别的思考档位。
          reasoningOptions: inspected.reasoningOptions ?? target.reasoningOptions
        }
      } catch {
        return target
      }
    },
    []
  )
  const floatingTaskState = useMemo(() => {
    const latestAssistant = [...renderedMessages]
      .reverse()
      .find((message) => message.role === 'assistant')
    if (!latestAssistant) return null
    for (
      let blockIndex = (latestAssistant.agentBlocks?.length ?? 0) - 1;
      blockIndex >= 0;
      blockIndex -= 1
    ) {
      const block = latestAssistant.agentBlocks?.[blockIndex]
      if (block?.type === 'tasks' && block.items.length) {
        // 回合结束也不强制把未完成项标成 completed：清单永远显示模型最后一次 update_tasks 写入的真实状态。
        return { block, messageStatus: latestAssistant.status }
      }
    }
    return null
  }, [renderedMessages])
  const pendingApprovalList = Object.values(agentApprovals)
  const approvalForConversation =
    pendingApprovalList.find(
      (approval) => pending[approval.requestId]?.conversationId === conversation?.id
    ) ?? null
  const setMode = (nextMode: ConversationMode): void => {
    if (!conversation || nextMode === mode) return
    if (approvalForConversation && nextMode !== 'agent') {
      setActionNotice('请先确认或拒绝当前 Agent 操作')
      return
    }
    setShowSessions(false)
    setSessionQuery('')
    setImageSettingsOpen(false)
    setImageQueueOpen(false)
    setImageContextMenu(null)
    setPreviewImage(null)
    setActionNotice('')
    setAttachCurrent(false)
    setAttachments([])
    setConversationMode(conversation.id, nextMode)
  }
  const filteredConversations = useMemo(() => {
    if (!showSessions) return []
    const query = deferredSessionQuery.trim().toLocaleLowerCase()
    return renderedConversations
      .filter(
        (item) =>
          !query ||
          item.title.toLocaleLowerCase().includes(query) ||
          item.messages.some((message) => message.content.toLocaleLowerCase().includes(query))
      )
      .sort((left, right) => right.updatedAt - left.updatedAt)
  }, [renderedConversations, deferredSessionQuery, showSessions])
  const conversationPendings = useMemo(
    () =>
      Object.entries(pending).filter(
        ([, value]) => value.conversationId === activeConversationId
      ),
    [pending, activeConversationId]
  )
  const imageQueueItems = useMemo(
    () => {
      if (mode !== 'image') return []
      const imagePendings = Object.entries(pending).filter(
        ([, value]) => value.kind === 'image'
      )
      if (!imagePendings.length) return []
      return imagePendings
        .map(([requestId, value]) => {
          const owner = renderedConversations.find((item) => item.id === value.conversationId)
          const assistantIndex =
            owner?.messages.findIndex((message) => message.id === value.assistantId) ?? -1
          const assistant = assistantIndex >= 0 ? owner?.messages[assistantIndex] : undefined
          const user = assistantIndex > 0 ? owner?.messages[assistantIndex - 1] : undefined
          const status = assistant?.meta || '等待图片任务开始'
          return {
            requestId,
            title: user?.content || '图片生成任务',
            status,
            queued: /队列|前方|等待/.test(status)
          }
        })
    },
    [mode, pending, renderedConversations]
  )
  const imageBatches = useAppStore((state) => state.imageBatches)
  const imageBatchImageTotal = imageQueueItems.reduce(
    (sum, item) => sum + (imageBatches[item.requestId]?.total ?? 1),
    0
  )
  const activePending = conversationPendings[0]
  const contextCompacting = Boolean(
    activePending &&
      messages.find((message) => message.id === activePending[1].assistantId)?.contextState
        ?.compacting
  )
  const imagePendingCount = imageQueueItems.length
  const hasBlockingPending = conversationPendings.some(([, value]) => value.kind !== 'image')
  const running = Boolean(activePending)
  // 聊天面板不订阅 openFiles 整个大数组：Agent 局部写入只刷新编辑器，
  // 仅当审批冲突布尔值真的变化时才允许聊天 UI 重渲染。
  const approvalBlocked = useAppStore((state) =>
    Boolean(
      approvalForConversation?.changes?.some((change) => {
        const current = state.openFiles.find((file) => file.path === change.path)
        return current && current.content !== change.before
      })
    )
  )
  const selectedComfyWorkflow =
    comfyWorkflows.find((workflow) => workflow.id === selectedComfyWorkflowId) ??
    comfyWorkflows[0]
  const selectedImageModel =
    selectedComfyWorkflow?.selectedModel || selectedComfyWorkflow?.defaultModel || ''
  const selectedImageSteps =
    selectedComfyWorkflow?.selectedSteps || selectedComfyWorkflow?.defaultSteps || 20
  const selectedImageWidth =
    selectedComfyWorkflow?.selectedWidth || selectedComfyWorkflow?.defaultWidth || 1024
  const selectedImageHeight =
    selectedComfyWorkflow?.selectedHeight || selectedComfyWorkflow?.defaultHeight || 1024
  const selectedImageAspectRatio =
    selectedComfyWorkflow?.selectedAspectRatio ||
    selectedComfyWorkflow?.defaultAspectRatio ||
    '1:1 (Square)'
  const selectedImageMegapixels =
    selectedComfyWorkflow?.selectedMegapixels ||
    selectedComfyWorkflow?.defaultMegapixels ||
    1
  const selectedImageMultiple =
    selectedComfyWorkflow?.selectedMultiple ||
    selectedComfyWorkflow?.defaultMultiple ||
    8
  const selectedAspectResolution = aspectResolution(
    selectedImageAspectRatio,
    selectedImageMegapixels,
    selectedImageMultiple
  )
  const selectedImageSizeLabel =
    selectedComfyWorkflow?.sizeMode === 'aspect_ratio'
      ? `${selectedImageAspectRatio.split(' ')[0]} · ${selectedImageMegapixels} MP${
          selectedAspectResolution
            ? ` · 约 ${selectedAspectResolution.width}×${selectedAspectResolution.height}`
            : ''
        }`
      : selectedComfyWorkflow?.sizeMode === 'dimensions'
        ? `${selectedImageWidth}×${selectedImageHeight}`
        : '工作流原始尺寸'
  const imageModelOptions = [
    ...new Set(
      [
        selectedImageModel,
        ...(comfyInspection?.models ?? []),
        selectedComfyWorkflow?.defaultModel
      ].filter((value): value is string => Boolean(value))
    )
  ]
  const mentionEntries = useMemo(
    () =>
      workspaceRoots.flatMap((root) =>
        flattenFiles(root, workspaceTrees[root] ?? [])
      ),
    [workspaceRoots, workspaceTrees]
  )
  const mentionSuggestions = mentionQuery !== null
    ? mentionEntries
        .filter(
          (entry) =>
            entry.name.toLocaleLowerCase().includes(mentionQuery) ||
            entry.label.toLocaleLowerCase().includes(mentionQuery)
        )
        .slice(0, 8)
    : []

  const syncComposerInputState = (value: string): void => {
    inputValueRef.current = value
    const nextHasInput = Boolean(value.trim())
    setHasInput((current) => (current === nextHasInput ? current : nextHasInput))
    const match = value.match(/@([^\s@\[\]]*)$/)
    const nextMentionQuery = match?.[1]?.toLocaleLowerCase() ?? null
    setMentionQuery((current) =>
      current === nextMentionQuery ? current : nextMentionQuery
    )
  }

  const setComposerInput = (value: string | ((current: string) => string)): void => {
    const next = typeof value === 'function' ? value(inputValueRef.current) : value
    syncComposerInputState(next)
    if (textareaRef.current && textareaRef.current.value !== next) {
      textareaRef.current.value = next
    }
  }

  // 模型清单由十秒定时自探维持，装卸模型无须人手。
  const discoverModels = async (): Promise<void> => {
    const options = (await window.localAgent.model.discover()) as ModelOption[]
    setModelOptions(options)
    const current = useAppStore.getState().model
    const matched = options.find(
      (item) =>
        item.name === current.model &&
        item.provider === current.provider &&
        item.baseUrl === current.baseUrl
    )
    // 清单里的上下文缺失（保守默认值已留空）时保留当前已探测的真实窗口，
    // 不要用 undefined / 8192 覆盖。
    const matchedContextLength =
      typeof matched?.contextLength === 'number' && matched.contextLength > 0
        ? matched.contextLength
        : current.contextLength
    const matchedMaxContextLength =
      typeof matched?.maxContextLength === 'number' && matched.maxContextLength > 0
        ? matched.maxContextLength
        : current.maxContextLength
    if (
      matched &&
      (matchedContextLength !== current.contextLength ||
        matchedMaxContextLength !== current.maxContextLength ||
        JSON.stringify(matched.reasoningOptions ?? []) !==
          JSON.stringify(current.reasoningOptions ?? []) ||
        matched.defaultReasoningOption !== current.defaultReasoningOption)
    ) {
      setModel({
        ...current,
        contextLength: matchedContextLength,
        maxContextLength: matchedMaxContextLength,
        reasoningOptions: matched.reasoningOptions,
        defaultReasoningOption: matched.defaultReasoningOption
      })
    }
  }

  useEffect(() => {
    void discoverModels()
  }, [])

  // 输入框模型清单与设置面板同节奏定时自探，装卸模型无须手动刷新。
  useEffect(() => {
    const timer = window.setInterval(() => void discoverModels(), 10000)
    return () => window.clearInterval(timer)
  }, [])

  // 输入框模型下拉只列在线模型：每十秒探测自定义连接与当前选中模型，
  // 确认离线的隐藏；设置面板仍是全量常驻清单，不受此过滤影响。
  useEffect(() => {
    let active = true
    const probe = async (): Promise<void> => {
      const state = useAppStore.getState()
      const targets = [
        ...state.customModels
          .filter((item) => item.connectionId && item.model && item.baseUrl)
          .map((item) => ({
            baseUrl: item.baseUrl,
            model: item.model,
            connectionId: item.connectionId
          })),
        ...(state.model.model && state.model.baseUrl
          ? [
              {
                baseUrl: state.model.baseUrl,
                model: state.model.model,
                connectionId: state.model.connectionId
              }
            ]
          : [])
      ]
      if (!targets.length) return
      try {
        const result = await window.localAgent.model.checkOnline(targets)
        if (active) setModelOnline(result)
      } catch {
        // 探测失败保持上一次结果，宁可多显不可误隐。
      }
    }
    void probe()
    const timer = window.setInterval(() => void probe(), 10000)
    return () => {
      active = false
      window.clearInterval(timer)
    }
  }, [])

  useEffect(() => {
    let active = true
    const refreshContext = async (): Promise<void> => {
      const current = useAppStore.getState().model
      if (!isLocalInferenceModel(current.baseUrl) || !current.model) return
      const resolved = await withLatestLocalContext(current)
      if (!active) return
      const latest = useAppStore.getState()
      if (
        latest.model.model !== current.model ||
        latest.model.baseUrl !== current.baseUrl ||
        (latest.model.contextLength === resolved.contextLength &&
          latest.model.maxContextLength === resolved.maxContextLength &&
          latest.model.supportsVision === resolved.supportsVision &&
          JSON.stringify(latest.model.reasoningOptions ?? null) ===
            JSON.stringify(resolved.reasoningOptions ?? null))
      ) {
        return
      }
      latest.setModel({
        ...latest.model,
        contextLength: resolved.contextLength,
        maxContextLength: resolved.maxContextLength,
        supportsVision: resolved.supportsVision,
        reasoningOptions:
          resolved.reasoningOptions ?? latest.model.reasoningOptions
      })
    }
    const onWindowFocus = (): void => {
      void refreshContext()
    }
    void refreshContext()
    window.addEventListener('focus', onWindowFocus)
    return () => {
      active = false
      window.removeEventListener('focus', onWindowFocus)
    }
  }, [model.baseUrl, model.model, withLatestLocalContext])

  useEffect(() => {
    let cancelled = false
    const hydrateCredential = async (): Promise<void> => {
      if (model.apiKey || !model.connectionId) return
      const apiKey = await window.localAgent.credentials.getModelApiKey(model.connectionId)
      if (cancelled || !apiKey) return
      const latest = useAppStore.getState()
      const sameModel =
        latest.model.connectionId === model.connectionId &&
        latest.model.model === model.model &&
        latest.model.baseUrl === model.baseUrl
      if (sameModel && !latest.model.apiKey) latest.setModel({ ...latest.model, apiKey })
    }
    void hydrateCredential()
    return () => {
      cancelled = true
    }
  }, [model.connectionId, model.model, model.baseUrl, model.apiKey])

  useEffect(() => {
    if (!showSessions) return
    const close = (event: PointerEvent): void => {
      if (!sessionPanelRef.current?.contains(event.target as Node)) setShowSessions(false)
    }
    window.addEventListener('pointerdown', close)
    return () => window.removeEventListener('pointerdown', close)
  }, [showSessions])

  useEffect(() => {
    if (!showSkills) return
    const close = (event?: Event): void => {
      const target = event?.target
      if (
        target instanceof Node &&
        (skillButtonRef.current?.contains(target) || skillMenuRef.current?.contains(target))
      ) {
        return
      }
      setShowSkills(false)
      setSkillMenuPosition(null)
    }
    const closeOnEscape = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') close()
    }
    document.addEventListener('pointerdown', close)
    document.addEventListener('keydown', closeOnEscape)
    window.addEventListener('resize', close)
    return () => {
      document.removeEventListener('pointerdown', close)
      document.removeEventListener('keydown', closeOnEscape)
      window.removeEventListener('resize', close)
    }
  }, [showSkills])

  useEffect(() => {
    setShowSkills(false)
    setSkillMenuPosition(null)
  }, [activeConversationId, mode])

  useEffect(() => {
    if (!previewImage) return
    const close = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setPreviewImage(null)
    }
    window.addEventListener('keydown', close)
    return () => window.removeEventListener('keydown', close)
  }, [previewImage])

  useEffect(() => {
    if (!selectedComfyWorkflowId && comfyWorkflows[0]) {
      setSelectedComfyWorkflowId(comfyWorkflows[0].id)
    }
  }, [selectedComfyWorkflowId, comfyWorkflows])

  const discoverComfyWorkflows = async (): Promise<void> => {
    setDiscoveringWorkflows(true)
    try {
      const discovered = await window.localAgent.comfy.discoverWorkflows()
      const savedByPath = new Map(
        comfyWorkflows.map((workflow) => [workflow.sourcePath, workflow])
      )
      const next = discovered.map((workflow) => {
        const saved = savedByPath.get(workflow.sourcePath)
        return {
          ...workflow,
          selectedModel: saved?.selectedModel,
          selectedSteps: saved?.selectedSteps,
          selectedWidth: saved?.selectedWidth,
          selectedHeight: saved?.selectedHeight,
          selectedAspectRatio: saved?.selectedAspectRatio,
          selectedMegapixels: saved?.selectedMegapixels,
          selectedMultiple: saved?.selectedMultiple
        }
      })
      setComfyWorkflows(next)
      const selectedStillExists = next.some(
        (workflow) => workflow.id === selectedComfyWorkflowId
      )
      setSelectedComfyWorkflowId(
        selectedStillExists ? selectedComfyWorkflowId : next[0]?.id || ''
      )
      setActionNotice(
        next.length
          ? `已刷新 ${next.length} 个可执行图片工作流`
          : '本地目录中未发现可执行的图片工作流'
      )
    } catch (error) {
      setActionNotice(error instanceof Error ? error.message : String(error))
    } finally {
      setDiscoveringWorkflows(false)
    }
  }

  useEffect(() => {
    if (mode === 'image' && !comfyScanStartedRef.current) {
      comfyScanStartedRef.current = true
      void discoverComfyWorkflows()
    }
  }, [mode])

  useEffect(() => {
    if (!imageSettingsOpen) return
    const close = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setImageSettingsOpen(false)
    }
    window.addEventListener('keydown', close)
    return () => window.removeEventListener('keydown', close)
  }, [imageSettingsOpen])

  useEffect(() => {
    if (!imageContextMenu) return
    const close = (): void => setImageContextMenu(null)
    window.addEventListener('pointerdown', close)
    window.addEventListener('blur', close)
    return () => {
      window.removeEventListener('pointerdown', close)
      window.removeEventListener('blur', close)
    }
  }, [imageContextMenu])

  useEffect(() => {
    // 检测不再限定 image 模式：Agent/Chat 里 generate_image 工具也需要 ComfyUI 实抓的
    // 宽高比可选项清单（aspectRatios）喂给 AI，故只要选中了工作流就检测。
    if (!selectedComfyWorkflow) {
      setComfyInspection(null)
      return
    }
    let active = true
    const inspect = async (): Promise<void> => {
      setInspectingComfy(true)
      try {
        const result = await window.localAgent.comfy.inspect(
          comfyBaseUrl,
          selectedComfyWorkflow
        ) as ComfyWorkflowInspection
        if (active) setComfyInspection(result)
      } catch (error) {
        if (!active) return
        const message = (error instanceof Error ? error.message : String(error)).replace(
          /^Error invoking remote method '[^']+':\s*/,
          ''
        )
        setComfyInspection({
          connected: false,
          message,
          models: [selectedComfyWorkflow.defaultModel]
        })
      } finally {
        if (active) setInspectingComfy(false)
      }
    }
    void inspect()
    return () => {
      active = false
    }
  }, [selectedComfyWorkflow?.id, comfyBaseUrl])

  const displayedModels = useMemo(() => {
    const customModelOptions: ModelOption[] = customModels
      .filter((item) => item.connectionId && item.model && item.baseUrl)
      .map((item) => ({
        id: `custom:${item.connectionId}`,
        name: item.model,
        provider: item.provider,
        baseUrl: item.baseUrl,
        source: '自定义',
        connectionId: item.connectionId,
        contextLength: item.contextLength,
        maxContextLength: item.maxContextLength,
        reasoningOptions: item.reasoningOptions,
        defaultReasoningOption: item.defaultReasoningOption
      }))
    const available = [...customModelOptions, ...modelOptions]
    const full = shouldShowSavedModelFallback(model, available, modelOptions)
      ? [
          {
            id: `saved:${model.model}`,
            name: model.model,
            provider: model.provider,
            baseUrl: model.baseUrl,
            // 以后只以 llama.cpp 为本地入口：兜底标签按端口辨源，唯 1234 才是 LM Studio。
            source: model.connectionId
              ? ('自定义' as const)
              : (model.baseUrl.includes(':1234') ? ('LM Studio' as const) : ('llama.cpp' as const)),
            connectionId: model.connectionId,
            contextLength: model.contextLength,
            maxContextLength: model.maxContextLength,
            reasoningOptions: model.reasoningOptions,
            defaultReasoningOption: model.defaultReasoningOption
          },
          ...available
        ]
      : available
    // 输入框只列在线模型：确认离线的隐藏（乐观策略——未探到先显示）。
    return full.filter(
      (item) => modelOnline[onlineModelKey(item.baseUrl, item.name)] !== false
    )
  }, [customModels, model, modelOptions, modelOnline])

  const selectedModelId =
    displayedModels.find(
      (item) =>
        item.name === model.model &&
        item.provider === model.provider &&
        item.baseUrl === model.baseUrl
    )?.id ?? ''

  const addFiles = async (files: Iterable<globalThis.File>): Promise<void> => {
    let candidates = [...files]
    // 当前聊天模型不支持视觉时，拖进来的图片直接无效；但图片模式下附件是给 ComfyUI 用的，不能拦。
    if (mode !== 'image' && model.supportsVision === false) {
      const rejected = candidates.filter((file) => file.type.startsWith('image/'))
      if (rejected.length) {
        candidates = candidates.filter((file) => !file.type.startsWith('image/'))
        setActionNotice(`当前模型不支持图片输入，已忽略 ${rejected.length} 个图片文件。`)
      }
    }
    const selected = candidates.slice(
      0,
      Math.max(0, MAX_MESSAGE_ATTACHMENTS - attachments.length)
    )
    const valid = selected.filter((file) => file.size <= 12 * 1024 * 1024)
    const next = await Promise.all(valid.map(attachmentFromFile))
    setAttachments((current) =>
      [...current, ...next].slice(0, MAX_MESSAGE_ATTACHMENTS)
    )
  }

  const addPastedTextAttachment = async (value: string): Promise<void> => {
    const content = value.replace(/\r\n?/g, '\n')
    const now = new Date()
    const stamp = [
      String(now.getHours()).padStart(2, '0'),
      String(now.getMinutes()).padStart(2, '0'),
      String(now.getSeconds()).padStart(2, '0'),
      String(now.getMilliseconds()).padStart(3, '0')
    ].join('')
    const characterCount = countWords(content)
    const attachment: ChatAttachment = {
      name: `临时粘贴-${stamp}-${characterCount.toLocaleString('zh-CN')}字.txt`,
      kind: 'text',
      mimeType: 'text/plain',
      size: new Blob([content]).size,
      text: content
    }
    // 落盘到工作区，让模型用 read_file 按需读取，而不是把全文塞进上下文。
    if (workspaceRoot) {
      try {
        const relativePath = `.lyra/pastes/${stamp}-${characterCount}.txt`
        await window.localAgent.files.write(workspaceRoot, relativePath, content, { source: 'user' })
        attachment.path = relativePath
      } catch {
        // 落盘失败时退回预览注入，不阻塞粘贴流程。
      }
    }
    setAttachments((current) =>
      current.length >= MAX_MESSAGE_ATTACHMENTS ? current : [...current, attachment]
    )
    setActionNotice(
      `已将 ${characterCount.toLocaleString('zh-CN')} 字粘贴内容转为临时文本附件${attachment.path ? '（已落盘，模型按需读取）' : ''}`
    )
  }

  const unloadComfyModels = async (): Promise<void> => {
    setFreeingComfy(true)
    try {
      await window.localAgent.comfy.free(comfyBaseUrl)
      setActionNotice('图片模型已卸载，显存释放请求已完成')
    } catch (error) {
      setActionNotice(error instanceof Error ? error.message : String(error))
    } finally {
      setFreeingComfy(false)
    }
  }

  const openImageContextMenu = (
    event: React.MouseEvent,
    image: MessageAttachment
  ): void => {
    event.preventDefault()
    event.stopPropagation()
    setImageContextMenu({
      x: Math.min(event.clientX, window.innerWidth - 190),
      y: Math.min(event.clientY, window.innerHeight - 150),
      image
    })
  }

  const runImageAction = async (
    action: 'open' | 'reveal' | 'saveAs'
  ): Promise<void> => {
    const image = imageContextMenu?.image
    const source = image?.data || image?.thumbnail
    if (!image || !source) return
    setImageContextMenu(null)
    try {
      if (action === 'open') await window.localAgent.images.open(source)
      if (action === 'reveal') await window.localAgent.images.reveal(source)
      if (action === 'saveAs') await window.localAgent.images.saveAs(source, image.name)
    } catch (error) {
      setActionNotice(error instanceof Error ? error.message : String(error))
    }
  }

  const stopImageRequest = async (requestId: string): Promise<void> => {
    await window.localAgent.image.stop(requestId, comfyBaseUrl)
  }

  const localFileContextBlock = (
    tag: 'file' | 'current_file',
    filePath: string,
    content: string
  ): string => {
    const totalLines = content.split(/\r?\n/).length
    if (mode === 'agent' && totalLines > 200) {
      return `\n\n<file_reference path="${filePath}" total_lines="${totalLines}">长文件未直接载入全文。请先调用 grep 定位关键词，再由 AI 使用 read_file 自主选择必要区间或读取全文。</file_reference>`
    }
    return `\n\n<${tag} path="${filePath}">\n${content}\n</${tag}>`
  }

  const expandMentions = async (text: string): Promise<string> => {
    const labels = [...text.matchAll(/@\[(.+?)\]/g)].map((match) => match[1])
    const entries = labels
      .map((label) => mentionEntries.find((entry) => entry.label === label))
      .filter((entry): entry is MentionEntry => Boolean(entry))
    const blocks: string[] = []
    for (const entry of entries.slice(0, 8)) {
      try {
        const content = await window.localAgent.files.read(entry.root, entry.path)
        blocks.push(localFileContextBlock('file', entry.label, content))
      } catch {
        blocks.push(`\n\n无法读取文件：${entry.label}`)
      }
    }
    return text + blocks.join('')
  }

  const sendMessage = async (): Promise<void> => {
    const visibleText = inputValueRef.current.trim()
    const currentEditorSelection = useAppStore.getState().editorSelection
    if ((!visibleText && (mode === 'image' || !attachments.length)) || !conversation) return
    const scrollerBeforeSend = chatScrollerRef.current
    if (
      !scrollerBeforeSend ||
      atBottomRef.current ||
      isScrollViewportAtBottom(scrollerBeforeSend, CHAT_BOTTOM_TOLERANCE_PX)
    ) {
      // 回车前位于底部时，发送造成的新消息、占位思考与后续流式内容都继承吸底。
      setSticky(true)
    }
    if (running && mode !== 'image') {
      if (!activePending || activePending[1].kind !== 'agent') return
      let guidanceContent = applyMessagePrefix(
        messagePrefix,
        await expandMentions(visibleText || '请查看补充附件')
      )
      if (attachCurrent && activeFilePath) {
        const file = useAppStore
          .getState()
          .openFiles.find((item) => item.path === activeFilePath)
        if (file) {
          guidanceContent += localFileContextBlock('current_file', file.path, file.content)
        }
      }
      if (currentEditorSelection?.text) {
        guidanceContent += `\n\n<selected_code path="${currentEditorSelection.path}" lines="${currentEditorSelection.startLine}-${currentEditorSelection.endLine}">\n${currentEditorSelection.text}\n</selected_code>`
      }
      const guidanceAccepted = await window.localAgent.agent.guide({
        requestId: activePending[0],
        content: guidanceContent,
        displayContent: visibleText || '补充了附件与上下文',
        attachments: [...attachments]
      })
      if (!guidanceAccepted) {
        // 任务恰在发送瞬间结束：保留输入与附件，不让用户的补充内容静默丢失。
        setActionNotice('任务已结束，引导未送达；输入已保留，可直接重新发送任务')
        return
      }
      setComposerInput('')
      setAttachments([])
      return
    }
    if (mode === 'image' && hasBlockingPending) {
      setActionNotice('当前聊天或 Agent 任务仍在运行，请结束后再加入图片队列')
      return
    }
    if (mode === 'image') {
      if (!selectedComfyWorkflow) {
        setActionNotice('请先在图片设置中选择本地工作流')
        return
      }
      if (!selectedImageModel) {
        setActionNotice('当前工作流没有可用模型')
        return
      }
      const imageHistory = conversation.messages
        .slice()
        .filter(
          (message) =>
            !message.excludeFromContext &&
            (message.role === 'user' || message.role === 'assistant')
        )
        .map((message) => buildContextMessage(message))
      const imageContext = splitContextHistory(imageHistory, continuousContext)
      const startedAt = Date.now()
      const requestId = uid()
      const userMessage: ChatMessage = {
        id: uid(),
        role: 'user',
        content: visibleText,
        createdAt: startedAt,
        status: 'done',
        meta: `${selectedComfyWorkflow.name} · ${selectedImageModel} · ${selectedImageSizeLabel} · ${selectedImageSteps} Steps`
      }
      const assistantMessage: ChatMessage = {
        id: uid(),
        role: 'assistant',
        content: '',
        createdAt: startedAt,
        startedAt,
        status: 'streaming',
        meta: imagePendingCount > 0 ? '等待图片任务开始' : '正在准备图片生成'
      }
      addMessage(conversation.id, userMessage)
      addMessage(conversation.id, assistantMessage)
      registerPending(requestId, {
        conversationId: conversation.id,
        assistantId: assistantMessage.id,
        kind: 'image',
        model: requestModel.model,
        provider: requestModel.provider
      })
      setComposerInput('')
      setAttachments([])
      try {
        await window.localAgent.image.start({
          requestId,
          model: requestModel,
          baseUrl: comfyBaseUrl,
          workflow: selectedComfyWorkflow,
          prompt: visibleText,
          contextMessages: imageContext.recent,
          historyArchive: imageContext.archive,
          workspaceRoot,
          steps: selectedImageSteps,
          width: selectedImageWidth,
          height: selectedImageHeight,
          aspectRatio: selectedImageAspectRatio,
          megapixels: selectedImageMegapixels,
          multiple: selectedImageMultiple,
          checkpoint: selectedImageModel
        })
      } catch (error) {
        updateMessage(conversation.id, assistantMessage.id, (message) => ({
          ...message,
          status: 'error',
          meta: error instanceof Error ? error.message : String(error),
          completedAt: Date.now()
        }))
        clearPending(requestId)
      }
      return
    }
    if (!model.model || !model.baseUrl) {
      addMessage(conversation.id, {
        id: uid(),
        role: 'assistant',
        content: '请先在输入框下方选择一个本地模型。',
        createdAt: Date.now(),
        status: 'error'
      })
      return
    }
    // Root 权限模式可访问本机任意路径，CWD 只是相对路径的默认值而非硬依赖：
    // 即使资源管理器为空（未添加项目、未设置 CWD）也允许直接发送。
    // 其余绑定工作区的权限模式仍要求先有项目，否则文件类工具没有可解析的根。
    if (mode === 'agent' && !workspaceRoot && agentPermissionMode !== 'root-access') {
      addMessage(conversation.id, {
        id: uid(),
        role: 'assistant',
        content: '请先在资源管理器添加项目并设置当前 CWD；或在输入框下方的权限选择里切换到「Root 权限」后直接发送。',
        createdAt: Date.now(),
        status: 'error'
      })
      return
    }

    const resolvedRequestModel = await withLatestLocalContext(requestModel)
    if (
      resolvedRequestModel.contextLength !== model.contextLength ||
      resolvedRequestModel.maxContextLength !== model.maxContextLength
    ) {
      setModel({
        ...model,
        contextLength: resolvedRequestModel.contextLength,
        maxContextLength: resolvedRequestModel.maxContextLength
      })
    }

    let modelText = applyMessagePrefix(messagePrefix, await expandMentions(visibleText))
    if (attachCurrent && activeFilePath) {
      const file = useAppStore
        .getState()
        .openFiles.find((item) => item.path === activeFilePath)
      if (file) {
        modelText += localFileContextBlock('current_file', file.path, file.content)
      }
    }
    if (currentEditorSelection?.text) {
      modelText += `\n\n<selected_code path="${currentEditorSelection.path}" lines="${currentEditorSelection.startLine}-${currentEditorSelection.endLine}">\n${currentEditorSelection.text}\n</selected_code>`
    }

    const requestAttachments = [...attachments]
    const startedAt = Date.now()
    const userMessage: ChatMessage = {
      id: uid(),
      role: 'user',
      content: visibleText || '请查看附件',
      createdAt: startedAt,
      status: 'done',
      attachments: requestAttachments.map(({ name, kind, mimeType, size, thumbnail, data, text, path }) => ({
        name,
        kind,
        mimeType,
        size,
        thumbnail,
        data: kind === 'image' ? data : undefined,
        text: kind === 'text' ? text : undefined,
        path: kind === 'text' ? path : undefined
      })),
      meta: currentEditorSelection?.text
        ? `已携带 ${currentEditorSelection.path.split(/[\\/]/).pop()} 第 ${currentEditorSelection.startLine}-${currentEditorSelection.endLine} 行（${countWords(currentEditorSelection.text).toLocaleString()} 字）`
        : attachCurrent && activeFilePath
          ? `已引用 ${activeFilePath.split(/[\\/]/).pop()}`
          : undefined
    }
    const assistantMessage: ChatMessage = {
      id: uid(),
      role: 'assistant',
      content: '',
      createdAt: startedAt,
      startedAt,
      status: 'streaming',
      meta:
        mode === 'agent'
          ? '等待模型判断下一步'
          : '等待模型结合上下文自主判断'
    }
    const requestId = uid()
    const requestConversation =
      useAppStore
        .getState()
        .conversations.find((item) => item.id === conversation.id) ?? conversation
    const selectedSkills = selectedEnabledSkills(skills, requestConversation.skillIds)
    addMessage(conversation.id, userMessage)
    addMessage(conversation.id, assistantMessage)
    registerPending(requestId, {
      conversationId: conversation.id,
      assistantId: assistantMessage.id,
      kind: mode,
      model: resolvedRequestModel.model,
      provider: resolvedRequestModel.provider
    })
    setComposerInput('')
    setAttachments([])

    const latestTaskMessageId = [...requestConversation.messages]
      .reverse()
      .find((message) => message.agentBlocks?.some((block) => block.type === 'tasks'))?.id
    const history = requestConversation.messages
      .slice()
      .filter(
        (message) =>
          !message.excludeFromContext &&
          (message.role === 'user' || message.role === 'assistant')
      )
      .map((message) => buildContextMessage(message, latestTaskMessageId))
    const contextHistory = splitContextHistory(history, continuousContext)

    // generate_image 始终暴露给模型：图片配置属于软件层，
    // 未选中工作流时工具照常注册，调用时由主进程返回配置提示。
    const imageToolConfig = {
      comfyBaseUrl: comfyBaseUrl.trim() || 'http://127.0.0.1:8188',
      workflow: selectedComfyWorkflow,
      aspectRatioOptions: comfyInspection?.aspectRatios
    }
    if (mode === 'agent') {
      try {
        await window.localAgent.agent.start({
          requestId,
          model: resolvedRequestModel,
          objective: modelText,
          workspaceRoot,
          instructions: globalInstructions,
          skills: selectedSkills,
          attachments: requestAttachments,
          permissionMode: agentPermissionMode,
          historyEnabled,
          continuousContext,
          readMinimumLines,
          grepContextLines,
          contextMessages: contextHistory.recent,
          historyArchive: contextHistory.archive,
          imageTool: imageToolConfig,
          session: {
            conversationId: conversation.id,
            assistantMessageId: assistantMessage.id,
            modelLabel: resolvedRequestModel.model,
            provider: resolvedRequestModel.provider
          }
        })
      } catch (error) {
        failPendingRequest(requestId, conversation.id, assistantMessage.id, error)
      }
    } else {
      try {
        await window.localAgent.chat.start({
          requestId,
          model: resolvedRequestModel,
          instructions: globalInstructions,
          skills: selectedSkills,
          attachments: requestAttachments,
          webSearch: mode === 'chat',
          historyEnabled,
          conversationId: conversation.id,
          continuousContext,
          messages: [...contextHistory.recent, { role: 'user', content: modelText }],
          historyArchive: contextHistory.archive,
          workspaceRoot,
          imageTool: imageToolConfig
        })
      } catch (error) {
        failPendingRequest(requestId, conversation.id, assistantMessage.id, error)
      }
    }
  }

  const failPendingRequest = (
    requestId: string,
    conversationId: string,
    assistantId: string,
    error: unknown
  ): void => {
    // 启动失败时主进程不会发终态事件，必须就地结算，避免 UI 永久卡在运行态。
    const messageText = error instanceof Error ? error.message : String(error)
    updateMessage(conversationId, assistantId, (message) => ({
      ...message,
      status: 'error',
      content: message.content || `请求启动失败：${messageText}`,
      meta: '请求启动失败',
      completedAt: Date.now(),
      agentBlocks: message.agentBlocks?.map((block) =>
        block.type === 'operation' && (block.status === 'running' || block.status === 'waiting')
          ? { ...block, status: 'error' as const, completedAt: Date.now() }
          : block
      )
    }))
    clearPending(requestId)
    setActionNotice(`请求启动失败：${messageText}`)
  }

  const stop = async (): Promise<void> => {
    if (!activePending) return
    const [requestId, info] = activePending
    if (info.kind === 'agent') await window.localAgent.agent.stop(requestId)
    else if (info.kind === 'image') {
      await window.localAgent.image.stop(requestId, comfyBaseUrl)
    } else await window.localAgent.chat.stop(requestId)
    updateMessage(info.conversationId, info.assistantId, (message) => ({
      ...message,
      status: 'done',
      meta: '用户已终止本轮任务',
      stoppedByUser: true,
      completedAt: Date.now(),
      agentBlocks: message.agentBlocks?.map((block) => {
        if (block.type === 'thinking' && block.status !== 'done') {
          return { ...block, status: 'done' as const, updatedAt: Date.now() }
        }
        if (
          block.type === 'operation' &&
          (block.status === 'running' || block.status === 'waiting')
        ) {
          // 被中止的操作不能伪装成成功：结算为错误并标注原因。
          return {
            ...block,
            status: 'error' as const,
            completedAt: Date.now(),
            detail: [block.detail, '用户已停止，本次操作未确认完成。']
              .filter(Boolean)
              .join('\n')
          }
        }
        return block
      })
    }))
    clearPending(requestId)
    setAgentApproval(requestId, null)
  }

  const stopLoopAndRetry = async (): Promise<void> => {
    if (!activePending || restartingAfterLoopStop || !conversation) return
    const [requestId, info] = activePending
    if (info.kind === 'image') return
    setRestartingAfterLoopStop(true)
    try {
      const accepted =
        info.kind === 'agent'
          ? await window.localAgent.agent.interruptRepetition(requestId)
          : await window.localAgent.chat.interruptRepetition(requestId)
      setActionNotice(
        accepted
          ? '已手动截断当前输出，将在本会话原地继续'
          : '当前生成已结束，无需截断'
      )
    } catch (error) {
      setActionNotice(error instanceof Error ? error.message : String(error))
    } finally {
      window.setTimeout(() => setRestartingAfterLoopStop(false), 500)
    }
  }

  const resolveApproval = useCallback(
    async (approved: boolean): Promise<void> => {
      if (!approvalForConversation) return
      const approval = approvalForConversation
      // 先乐观清除再发送：审批卡立即消失，双击/多入口重复发送时后一次会被主进程拒绝。
      setAgentApproval(approval.requestId, null)
      const accepted = await window.localAgent.agent.approve(
        approval.requestId,
        approval.approvalId,
        approved
      )
      if (!accepted) setActionNotice('该待确认操作已失效（可能已在其他入口处理）')
    },
    [approvalForConversation, setAgentApproval]
  )

  // 审批快捷键：Alt+A 允许、Alt+R 拒绝。Alt 组合不与文本输入冲突，
  // textarea 聚焦时也生效。
  useEffect(() => {
    if (!approvalForConversation) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (!event.altKey || event.ctrlKey || event.metaKey) return
      const key = event.key.toLowerCase()
      if (key !== 'a' && key !== 'r') return
      event.preventDefault()
      void resolveApproval(key === 'a')
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [approvalForConversation, resolveApproval])

  const retryMessage = (messageIndex: number): void => {
    const previous = [...messages]
      .slice(0, messageIndex)
      .reverse()
      .find((message) => message.role === 'user')
    if (!previous) return
    setComposerInput(previous.content)
    if (messages[messageIndex]?.agentSteps?.length) setMode('agent')
  }

  const chooseMention = (entry: MentionEntry): void => {
    setComposerInput((current) =>
      current.replace(/@([^\s@\[\]]*)$/, `@[${entry.label}] `)
    )
  }

  // ── 吸底状态机：只响应尺寸变化，永不运行永久逐帧钉底循环。──
  //   · 当前停在底部：内容或视口长高后单次滚到新底部；
  //   · 用户滚轮、触摸或键盘向上移动：立即解除自动跟随；
  //   · 用户操作结束并停回真实底部：恢复自动跟随。
  const setSticky = useCallback((enabled: boolean): void => {
    atBottomRef.current = enabled
    // 吸底与浏览器原生滚动锚定不能共存：虚拟列表在视口上方回收/重测条目时，
    // 锚定会改写 scrollTop 保持锚点静止，与吸底目标相反，两者拉锯就是滚动条
    // 上下抖动。跟随底部期间由本状态机独占地写位置，交还用户时再恢复锚定。
    const scroller = chatScrollerRef.current
    if (scroller) scroller.style.overflowAnchor = enabled ? 'none' : ''
    setAtBottom((current) => (current === enabled ? current : enabled))
  }, [])

  // 唯一位置写入者：只在确实悬于真实底部之上时补偿一次，到位即停。
  // 旧实现每次测量变化都经 virtuoso.scrollTo(MAX) 无条件绝对定位，会和
  // 锚定/测量校正互相拽回再钉住，形成流式输出期间的持续抖动。
  const stickToLatest = useCallback((): void => {
    if (!atBottomRef.current || userScrollingRef.current) return
    if (latestMessageIndexRef.current < 0) return
    const el = chatScrollerRef.current
    if (!el) return
    // 已在（或低于）真实底部就不写；赋值会被浏览器自动鈐制到最大可滚位置。
    if (el.scrollHeight - el.clientHeight - el.scrollTop <= 0) return
    el.scrollTop = el.scrollHeight
  }, [])

  // scroller 注册：Virtuoso 换 key 重建时，新节点出现后重建事件和尺寸观察器。
  const registerChatScroller = useCallback((ref: HTMLElement | Window | null): void => {
    const prev = chatScrollerRef.current
    const next = ref instanceof HTMLElement ? ref : null
    chatScrollerRef.current = next
    setChatScrollerElement((current) => (current === next ? current : next))
    if (next && next !== prev) {
      setSticky(true)
    }
  }, [setSticky])

  // Virtuoso 的位置回调只负责确认“已经抵达底部”。离开底部必须由明确的
  // 用户输入接管，程序测量校正产生的 scroll 事件无权关闭自动跟随。
  const handleAtBottomStateChange = useCallback(
    (bottom: boolean): void => {
      if (!bottom || userScrollingRef.current || atBottomRef.current) return
      setSticky(true)
      // 阈值回调触发时仍可能悬在阈值内几像素，接管后立即钉平。
      stickToLatest()
    },
    [setSticky, stickToLatest]
  )

  const scheduleStickToLatest = useCallback((): void => {
    if (!atBottomRef.current || userScrollingRef.current) return
    if (stickyLayoutFrameRef.current !== null) return
    stickyLayoutFrameRef.current = requestAnimationFrame(() => {
      stickyLayoutFrameRef.current = null
      stickToLatest()
    })
  }, [stickToLatest])

  // Virtuoso 完成项目高度测量后才会更新真实 scrollHeight。正文、Footer、
  // Token 统计以及发送后新增消息都会经过此回调，必须在此时再追一次底部。
  const handleTotalListHeightChanged = useCallback((): void => {
    // 自愈：脱手期间若迟到的重测或内容塌缩把位置带回真实底部，测量落地时
    // 立即收回跟随权，避免“下拉箭头亮着但滚动条已滚不动”的假阳性死锁。
    const el = chatScrollerRef.current
    if (
      el &&
      !atBottomRef.current &&
      !userScrollingRef.current &&
      isScrollViewportAtBottom(el, CHAT_BOTTOM_RESUME_TOLERANCE_PX)
    ) {
      setSticky(true)
    }
    scheduleStickToLatest()
  }, [scheduleStickToLatest, setSticky])

  useLayoutEffect(() => {
    scheduleStickToLatest()
  }, [renderedMessages, scheduleStickToLatest])

  // 挂载真实用户输入监听与视口尺寸观察器。列表内容高度由 Virtuoso 的
  // totalListHeightChanged 驱动，程序滚动不会再冒充用户滚动暂停事件流。
  useEffect(() => {
    const el = chatScrollerElement
    if (!el) return
    const resizeObserver = new ResizeObserver(scheduleStickToLatest)
    const finishUserScrolling = (): void => {
      userScrollTimerRef.current = null
      userScrollingRef.current = false
      setChatScrollActive(false)
      const stoppedAtBottom = isScrollViewportAtBottom(
        el,
        CHAT_BOTTOM_RESUME_TOLERANCE_PX
      )
      setSticky(stoppedAtBottom)
      if (stoppedAtBottom) stickToLatest()
    }
    const markUserScrolling = (finishAfterIdle = true): void => {
      userScrollingRef.current = true
      setChatScrollActive(true)
      // 只要用户产生了有效滚动输入，就立即交还控制权。旧逻辑只在向上滚时
      // 解除吸底，导致处于伪底部时向下寻找 Footer 会被下一次布局回调弹回。
      setSticky(false)
      if (userScrollTimerRef.current !== null) window.clearTimeout(userScrollTimerRef.current)
      userScrollTimerRef.current = finishAfterIdle
        ? window.setTimeout(finishUserScrolling, 180)
        : null
    }
    const handleWheel = (event: WheelEvent): void => {
      const alreadyAtBottom = isScrollViewportAtBottom(
        el,
        CHAT_BOTTOM_RESUME_TOLERANCE_PX
      )
      // 已经位于底部时继续向下滚没有任何有效位移，也不能启动计时器或
      // 再写一次 scrollTop，否则滚轮每一格都会触发无意义的吸底抖动；
      // 但若状态机曾被迟到重测误判脱手，这一格正好就地收回跟随权。
      if (event.deltaY > 0 && alreadyAtBottom) {
        if (!atBottomRef.current && !userScrollingRef.current) {
          setSticky(true)
          stickToLatest()
        }
        return
      }
      markUserScrolling()
    }
    const handleTouchMove = (): void => markUserScrolling()
    const handlePointerDown = (event: PointerEvent): void => {
      const rect = el.getBoundingClientRect()
      const scrollbarGutter = Math.max(12, el.offsetWidth - el.clientWidth + 4)
      if (event.clientX >= rect.right - scrollbarGutter) {
        scrollbarDraggingRef.current = true
        // 拖动滚动条期间不能靠空闲计时器恢复吸底；必须等用户真正松开指针。
        markUserScrolling(false)
      }
    }
    const handlePointerUp = (): void => {
      if (!scrollbarDraggingRef.current) return
      scrollbarDraggingRef.current = false
      finishUserScrolling()
    }
    const handleKeyDown = (event: KeyboardEvent): void => {
      const scrollKeys = ['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ']
      if (!scrollKeys.includes(event.key)) return
      markUserScrolling()
    }
    // 普通 scroll 事件无权解除吸底或设置活跃状态，但可以在「非跟随且非用户
    // 滚动中却已真实落到底部」时自愈——覆盖迟到重测钳位等不产生滚轮输入的死角。
    const handleScroll = (): void => {
      if (atBottomRef.current || userScrollingRef.current) return
      if (isScrollViewportAtBottom(el, CHAT_BOTTOM_RESUME_TOLERANCE_PX)) {
        setSticky(true)
        stickToLatest()
      }
    }

    el.addEventListener('wheel', handleWheel, { passive: true })
    el.addEventListener('touchmove', handleTouchMove, { passive: true })
    el.addEventListener('pointerdown', handlePointerDown, { passive: true })
    el.addEventListener('keydown', handleKeyDown)
    el.addEventListener('scroll', handleScroll, { passive: true })
    window.addEventListener('pointerup', handlePointerUp)
    resizeObserver.observe(el)
    const initialFrame = requestAnimationFrame(stickToLatest)
    return () => {
      el.removeEventListener('wheel', handleWheel)
      el.removeEventListener('touchmove', handleTouchMove)
      el.removeEventListener('pointerdown', handlePointerDown)
      el.removeEventListener('keydown', handleKeyDown)
      el.removeEventListener('scroll', handleScroll)
      window.removeEventListener('pointerup', handlePointerUp)
      resizeObserver.disconnect()
      cancelAnimationFrame(initialFrame)
      if (stickyLayoutFrameRef.current !== null) {
        cancelAnimationFrame(stickyLayoutFrameRef.current)
        stickyLayoutFrameRef.current = null
      }
      if (userScrollTimerRef.current !== null) window.clearTimeout(userScrollTimerRef.current)
      userScrollTimerRef.current = null
      setChatScrollActive(false)
      userScrollingRef.current = false
      scrollbarDraggingRef.current = false
    }
  }, [chatScrollerElement, scheduleStickToLatest, setSticky, stickToLatest])

  // "回到底部"按钮：立即定位到底部并恢复尺寸变化跟随。
  const scrollToLatest = useCallback((): void => {
    if (userScrollTimerRef.current !== null) window.clearTimeout(userScrollTimerRef.current)
    userScrollTimerRef.current = null
    userScrollingRef.current = false
    setChatScrollActive(false)
    setSticky(true)
    stickToLatest()
  }, [setSticky, stickToLatest])

  // 对话导航跳转：先把吸底状态机交还给用户，再执行定位滚动。否则跳转起点在
  // 底部时 atBottomRef 仍为 true，平滑滚动途中任何内容增高都会经
  // totalListHeightChanged 触发 stickToLatest，把视口瞬间拽回底部，两套滚动逻辑打架。
  const jumpToMessage = useCallback(
    (index: number): void => {
      if (userScrollTimerRef.current !== null) {
        window.clearTimeout(userScrollTimerRef.current)
        userScrollTimerRef.current = null
      }
      if (stickyLayoutFrameRef.current !== null) {
        cancelAnimationFrame(stickyLayoutFrameRef.current)
        stickyLayoutFrameRef.current = null
      }
      userScrollingRef.current = false
      setChatScrollActive(false)
      setSticky(false)
      // 虚拟列表估计校正规则：屏幕外未测量条目只能按平均高度估算目标偏移，
      // 平滑动画会先滑向估算位、条目实测后再二次纠偏，视觉上就是来回弹一次。
      // 仅对已渲染区域内的邻近目标保留平滑，跨区远跳直接瞬时精确定位。
      const nearby =
        index >= visibleRange.startIndex - 2 && index <= visibleRange.endIndex + 2
      virtuosoRef.current?.scrollToIndex({
        index,
        align: 'center',
        behavior: nearby ? 'smooth' : 'auto'
      })
    },
    [setSticky, visibleRange]
  )







  // Virtuoso reports the visible range on every scroll frame. Its only consumer is the
  // minimap, so updating that state per-frame would re-render this whole panel and fight
  // the user's scrolling while a message streams in. Throttle to ~10fps (leading + trailing)
  // — smooth enough for marker placement without the render churn.
  const pendingRangeRef = useRef<ListRange | null>(null)
  const lastRangeAtRef = useRef(0)
  const rangeTimerRef = useRef<number | null>(null)
  const handleVirtualRangeChanged = useCallback((range: ListRange): void => {
    pendingRangeRef.current = range
    const now = performance.now()
    if (now - lastRangeAtRef.current >= 100) {
      lastRangeAtRef.current = now
      setVisibleRange(range)
      return
    }
    if (rangeTimerRef.current !== null) return
    const wait = Math.max(0, 100 - (now - lastRangeAtRef.current))
    rangeTimerRef.current = window.setTimeout(() => {
      rangeTimerRef.current = null
      lastRangeAtRef.current = performance.now()
      if (pendingRangeRef.current) setVisibleRange(pendingRangeRef.current)
    }, wait)
  }, [])
  useEffect(
    () => () => {
      if (rangeTimerRef.current !== null) window.clearTimeout(rangeTimerRef.current)
    },
    []
  )





  return (
    <section className="chat-panel">
      <header className="panel-header chat-header">
        <div className="session-history-wrap" ref={sessionPanelRef}>
          <button
            className={`session-current ${showSessions ? 'active' : ''}`}
            onClick={() => setShowSessions((value) => !value)}
          >
            <History size={14} />
            <span>{conversation?.title || '新会话'}</span>
            <ChevronDown size={13} />
          </button>
          {showSessions && (
            <div className="session-popover">
              <header>
                <div className="session-search">
                  <SearchIcon size={13} />
                  <input
                    autoFocus
                    value={sessionQuery}
                    onChange={(event) => setSessionQuery(event.target.value)}
                    placeholder="搜索标题或聊天内容"
                  />
                </div>
                <button
                  className="primary-small subtle-small"
                  onClick={() => {
                    void window.localAgent.app
                      .openConversationCache()
                      .then((folder) => setActionNotice(`已打开会话缓存：${folder}`))
                      .catch((error) =>
                        setActionNotice(error instanceof Error ? error.message : String(error))
                      )
                  }}
                  title="打开会话缓存文件夹"
                >
                  <FolderOpen size={13} /> 缓存
                </button>
                <button
                  className="primary-small"
                  onClick={() => {
                    createConversation()
                    setShowSessions(false)
                  }}
                >
                  <Plus size={13} /> 新建
                </button>
              </header>
              <div className="session-list">
                {filteredConversations.length ? (
                  <Virtuoso
                    data={filteredConversations}
                    computeItemKey={(_index, item) => item.id}
                    itemContent={(_index, item) => (
                      <div
                        className={`session-row ${
                          item.id === activeConversationId ? 'active' : ''
                        }`}
                      >
                        <button
                          className="session-row-main"
                          onClick={() => {
                            setActiveConversation(item.id)
                            setShowSessions(false)
                          }}
                        >
                          <strong>{item.title}</strong>
                          <span>
                            {new Date(item.updatedAt).toLocaleString('zh-CN', {
                              month: '2-digit',
                              day: '2-digit',
                              hour: '2-digit',
                              minute: '2-digit'
                            })}
                            {' · '}
                            {item.messages.length} 条消息
                          </span>
                        </button>
                        <button
                          className="session-row-delete"
                          onClick={() => deleteConversation(item.id)}
                          title="删除会话"
                        >
                          <Trash2 size={12} />
                        </button>
                      </div>
                    )}
                  />
                ) : (
                  <div className="session-empty">未找到聊天记录</div>
                )}
              </div>
            </div>
          )}
        </div>
        <div className="header-actions">
          <button
            className="icon-button" onClick={() => createConversation()} title="新会话">
            <Plus size={16} />
          </button>
          <button
            className="icon-button"
            onClick={() => deleteConversation(activeConversationId)}
            title="删除会话"
          >
            <Trash2 size={15} />
          </button>
        </div>
      </header>

      <div className="chat-scroll-region" ref={scrollRegionRef}>
        {floatingTaskState && (
          <FloatingTaskProgress
            block={floatingTaskState.block}
            messageStatus={floatingTaskState.messageStatus}
          />
        )}
        <div className="message-list">
        {renderedMessages.length ? (
            <Virtuoso
              key={conversation?.id}
              ref={virtuosoRef}
              data={renderedMessages}
              computeItemKey={(_index, message) => message.id}
              // 只保留一套可被用户接管的吸底状态机，避免 Virtuoso 自带跟随抢滚轮。
              followOutput={false}
              alignToBottom
              // 挂载即定位到最后一条消息（长会话打开/切换直接从底部开始）。
              initialTopMostItemIndex={
                initialMessageCount > 0 ? { index: initialMessageCount - 1, align: 'end' } : undefined
              }
              scrollerRef={registerChatScroller}
              atBottomStateChange={handleAtBottomStateChange}
              atBottomThreshold={CHAT_BOTTOM_TOLERANCE_PX}
              totalListHeightChanged={handleTotalListHeightChanged}
              increaseViewportBy={{ top: 500, bottom: 700 }}
              rangeChanged={handleVirtualRangeChanged}

              itemContent={(index, message) => (
                <MessageCard
                  message={message}
                  onReview={(checkpointId) =>
                    useAppStore.getState().setReviewCheckpointId(checkpointId)
                  }
                  onRetry={() => retryMessage(index)}
                  userContentExpanded={expandedUserMessageIds.has(message.id)}
                  onToggleUserContent={() =>
                    setExpandedUserMessageIds((current) => {
                      const next = new Set(current)
                      if (next.has(message.id)) next.delete(message.id)
                      else next.add(message.id)
                      return next
                    })
                  }
                  pendingApproval={approvalForConversation}
                  approvalBlocked={approvalBlocked}
                  workspaceRoot={workspaceRoot}
                  onResolveApproval={(value) => void resolveApproval(value)}
                  onPreviewImage={setPreviewImage}
                  onImageContextMenu={openImageContextMenu}
                />
              )}
            />
          ) : (
            <div className="empty-chat">
              {mode === 'agent' ? (
                <Bot size={18} className="empty-chat-icon" />
              ) : mode === 'image' ? (
                <ImageIcon size={18} className="empty-chat-icon" />
              ) : (
                <MessageSquareText size={18} className="empty-chat-icon" />
              )}
              <h2>
                {mode === 'agent'
                  ? '交给 Agent 处理'
                  : mode === 'image'
                    ? '使用本地工作流生成图片'
                    : '开始本地对话'}
              </h2>
              <p>
                {mode === 'agent'
                  ? '描述目标，Agent 会按专业流程读取、精准修改并验证文件。'
                  : mode === 'image'
                    ? '选择 ComfyUI 工作流与模型，输入中文画面描述即可。'
                    : '支持文本、代码、Markdown、图片、文件和截图粘贴。'}
              </p>
            </div>
          )}
        </div>
        {renderedMessages.length > 0 && !atBottom && (
          <button
            className="scroll-to-bottom-button"
            onClick={scrollToLatest}
            title="回到底部"
          >
            <ChevronDown size={17} />
          </button>
        )}
        {renderedMessages.length > 3 && (
          <ChatMinimap
            messages={renderedMessages}
            range={visibleRange}
            onJump={jumpToMessage}
          />
        )}
      </div>

      <div
        ref={composerWrapRef}
        className={`composer-wrap mode-${mode}`}
        onDragOver={(event) => {
          event.preventDefault()
          event.currentTarget.classList.add('dragging')
        }}
        onDragLeave={(event) => event.currentTarget.classList.remove('dragging')}
        onDrop={(event) => {
          event.preventDefault()
          event.currentTarget.classList.remove('dragging')
          void addFiles(event.dataTransfer.files)
        }}
      >
        <input
          ref={fileInputRef}
          className="hidden-file-input"
          type="file"
          multiple
          onChange={(event) => {
            if (event.target.files) void addFiles(event.target.files)
            event.target.value = ''
          }}
        />

        {actionNotice && (
          <button className="composer-notice" onClick={() => setActionNotice('')}>
            {actionNotice}
            <X size={11} />
          </button>
        )}

        {mode === 'image' && imageQueueItems.length > 0 && (
          <section className={`image-queue-panel ${imageQueueOpen ? 'open' : ''}`}>
            <button
              className="image-queue-summary"
              onClick={() => setImageQueueOpen((value) => !value)}
            >
              <span>
                <ImageIcon size={13} />
                图片生成队列
                <i>{imageQueueItems.length}</i>
              </span>
              <small>
                {imageQueueItems.filter((item) => !item.queued).length} 项生成中
                {imageBatchImageTotal > imageQueueItems.length
                  ? ` · 共 ${imageBatchImageTotal} 张图`
                  : ''}
              </small>
              <ChevronDown size={14} />
            </button>
            {imageQueueOpen && (
              <div className="image-queue-list">
                {imageQueueItems.map((item, index) => {
                  const batch = imageBatches[item.requestId]
                  return (
                    <article className={item.queued ? 'queued' : 'running'} key={item.requestId}>
                      <span>{item.queued ? index + 1 : <LoaderCircle size={12} className="spin" />}</span>
                      <div>
                        <strong>{item.title}</strong>
                        <small>{item.status}</small>
                        {batch && batch.total > 1 && (
                          <div className="image-queue-subrows">
                            {batch.states.map((state, subIndex) => (
                              <span className={`image-queue-subrow ${state}`} key={subIndex}>
                                {state === 'done' ? (
                                  <Check size={10} />
                                ) : state === 'failed' ? (
                                  <X size={10} />
                                ) : state === 'running' ? (
                                  <LoaderCircle size={10} className="spin" />
                                ) : (
                                  <i />
                                )}
                                第 {subIndex + 1}/{batch.total} 张
                              </span>
                            ))}
                          </div>
                        )}
                      </div>
                      <button
                        onClick={() => void stopImageRequest(item.requestId)}
                        title="停止此图片任务"
                      >
                        <X size={12} />
                      </button>
                    </article>
                  )
                })}
              </div>
            )}
          </section>
        )}

        {mode !== 'image' && (
          <ComposerAttachmentStrip hasAttachments={attachments.length > 0}>
            {attachments.map((attachment, index) => (
              attachment.kind === 'image' && attachment.thumbnail ? (
                <figure
                  className="image-attachment-chip clickable"
                  key={`${attachment.name}-${index}`}
                  role="button"
                  tabIndex={0}
                  aria-label={`预览图片：${attachment.name}`}
                  title="点击预览大图"
                  onClick={() =>
                    setPreviewImage({
                      src: attachment.data || attachment.thumbnail!,
                      name: attachment.name
                    })
                  }
                  onKeyDown={(event) => {
                    if (event.key !== 'Enter' && event.key !== ' ') return
                    event.preventDefault()
                    setPreviewImage({
                      src: attachment.data || attachment.thumbnail!,
                      name: attachment.name
                    })
                  }}
                >
                  <img src={attachment.thumbnail} alt={attachment.name} />
                  <button
                    type="button"
                    title="移除图片"
                    onClick={(event) => {
                      event.stopPropagation()
                      setAttachments((current) =>
                        current.filter((_, itemIndex) => itemIndex !== index)
                      )
                    }}
                    onKeyDown={(event) => event.stopPropagation()}
                  >
                    <X size={12} />
                  </button>
                  <figcaption>{attachment.name}</figcaption>
                </figure>
              ) : (
                <span className="attachment-chip" key={`${attachment.name}-${index}`}>
                  <File size={12} />
                  {attachment.name}
                  <button
                    onClick={() =>
                      setAttachments((current) =>
                        current.filter((_, itemIndex) => itemIndex !== index)
                      )
                    }
                  >
                    <X size={11} />
                  </button>
                </span>
              )
            ))}
          </ComposerAttachmentStrip>
        )}

        <div className="composer-tools">
          {mode !== 'image' ? (
            <>
              <button
                className="composer-tool composer-tool-icon"
                onClick={() => fileInputRef.current?.click()}
                aria-label="添加文件"
                title="添加文件"
              >
                <Paperclip size={14} />
              </button>
              {/* 连续上下文开启时主进程已禁用历史 grep，开关无意义，直接隐藏。 */}
              {!continuousContext && (
                <button
                  className={`composer-tool composer-tool-icon history-read-toggle ${historyEnabled ? 'on' : ''}`}
                  onClick={() => setHistoryEnabled((value) => !value)}
                  aria-label="会话历史检索"
                  aria-pressed={historyEnabled}
                  title={
                    historyEnabled
                      ? '历史记录检索已开启：AI 可 grep 会话历史，点击关闭'
                      : '历史记录检索已关闭：AI 无法读取会话历史，点击开启'
                  }
                >
                  <History size={14} />
                </button>
              )}
              <button
                className={`composer-tool composer-tool-icon context-continuity-toggle ${continuousContext ? 'on' : ''}`}
                onClick={() => setContinuousContext((value) => !value)}
                aria-label="连续上下文"
                aria-pressed={continuousContext}
                title={
                  continuousContext
                    ? '连续上下文已开启：新消息携带最近对话原文，保持前缀命中 KV 缓存，点击改为每轮重置'
                    : '连续上下文已关闭：每轮仅携带当前消息，点击开启连续上下文'
                }
              >
                <Link2 size={14} />
              </button>
              <div className="composer-skill-picker">
                <button
                  ref={skillButtonRef}
                  className={`composer-tool ${enabledSelectedSkillIds.length > 0 ? 'active' : ''}`}
                  onClick={() => {
                    if (showSkills) {
                      setShowSkills(false)
                      setSkillMenuPosition(null)
                    } else {
                      const rect = skillButtonRef.current?.getBoundingClientRect()
                      if (rect) {
                        const menuWidth = 248
                        const safeGap = 8
                        const estimatedHeight = Math.min(
                          300,
                          Math.max(48, enabledSkills.length * 36 + 12)
                        )
                        const roomAbove = rect.top - safeGap
                        const roomBelow = window.innerHeight - rect.bottom - safeGap
                        const opensAbove =
                          roomAbove >= Math.min(estimatedHeight, 160) || roomAbove > roomBelow
                        setSkillMenuPosition({
                          left: Math.max(
                            safeGap,
                            Math.min(rect.left, window.innerWidth - menuWidth - safeGap)
                          ),
                          ...(opensAbove
                            ? { bottom: window.innerHeight - rect.top + 6 }
                            : { top: rect.bottom + 6 })
                        })
                      }
                      setShowSkills(true)
                    }
                  }}
                  title={
                    enabledSelectedSkillIds.length
                      ? `已启用 ${enabledSelectedSkillIds.length} 个 Skill，点击切换`
                      : '选择当前会话使用的 Skill'
                  }
                >
                  <Sparkles size={14} />
                  {enabledSelectedSkillIds.length || ''}
                </button>
              </div>
              {/* 启用后会展示文件名，放在工具栏末尾避免挤占纯图标按钮。 */}
              <button
                className={`composer-tool composer-tool-icon ${attachCurrent ? 'active' : ''}`}
                onClick={() => setAttachCurrent((value) => !value)}
                disabled={!activeFilePath}
                aria-label="引用当前文件"
                title={
                  attachCurrent && activeFilePath
                    ? `已引用：${activeFilePath}`
                    : activeFilePath
                      ? '点击引用当前文件'
                      : '请先打开文件'
                }
              >
                <FilePlus2 size={14} />
                {attachCurrent && activeFilePath
                  ? activeFilePath.split(/[\\/]/).pop()
                  : ''}
              </button>
              {running && activePending?.[1].kind !== 'image' && !contextCompacting && (
                <button
                  type="button"
                  className="composer-tool loop-stop-retry"
                  onClick={() => void stopLoopAndRetry()}
                  disabled={restartingAfterLoopStop}
                  title="手动截断当前输出，并在本会话原地继续"
                >
                  <RotateCcw size={14} />
                  {restartingAfterLoopStop ? '截断中' : '终止重发'}
                </button>
              )}
            </>
          ) : (
            <>
              <button
                className="image-settings-trigger"
                onClick={() => setImageSettingsOpen(true)}
                title="打开图片生成设置"
              >
                <Settings2 size={13} />
                <span>
                  {selectedComfyWorkflow
                    ? `${selectedComfyWorkflow.name} · ${selectedImageSizeLabel} · ${selectedImageSteps} Steps`
                    : discoveringWorkflows
                      ? '正在读取本地工作流'
                      : '配置图片生成'}
                </span>
              </button>
              {imagePendingCount > 0 && (
                <span className="image-queue-badge">队列 {imagePendingCount}</span>
              )}
            </>
          )}
          {mode === 'agent' && (
            <span className="agent-scope">
              <FilePlus2 size={13} />
              {workspaceRoot ? `CWD：${workspaceRoot.split(/[\\/]/).pop()}` : '未设置 CWD'}
            </span>
          )}
          {lmContextState && (
            <ContextRing
              used={lmContextState.usedTokens}
              limit={lmContextState.limitTokens}
              compacting={lmContextState.compacting}
              estimated={lmContextState.estimated}
            />
          )}
        </div>

        <div
          className={`composer ${
            running && activePending?.[1].kind === 'agent' ? 'accepting-guidance' : ''
          } ${mode === 'image' && imagePendingCount > 0 ? 'image-queue-active' : ''}`}
        >
          {mode !== 'image' && mentionSuggestions.length > 0 && (
            <div className="mention-popup">
              <div className="mention-title">
                <AtSign size={12} /> 引用文件
              </div>
              {mentionSuggestions.map((entry) => (
                <button key={entry.path} onMouseDown={() => chooseMention(entry)}>
                  <FileTextIcon />
                  <span>{entry.label}</span>
                </button>
              ))}
            </div>
          )}
          {approvalForConversation && (
            <div className="inline-approval-warning composer-approval-alert" role="alert">
              <ShieldCheck size={12} />
              Agent 正在等待你的确认：{approvalForConversation.title}（{approvalForConversation.toolName}）。请在上方消息流中允许或拒绝。
            </div>
          )}
          <textarea
            ref={textareaRef}
            defaultValue=""
            disabled={false}
            readOnly={false}
            aria-disabled="false"
            onChange={(event) => {
              markComposerInputActive()
              syncComposerInputState(event.target.value)
            }}
            onPaste={(event) => {
              if (mode === 'image') return
              const files = event.clipboardData.files
              if (files.length) {
                event.preventDefault()
                void addFiles(files)
                return
              }
              const pastedText = event.clipboardData.getData('text/plain')
              if (
                pastedText.length >= LONG_PASTE_ATTACHMENT_THRESHOLD &&
                attachments.length < MAX_MESSAGE_ATTACHMENTS
              ) {
                event.preventDefault()
                void addPastedTextAttachment(pastedText)
              }
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey && mentionSuggestions.length === 0) {
                event.preventDefault()
                void sendMessage()
              }
            }}
            placeholder={
              approvalForConversation
                ? 'Agent 正在等待你确认操作，请在消息流中处理审批'
                : running && activePending?.[1].kind === 'agent'
                ? 'Agent 正在工作，可随时补充细节或纠正方向'
                : mode === 'agent'
                ? '描述任务，输入 @ 引用文件，高亮代码会自动携带'
                : mode === 'image'
                  ? '用中文描述想要的画面，AI 会生成并丰富英文 Prompt'
                  : '输入消息，支持 @文件、拖入附件和粘贴截图'
            }
            rows={3}
          />
          {mode === 'image' ? (
            <>
              <button
                className={`send-button ${imagePendingCount > 0 ? 'queue-add' : ''}`}
                onClick={() => void sendMessage()}
                disabled={!hasInput || !selectedComfyWorkflow || hasBlockingPending}
                title={imagePendingCount > 0 ? '加入图片队列' : '生成图片'}
              >
                {imagePendingCount > 0 ? <Plus size={16} /> : <Sparkles size={16} />}
              </button>
              {imagePendingCount > 0 && (
                <button
                  className="send-button stop image-stop"
                  onClick={() => void stop()}
                  title="停止当前图片生成"
                >
                  <Square size={14} fill="currentColor" />
                </button>
              )}
            </>
          ) : running ? (
            <>
              {activePending?.[1].kind === 'agent' && (
                <button
                  className="send-button guide"
                  onClick={() => void sendMessage()}
                  disabled={!hasInput && !attachments.length}
                  title="发送运行中引导"
                >
                  <Send size={16} />
                </button>
              )}
              <button className="send-button stop" onClick={() => void stop()} title="停止">
                <Square size={15} fill="currentColor" />
              </button>
            </>
          ) : (
            <button
              className="send-button"
              onClick={() => void sendMessage()}
              disabled={!hasInput && !attachments.length}
              title="发送"
            >
              <Send size={17} />
            </button>
          )}
        </div>

        <div className="composer-footer-controls">
          <div
            className={`permission-picker${
              agentPermissionMode === 'full-access'
                ? ' full-access'
                : agentPermissionMode === 'root-access'
                  ? ' root-access'
                  : ''
            }`}
            title="控制 Agent 可执行的操作；无权限仅联网与出图，完全权限免确认但仍限工作区内，Root 权限可访问本机任意路径，请谨慎使用"
          >
            {agentPermissionMode === 'full-access' || agentPermissionMode === 'root-access' ? (
              <ShieldAlert size={13} />
            ) : (
              <ShieldCheck size={13} />
            )}
            <MacSelect
              value={agentPermissionMode}
              ariaLabel="Agent 权限"
              groups={[{ options: [
                { value: 'no-access', label: '无权限' },
                { value: 'read-only', label: '只读' },
                { value: 'read-write-manual', label: '手动' },
                { value: 'read-write-auto', label: '自动' },
                { value: 'full-access', label: '完全' },
                { value: 'root-access', label: 'Root' }
              ] }]}
              onChange={(value) => setAgentPermissionMode(value as AgentPermissionMode)}
            />
          </div>
          {serverEffortOptions ? (
            <div
              className="thinking-picker capability-supported"
              title={`服务端 chat template 声明的思考档位：${serverEffortOptions.join(' / ')}；按声明原样下发`}
            >
              <BrainCircuit size={13} />
              <MacSelect
                value={
                  thinkingMode === 'off' && serverEffortOptions.includes('off')
                    ? 'off'
                    : serverEffortOptions.includes(reasoningEffort)
                      ? reasoningEffort
                      : serverEffortOptions.includes('high')
                        ? 'high'
                        : serverEffortOptions[0]
                }
                disabled={!model.model}
                ariaLabel="Thinking 档位"
                groups={[{
                  options: serverEffortOptions.map((option) => ({
                    value: option,
                    label: option
                  }))
                }]}
                onChange={(value) => {
                  if (!conversation) return
                  if (value === 'off') {
                    setConversationThinkingMode(
                      conversation.id,
                      thinkingModelKey(model),
                      'off'
                    )
                    return
                  }
                  setConversationThinkingMode(
                    conversation.id,
                    thinkingModelKey(model),
                    'on'
                  )
                  if (
                    value === 'low' ||
                    value === 'medium' ||
                    value === 'high' ||
                    value === 'xhigh'
                  ) {
                    setConversationReasoningEffort(conversation.id, value)
                  }
                }}
              />
            </div>
          ) : qwenReasoning && thinkingCapability !== 'unsupported' ? (
            <div
              className="thinking-picker capability-supported"
              title="控制当前会话的思考等级；关闭后不发送思考内容"
            >
              <BrainCircuit size={13} />
              <MacSelect
                value={
                  thinkingMode === 'off'
                    ? 'off'
                    : reasoningEffort === 'low' ||
                        reasoningEffort === 'high' ||
                        reasoningEffort === 'xhigh'
                      ? reasoningEffort
                      : 'high'
                }
                disabled={!model.model}
                ariaLabel="Thinking 等级"
                groups={[{ options: [
                  { value: 'off', label: 'off' },
                  { value: 'low', label: 'low' },
                  { value: 'high', label: 'high' },
                  { value: 'xhigh', label: 'xhigh' }
                ] }]}
                onChange={(value) => {
                  if (!conversation) return
                  if (value === 'off') {
                    setConversationThinkingMode(
                      conversation.id,
                      thinkingModelKey(model),
                      'off'
                    )
                    return
                  }
                  setConversationThinkingMode(
                    conversation.id,
                    thinkingModelKey(model),
                    'on'
                  )
                  setConversationReasoningEffort(conversation.id, value as ReasoningEffort)
                }}
              />
            </div>
          ) : (
          <div
            className={`thinking-picker capability-${thinkingCapability}`}
            title={
              thinkingCapability === 'unsupported'
                ? '当前模型明确不支持 Thinking'
                : thinkingCapability === 'always'
                  ? '当前模型始终启用 Thinking'
                  : thinkingCapability === 'unknown'
                    ? '模型能力未知；手动开启后会尝试使用服务对应的 Thinking 参数'
                    : '控制当前会话的 Thinking 模式'
            }
          >
            <BrainCircuit size={13} />
            <MacSelect
              value={
                thinkingCapability === 'unsupported'
                  ? 'unsupported'
                  : thinkingCapability === 'always'
                    ? 'always'
                    : thinkingMode
              }
              disabled={
                !model.model ||
                thinkingCapability === 'unsupported' ||
                thinkingCapability === 'always'
              }
              ariaLabel="Thinking 模式"
              groups={[{ options: thinkingCapability === 'unsupported'
                ? [{ value: 'unsupported', label: '不支持' }]
                : thinkingCapability === 'always'
                  ? [{ value: 'always', label: '常开' }]
                  : [
                      { value: 'auto', label: '自动' },
                      { value: 'on', label: '开启' },
                      { value: 'off', label: '关闭' }
                    ] }]}
              onChange={(value) => {
                if (!conversation) return
                setConversationThinkingMode(
                  conversation.id,
                  thinkingModelKey(model),
                  value as ThinkingMode
                )
              }}
            />
          </div>
          )}
          <div className="model-picker">
            <span className={`status-dot ${selectedModelId ? 'online' : 'offline'}`} />
            <MacSelect
              value={selectedModelId}
              ariaLabel="选择模型"
              align="right"
              menuMinWidth={220}
              placeholder="选择模型"
              groups={(['自定义', 'LM Studio', 'llama.cpp'] as const)
                .map((source) => ({
                  label: source,
                  options: displayedModels
                    .filter((item) => item.source === source)
                    .map((item) => ({
                      value: item.id,
                      label: `${item.name}${item.contextLength ? ` · ${Math.round(item.contextLength / 1024)}K` : ''}`
                    }))
                }))
                .filter((group) => group.options.length)}
              onChange={(selectedId) => {
                const selected = displayedModels.find((item) => item.id === selectedId)
                if (!selected) {
                  const clearedModel = {
                    ...model,
                    model: '',
                    baseUrl: '',
                    apiKey: undefined,
                    connectionId: undefined,
                    contextLength: undefined,
                    maxContextLength: undefined,
                    reasoningOptions: undefined,
                    defaultReasoningOption: undefined,
                    thinkingMode: undefined
                  }
                  setModel(clearedModel)
                  if (conversation) {
                    setConversationThinkingMode(conversation.id, '', 'auto')
                  }
                  return
                }
                void (async () => {
                  const apiKey = selected.connectionId
                    ? await window.localAgent.credentials.getModelApiKey(selected.connectionId)
                    : undefined
                  setActionNotice('')
                  const nextModel = await withLatestLocalContext({
                    provider: selected.provider,
                    baseUrl: selected.baseUrl,
                    model: selected.name,
                    apiKey: apiKey || undefined,
                    connectionId: selected.connectionId,
                    contextLength: selected.contextLength,
                    maxContextLength: selected.maxContextLength,
                    reasoningOptions: selected.reasoningOptions,
                    defaultReasoningOption: selected.defaultReasoningOption
                  })
                  setModel(nextModel)
                  if (conversation) {
                    const nextKey = thinkingModelKey(nextModel)
                    setConversationThinkingMode(
                      conversation.id,
                      nextKey,
                      modelThinkingModes[nextKey] ?? 'auto'
                    )
                  }
                })()
              }}
            />
          </div>
        </div>
      </div>

      {mode === 'image' && imageSettingsOpen && (
        <div
          className="image-settings-backdrop"
          role="presentation"
          onPointerDown={() => setImageSettingsOpen(false)}
        >
          <section
            className="image-settings-dialog"
            role="dialog"
            aria-modal="true"
            aria-label="图片生成设置"
            onPointerDown={(event) => event.stopPropagation()}
          >
            <header>
              <div>
                <span className="image-settings-icon"><ImageIcon size={18} /></span>
                <div>
                  <strong>图片生成设置</strong>
                  <small>配置实时生效，直接调用本地 ComfyUI 工作流</small>
                </div>
              </div>
              <button onClick={() => setImageSettingsOpen(false)} title="关闭">
                <X size={17} />
              </button>
            </header>

            <div className="image-settings-content">
              <section className="image-settings-card">
                <div className="image-settings-card-title">
                  <div>
                    <strong>本地工作流</strong>
                    <small>自动读取 G:\StabilityMatrix\data</small>
                  </div>
                  <button
                    className="image-settings-refresh"
                    onClick={() => void discoverComfyWorkflows()}
                    disabled={discoveringWorkflows}
                    title="重新读取本地工作流"
                  >
                    <RefreshCw size={14} className={discoveringWorkflows ? 'spin' : ''} />
                    刷新
                  </button>
                </div>
                {selectedComfyWorkflow ? (
                  <label className="image-settings-field">
                    <span>工作流</span>
                    <MacSelect
                      value={selectedComfyWorkflow.id}
                      ariaLabel="选择工作流"
                      groups={[{
                        options: comfyWorkflows.map((workflow) => ({
                          value: workflow.id,
                          label: workflow.name
                        }))
                      }]}
                      onChange={setSelectedComfyWorkflowId}
                    />
                    <small title={selectedComfyWorkflow.sourcePath}>
                      {selectedComfyWorkflow.sourcePath}
                    </small>
                  </label>
                ) : (
                  <div className="image-settings-empty">
                    {discoveringWorkflows ? (
                      <><LoaderCircle size={18} className="spin" /> 正在读取本地工作流</>
                    ) : (
                      <><ImageIcon size={18} /> 暂未发现可执行的图片工作流</>
                    )}
                  </div>
                )}
              </section>

              <section className="image-settings-card">
                <div className="image-settings-card-title">
                  <div>
                    <strong>生成参数</strong>
                    <small>保留工作流中的 VAE 与其余节点配置</small>
                  </div>
                </div>
                <div className="image-settings-grid">
                  <label className="image-settings-field">
                    <span>模型</span>
                    <MacSelect
                      value={selectedImageModel}
                      disabled={!selectedComfyWorkflow}
                      ariaLabel="选择模型"
                      groups={[{
                        options: imageModelOptions.map((item) => ({ value: item, label: item }))
                      }]}
                      onChange={(value) =>
                        selectedComfyWorkflow &&
                        updateComfyWorkflow(selectedComfyWorkflow.id, {
                          selectedModel: value
                        })
                      }
                    />
                  </label>
                </div>
                {selectedComfyWorkflow && (
                  <small className="image-size-note">
                    画面比例、尺寸与采样步数由 AI 在生成时自行决定，默认 1:1
                  </small>
                )}
              </section>

              <section className="image-settings-card">
                <div className="image-settings-card-title">
                  <div>
                    <strong>ComfyUI 服务</strong>
                    <small>{comfyInspection?.message || '等待连接检测'}</small>
                  </div>
                  <span className={`comfy-state ${comfyInspection?.connected ? 'online' : ''}`}>
                    <i />
                    {inspectingComfy
                      ? '检测中'
                      : comfyInspection?.connected
                        ? '已连接'
                        : '未连接'}
                  </span>
                </div>
                <label className="image-settings-field">
                  <span>服务地址</span>
                  <input
                    value={comfyBaseUrl}
                    onChange={(event) => setComfyBaseUrl(event.target.value)}
                    placeholder="http://127.0.0.1:8188"
                  />
                </label>
                <button
                  className="image-unload-button"
                  onClick={() => void unloadComfyModels()}
                  disabled={freeingComfy || imagePendingCount > 0}
                  title={imagePendingCount > 0 ? '图片队列运行时不能卸载模型' : '卸载图片模型并释放显存'}
                >
                  {freeingComfy ? <LoaderCircle size={14} className="spin" /> : <Square size={12} />}
                  {freeingComfy ? '正在释放显存' : '卸载当前图片模型'}
                </button>
              </section>
            </div>
          </section>
        </div>
      )}

      {previewImage && (
        <div
          className="message-image-lightbox"
          role="dialog"
          aria-modal="true"
          aria-label={`图片预览：${previewImage.name}`}
          onPointerDown={() => setPreviewImage(null)}
        >
          <div
            className="message-image-lightbox-stage"
          >
            <img
              src={previewImage.src}
              alt={previewImage.name}
              onPointerDown={(event) => event.stopPropagation()}
            />
          </div>
        </div>
      )}

      {imageContextMenu && (
        <div
          className="image-context-menu"
          style={{ left: imageContextMenu.x, top: imageContextMenu.y }}
          onPointerDown={(event) => event.stopPropagation()}
        >
          <button onClick={() => void runImageAction('open')}>
            <ExternalLink size={13} /> 打开图片
          </button>
          <button onClick={() => void runImageAction('reveal')}>
            <FolderOpen size={13} /> 在文件夹中显示
          </button>
          <button onClick={() => void runImageAction('saveAs')}>
            <Download size={13} /> 另存为
          </button>
        </div>
      )}
      {showSkills && skillMenuPosition && createPortal(
        <div
          ref={skillMenuRef}
          className="composer-skill-menu"
          style={{
            left: skillMenuPosition.left,
            top: skillMenuPosition.top,
            bottom: skillMenuPosition.bottom
          }}
          onPointerDown={(event) => event.stopPropagation()}
        >
          {enabledSkills.length ? enabledSkills.map((skill) => {
            const selected = conversation?.skillIds?.includes(skill.id) ?? false
            return (
              <button
                type="button"
                className={selected ? 'selected' : ''}
                key={skill.id}
                onClick={() => {
                  if (!conversation) return
                  const current = conversation.skillIds ?? []
                  setConversationSkillIds(
                    conversation.id,
                    selected
                      ? current.filter((id) => id !== skill.id)
                      : [...current, skill.id]
                  )
                }}
              >
                <span>{skill.name}</span>
                {selected && <Check size={13} />}
              </button>
            )
          }) : <small>请先在设置中启用 Skill</small>}
        </div>,
        document.body
      )}
    </section>
  )
}

function FileTextIcon(): React.JSX.Element {
  return <File size={13} />
}
