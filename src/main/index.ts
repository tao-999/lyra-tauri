import { app, BrowserWindow, dialog, ipcMain, net, protocol, safeStorage, session, shell } from 'electron'
import {
  execFile,
  spawn,
  spawnSync,
  type ChildProcess
} from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  promises as fs,
  statSync,
  renameSync,
  rmSync,
  watch as watchPath,
  writeFileSync,
  type FSWatcher
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { spawn as spawnPty, type IPty } from '@lydell/node-pty'
import {
  buildFileTree,
  copyWorkspaceEntryToDirectory,
  createWorkspaceEntry,
  deleteWorkspaceEntry,
  duplicateWorkspaceEntry,
  moveWorkspaceEntryToDirectory,
  readTextFile,
  readTextFileDetailed,
  renameWorkspaceEntry,
  renameWorkspaceRoot,
  searchWorkspace,
  terminateSearchWorkers,
  writeTextFile
} from './files'
import {
  workspaceChangeTracker,
  type WorkspaceChangeKind,
  type WorkspaceChangeSource
} from './workspace-change-tracker.ts'
import {
  runAgent,
  runWebChat,
  type AgentUserFileEditLock
} from './agent'
import { mcpManager, type McpServerConfig } from './mcp'
import {
  deleteConversationStorage,
  loadConversations,
  migrateLegacyConversations,
  upsertConversationMessage,
  upsertConversationMetadata
} from './conversation-storage'
import {
  discoverComfyWorkflows,
  freeComfyMemory,
  inspectComfyWorkflow,
  interruptComfy,
  runComfyWorkflow
} from './comfy'
import {
  addUsage,
  checkModelsOnline,
  discoverLocalModels,
  inspectModelContext,
  sameModel,
  streamChat,
  unloadLocalModel,
  type LlmMessage
} from './models'
import { GenerationInterruptLatch } from './generation-interrupt'
import { skillReminderBlock } from './skill-reminder'
import { TerminalOutputDecoder } from './terminal-encoding'
import type {
  AgentApproval,
  AgentEvent,
  AgentGuideRequest,
  AgentStartRequest,
  AgentChange,
  ChatStartRequest,
  CodeRunRequest,
  CodeRunResult,
  CommandRequest,
  ComfyWorkflow,
  ImageGenerationRequest,
  FileEncoding,
  ModelConfig,
  PersistedConversation,
  ChatAttachment,
  ChatMessage,
  TokenUsage,
  TerminalCreateRequest,
  WorkspaceChangePayload
} from '../shared/types'

// 主进程 stdout 若是断管（启动它的终端被关闭、进程被 detach、父进程先退出），
// 任何一句 console.log/console.error 都会触发 EPIPE；没有兜底时会升级成
// “A JavaScript error occurred in the main process” 弹窗且关不掉。给 stdout/stderr
// 挂上 error 监听，断管时日志静默失败，应用不再因此崩溃。
process.stdout?.on('error', () => undefined)
process.stderr?.on('error', () => undefined)

let mainWindow: BrowserWindow | null = null
const chatControllers = new Map<string, AbortController>()
const agentControllers = new Map<string, AbortController>()
const generationInterrupts = new GenerationInterruptLatch()
const imageControllers = new Map<string, AbortController>()
const agentGuidanceQueues = new Map<string, AgentGuideRequest[]>()
const agentUserFileEditStates = new Map<
  string,
  { workspaceRoot: string; locks: Map<string, AgentUserFileEditLock> }
>()
const agentApprovalResolvers = new Map<
  string,
  { resolve: (approved: boolean) => void; cleanup: () => void }
>()
// 运行中 agent 的可重连会话：事件环形缓冲，供渲染层重载后回放接回。
type LiveAgentSession = {
  requestId: string
  conversationId: string
  assistantMessageId: string
  modelLabel: string
  provider: string
  buffer: AgentEvent[]
  paused: boolean
  finishedAt?: number
}
const AGENT_EVENT_BUFFER_LIMIT = 500
const agentLiveSessions = new Map<string, LiveAgentSession>()
const commandProcesses = new Map<string, ChildProcess>()
const terminalProcesses = new Map<string, IPty>()
const workspaceWatchers = new Map<string, FSWatcher>()
const workspaceWatchTimers = new Map<string, NodeJS.Timeout>()
const workspaceWatchBatches = new Map<
  string,
  {
    paths: Set<string>
    kind: WorkspaceChangeKind
    sources: Set<WorkspaceChangeSource>
  }
>()
let lastRequestedModel: ModelConfig | null = null
const imageQueue: ImageGenerationRequest[] = []
let activeImageRequest: ImageGenerationRequest | null = null
let imageQueueProcessing = false
let persistentStateWriteChain: Promise<void> = Promise.resolve()

const PERSISTED_STATE_NAME = 'local-agent-studio'

function persistedStateDirectory(): string {
  return path.join(app.getPath('userData'), 'state')
}

function persistedStatePath(name: string): string {
  if (name !== PERSISTED_STATE_NAME) throw new Error('未知的持久化状态名称')
  return path.join(persistedStateDirectory(), `${name}.json`)
}

function persistedConversationsDirectory(): string {
  return path.join(persistedStateDirectory(), 'conversations')
}

async function readPersistedStateWithConversations(name: string): Promise<string | null> {
  let raw: string
  try {
    raw = await fs.readFile(persistedStatePath(name), 'utf8')
  } catch {
    return null
  }
  const envelope = JSON.parse(raw) as {
    state?: { conversations?: PersistedConversation[]; [key: string]: unknown }
    version?: number
  }
  if (!envelope.state) return raw
  const legacyConversations = Array.isArray(envelope.state.conversations)
    ? envelope.state.conversations
    : []
  if (legacyConversations.length) {
    // 一次性把旧版整库迁入分片目录。迁移完成后立刻瘦身主状态文件，
    // 后续任意一条消息都只会写自己的分片，绝不再次序列化整份历史。
    await migrateLegacyConversations(persistedConversationsDirectory(), legacyConversations)
    const compactEnvelope = {
      ...envelope,
      state: { ...envelope.state }
    }
    delete compactEnvelope.state.conversations
    await writePersistedState(name, JSON.stringify(compactEnvelope))
    return JSON.stringify(envelope)
  }
  const conversations = await loadConversations(persistedConversationsDirectory())
  return JSON.stringify({
    ...envelope,
    state: { ...envelope.state, conversations }
  })
}

function writePersistedStateSync(name: string, value: string): void {
  const target = persistedStatePath(name)
  const temporary = `${target}.tmp`
  mkdirSync(path.dirname(target), { recursive: true })
  writeFileSync(temporary, value, 'utf8')
  try {
    renameSync(temporary, target)
  } catch {
    rmSync(target, { force: true })
    renameSync(temporary, target)
  }
}

async function writePersistedState(name: string, value: string): Promise<void> {
  persistentStateWriteChain = persistentStateWriteChain
    .catch(() => undefined)
    .then(() => {
      writePersistedStateSync(name, value)
    })
  return persistentStateWriteChain
}

async function shellEnvironment(): Promise<NodeJS.ProcessEnv> {
  const environment = { ...process.env }
  if (environment.HTTP_PROXY || environment.HTTPS_PROXY || environment.ALL_PROXY) {
    return environment
  }
  try {
    const route = await session.defaultSession.resolveProxy('https://download.pytorch.org/')
    const proxy = route
      .split(';')
      .map((item) => item.trim())
      .find((item) => /^(?:PROXY|HTTPS?)\s+/i.test(item))
    if (!proxy) return environment
    const address = proxy.replace(/^(?:PROXY|HTTPS?)\s+/i, '').trim()
    if (!address) return environment
    const proxyUrl = `http://${address}`
    environment.HTTP_PROXY = proxyUrl
    environment.HTTPS_PROXY = proxyUrl
    environment.http_proxy = proxyUrl
    environment.https_proxy = proxyUrl
  } catch {
    // Keep the inherited environment when the system proxy cannot be resolved.
  }
  return environment
}

// 交互终端使用的 shell：优先 pwsh 7，其次 Windows PowerShell，最后 cmd。
function terminalShellSpec(): { command: string; args: string[]; label: string } {
  if (process.platform === 'win32') {
    const available = (command: string): boolean =>
      spawnSync('where.exe', [command], { windowsHide: true, stdio: 'ignore' }).status === 0
    if (available('pwsh.exe')) return { command: 'pwsh.exe', args: ['-NoLogo'], label: 'PowerShell 7' }
    if (available('powershell.exe'))
      return { command: 'powershell.exe', args: ['-NoLogo'], label: 'PowerShell' }
    return { command: 'cmd.exe', args: [], label: '命令提示符' }
  }
  const shellPath = process.env.SHELL || '/bin/bash'
  return { command: shellPath, args: ['-i'], label: path.basename(shellPath) }
}

type SecureCredentials = {
  modelApiKeys?: Record<string, string>
}

function secureCredentialsPath(): string {
  return path.join(app.getPath('userData'), 'secure-credentials.json')
}

async function readSecureCredentials(): Promise<SecureCredentials> {
  try {
    const content = await fs.readFile(secureCredentialsPath(), 'utf8')
    const stored = JSON.parse(content) as Record<string, unknown>
    if (!safeStorage.isEncryptionAvailable()) return {}
    const encryptedModelKeys =
      stored.modelApiKeys && typeof stored.modelApiKeys === 'object'
        ? (stored.modelApiKeys as Record<string, string>)
        : {}
    return {
      modelApiKeys: Object.fromEntries(
        Object.entries(encryptedModelKeys).flatMap(([id, encrypted]) => {
          try {
            return [[id, safeStorage.decryptString(Buffer.from(encrypted, 'base64'))]]
          } catch {
            return []
          }
        })
      )
    }
  } catch {
    return {}
  }
}

async function writeSecureCredentials(credentials: SecureCredentials): Promise<void> {
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error('当前系统无法启用安全凭据存储，请检查 Windows 登录凭据服务')
  }
  const modelApiKeys = Object.fromEntries(
    Object.entries(credentials.modelApiKeys ?? {})
      .filter(([, value]) => value.trim())
      .map(([id, value]) => [id, safeStorage.encryptString(value.trim()).toString('base64')])
  )
  const stored = {
    ...(Object.keys(modelApiKeys).length ? { modelApiKeys } : {})
  }
  if (!Object.keys(stored).length) {
    await fs.rm(secureCredentialsPath(), { force: true })
    return
  }
  await fs.mkdir(path.dirname(secureCredentialsPath()), { recursive: true })
  await fs.writeFile(
    secureCredentialsPath(),
    JSON.stringify(stored, null, 2),
    'utf8'
  )
}

async function saveModelApiKey(connectionId: string, apiKey: string): Promise<void> {
  const current = await readSecureCredentials()
  const modelApiKeys = { ...(current.modelApiKeys ?? {}) }
  if (apiKey.trim()) modelApiKeys[connectionId] = apiKey.trim()
  else delete modelApiKeys[connectionId]
  await writeSecureCredentials({ ...current, modelApiKeys })
}

function normalizeWorkspaceFile(root: string, filePath: string): string | null {
  const absoluteRoot = path.resolve(root)
  const absolute = path.resolve(absoluteRoot, filePath)
  const relative = path.relative(absoluteRoot, absolute)
  if (relative.startsWith('..') || path.isAbsolute(relative)) return null
  return absolute.toLocaleLowerCase()
}

function recordUserFileEdit(
  root: string,
  filePath: string,
  revision: number,
  startLine: number,
  endLine: number
): void {
  const normalized = normalizeWorkspaceFile(root, filePath)
  if (!normalized || !Number.isSafeInteger(revision) || revision < 1) return
  const safeStartLine = Number.isSafeInteger(startLine) && startLine >= 1 ? startLine : 1
  const safeEndLine =
    Number.isSafeInteger(endLine) && endLine >= safeStartLine ? endLine : safeStartLine
  for (const state of agentUserFileEditStates.values()) {
    if (
      path.resolve(state.workspaceRoot).toLocaleLowerCase() !==
      path.resolve(root).toLocaleLowerCase()
    ) {
      continue
    }
    const previous = state.locks.get(normalized)
    state.locks.set(normalized, {
      path: path.resolve(root, filePath),
      revision,
      startLine: Math.min(previous?.startLine ?? safeStartLine, safeStartLine),
      endLine: Math.max(previous?.endLine ?? safeEndLine, safeEndLine),
      saved: false,
      changedAt: Date.now()
    })
  }
}

function markUserFileEditSaved(root: string, filePath: string, revision: number): void {
  const normalized = normalizeWorkspaceFile(root, filePath)
  if (!normalized) return
  for (const state of agentUserFileEditStates.values()) {
    const lock = state.locks.get(normalized)
    if (!lock || lock.revision !== revision) continue
    state.locks.set(normalized, { ...lock, saved: true })
  }
}

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'local-file',
    privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true }
  }
])

function send(channel: string, payload: unknown): void {
  if (!mainWindow?.isDestroyed()) mainWindow?.webContents.send(channel, payload)
}

// —— 右键“打开方式 → Lyra”传入的文件路径 ——
// 首启时渲染进程尚未挂载，先暂存等它来取；之后新路径直接推送。
const pendingOpenPaths: string[] = []
let openPathsDeliverable = false

function extractOpenPaths(argv: string[]): string[] {
  const result: string[] = []
  // dev 模式下首个非程序参数是 electron-vite 的主入口文件，连同开关一并跳过。
  for (const arg of argv.slice(app.isPackaged ? 1 : 2)) {
    if (!arg || arg.startsWith('-')) continue
    try {
      const resolved = path.resolve(arg)
      if (statSync(resolved).isFile()) result.push(resolved)
    } catch {
      // 目录或无效路径，忽略。
    }
  }
  return result
}

function queueOpenPaths(argv: string[]): void {
  const paths = extractOpenPaths(argv)
  if (!paths.length) return
  if (openPathsDeliverable) send('app:openPaths', paths)
  else pendingOpenPaths.push(...paths)
}

function registerOpenWithShell(): void {
  // 在 HKCU 注册 Applications 项，使应用出现在右键“打开方式”候选列表（免管理员）。
  if (process.platform !== 'win32' || !app.isPackaged) return
  const exe = process.execPath
  const key = `HKCU\\Software\\Classes\\Applications\\${path.basename(exe)}`
  const entries: Array<[string[], string]> = [
    [[key], ''],
    [[key, 'FriendlyAppName'], app.getName()],
    [[key, 'DefaultIcon'], `"${exe}"`],
    [[key, 'shell', 'open', 'command'], `"${exe}" "%1"`]
  ]
  for (const [segments, value] of entries) {
    execFile(
      'reg',
      ['add', segments.join('\\'), '/ve', '/t', 'REG_SZ', '/d', value || ' ', '/f'],
      (error) => {
        if (error) console.warn(`打开方式注册失败：${segments.join('\\')}：${error.message}`)
      }
    )
  }
}

async function openExternalUrl(value: string): Promise<boolean> {
  try {
    const url = new URL(value)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false
    await shell.openExternal(url.toString())
    return true
  } catch {
    return false
  }
}

function generatedImagePath(source: string): string {
  if (!source.startsWith('local-file:')) throw new Error('仅支持本地生成图片')
  return fileURLToPath(source.replace(/^local-file:/, 'file:'))
}

async function prepareSingleModelRuntime(nextModel: ModelConfig): Promise<void> {
  if (!lastRequestedModel || sameModel(lastRequestedModel, nextModel)) {
    lastRequestedModel = nextModel
    return
  }
  const previous = lastRequestedModel
  lastRequestedModel = nextModel
  const result = await unloadLocalModel(previous)
  if (!result.ok) {
    console.warn(`Model unload failed: ${result.message}`)
  } else {
    console.log(result.message)
  }
}

async function releaseLanguageModel(model: ModelConfig): Promise<void> {
  const result = await unloadLocalModel(model)
  lastRequestedModel = null
  if (!result.ok) console.warn(`Model unload failed before image generation: ${result.message}`)
}

function cleanImagePrompt(value: string): string {
  return value
    .replace(/^```(?:text|markdown)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .replace(/^(?:prompt|english prompt)\s*:\s*/i, '')
    .trim()
}

function isReadyEnglishImagePrompt(value: string): boolean {
  const prompt = cleanImagePrompt(value)
  const hanCount = prompt.match(/[\u3400-\u9fff]/g)?.length ?? 0
  const latinCount = prompt.match(/[A-Za-z]/g)?.length ?? 0
  const words = prompt.match(/[A-Za-z][A-Za-z'-]*/g)?.length ?? 0
  return words >= 4 && latinCount >= Math.max(20, hanCount * 3)
}

// 一条消息可能要求多张不同画面：转换结果按行拆分，逐行送入 ComfyUI。
// 行首的编号、项目符号一并剥掉，避免混进 Prompt 正文。生成是串行的，
// 一条跑完才跑下一条，不设数量上限。
function splitImagePrompts(value: string): string[] {
  return value
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*(?:\d+[.)、]|[-*•])\s*/, '').trim())
    .filter(Boolean)
}

function hostTimeContext(): string {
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
  return `<host_runtime_context source="host_os_clock" authoritative="true">
宿主系统当前时间：${currentTime}（Asia/Shanghai）。
此时间由正在运行应用的本机时钟直接提供，不是模型推断结果。禁止自行猜测当前日期，禁止使用训练截止日期覆盖此值。
</host_runtime_context>`
}

function updateImageQueuePositions(): void {
  imageQueue.forEach((request, index) => {
    send('image:event', {
      requestId: request.requestId,
      type: 'status',
      content: `已进入图片队列 · 前方 ${index} 项`
    })
  })
}

async function processImageQueue(): Promise<void> {
  if (imageQueueProcessing) return
  imageQueueProcessing = true
  try {
    while (imageQueue.length) {
      const request = imageQueue.shift()!
      activeImageRequest = request
      updateImageQueuePositions()
      const controller = imageControllers.get(request.requestId)
      if (!controller || controller.signal.aborted) continue
      let enhancedPrompt = ''
      let usage: TokenUsage = {
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0
      }
      try {
        if (isReadyEnglishImagePrompt(request.prompt)) {
          enhancedPrompt = cleanImagePrompt(request.prompt)
          send('image:event', {
            requestId: request.requestId,
            type: 'status',
            content: '检测到完整英文 Prompt，直接调用图片模型'
          })
        } else {
          if (!request.model.model || !request.model.baseUrl) {
            throw new Error('中文描述需要本地语言模型翻译，请先选择模型')
          }
          send('image:event', {
            requestId: request.requestId,
            type: 'status',
            content: '正在调用本地语言模型整理英文 Prompt'
          })
          await prepareSingleModelRuntime(request.model)
          const promptModel = {
            ...request.model,
            thinkingMode: request.model.thinkingMode === 'on' ? ('on' as const) : ('off' as const)
          }
          let promptOutput = ''
          const promptMessages: LlmMessage[] = [
            {
              role: 'system',
              content:
                '/no_think\n你是图片生成 Prompt 转换器，只执行一次转换。禁止访问、检索或读取本地项目文件，不具备 grep 与 read_file 工具。仅依据本轮输入和当前会话已经携带的上下文转换，当前输入优先级最高。禁止分析请求、解释规则、评价内容、自我纠错或输出计划。把当前画面要求转换成英文 Prompt，保留主体、动作、构图、镜头、光线、材质、色彩与氛围。用户要求多张不同画面时，每行输出一条完整英文 Prompt，条数与要求一致，不编号、不空行、不写数量说明。正文只能包含英文 Prompt，禁止标题、解释、引号、Markdown 与额外对话。'
            },
            ...request.contextMessages.map((message) => ({
              role: message.role,
              content: message.content,
              images: message.images
            })),
            {
              role: 'user',
              content: `/no_think\n${request.prompt}\n\n${hostTimeContext()}\n\n直接输出英文 Prompt，多张画面时每行一条。`
            }
          ]
          const onPromptChunk = (content: string): void => {
            promptOutput += content
            send('image:event', {
              requestId: request.requestId,
              type: 'chunk',
              content
            })
          }
          const onPromptReasoning = (content: string): void =>
            send('image:event', {
              requestId: request.requestId,
              type: 'reasoning',
              content
            })
          usage = await streamChat(
            promptModel,
            promptMessages,
            onPromptChunk,
            controller.signal,
            onPromptReasoning,
            { disableThinking: true, maxOutputTokens: 2400 }
          )
          enhancedPrompt = cleanImagePrompt(promptOutput)
          if (!enhancedPrompt) {
            enhancedPrompt = cleanImagePrompt(request.prompt)
            send('image:event', {
              requestId: request.requestId,
              type: 'status',
              content: '语言模型未返回正文，已采用原始 Prompt 继续生成'
            })
          }
        }
        const promptLines = splitImagePrompts(enhancedPrompt)
        send('image:event', {
          requestId: request.requestId,
          type: 'prompt',
          content:
            promptLines.length > 1
              ? `已生成 ${promptLines.length} 条英文 Prompt`
              : isReadyEnglishImagePrompt(request.prompt)
                ? '已直接采用英文 Prompt'
                : '英文 Prompt 已生成',
          enhancedPrompt,
          usage,
          imageTotal: promptLines.length
        })

        send('image:event', {
          requestId: request.requestId,
          type: 'status',
          content: '正在卸载语言模型并切换到图片生成'
        })
        await releaseLanguageModel(request.model)
        const outputDirectory = path.join(app.getPath('userData'), 'generated-images')
        const images: ChatAttachment[] = []
        const failures: string[] = []
        for (let index = 0; index < promptLines.length; index += 1) {
          if (controller.signal.aborted) break
          if (promptLines.length > 1) {
            send('image:event', {
              requestId: request.requestId,
              type: 'status',
              content: `正在生成第 ${index + 1}/${promptLines.length} 张图片`,
              imageTotal: promptLines.length,
              imageIndex: index,
              imageState: 'running'
            })
          }
          try {
            const batch = await runComfyWorkflow(
              request.baseUrl,
              request.workflow,
              promptLines[index],
              request.steps,
              {
                width: request.width,
                height: request.height,
                aspectRatio: request.aspectRatio,
                megapixels: request.megapixels,
                multiple: request.multiple
              },
              request.checkpoint,
              outputDirectory,
              controller.signal,
              (content) =>
                send('image:event', {
                  requestId: request.requestId,
                  type: 'progress',
                  content,
                  imageTotal: promptLines.length,
                  imageIndex: index
                })
            )
            images.push(...batch)
            if (promptLines.length > 1) {
              send('image:event', {
                requestId: request.requestId,
                type: 'status',
                content: `第 ${index + 1}/${promptLines.length} 张图片已完成`,
                imageTotal: promptLines.length,
                imageIndex: index,
                imageState: 'done'
              })
            }
          } catch (error) {
            // 单条 Prompt 失败不拖垮整批；用户主动停止则立即中断。
            if (controller.signal.aborted) throw error
            const message = error instanceof Error ? error.message : String(error)
            failures.push(message)
            if (promptLines.length > 1) {
              send('image:event', {
                requestId: request.requestId,
                type: 'status',
                content: `第 ${index + 1}/${promptLines.length} 张图片失败：${message}`,
                imageTotal: promptLines.length,
                imageIndex: index,
                imageState: 'failed'
              })
            }
          }
        }
        if (!images.length) throw new Error(failures[0] || 'ComfyUI 没有返回图片')
        send('image:event', {
          requestId: request.requestId,
          type: 'done',
          content: `${request.workflow.name} · ${request.checkpoint} · ${request.steps} Steps · ${images.length} 张图片${failures.length ? ` · ${failures.length} 条失败` : ''}`,
          enhancedPrompt,
          images,
          usage
        })
      } catch (error) {
        send('image:event', {
          requestId: request.requestId,
          type: 'error',
          content: controller.signal.aborted
            ? '图片任务已停止'
            : error instanceof Error
              ? error.message
              : String(error),
          enhancedPrompt
        })
      } finally {
        imageControllers.delete(request.requestId)
        activeImageRequest = null
      }
    }
  } finally {
    imageQueueProcessing = false
  }
}

function requestAgentApproval(
  approval: AgentApproval,
  signal: AbortSignal
): Promise<boolean> {
  send('agent:event', {
    requestId: approval.requestId,
    type: 'approval',
    title: approval.title,
    toolName: approval.toolName,
    toolArgs: approval.toolArgs,
    changes: approval.changes,
    approval
  })
  return new Promise((resolve) => {
    const key = `${approval.requestId}:${approval.approvalId}`
    const onAbort = (): void => {
      agentApprovalResolvers.delete(key)
      resolve(false)
    }
    const cleanup = (): void => signal.removeEventListener('abort', onAbort)
    signal.addEventListener('abort', onAbort, { once: true })
    agentApprovalResolvers.set(key, {
      resolve: (approved) => {
        cleanup()
        resolve(approved)
      },
      cleanup
    })
  })
}

function watchWorkspace(root: string): void {
  workspaceWatchers.get(root)?.close()
  workspaceWatchers.delete(root)
  const previousTimer = workspaceWatchTimers.get(root)
  if (previousTimer) clearTimeout(previousTimer)
  workspaceWatchTimers.delete(root)
  workspaceWatchBatches.delete(root)
  if (!root) return
  try {
    const watcher = watchPath(root, { recursive: true }, (eventType, fileName) => {
      const classified = workspaceChangeTracker.classify(root, eventType, fileName)
      if (!classified) return
      const batch = workspaceWatchBatches.get(root) ?? {
        paths: new Set<string>(),
        kind: 'content' as const,
        sources: new Set<WorkspaceChangeSource>()
      }
      batch.paths.add(classified.path)
      if (classified.kind === 'structure') batch.kind = 'structure'
      batch.sources.add(classified.source)
      workspaceWatchBatches.set(root, batch)
      const currentTimer = workspaceWatchTimers.get(root)
      if (currentTimer) clearTimeout(currentTimer)
      workspaceWatchTimers.set(
        root,
        setTimeout(() => {
          workspaceWatchTimers.delete(root)
          const pending = workspaceWatchBatches.get(root)
          workspaceWatchBatches.delete(root)
          if (!pending) return
          const source: WorkspaceChangePayload['source'] =
            pending.sources.size === 1 ? [...pending.sources][0] : 'mixed'
          send('workspace:changed', {
            root,
            kind: pending.kind,
            paths: [...pending.paths],
            source
          } satisfies WorkspaceChangePayload)
        }, 250)
      )
    })
    workspaceWatchers.set(root, watcher)
  } catch (error) {
    console.error(`Workspace watch failed: ${error instanceof Error ? error.message : String(error)}`)
  }
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    // 应用窗口与任务栏图标：dev 与打包均从 app 根目录的 build/icon.png 读取
    icon: path.join(app.getAppPath(), 'build', 'icon.png'),
    width: 1500,
    height: 920,
    minWidth: 1080,
    minHeight: 680,
    show: true,
    // 与 index.html 内联启动画面、.app-shell 底色对齐；用旧的 #080809 会在
    // 页面首次绘制前露出一帧纯黑，看起来像黑屏闪烁。
    backgroundColor: '#17181b',
    frame: false,
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.mjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  })


  mainWindow.webContents.on('console-message', (details) => {
    console.log(`[renderer:${details.level}] ${details.message}`)
  })
  mainWindow.webContents.on('did-fail-load', (_event, code, description) => {
    console.error(`Renderer load failed: ${code} ${description}`)
  })
  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    console.error(`Renderer process exited: ${details.reason}`)
  })
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    void openExternalUrl(url)
    return { action: 'deny' }
  })
  mainWindow.webContents.on('will-navigate', (event, url) => {
    const currentUrl = mainWindow?.webContents.getURL()
    if (!url || url === currentUrl) return
    event.preventDefault()
    void openExternalUrl(url)
  })
  // dev（electron-vite）下支持手动开关 DevTools：Alt+D 切换，启动时自动打开。
  const isDevMode = Boolean(process.env.ELECTRON_RENDERER_URL)
  if (isDevMode) {
    mainWindow.webContents.on('before-input-event', (_event, input) => {
      if (input.type !== 'keyDown' || !input.control && !input.alt) return
      if (!input.control && input.key.toLowerCase() === 'd') {
        const contents = mainWindow?.webContents
        if (contents) contents.toggleDevTools()
      }
    })
    void mainWindow.webContents.once('did-finish-load', () => {
      mainWindow?.webContents.openDevTools({ mode: 'right' })
    })
  }
  mainWindow.on('closed', () => {
    mainWindow = null
  })

  if (process.env.ELECTRON_RENDERER_URL) {
    void mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    void mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'))
  }
}

function registerIpc(): void {
  // MCP 服务管理：配置增删改、启停重启、工具调用与状态快照。
  ipcMain.handle('mcp:list', () => mcpManager.snapshot())
  ipcMain.handle(
    'mcp:save',
    (_event, config: Omit<McpServerConfig, 'id'> & { id?: string }) => mcpManager.saveServer(config)
  )
  ipcMain.handle('mcp:delete', (_event, id: string) => mcpManager.deleteServer(id))
  ipcMain.handle('mcp:connect', (_event, id: string) => mcpManager.connect(id))
  ipcMain.handle('mcp:disconnect', (_event, id: string) => mcpManager.disconnect(id))
  ipcMain.handle('mcp:restart', (_event, id: string) => mcpManager.restart(id))
  ipcMain.handle(
    'mcp:call',
    (_event, namespacedName: string, args: Record<string, unknown>) =>
      mcpManager.callTool(namespacedName, args)
  )
  ipcMain.handle('window:minimize', (event) => {
    BrowserWindow.fromWebContents(event.sender)?.minimize()
  })
  ipcMain.handle('window:toggleMaximize', (event) => {
    const target = BrowserWindow.fromWebContents(event.sender)
    if (!target) return
    if (target.isMaximized()) target.unmaximize()
    else target.maximize()
  })
  ipcMain.handle('window:close', (event) => {
    BrowserWindow.fromWebContents(event.sender)?.close()
  })
  ipcMain.handle('app:openExternal', async (_event, url: string) =>
    openExternalUrl(url)
  )
  ipcMain.handle('app:getVersion', () => app.getVersion())
  ipcMain.handle('credentials:getModelApiKey', async (_event, connectionId: string) =>
    (await readSecureCredentials()).modelApiKeys?.[connectionId] ?? ''
  )
  ipcMain.handle(
    'credentials:setModelApiKey',
    async (_event, connectionId: string, apiKey: string) => {
      await saveModelApiKey(connectionId, apiKey)
      return true
    }
  )
  ipcMain.handle('workspace:open', async () => {
    const result = await dialog.showOpenDialog({
      properties: ['openDirectory', 'createDirectory'],
      title: '选择工作区'
    })
    if (result.canceled || !result.filePaths[0]) return null
    const root = result.filePaths[0]
    return { root, tree: await buildFileTree(root) }
  })

  ipcMain.handle('workspace:tree', async (_event, root: string) => buildFileTree(root))
  ipcMain.handle('workspace:rename', async (_event, root: string, nextName: string) => {
    workspaceWatchers.get(root)?.close()
    workspaceWatchers.delete(root)
    try {
      const nextRoot = await renameWorkspaceRoot(root, nextName)
      watchWorkspace(nextRoot)
      return { root: nextRoot, tree: await buildFileTree(nextRoot) }
    } catch (error) {
      watchWorkspace(root)
      throw error
    }
  })
  ipcMain.handle('workspace:watch', (_event, root: string) => {
    watchWorkspace(root)
    return true
  })
  ipcMain.handle('workspace:unwatch', (_event, root: string) => {
    workspaceWatchers.get(root)?.close()
    workspaceWatchers.delete(root)
    const timer = workspaceWatchTimers.get(root)
    if (timer) clearTimeout(timer)
    workspaceWatchTimers.delete(root)
    workspaceWatchBatches.delete(root)
    return true
  })
  ipcMain.handle('app:takeOpenPaths', () => {
    openPathsDeliverable = true
    return pendingOpenPaths.splice(0)
  })
  ipcMain.handle('files:read', async (_event, root: string, filePath: string) =>
    readTextFile(root, filePath)
  )
  ipcMain.handle(
    'files:readDetailed',
    async (_event, root: string, filePath: string, encoding?: FileEncoding) =>
      readTextFileDetailed(root, filePath, encoding)
  )
  ipcMain.handle(
    'files:write',
    async (
      _event,
      root: string,
      filePath: string,
      content: string,
      metadata?: { source?: 'user'; revision?: number; encoding?: FileEncoding }
    ) => {
      await writeTextFile(root, filePath, content, metadata?.encoding, 'user')
      if (
        metadata?.source === 'user' &&
        Number.isSafeInteger(metadata.revision) &&
        Number(metadata.revision) >= 1
      ) {
        markUserFileEditSaved(root, filePath, Number(metadata.revision))
      }
      return true
    }
  )
  // 连续回车时后一次检索覆盖前一次：否则旧的宽泛查询会一直占着 worker 与 CPU。
  let pendingSearch: AbortController | null = null
  ipcMain.handle('files:search', async (_event, root: string, query: string) => {
    pendingSearch?.abort()
    const controller = new AbortController()
    pendingSearch = controller
    try {
      return await searchWorkspace(root, query, '', 160, 'asc', 0, controller.signal)
    } finally {
      if (pendingSearch === controller) pendingSearch = null
    }
  })
  ipcMain.handle(
    'files:rename',
    async (_event, root: string, filePath: string, nextName: string) =>
      renameWorkspaceEntry(root, filePath, nextName)
  )
  ipcMain.handle('files:delete', async (_event, root: string, filePath: string) => {
    await deleteWorkspaceEntry(root, filePath)
    return true
  })
  ipcMain.handle(
    'files:create',
    async (
      _event,
      root: string,
      parentPath: string,
      name: string,
      kind: 'file' | 'directory'
    ) => createWorkspaceEntry(root, parentPath, name, kind)
  )
  ipcMain.handle('files:duplicate', async (_event, root: string, filePath: string) =>
    duplicateWorkspaceEntry(root, filePath)
  )
  ipcMain.handle(
    'files:copyToDirectory',
    async (
      _event,
      sourceRoot: string,
      sourcePath: string,
      targetRoot: string,
      targetDirectory: string,
      overwrite = false
    ) => copyWorkspaceEntryToDirectory(sourceRoot, sourcePath, targetRoot, targetDirectory, overwrite)
  )
  ipcMain.handle(
    'files:moveToDirectory',
    async (
      _event,
      sourceRoot: string,
      sourcePath: string,
      targetRoot: string,
      targetDirectory: string,
      overwrite = false
    ) => moveWorkspaceEntryToDirectory(sourceRoot, sourcePath, targetRoot, targetDirectory, overwrite)
  )
  ipcMain.handle('files:reveal', (_event, filePath: string) => {
    shell.showItemInFolder(filePath)
    return true
  })
  ipcMain.handle('files:openExternal', async (_event, filePath: string) =>
    shell.openPath(filePath)
  )
  ipcMain.handle('app:openConversationCache', async () => {
    const cacheDir = persistedStateDirectory()
    await fs.mkdir(cacheDir, { recursive: true })
    const error = await shell.openPath(cacheDir)
    if (error) throw new Error(error)
    return cacheDir
  })
  ipcMain.handle('persistence:get', async (_event, name: string) => {
    try {
      return await readPersistedStateWithConversations(name)
    } catch {
      return null
    }
  })
  ipcMain.handle('persistence:set', async (_event, name: string, value: string) => {
    if (typeof value !== 'string') throw new Error('持久化状态格式错误')
    await writePersistedState(name, value)
    return true
  })
  ipcMain.handle('persistence:remove', async (_event, name: string) => {
    await fs.rm(persistedStatePath(name), { force: true })
    if (name === PERSISTED_STATE_NAME) {
      await fs.rm(persistedConversationsDirectory(), { recursive: true, force: true })
    }
    return true
  })
  ipcMain.on('persistence:flush', (event, name: string, value: string) => {
    try {
      if (typeof value !== 'string') throw new Error('持久化状态格式错误')
      writePersistedStateSync(name, value)
      event.returnValue = true
    } catch (error) {
      event.returnValue = error instanceof Error ? error.message : String(error)
    }
  })
  ipcMain.handle(
    'conversations:upsertMetadata',
    async (_event, conversation: Omit<PersistedConversation, 'messages'>) => {
      await upsertConversationMetadata(persistedConversationsDirectory(), conversation)
      return true
    }
  )
  ipcMain.handle(
    'conversations:upsertMessage',
    async (
      _event,
      conversationId: string,
      message: ChatMessage,
      updatedAt: number
    ) => {
      await upsertConversationMessage(
        persistedConversationsDirectory(),
        conversationId,
        message,
        updatedAt
      )
      return true
    }
  )
  ipcMain.handle('conversations:delete', async (_event, conversationId: string) => {
    await deleteConversationStorage(persistedConversationsDirectory(), conversationId)
    return true
  })
  ipcMain.handle('images:open', async (_event, source: string) => {
    const error = await shell.openPath(generatedImagePath(source))
    if (error) throw new Error(error)
    return true
  })
  ipcMain.handle('images:reveal', (_event, source: string) => {
    shell.showItemInFolder(generatedImagePath(source))
    return true
  })
  ipcMain.handle(
    'images:saveAs',
    async (_event, source: string, suggestedName: string) => {
      const sourcePath = generatedImagePath(source)
      const result = await dialog.showSaveDialog({
        title: '另存生成图片',
        defaultPath: suggestedName || path.basename(sourcePath)
      })
      if (result.canceled || !result.filePath) return false
      await fs.copyFile(sourcePath, result.filePath)
      return true
    }
  )

  ipcMain.handle('model:discover', async () => discoverLocalModels())
  ipcMain.handle('model:context', async (_event, model) => inspectModelContext(model))
  ipcMain.handle(
    'model:checkOnline',
    async (
      _event,
      targets: Array<{ baseUrl: string; model: string; connectionId?: string }>
    ) => {
      const keys = (await readSecureCredentials()).modelApiKeys ?? {}
      return checkModelsOnline(
        targets.map((target) => ({
          baseUrl: target.baseUrl,
          model: target.model,
          apiKey: target.connectionId ? keys[target.connectionId] : undefined
        }))
      )
    }
  )
  ipcMain.handle('skills:import', async () => {
    const result = await dialog.showOpenDialog({
      title: '导入 SKILL.md',
      properties: ['openFile'],
      filters: [{ name: 'Skill Markdown', extensions: ['md'] }]
    })
    if (result.canceled || !result.filePaths[0]) return null
    const sourcePath = result.filePaths[0]
    const content = await fs.readFile(sourcePath, 'utf8')
    const nameMatch = content.match(/^name:\s*["']?(.+?)["']?\s*$/m)
    const descriptionMatch = content.match(/^description:\s*["']?(.+?)["']?\s*$/m)
    return {
      sourcePath,
      name: nameMatch?.[1]?.trim() || path.basename(path.dirname(sourcePath)) || '导入的 Skill',
      description: descriptionMatch?.[1]?.trim() || '',
      instructions: content
    }
  })

  ipcMain.handle('comfy:discoverWorkflows', async () => discoverComfyWorkflows())
  ipcMain.handle(
    'comfy:inspect',
    async (_event, baseUrl: string, workflow: ComfyWorkflow) =>
      inspectComfyWorkflow(baseUrl, workflow)
  )
  ipcMain.handle('comfy:free', async (_event, baseUrl: string) => {
    if (activeImageRequest) throw new Error('当前图片仍在生成，请先停止或等待完成')
    await freeComfyMemory(baseUrl)
    return true
  })
  ipcMain.handle('image:start', (_event, request: ImageGenerationRequest) => {
    if (!request.prompt.trim()) throw new Error('图片描述不能为空')
    if (!request.workflow?.id) throw new Error('请先选择 ComfyUI 工作流')
    const controller = new AbortController()
    imageControllers.set(request.requestId, controller)
    imageQueue.push(request)
    updateImageQueuePositions()
    setImmediate(() => void processImageQueue())
    return { queued: true, position: imageQueue.length }
  })
  ipcMain.handle('image:stop', async (_event, requestId: string, baseUrl: string) => {
    const queuedIndex = imageQueue.findIndex((request) => request.requestId === requestId)
    if (queuedIndex >= 0) {
      imageQueue.splice(queuedIndex, 1)
      imageControllers.get(requestId)?.abort()
      imageControllers.delete(requestId)
      send('image:event', {
        requestId,
        type: 'error',
        content: '图片任务已从队列移除'
      })
      updateImageQueuePositions()
      return true
    }
    if (activeImageRequest?.requestId === requestId) {
      imageControllers.get(requestId)?.abort()
      await interruptComfy(baseUrl)
      return true
    }
    return false
  })

  ipcMain.handle('chat:start', async (_event, request: ChatStartRequest) => {
    await prepareSingleModelRuntime(request.model)
    const controller = new AbortController()
    chatControllers.set(request.requestId, controller)
    const messages: LlmMessage[] = []
    const selectedSkillInstructions = request.skills
      .map((skill) => `Skill：${skill.name}\n${skill.description}\n${skill.instructions}`)
      .join('\n\n')
    const chatInstructions = [request.instructions.trim(), selectedSkillInstructions]
      .filter(Boolean)
      .join('\n\n')
    if (chatInstructions) {
      messages.push({ role: 'system', content: chatInstructions })
    }

    const latestRequestUserIndex = request.messages.reduce(
      (found, message, index) => (message.role === 'user' ? index : found),
      -1
    )
    messages.push(
      ...request.messages.map((message, index) => {
        if (index === latestRequestUserIndex || message.role === 'system') return message
        return {
          ...message,
          content:
            message.role === 'user'
              ? `<completed_history_input index="${index + 1}" status="completed">\n${message.content}\n</completed_history_input>`
              : `<completed_history_result index="${index + 1}" status="completed">\n${message.content}\n</completed_history_result>`
        }
      })
    )
    const latestUserIndex = messages.reduce(
      (found, message, index) => (message.role === 'user' ? index : found),
      -1
    )
    if (latestUserIndex >= 0) {
      messages.splice(latestUserIndex, 0, {
        role: 'system',
        content:
          '<turn_boundary>此前带 completed 标记的内容全部是已完成记录，只可提取与本轮直接相关的偏好、事实和既有结论。严禁复盘、分析、评价、总结或继续执行旧请求，也禁止为了展示过程延长思考。紧随此边界后的用户消息是唯一任务，只进行最短必要推理并直接回答。</turn_boundary>'
      })
      messages[latestUserIndex + 1] = {
        ...messages[latestUserIndex + 1],
        content: `<current_task>\n${messages[latestUserIndex + 1].content}\n</current_task>`
      }
    }
    if (request.attachments.length) {
      const latestUser = [...messages].reverse().find((message) => message.role === 'user')
      if (latestUser) {
        const textAttachments = request.attachments
          .filter((attachment) => attachment.kind === 'text' && attachment.text)
          .map(
            (attachment) =>
              `\n\n<attachment name="${attachment.name}">\n${attachment.text}\n</attachment>`
          )
          .join('')
        const fileAttachments = request.attachments
          .filter((attachment) => attachment.kind === 'file')
          .map((attachment) => `\n\n附件：${attachment.name}`)
          .join('')
        latestUser.content += textAttachments + fileAttachments
        latestUser.images = request.attachments
          .filter((attachment) => attachment.kind === 'image' && attachment.data)
          .map((attachment) => attachment.data!)
      }
    }
    const chatTask = runWebChat(
      request.model,
      messages,
      (content) =>
        send('chat:event', { requestId: request.requestId, type: 'chunk', content }),
      controller.signal,
      (event) => send('chat:event', { requestId: request.requestId, ...event }),
      request.workspaceRoot,
      request.historyEnabled === false ? [] : request.historyArchive ?? [],
      request.webSearch,
      request.historyEnabled !== false,
      () => generationInterrupts.take(request.requestId),
      skillReminderBlock(request.skills),
      request.conversationId ?? '',
      request.continuousContext !== false,
      request.imageTool
    )
    void chatTask
      .then((usage) =>
        send('chat:event', { requestId: request.requestId, type: 'done', usage })
      )
      .catch((error) => {
        if (controller.signal.aborted) {
          send('chat:event', {
            requestId: request.requestId,
            type: 'done',
            content: '已停止'
          })
        } else {
          send('chat:event', {
            requestId: request.requestId,
            type: 'error',
            content: error instanceof Error ? error.message : String(error)
          })
        }
      })
      .finally(() => {
        chatControllers.delete(request.requestId)
        generationInterrupts.clear(request.requestId)
      })
    return true
  })

  ipcMain.handle('chat:stop', (_event, requestId: string) => {
    chatControllers.get(requestId)?.abort()
    return true
  })
  ipcMain.handle('chat:interrupt-repetition', (_event, requestId: string) =>
    generationInterrupts.request(requestId)
  )

  ipcMain.handle('agent:start', async (_event, request: AgentStartRequest) => {
    await prepareSingleModelRuntime(request.model)
    const controller = new AbortController()
    agentControllers.set(request.requestId, controller)
    agentGuidanceQueues.set(request.requestId, [])
    agentUserFileEditStates.set(request.requestId, {
      workspaceRoot: request.workspaceRoot,
      locks: new Map()
    })
    let latestAgentUsage: TokenUsage | undefined
    const latestAgentChanges = new Map<string, AgentChange>()
    // 渲染层重载后重新接回运行中 agent 的事件环形缓冲。
    if (request.session) {
      agentLiveSessions.set(request.requestId, {
        ...request.session,
        requestId: request.requestId,
        buffer: [],
        paused: false,
        finishedAt: undefined
      })
    }
    void runAgent(
      request,
      controller.signal,
      (payload) => {
        const live = agentLiveSessions.get(request.requestId)
        if (live) {
          live.buffer.push(payload)
          if (live.buffer.length > AGENT_EVENT_BUFFER_LIMIT) {
            const dropIndex = live.buffer.findIndex((item) =>
              ['chunk', 'reasoning', 'tool_progress', 'context'].includes(item.type)
            )
            if (dropIndex >= 0) live.buffer.splice(dropIndex, 1)
            else live.buffer.shift()
          }
          if (payload.type === 'done' || payload.type === 'error') live.finishedAt = Date.now()
          // 重放进行中：新事件只进缓冲，由重放循环继续消费，保证不乱序。
          if (live.paused) return
        }
        if (payload.usage) latestAgentUsage = payload.usage
        if (payload.changes?.length) {
          for (const change of payload.changes) {
            const existing = latestAgentChanges.get(change.path)
            latestAgentChanges.set(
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
        if (payload.type === 'done' || payload.type === 'error') {
          send('agent:event', {
            ...payload,
            usage: payload.usage ?? latestAgentUsage,
            changes:
              payload.changes?.length || latestAgentChanges.size === 0
                ? payload.changes
                : [...latestAgentChanges.values()]
          })
          return
        }
        send('agent:event', payload)
      },
      (approval) => requestAgentApproval(approval, controller.signal),
      () => agentGuidanceQueues.get(request.requestId)?.splice(0) ?? [],
      (relative) => {
        const state = agentUserFileEditStates.get(request.requestId)
        const normalized = state ? normalizeWorkspaceFile(state.workspaceRoot, relative) : null
        return normalized && state ? state.locks.get(normalized) : undefined
      },
      (relative, revision) => {
        const state = agentUserFileEditStates.get(request.requestId)
        const normalized = state ? normalizeWorkspaceFile(state.workspaceRoot, relative) : null
        if (!normalized || !state) return
        const lock = state.locks.get(normalized)
        if (lock?.revision === revision) state.locks.delete(normalized)
      },
      // 补充消息同样作为流内截断信号：引导队列非空时逐块检查会立即终止当前
      // 生成，下一步循环开头再注入 <user_guidance> 重新请求，无需等本步思考完。
      () =>
        Boolean(agentGuidanceQueues.get(request.requestId)?.length) ||
        generationInterrupts.take(request.requestId)
    )
      .catch((error) => {
        send('agent:event', {
          requestId: request.requestId,
          type: controller.signal.aborted ? 'done' : 'error',
          title: controller.signal.aborted ? '任务已停止' : '任务失败',
          content: error instanceof Error ? error.message : String(error),
          usage: latestAgentUsage,
          changes: [...latestAgentChanges.values()]
        })
      })
      .finally(() => {
        agentControllers.delete(request.requestId)
        generationInterrupts.clear(request.requestId)
        agentGuidanceQueues.delete(request.requestId)
        agentUserFileEditStates.delete(request.requestId)
        // 保留缓冲一小段时间，让恰好中断在终态附近的渲染层仍能重放收尾。
        const live = agentLiveSessions.get(request.requestId)
        if (live) setTimeout(() => agentLiveSessions.delete(request.requestId), 120_000)
      })
    return true
  })

  ipcMain.handle('agent:sessions', () => {
    const now = Date.now()
    for (const [requestId, session] of agentLiveSessions) {
      if (session.finishedAt && now - session.finishedAt > 100_000) {
        agentLiveSessions.delete(requestId)
      }
    }
    return [...agentLiveSessions.values()].map(
      ({ requestId, conversationId, assistantMessageId, modelLabel, provider }) => ({
        requestId,
        conversationId,
        assistantMessageId,
        modelLabel,
        provider
      })
    )
  })

  ipcMain.handle('agent:replay', (_event, requestId: string) => {
    const session = agentLiveSessions.get(requestId)
    if (!session) return false
    session.paused = true
    let cursor = 0
    while (cursor < session.buffer.length) {
      send('agent:event', session.buffer[cursor])
      cursor += 1
    }
    session.paused = false
    if (session.finishedAt) agentLiveSessions.delete(requestId)
    return true
  })

  ipcMain.handle('agent:guide', (_event, request: AgentGuideRequest) => {
    const queue = agentGuidanceQueues.get(request.requestId)
    if (!queue || !request.content.trim()) return false
    queue.push({
      ...request,
      content: request.content.slice(0, 48000),
      displayContent: request.displayContent.slice(0, 4000),
      attachments: request.attachments.slice(0, 12)
    })
    if (queue.length > 20) queue.shift()
    send('agent:event', {
      requestId: request.requestId,
      type: 'guidance',
      title: '收到运行中引导',
      content: request.displayContent
    })
    return true
  })

  ipcMain.on(
    'agent:userFileEdit',
    (
      _event,
      root: string,
      filePath: string,
      revision: number,
      startLine: number,
      endLine: number
    ) => recordUserFileEdit(root, filePath, revision, startLine, endLine)
  )

  ipcMain.handle('agent:stop', (_event, requestId: string) => {
    agentControllers.get(requestId)?.abort()
    return true
  })
  ipcMain.handle('agent:interrupt-repetition', (_event, requestId: string) =>
    generationInterrupts.request(requestId)
  )
  ipcMain.handle(
    'agent:approve',
    (_event, requestId: string, approvalId: string, approved: boolean) => {
      const key = `${requestId}:${approvalId}`
      const pending = agentApprovalResolvers.get(key)
      if (!pending) return false
      agentApprovalResolvers.delete(key)
      pending.resolve(approved)
      return true
    }
  )

  ipcMain.handle('command:run', async (_event, request: CommandRequest) => {
    const env = await shellEnvironment()
    const child = spawn(request.command, {
      cwd: request.cwd,
      shell: true,
      windowsHide: true,
      env
    })
    commandProcesses.set(request.id, child)
    // 不设 setEncoding：保留原始字节交给逐行解码器。cmd.exe 的 GBK 输出与
    // node 系工具的 UTF-8 输出混在同一条流里时，裸 chunk.toString() 会把前者
    // 解成一串菱形替换符；解码器同时负责剔掉 ANSI 转义与控制符。
    const stdoutDecoder = new TerminalOutputDecoder()
    const stderrDecoder = new TerminalOutputDecoder()
    child.stdout?.on('data', (chunk: Buffer) =>
      send('command:event', {
        id: request.id,
        type: 'stdout',
        content: stdoutDecoder.push(chunk)
      })
    )
    child.stderr?.on('data', (chunk: Buffer) =>
      send('command:event', {
        id: request.id,
        type: 'stderr',
        content: stderrDecoder.push(chunk)
      })
    )
    child.on('error', (error) =>
      send('command:event', { id: request.id, type: 'error', content: error.message })
    )
    child.on('close', (code) => {
      commandProcesses.delete(request.id)
      // 残行收尾：最后一段没有换行符的输出还留在 pending 里，不 flush 就会丢。
      const tail = stdoutDecoder.flush() + stderrDecoder.flush()
      send('command:event', {
        id: request.id,
        type: 'exit',
        content: `${tail ? `${tail}\n` : ''}\n进程结束，退出码 ${code ?? -1}\n`
      })
    })
    return true
  })

  ipcMain.handle('command:stop', (_event, id: string) => {
    commandProcesses.get(id)?.kill()
    return true
  })

  ipcMain.handle('code:run', async (_event, request: CodeRunRequest): Promise<CodeRunResult> => {
    const language = request.language.toLocaleLowerCase()
    const runners: Record<string, { command: string; args: string[]; suffix?: string }> = {
      javascript: { command: 'node', args: ['-'] },
      js: { command: 'node', args: ['-'] },
      node: { command: 'node', args: ['-'] },
      python: { command: 'python', args: ['-'] },
      py: { command: 'python', args: ['-'] },
      powershell: {
        command: 'powershell.exe',
        args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', '-']
      },
      ps1: {
        command: 'powershell.exe',
        args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', '-']
      },
      shell: { command: 'cmd.exe', args: ['/D', '/Q'], suffix: '\r\nexit\r\n' },
      cmd: { command: 'cmd.exe', args: ['/D', '/Q'], suffix: '\r\nexit\r\n' },
      bat: { command: 'cmd.exe', args: ['/D', '/Q'], suffix: '\r\nexit\r\n' },
      bash: { command: 'bash', args: ['-s'] },
      sh: { command: 'bash', args: ['-s'] }
    }
    const runner = runners[language]
    if (!runner) throw new Error(`暂不支持直接运行 ${request.language || '未知'} 代码`)
    if (request.code.length > 200000) throw new Error('代码块超过 200000 字符，已拒绝运行')
    const env = await shellEnvironment()

    return new Promise((resolve) => {
      const child = spawn(runner.command, runner.args, {
        cwd: request.cwd || os.homedir(),
        windowsHide: true,
        stdio: 'pipe',
        env
      })
      let stdout = ''
      let stderr = ''
      let timedOut = false
      let settled = false
      // 与 terminal 工具同一套逐行解码：cmd / powershell 的 GBK 输出与
      // node 系工具的 UTF-8 输出混流时，裸 toString('utf8') 必有一边变菱形。
      const stdoutDecoder = new TerminalOutputDecoder()
      const stderrDecoder = new TerminalOutputDecoder()
      const finish = (exitCode: number): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve({
          stdout: stdout.slice(0, 2 * 1024 * 1024),
          stderr: stderr.slice(0, 2 * 1024 * 1024),
          exitCode,
          timedOut
        })
      }
      const timer = setTimeout(() => {
        timedOut = true
        child.kill()
      }, 20000)
      child.stdout.on('data', (chunk: Buffer) => {
        if (stdout.length < 2 * 1024 * 1024) stdout += stdoutDecoder.push(chunk)
      })
      child.stderr.on('data', (chunk: Buffer) => {
        if (stderr.length < 2 * 1024 * 1024) stderr += stderrDecoder.push(chunk)
      })
      child.on('error', (error) => {
        stderr += error.message
        finish(-1)
      })
      child.on('close', (code) => {
        // 残行收尾：末段输出没有换行符时仍留在 pending 里。
        if (stdout.length < 2 * 1024 * 1024) stdout += stdoutDecoder.flush()
        if (stderr.length < 2 * 1024 * 1024) stderr += stderrDecoder.flush()
        finish(code ?? -1)
      })
      child.stdin.end(`${request.code}${runner.suffix ?? ''}`)
    })
  })

  ipcMain.handle('terminal:create', async (_event, request: TerminalCreateRequest) => {
    terminalProcesses.get(request.id)?.kill()
    terminalProcesses.delete(request.id)
    const env = await shellEnvironment()
    env.COLORTERM = 'truecolor'
    const { command, args, label } = terminalShellSpec()
    try {
      // 真实伪终端（Windows 上走 ConPTY），shell 自身的行编辑、补全、
      // Ctrl+C、全屏程序与颜色才能正常工作。
      const terminal = spawnPty(command, args, {
        name: 'xterm-256color',
        cols: Math.max(2, Math.floor(request.cols || 80)),
        rows: Math.max(1, Math.floor(request.rows || 24)),
        cwd: request.cwd || os.homedir(),
        env
      })
      terminalProcesses.set(request.id, terminal)
      terminal.onData((data) =>
        send('terminal:event', { id: request.id, type: 'data', data })
      )
      terminal.onExit(({ exitCode }) => {
        terminalProcesses.delete(request.id)
        send('terminal:event', {
          id: request.id,
          type: 'exit',
          data: `\r\n[终端已退出：${exitCode ?? -1}]\r\n`
        })
      })
      return label
    } catch (error) {
      send('terminal:event', {
        id: request.id,
        type: 'exit',
        data: `\r\n[终端启动失败：${error instanceof Error ? error.message : String(error)}]\r\n`
      })
      return ''
    }
  })

  ipcMain.handle('terminal:write', (_event, id: string, data: string) => {
    const terminal = terminalProcesses.get(id)
    if (!terminal) return false
    terminal.write(data)
    return true
  })

  ipcMain.handle('terminal:resize', (_event, id: string, cols: number, rows: number) => {
    const terminal = terminalProcesses.get(id)
    if (!terminal) return false
    terminal.resize(Math.max(2, Math.floor(cols)), Math.max(1, Math.floor(rows)))
    return true
  })

  ipcMain.handle('terminal:close', (_event, id: string) => {
    const terminal = terminalProcesses.get(id)
    if (!terminal) return true
    terminal.kill()
    terminalProcesses.delete(id)
    return true
  })

}

// 固定 userData 目录，安装路径、版本号与可执行文件名变化时仍读取同一份用户状态。
// 品牌由「星伴 AI」更名为 Lyra：新目录不存在而旧目录存在时，把旧用户数据整体迁移过来，避免丢数据。
const OLD_USER_DATA_DIR = '星伴 AI'
const NEW_USER_DATA_DIR = 'Lyra'
const newUserDataPath = path.join(app.getPath('appData'), NEW_USER_DATA_DIR)
const oldUserDataPath = path.join(app.getPath('appData'), OLD_USER_DATA_DIR)
if (!existsSync(newUserDataPath) && existsSync(oldUserDataPath)) {
  try {
    renameSync(oldUserDataPath, newUserDataPath)
    console.log(`[rebrand] 用户数据已迁移：${OLD_USER_DATA_DIR} → ${NEW_USER_DATA_DIR}`)
  } catch (error) {
    console.error('[rebrand] 用户数据迁移失败，旧数据保留在原目录：', error)
  }
}
app.setPath('userData', newUserDataPath)
app.setName('Lyra')
if (process.platform === 'win32') app.setAppUserModelId('com.lyra.app')

// 单实例：已打开时再双击文件，把路径转发给现有窗口而不是再起一个进程。
// 开发模式不抢占锁，以便 dev 与已安装的正式版（同一 userData）并存。
if (app.isPackaged && !app.requestSingleInstanceLock()) {
  app.quit()
} else {
  queueOpenPaths(process.argv)
  app.on('second-instance', (_event, argv) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.focus()
    }
    queueOpenPaths(argv)
  })
  app.on('open-file', (event, filePath) => {
    event.preventDefault()
    queueOpenPaths([filePath])
  })
}

app.whenReady().then(() => {
  registerOpenWithShell()
  protocol.handle('local-file', (request) => {
    const url = new URL(request.url)
    let filePath = decodeURIComponent(url.pathname)
    if (process.platform === 'win32' && /^\/[a-zA-Z]:/.test(filePath)) filePath = filePath.slice(1)
    return net.fetch(pathToFileURL(filePath).toString())
  })
  registerIpc()
  // MCP：加载配置并自动连接已启用服务；状态变化实时推送到渲染层。
  mcpManager.onStatusChange((snapshot) => send('mcp:status', snapshot))
  void mcpManager.init()
  // 性能看门狗：主线程事件循环滞后超阈时记录，用于定位卡死类问题。
  let loopWatchdogAt = Date.now()
  setInterval(() => {
    const now = Date.now()
    const drift = now - loopWatchdogAt - 5000
    loopWatchdogAt = now
    if (drift > 500) console.warn(`[perf] 主进程事件循环滞后 ${drift}ms`)
  }, 5000)
  createWindow()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

app.on('before-quit', () => {
  chatControllers.forEach((controller) => controller.abort())
  agentControllers.forEach((controller) => controller.abort())
  imageControllers.forEach((controller) => controller.abort())
  agentApprovalResolvers.forEach((pending) => {
    pending.cleanup()
    pending.resolve(false)
  })
  agentApprovalResolvers.clear()
  commandProcesses.forEach((child) => child.kill())
  terminalProcesses.forEach((terminal) => terminal.kill())
  workspaceWatchers.forEach((watcher) => watcher.close())
  terminateSearchWorkers()
})
