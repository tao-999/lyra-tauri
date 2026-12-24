import { create } from 'zustand'
import { persist, type PersistStorage, type StorageValue } from 'zustand/middleware'
import type {
  AgentApproval,
  AgentChange,
  AgentFilePatch,
  AgentExecutionBlock,
  AgentPermissionMode,
  AppSection,
  ChatMessage,
  ComfyWorkflow,
  ConversationMode,
  FileNode,
  FileEncoding,
  ImageGenerationEvent,
  ModelConfig,
  ModelSamplingParams,
  PersistedConversation,
  ReasoningEffort,
  SkillDefinition,
  ThinkingMode,
  TokenUsageRecord
} from '../../shared/types'
import type { EditorTheme } from './editorThemes'
import {
  remapWorkspaceExpandedPaths,
  removeWorkspaceExpandedPaths,
  updateWorkspacePathExpanded,
  type WorkspaceExpandedPaths
} from './utils/project-tree-state'
import { createReferenceMemoizedProjection } from './utils/reference-memo'
import { isChatScrollActive } from './utils/chat-scroll-activity'
import { uiInteractionIdleDelay } from './utils/ui-interaction-activity'
import { applyKnownRemoteModelProfile } from '../../shared/model-profiles'

const pendingStorageWrites = new Map<string, StorageValue<unknown>>()
const latestPersistedStateByName = new Map<string, unknown>()
const storageWriteChains = new Map<string, Promise<void>>()
let storageWriteTimer: number | undefined
let persistenceDatabase: Promise<IDBDatabase> | undefined

function openPersistenceDatabase(): Promise<IDBDatabase> {
  if (persistenceDatabase) return persistenceDatabase
  persistenceDatabase = new Promise((resolve, reject) => {
    const request = window.indexedDB.open('star-companion-persistence', 1)
    request.onupgradeneeded = () => {
      const database = request.result
      if (!database.objectStoreNames.contains('zustand')) {
        database.createObjectStore('zustand')
      }
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error ?? new Error('无法打开会话数据库'))
  })
  return persistenceDatabase
}

async function readDatabaseValue(name: string): Promise<StorageValue<unknown> | null> {
  const database = await openPersistenceDatabase()
  return new Promise((resolve, reject) => {
    const transaction = database.transaction('zustand', 'readonly')
    const request = transaction.objectStore('zustand').get(name)
    request.onsuccess = () => resolve((request.result as StorageValue<unknown> | undefined) ?? null)
    request.onerror = () => reject(request.error ?? new Error('无法读取会话数据库'))
  })
}

async function writeDatabaseValue(name: string, value: StorageValue<unknown>): Promise<void> {
  const database = await openPersistenceDatabase()
  await new Promise<void>((resolve, reject) => {
    const transaction = database.transaction('zustand', 'readwrite')
    transaction.objectStore('zustand').put(value, name)
    transaction.oncomplete = () => resolve()
    transaction.onerror = () => reject(transaction.error ?? new Error('无法写入会话数据库'))
    transaction.onabort = () => reject(transaction.error ?? new Error('会话数据库写入已中止'))
  })
}

function queueDatabaseWrite(name: string, value: StorageValue<unknown>): void {
  const previous = storageWriteChains.get(name) ?? Promise.resolve()
  const next = previous
    .catch(() => undefined)
    .then(async () => {
      const serialized = JSON.stringify(value)
      let durableStored = false
      try {
        await window.localAgent.persistence.set(name, serialized)
        durableStored = true
      } catch {
        // 主进程文件不可写时继续保留 Chromium 存储兜底。
      }
      try {
        await writeDatabaseValue(name, value)
      } catch {
        window.localStorage.setItem(name, serialized)
        if (!durableStored) return
      }
    })
  storageWriteChains.set(name, next)
  void next.finally(() => {
    if (storageWriteChains.get(name) === next) storageWriteChains.delete(name)
  })
}

function flushStorageWrites(force = false): void {
  if (storageWriteTimer !== undefined) {
    window.clearTimeout(storageWriteTimer)
    storageWriteTimer = undefined
  }
  const interactionDelay = force ? 0 : uiInteractionIdleDelay()
  if (!force && (isChatScrollActive() || interactionDelay > 0)) {
    storageWriteTimer = window.setTimeout(
      flushStorageWrites,
      Math.max(240, Math.ceil(interactionDelay) + 16)
    )
    return
  }
  for (const [name, value] of pendingStorageWrites) {
    if (force) {
      try {
        window.localAgent.persistence.flush(name, JSON.stringify(value))
      } catch {
        // 同步落盘失败时仍继续异步写入与浏览器存储兜底。
      }
    }
    queueDatabaseWrite(name, value)
  }
  pendingStorageWrites.clear()
}

const bufferedPersistStorage: PersistStorage<unknown> = {
  getItem: async (name) => {
    if (pendingStorageWrites.has(name)) return pendingStorageWrites.get(name) ?? null
    try {
      const durableValue = await window.localAgent.persistence.get(name)
      if (durableValue) {
        const parsed = JSON.parse(durableValue) as StorageValue<unknown>
        latestPersistedStateByName.set(name, parsed.state)
        return parsed
      }
    } catch {
      // 首次升级或主进程文件缺失时继续迁移旧版 IndexedDB。
    }
    try {
      const databaseValue = await readDatabaseValue(name)
      if (databaseValue) {
        latestPersistedStateByName.set(name, databaseValue.state)
        queueDatabaseWrite(name, databaseValue)
        return databaseValue
      }
    } catch {
      // 继续尝试读取旧版 localStorage 数据。
    }
    const legacyValue = window.localStorage.getItem(name)
    if (!legacyValue) return null
    try {
      const parsed = JSON.parse(legacyValue) as StorageValue<unknown>
      latestPersistedStateByName.set(name, parsed.state)
      queueDatabaseWrite(name, parsed)
      window.localStorage.removeItem(name)
      return parsed
    } catch {
      return null
    }
  },
  setItem: (name, value) => {
    if (latestPersistedStateByName.get(name) === value.state) return
    latestPersistedStateByName.set(name, value.state)
    pendingStorageWrites.set(name, value)
    if (storageWriteTimer !== undefined) window.clearTimeout(storageWriteTimer)
    storageWriteTimer = window.setTimeout(flushStorageWrites, 1200)
  },
  removeItem: (name) => {
    pendingStorageWrites.delete(name)
    latestPersistedStateByName.delete(name)
    window.localStorage.removeItem(name)
    void window.localAgent.persistence.remove(name).catch(() => undefined)
    void openPersistenceDatabase().then(
      (database) => {
        const transaction = database.transaction('zustand', 'readwrite')
        transaction.objectStore('zustand').delete(name)
      },
      () => undefined
    )
  }
}

window.addEventListener('beforeunload', () => flushStorageWrites(true))

export type OpenFile = {
  path: string
  name: string
  kind?: 'text' | 'image'
  content: string
  savedContent: string
  encoding: FileEncoding
  revealLine?: number
  revealLineEnd?: number
  revealToken?: number
}

export type EditorSelection = {
  path: string
  text: string
  startLine: number
  endLine: number
}

export type AgentCheckpoint = {
  id: string
  conversationId: string
  messageId: string
  changes: AgentChange[]
  createdAt: number
}

type PendingRequest = {
  conversationId: string
  assistantId: string
  kind: 'chat' | 'agent' | 'image'
  model: string
  provider: ModelConfig['provider']
}

/** 一条图片消息拆成多张时的逐张生命周期，供队列面板展开子行。 */
export type ImageBatchState = {
  total: number
  states: Array<'waiting' | 'running' | 'done' | 'failed'>
}

type AppStore = {
  activeSection: AppSection
  settingsOpen: boolean
  workspaceRoot: string
  workspaceRoots: string[]
  workspaceTrees: Record<string, FileNode[]>
  expandedWorkspacePaths: WorkspaceExpandedPaths
  fileTree: FileNode[]
  openFiles: OpenFile[]
  activeFilePath: string
  editorSelection: EditorSelection | null
  editorTheme: EditorTheme
  /** 编辑器行高（像素）；默认 24，0 = 跟随 Monaco 默认。 */
  editorLineHeight: number
  model: ModelConfig
  customModels: ModelConfig[]
  modelThinkingModes: Record<string, ThinkingMode>
  globalInstructions: string
  messagePrefix: string
  readMinimumLines: number
  grepContextLines: number
  modelParams: ModelSamplingParams
  skills: SkillDefinition[]
  agentPermissionMode: AgentPermissionMode
  confirmCreateDelete: boolean
  agentApprovals: Record<string, AgentApproval>
  agentCheckpoints: AgentCheckpoint[]
  reviewCheckpointId: string
  tokenUsageRecords: TokenUsageRecord[]
  comfyBaseUrl: string
  comfyWorkflows: ComfyWorkflow[]
  selectedComfyWorkflowId: string
  conversations: PersistedConversation[]
  activeConversationId: string
  pending: Record<string, PendingRequest>
  imageBatches: Record<string, ImageBatchState>
  setSection: (section: AppSection) => void
  setSettingsOpen: (open: boolean) => void
  setWorkspace: (root: string, tree: FileNode[]) => void
  setActiveWorkspace: (root: string) => void
  renameWorkspaceRoot: (sourceRoot: string, targetRoot: string, tree: FileNode[]) => void
  closeWorkspace: (root: string) => void
  setFileTree: (tree: FileNode[]) => void
  setFileTreeForRoot: (root: string, tree: FileNode[]) => void
  setWorkspacePathExpanded: (path: string, expanded: boolean) => void
  openFile: (file: OpenFile) => void
  closeFile: (path: string) => void
  closeOtherFiles: (path: string) => void
  closeAllFiles: () => void
  reorderOpenFile: (sourcePath: string, targetPath: string) => void
  setActiveFile: (path: string) => void
  setEditorSelection: (selection: EditorSelection | null) => void
  setEditorTheme: (theme: EditorTheme) => void
  setEditorLineHeight: (value: number) => void
  updateFileContent: (path: string, content: string) => void
  setFileEncoding: (path: string, encoding: FileEncoding) => void
  markFileSaved: (path: string) => void
  renameOpenPath: (sourcePath: string, targetPath: string) => void
  removeOpenPath: (targetPath: string) => void
  applyAgentChanges: (changes: AgentChange[]) => void
  applyLiveAgentPatches: (patches: AgentFilePatch[]) => void
  setModel: (model: ModelConfig) => void
  saveCustomModel: (model: ModelConfig) => void
  deleteCustomModel: (connectionId: string) => void
  setGlobalInstructions: (value: string) => void
  setMessagePrefix: (value: string) => void
  setReadMinimumLines: (value: number) => void
  setGrepContextLines: (value: number) => void
  setModelParams: (params: ModelSamplingParams) => void
  setSkills: (skills: SkillDefinition[]) => void
  setAgentPermissionMode: (mode: AgentPermissionMode) => void
  setConfirmCreateDelete: (enabled: boolean) => void
  setAgentApproval: (requestId: string, approval: AgentApproval | null) => void
  addAgentCheckpoint: (checkpoint: AgentCheckpoint) => void
  setReviewCheckpointId: (id: string) => void
  addTokenUsageRecord: (record: TokenUsageRecord) => void
  setComfyBaseUrl: (value: string) => void
  setComfyWorkflows: (workflows: ComfyWorkflow[]) => void
  setSelectedComfyWorkflowId: (id: string) => void
  updateComfyWorkflow: (id: string, patch: Partial<ComfyWorkflow>) => void
  createConversation: () => string
  setConversationMode: (id: string, mode: ConversationMode) => void
  setConversationSkillIds: (id: string, skillIds: string[]) => void
  setConversationThinkingMode: (id: string, modelKey: string, mode: ThinkingMode) => void
  setConversationReasoningEffort: (id: string, effort: ReasoningEffort) => void
  setActiveConversation: (id: string) => void
  deleteConversation: (id: string) => void
  addMessage: (conversationId: string, message: ChatMessage) => void
  addMessageWithId: (conversationId: string, message: ChatMessage) => void
  updateMessage: (
    conversationId: string,
    messageId: string,
    updater: (message: ChatMessage) => ChatMessage
  ) => void
  registerPending: (requestId: string, value: PendingRequest) => void
  clearPending: (requestId: string) => void
  trackImageBatch: (
    requestId: string,
    event: Pick<ImageGenerationEvent, 'imageTotal' | 'imageIndex' | 'imageState'>
  ) => void
  clearImageBatch: (requestId: string) => void
  settleInterruptedConversations: () => void
}

const uid = (): string => crypto.randomUUID()
const now = Date.now()
const initialConversation: PersistedConversation = {
  id: uid(),
  title: '新会话',
  mode: 'agent',
  thinkingMode: 'auto',
  reasoningEffort: 'xhigh',
  skillIds: [],
  messages: [],
  createdAt: now,
  updatedAt: now
}

// 检查点保存的是改动文件全文，原样持久化会让每次写入都复制大文本：
// 持久化列表只保留最近 8 条（运行时内存仍为 20 条），并剔除超大正文。
const PERSISTED_CHECKPOINT_LIMIT = 8
const PERSISTED_CHANGE_CONTENT_LIMIT = 200 * 1024

function trimCheckpointContent(content: string): string {
  // 以字符数近似字节数，仅用于限制写入体积。
  return content.length > PERSISTED_CHANGE_CONTENT_LIMIT ? '' : content
}

function persistedAgentCheckpoint(checkpoint: AgentCheckpoint): AgentCheckpoint {
  return {
    ...checkpoint,
    changes: checkpoint.changes.map((change) => ({
      ...change,
      before: trimCheckpointContent(change.before),
      after: trimCheckpointContent(change.after)
    }))
  }
}

const projectPersistedState = createReferenceMemoizedProjection(
  (state: AppStore) => [
    state.workspaceRoot,
    state.workspaceRoots,
    state.expandedWorkspacePaths,
    state.openFiles
      .map((file) => `${file.path}\u0000${file.name}\u0000${file.encoding}\u0000${file.kind ?? 'text'}`)
      .join('\u0001'),
    state.activeFilePath,
    state.editorTheme,
    state.editorLineHeight,
    state.model,
    state.customModels,
    state.modelThinkingModes,
    state.globalInstructions,
    state.messagePrefix,
    state.readMinimumLines,
    state.grepContextLines,
    state.modelParams,
    state.skills,
    state.agentPermissionMode,
    state.confirmCreateDelete,
    state.tokenUsageRecords,
    state.comfyBaseUrl,
    state.comfyWorkflows,
    state.selectedComfyWorkflowId,
    state.activeConversationId,
    state.agentCheckpoints,
    state.reviewCheckpointId
  ],
  (state: AppStore) => ({
    workspaceRoot: state.workspaceRoot,
    workspaceRoots: state.workspaceRoots,
    expandedWorkspacePaths: state.expandedWorkspacePaths,
    // 仅保存编辑器标签与编码；正文重新启动后从磁盘恢复，避免每次键入都复制整份大文件。
    openFiles: state.openFiles.map((file) => ({
      path: file.path,
      name: file.name,
      kind: file.kind,
      content: '',
      savedContent: '',
      encoding: file.encoding
    })),
    activeFilePath: state.activeFilePath,
    editorTheme: state.editorTheme,
    editorLineHeight: state.editorLineHeight,
    model: { ...state.model, apiKey: undefined },
    customModels: state.customModels.map((item) => ({ ...item, apiKey: undefined })),
    modelThinkingModes: state.modelThinkingModes,
    globalInstructions: state.globalInstructions,
    messagePrefix: state.messagePrefix,
    readMinimumLines: state.readMinimumLines,
    grepContextLines: state.grepContextLines,
    modelParams: state.modelParams,
    skills: state.skills,
    agentPermissionMode: state.agentPermissionMode,
    confirmCreateDelete: state.confirmCreateDelete,
    tokenUsageRecords: state.tokenUsageRecords,
    comfyBaseUrl: state.comfyBaseUrl,
    comfyWorkflows: state.comfyWorkflows,
    selectedComfyWorkflowId: state.selectedComfyWorkflowId,
    activeConversationId: state.activeConversationId,
    agentCheckpoints: state.agentCheckpoints
      .slice(0, PERSISTED_CHECKPOINT_LIMIT)
      .map(persistedAgentCheckpoint),
    reviewCheckpointId: state.reviewCheckpointId
  })
)

const defaultModel: ModelConfig = {
  provider: 'openai',
  baseUrl: '',
  model: ''
}

// 默认值即中性采样（temp 1、top_p 1）；top_k=0、repeat_penalty=1、presence_penalty=0、dry=0 表示不发送该字段，沿用服务端默认。
export const defaultModelParams: ModelSamplingParams = {
  temperature: 1,
  topP: 1,
  topK: 0,
  repeatPenalty: 1,
  presencePenalty: 0,
  dryMultiplier: 0,
  dryBase: 1.75,
  dryAllowedLength: 2,
  dryPenaltyLastN: 0
}

// v21：移除 Ollama 支持，本地默认仅 LM Studio（OpenAI 兼容接口）。旧配置统一回退为空模型。
function migrateLegacyOllamaModel(model: ModelConfig | undefined): ModelConfig {
  if (!model) return defaultModel
  const provider = model.provider as string
  if (provider !== 'openai') return defaultModel
  return model
}

// Kimi Code 内置接入已删除，旧配置里残留的 preset 字段直接丢弃。
function stripLegacyPreset<T extends object>(model: T): T {
  const next = { ...model } as T & { preset?: unknown }
  delete next.preset
  return next
}


function persistedModel(model: ModelConfig): ModelConfig {
  const profiled = applyKnownRemoteModelProfile(model)
  return {
    ...profiled,
    apiKey: undefined,
    thinkingMode: undefined
  }
}

function restoreConversationModel(
  conversation: PersistedConversation | undefined,
  current: ModelConfig
): ModelConfig {
  const saved = stripLegacyPreset(conversation?.model ?? defaultModel)
  const sameCredential = saved.connectionId === current.connectionId
  return {
    ...saved,
    apiKey: sameCredential ? current.apiKey : undefined
  }
}

function blockTime(block: AgentExecutionBlock): number {
  if (block.type === 'operation') return block.completedAt ?? block.startedAt
  if (block.type === 'thinking' || block.type === 'tasks') return block.updatedAt
  return block.createdAt
}

function messageLastActivity(message: ChatMessage): number {
  const blockTimes = (message.agentBlocks ?? []).map(blockTime)
  const stepTimes = (message.agentSteps ?? []).map((step) => step.completedAt ?? step.startedAt)
  return Math.max(
    message.completedAt ?? 0,
    message.startedAt ?? 0,
    message.createdAt,
    ...blockTimes,
    ...stepTimes
  )
}

function stripLegacyToolMarkup(content: string): string {
  return content
    .replace(
      /<(current_task|turn_boundary|completed_history_input|completed_history_result)\b[^>]*>[\s\S]*?<\/\1\s*>/gi,
      ''
    )
    .replace(
      /<\|channel\|>\s*(?:thought|analysis|reasoning|commentary|final)\s*(?:<\|channel\|>|<\|message\|>)?/gi,
      ''
    )
    .replace(/<\|(?:message|end_of_turn|start_of_turn)\|>/gi, '')
    .replace(/<tool_call\b[^>]*>[\s\S]*?<\/tool_call\s*>/gi, '')
    .replace(/<function_call\b[^>]*>[\s\S]*?<\/function_call\s*>/gi, '')
    .replace(/<\|tool_calls_begin\|>[\s\S]*?<\|tool_calls_end\|>/gi, '')
    .replace(/<\|python_tag\|>[\s\S]*?(?=<\|eot_id\|>|$)/gi, '')
    .replace(/\[tool_calls\][\s\S]*$/gi, '')
    .replace(/```tool_code[\s\S]*?```/gi, '')
    .replace(/<\/?(?:think|thinking|thought|analysis|reasoning)\b[^>]*>/gi, '')
    .replace(
      /<function\s*=\s*["']?[A-Za-z_][\w.-]*["']?\s*>[\s\S]*?<\/function\s*>/gi,
      ''
    )
    .trim()
}

function compactAgentBlocks(
  blocks: AgentExecutionBlock[] | undefined
): AgentExecutionBlock[] | undefined {
  if (!blocks?.length) return blocks
  let changed = false
  const cleaned: AgentExecutionBlock[] = []
  for (const block of blocks) {
    if (block.type !== 'thinking' && block.type !== 'response') {
      cleaned.push(block)
      continue
    }
    let content = stripLegacyToolMarkup(block.content)
    if (!content) {
      changed = true
      continue
    }
    if (content !== block.content) changed = true
    cleaned.push(content === block.content ? block : { ...block, content })
  }
  return changed ? cleaned : blocks
}

function settleInterruptedMessage(message: ChatMessage): ChatMessage {
  const agentBlocks = compactAgentBlocks(message.agentBlocks)
  const blocksChanged = agentBlocks !== message.agentBlocks
  const content =
    message.role === 'assistant' ? stripLegacyToolMarkup(message.content) : message.content
  const contentChanged = content !== message.content
  const hasRunningBlock = agentBlocks?.some(
    (block) =>
      (block.type === 'operation' && (block.status === 'running' || block.status === 'waiting')) ||
      (block.type === 'thinking' && block.status !== 'done')
  )
  const hasRunningStep = message.agentSteps?.some(
    (step) => step.status === 'running' || step.status === 'waiting'
  )
  if (message.status !== 'streaming' && !hasRunningBlock && !hasRunningStep) {
    return blocksChanged || contentChanged
      ? { ...message, content, agentBlocks }
      : message
  }
  const completedAt = message.completedAt ?? messageLastActivity(message)
  return {
    ...message,
    content,
    status: message.status === 'error' ? 'error' : 'done',
    meta: message.status === 'streaming' ? '会话已中断' : message.meta,
    completedAt,
    agentBlocks: agentBlocks?.map((block) => {
      if (block.type === 'thinking' && block.status !== 'done') {
        return { ...block, status: 'done' as const, updatedAt: block.updatedAt ?? completedAt }
      }
      if (
        block.type === 'operation' &&
        (block.status === 'running' || block.status === 'waiting')
      ) {
        return { ...block, status: 'error' as const, completedAt }
      }
      return block
    }),
    agentSteps: message.agentSteps?.map((step) =>
      step.status === 'running' || step.status === 'waiting'
        ? { ...step, status: 'error' as const, completedAt }
        : step
    )
  }
}

function settleInterruptedConversations(
  conversations: PersistedConversation[] = []
): PersistedConversation[] {
  return conversations.map((conversation) => ({
    ...conversation,
    // Chat / 图片模式已下线：旧会话残留的 'chat' / 'image' 一律迁移为 Agent。
    mode: 'agent',
    messages: conversation.messages.map(settleInterruptedMessage)
  }))
}

export const useAppStore = create<AppStore>()(
  persist(
    (set, get) => ({
      activeSection: 'explorer',
      settingsOpen: false,
      workspaceRoot: '',
      workspaceRoots: [],
      workspaceTrees: {},
      expandedWorkspacePaths: {},
      fileTree: [],
      openFiles: [],
      activeFilePath: '',
      editorSelection: null,
      editorTheme: 'one-dark-pro',
      editorLineHeight: 24,
      model: defaultModel,
      customModels: [],
      modelThinkingModes: {},
      globalInstructions: '',
      messagePrefix: '',
      readMinimumLines: 0,
      grepContextLines: 1,
      modelParams: defaultModelParams,
      skills: [],
      agentPermissionMode: 'read-write-manual',
      confirmCreateDelete: true,
      agentApprovals: {},
      agentCheckpoints: [],
      reviewCheckpointId: '',
      tokenUsageRecords: [],
      comfyBaseUrl: 'http://127.0.0.1:8188',
      comfyWorkflows: [],
      selectedComfyWorkflowId: '',
      conversations: [initialConversation],
      activeConversationId: initialConversation.id,
      pending: {},
      imageBatches: {},
      setSection: (activeSection) => set({ activeSection }),
      setSettingsOpen: (settingsOpen) => set({ settingsOpen }),
      setWorkspace: (root, tree) =>
        set((state) => {
          const workspaceRoots = state.workspaceRoots.includes(root)
            ? state.workspaceRoots
            : [...state.workspaceRoots, root]
          const workspaceRoot = state.workspaceRoot || root
          const workspaceTrees = { ...state.workspaceTrees, [root]: tree }
          return {
            workspaceRoots,
            workspaceRoot,
            workspaceTrees,
            fileTree: workspaceRoot === root ? tree : state.fileTree
          }
        }),
      setActiveWorkspace: (workspaceRoot) =>
        set((state) => ({
          workspaceRoot,
          fileTree: state.workspaceTrees[workspaceRoot] ?? []
        })),
      renameWorkspaceRoot: (sourceRoot, targetRoot, tree) =>
        set((state) => {
          const replacePath = (value: string): string =>
            value === sourceRoot ||
            value.startsWith(`${sourceRoot}\\`) ||
            value.startsWith(`${sourceRoot}/`)
              ? `${targetRoot}${value.slice(sourceRoot.length)}`
              : value
          const workspaceTrees = { ...state.workspaceTrees }
          delete workspaceTrees[sourceRoot]
          workspaceTrees[targetRoot] = tree
          const workspaceRoot =
            state.workspaceRoot === sourceRoot ? targetRoot : state.workspaceRoot
          return {
            workspaceRoots: state.workspaceRoots.map((item) =>
              item === sourceRoot ? targetRoot : item
            ),
            workspaceTrees,
            expandedWorkspacePaths: remapWorkspaceExpandedPaths(
              state.expandedWorkspacePaths,
              sourceRoot,
              targetRoot
            ),
            workspaceRoot,
            fileTree: workspaceRoot === targetRoot ? tree : state.fileTree,
            openFiles: state.openFiles.map((file) => {
              const nextPath = replacePath(file.path)
              return {
                ...file,
                path: nextPath,
                name: nextPath.split(/[\\/]/).pop() ?? file.name
              }
            }),
            activeFilePath: replacePath(state.activeFilePath),
            editorSelection: state.editorSelection
              ? { ...state.editorSelection, path: replacePath(state.editorSelection.path) }
              : null,
            agentCheckpoints: state.agentCheckpoints.map((checkpoint) => ({
              ...checkpoint,
              changes: checkpoint.changes.map((change) => ({
                ...change,
                path: replacePath(change.path)
              }))
            }))
          }
        }),
      closeWorkspace: (root) =>
        set((state) => {
          const workspaceRoots = state.workspaceRoots.filter((item) => item !== root)
          const workspaceTrees = { ...state.workspaceTrees }
          delete workspaceTrees[root]
          const workspaceRoot =
            state.workspaceRoot === root ? workspaceRoots[0] ?? '' : state.workspaceRoot
          const removed = (value: string): boolean =>
            value === root || value.startsWith(`${root}\\`) || value.startsWith(`${root}/`)
          const openFiles = state.openFiles.filter((file) => !removed(file.path))
          return {
            workspaceRoots,
            workspaceTrees,
            expandedWorkspacePaths: removeWorkspaceExpandedPaths(
              state.expandedWorkspacePaths,
              root
            ),
            workspaceRoot,
            fileTree: workspaceTrees[workspaceRoot] ?? [],
            openFiles,
            activeFilePath: removed(state.activeFilePath)
              ? openFiles.at(-1)?.path ?? ''
              : state.activeFilePath
          }
        }),
      setFileTree: (fileTree) =>
        set((state) => ({
          fileTree,
          workspaceTrees: state.workspaceRoot
            ? { ...state.workspaceTrees, [state.workspaceRoot]: fileTree }
            : state.workspaceTrees
        })),
      setFileTreeForRoot: (root, tree) =>
        set((state) => ({
          workspaceTrees: { ...state.workspaceTrees, [root]: tree },
          fileTree: state.workspaceRoot === root ? tree : state.fileTree
        })),
      setWorkspacePathExpanded: (path, expanded) =>
        set((state) => ({
          expandedWorkspacePaths: updateWorkspacePathExpanded(
            state.expandedWorkspacePaths,
            path,
            expanded
          )
        })),
      openFile: (file) =>
        set((state) => {
          const existing = state.openFiles.find((item) => item.path === file.path)
          return {
            openFiles: existing
              ? state.openFiles.map((item) => (item.path === file.path ? { ...item, ...file } : item))
              : [...state.openFiles, file],
            activeFilePath: file.path
          }
        }),
      closeFile: (filePath) =>
        set((state) => {
          const index = state.openFiles.findIndex((file) => file.path === filePath)
          const nextFiles = state.openFiles.filter((file) => file.path !== filePath)
          const nextActive =
            state.activeFilePath === filePath
              ? nextFiles[index]?.path ?? nextFiles[index - 1]?.path ?? ''
              : state.activeFilePath
          return { openFiles: nextFiles, activeFilePath: nextActive }
        }),
      closeOtherFiles: (filePath) =>
        set((state) => ({
          openFiles: state.openFiles.filter((file) => file.path === filePath),
          activeFilePath: filePath
        })),
      closeAllFiles: () => set({ openFiles: [], activeFilePath: '', editorSelection: null }),
      reorderOpenFile: (sourcePath, targetPath) =>
        set((state) => {
          const sourceIndex = state.openFiles.findIndex((file) => file.path === sourcePath)
          const targetIndex = state.openFiles.findIndex((file) => file.path === targetPath)
          if (sourceIndex < 0 || targetIndex < 0 || sourceIndex === targetIndex) return state
          const openFiles = [...state.openFiles]
          const [moved] = openFiles.splice(sourceIndex, 1)
          openFiles.splice(targetIndex, 0, moved)
          return { openFiles }
        }),
      setActiveFile: (activeFilePath) => set({ activeFilePath, editorSelection: null }),
      setEditorSelection: (editorSelection) => set({ editorSelection }),
      setEditorTheme: (editorTheme) => set({ editorTheme }),
      setEditorLineHeight: (editorLineHeight) => set({ editorLineHeight }),
      updateFileContent: (filePath, content) =>
        set((state) => ({
          openFiles: state.openFiles.map((file) =>
            file.path === filePath ? { ...file, content } : file
          )
        })),
      setFileEncoding: (filePath, encoding) =>
        set((state) => ({
          openFiles: state.openFiles.map((file) =>
            file.path === filePath ? { ...file, encoding } : file
          )
        })),
      markFileSaved: (filePath) =>
        set((state) => ({
          openFiles: state.openFiles.map((file) =>
            file.path === filePath ? { ...file, savedContent: file.content } : file
          )
        })),
      renameOpenPath: (sourcePath, targetPath) =>
        set((state) => {
          const replacePath = (value: string): string =>
            value === sourcePath || value.startsWith(`${sourcePath}\\`) || value.startsWith(`${sourcePath}/`)
              ? `${targetPath}${value.slice(sourcePath.length)}`
              : value
          return {
            openFiles: state.openFiles.map((file) => {
              const nextPath = replacePath(file.path)
              return {
                ...file,
                path: nextPath,
                name: nextPath.split(/[\\/]/).pop() ?? file.name
              }
            }),
            expandedWorkspacePaths: remapWorkspaceExpandedPaths(
              state.expandedWorkspacePaths,
              sourcePath,
              targetPath
            ),
            activeFilePath: replacePath(state.activeFilePath)
          }
        }),
      removeOpenPath: (targetPath) =>
        set((state) => {
          const removed = (value: string): boolean =>
            value === targetPath ||
            value.startsWith(`${targetPath}\\`) ||
            value.startsWith(`${targetPath}/`)
          const openFiles = state.openFiles.filter((file) => !removed(file.path))
          return {
            openFiles,
            expandedWorkspacePaths: removeWorkspaceExpandedPaths(
              state.expandedWorkspacePaths,
              targetPath
            ),
            activeFilePath: removed(state.activeFilePath)
              ? openFiles.at(-1)?.path ?? ''
              : state.activeFilePath
          }
        }),
      applyAgentChanges: (changes) =>
        set((state) => {
          const next = [...state.openFiles]
          for (const change of changes) {
            const existingIndex = next.findIndex((file) => file.path === change.path)
            if (change.afterExists === false) {
              if (existingIndex >= 0) next.splice(existingIndex, 1)
              continue
            }
            const value: OpenFile = {
              path: change.path,
              name: change.path.split(/[\\/]/).pop() ?? change.path,
              content: change.after,
              savedContent: change.after,
              encoding: existingIndex >= 0 ? next[existingIndex].encoding : 'utf8'
            }
            if (existingIndex >= 0) next[existingIndex] = value
            else next.push(value)
          }
          return {
            openFiles: next,
            activeFilePath:
              [...changes].reverse().find((change) => change.afterExists !== false)?.path ??
              (next.some((file) => file.path === state.activeFilePath)
                ? state.activeFilePath
                : next.at(-1)?.path ?? '')
          }
        }),
      applyLiveAgentPatches: (patches) =>
        set((state) => {
          let next = [...state.openFiles]
          for (const patch of patches) {
            const existingIndex = next.findIndex((file) => file.path === patch.path)
            if (patch.afterExists === false) {
              if (existingIndex >= 0) next.splice(existingIndex, 1)
              continue
            }
            if (existingIndex < 0) continue
            const current = next[existingIndex].content
            if (
              current.length !== patch.beforeLength ||
              patch.startOffset < 0 ||
              patch.endOffset < patch.startOffset ||
              patch.endOffset > current.length
            ) {
              // 文件监听器随后会读取磁盘版本；这里拒绝把过期 patch 套到用户新内容上。
              continue
            }
            const content = `${current.slice(0, patch.startOffset)}${patch.text}${current.slice(
              patch.endOffset
            )}`
            next[existingIndex] = {
              ...next[existingIndex],
              content,
              savedContent: content
            }
          }
          return {
            openFiles: next,
            activeFilePath: next.some((file) => file.path === state.activeFilePath)
              ? state.activeFilePath
              : next.at(-1)?.path ?? ''
          }
        }),
      setModel: (model) =>
        set((state) => {
          const profiled = applyKnownRemoteModelProfile(model)
          return {
            model: profiled,
            conversations: state.conversations.map((conversation) =>
              conversation.id === state.activeConversationId
                ? { ...conversation, model: persistedModel(profiled), updatedAt: Date.now() }
                : conversation
            )
          }
        }),
      saveCustomModel: (model) =>
        set((state) => {
          const profiled = applyKnownRemoteModelProfile(model)
          return {
            customModels: [
              ...state.customModels.filter(
                (item) => item.connectionId !== profiled.connectionId
              ),
              { ...profiled, apiKey: undefined }
            ]
          }
        }),
      deleteCustomModel: (connectionId) =>
        set((state) => ({
          customModels: state.customModels.filter(
            (item) => item.connectionId !== connectionId
          ),
          model:
            state.model.connectionId === connectionId ? { ...defaultModel } : state.model
        })),
      setGlobalInstructions: (globalInstructions) => set({ globalInstructions }),
      setMessagePrefix: (messagePrefix) => set({ messagePrefix }),
      setReadMinimumLines: (readMinimumLines) => set({ readMinimumLines }),
      setGrepContextLines: (grepContextLines) => set({ grepContextLines }),
      setModelParams: (modelParams) => set({ modelParams }),
      setSkills: (skills) => set({ skills }),
      setAgentPermissionMode: (agentPermissionMode) => set({ agentPermissionMode }),
      setConfirmCreateDelete: (confirmCreateDelete) => set({ confirmCreateDelete }),
      setAgentApproval: (requestId, approval) =>
        set((state) => {
          // 按 requestId 分槽：多会话并发 agent 的待决审批不再互相覆盖。
          const next = { ...state.agentApprovals }
          if (approval) next[requestId] = approval
          else delete next[requestId]
          return { agentApprovals: next }
        }),
      addAgentCheckpoint: (checkpoint) =>
        set((state) => ({
          agentCheckpoints: [checkpoint, ...state.agentCheckpoints].slice(0, 20)
        })),
      setReviewCheckpointId: (reviewCheckpointId) => set({ reviewCheckpointId }),
      addTokenUsageRecord: (record) =>
        set((state) => {
          const existingIndex = state.tokenUsageRecords.findIndex(
            (item) => item.id === record.id
          )
          if (existingIndex < 0) {
            return {
              tokenUsageRecords: [...state.tokenUsageRecords, record].slice(-12000)
            }
          }
          const tokenUsageRecords = [...state.tokenUsageRecords]
          tokenUsageRecords[existingIndex] = {
            ...record,
            timestamp: tokenUsageRecords[existingIndex].timestamp
          }
          return { tokenUsageRecords }
        }),
      setComfyBaseUrl: (comfyBaseUrl) => set({ comfyBaseUrl }),
      setComfyWorkflows: (comfyWorkflows) => set({ comfyWorkflows }),
      setSelectedComfyWorkflowId: (selectedComfyWorkflowId) =>
        set({ selectedComfyWorkflowId }),
      updateComfyWorkflow: (id, patch) =>
        set((state) => ({
          comfyWorkflows: state.comfyWorkflows.map((workflow) =>
            workflow.id === id ? { ...workflow, ...patch } : workflow
          )
        })),
      createConversation: () => {
        const id = uid()
        const currentModel = get().model
        const conversation: PersistedConversation = {
          id,
          title: '新会话',
          mode: 'agent',
          model: persistedModel(currentModel),
          thinkingMode: 'auto',
          reasoningEffort: 'xhigh',
          skillIds: [],
          messages: [],
          createdAt: Date.now(),
          updatedAt: Date.now()
        }
        set((state) => ({
          conversations: [conversation, ...state.conversations],
          activeConversationId: id
        }))
        return id
      },
      setConversationMode: (id, mode) =>
        set((state) => ({
          conversations: state.conversations.map((conversation) =>
            conversation.id === id
              ? { ...conversation, mode, updatedAt: Date.now() }
              : conversation
          )
        })),
      setConversationSkillIds: (id, skillIds) =>
        set((state) => ({
          conversations: state.conversations.map((conversation) =>
            conversation.id === id
              ? { ...conversation, skillIds: [...new Set(skillIds)], updatedAt: Date.now() }
              : conversation
          )
        })),
      setConversationThinkingMode: (id, modelKey, thinkingMode) =>
        set((state) => ({
          modelThinkingModes: modelKey
            ? { ...state.modelThinkingModes, [modelKey]: thinkingMode }
            : state.modelThinkingModes,
          conversations: state.conversations.map((conversation) =>
            conversation.id === id
              ? { ...conversation, thinkingMode, updatedAt: Date.now() }
              : conversation
          )
        })),
      setConversationReasoningEffort: (id, reasoningEffort) =>
        set((state) => ({
          conversations: state.conversations.map((conversation) =>
            conversation.id === id
              ? { ...conversation, reasoningEffort, updatedAt: Date.now() }
              : conversation
          )
        })),
      setActiveConversation: (activeConversationId) =>
        set((state) => {
          const conversation = state.conversations.find(
            (item) => item.id === activeConversationId
          )
          if (!conversation) return state
          return {
            activeConversationId,
            model: restoreConversationModel(conversation, state.model)
          }
        }),
      deleteConversation: (id) => {
        const state = get()
        let remaining = state.conversations.filter((item) => item.id !== id)
        if (remaining.length === 0) {
          const newId = state.createConversation()
          remaining = get().conversations
          set({ activeConversationId: newId })
          return
        }
        const nextActiveConversationId =
          state.activeConversationId === id ? remaining[0].id : state.activeConversationId
        const nextConversation = remaining.find(
          (conversation) => conversation.id === nextActiveConversationId
        )
        set({
          conversations: remaining,
          activeConversationId: nextActiveConversationId,
          model: restoreConversationModel(nextConversation, state.model)
        })
      },
      addMessage: (conversationId, message) =>
        set((state) => ({
          conversations: state.conversations.map((conversation) => {
            if (conversation.id !== conversationId) return conversation
            const nextMessages = [...conversation.messages, message]
            const firstUser = nextMessages.find((item) => item.role === 'user')
            return {
              ...conversation,
              title:
                conversation.title === '新会话' && firstUser
                  ? firstUser.content.slice(0, 24)
                  : conversation.title,
              messages: nextMessages,
              updatedAt: Date.now()
            }
          })
        })),
      addMessageWithId: (conversationId, message) =>
        set((state) => ({
          conversations: state.conversations.map((conversation) => {
            if (conversation.id !== conversationId) return conversation
            // 幂等追加：主进程重载后恢复运行中会话时，若该 id 已存在则不再重复插入。
            if (conversation.messages.some((item) => item.id === message.id)) {
              return conversation
            }
            const nextMessages = [...conversation.messages, message]
            const firstUser = nextMessages.find((item) => item.role === 'user')
            return {
              ...conversation,
              title:
                conversation.title === '新会话' && firstUser
                  ? firstUser.content.slice(0, 24)
                  : conversation.title,
              messages: nextMessages,
              updatedAt: Date.now()
            }
          })
        })),
      updateMessage: (conversationId, messageId, updater) =>
        set((state) => {
          const conversationIndex = state.conversations.findIndex(
            (conversation) => conversation.id === conversationId
          )
          if (conversationIndex < 0) return state
          const conversation = state.conversations[conversationIndex]
          const messageIndex = conversation.messages.findIndex(
            (message) => message.id === messageId
          )
          if (messageIndex < 0) return state
          const currentMessage = conversation.messages[messageIndex]
          const nextMessage = updater(currentMessage)
          if (nextMessage === currentMessage) return state
          const messages = [...conversation.messages]
          messages[messageIndex] = nextMessage
          const conversations = [...state.conversations]
          conversations[conversationIndex] = {
            ...conversation,
            messages,
            updatedAt: Date.now()
          }
          return { conversations }
        }),
      registerPending: (requestId, value) =>
        set((state) => ({ pending: { ...state.pending, [requestId]: value } })),
      clearPending: (requestId) =>
        set((state) => {
          const pending = { ...state.pending }
          delete pending[requestId]
          return { pending }
        }),
      trackImageBatch: (requestId, event) => {
        const total = event.imageTotal
        if (!total || total < 1) return
        set((state) => {
          const existing = state.imageBatches[requestId]
          const states =
            existing && existing.total === total
              ? [...existing.states]
              : Array.from(
                  { length: total },
                  (): ImageBatchState['states'][number] => 'waiting'
                )
          const index = event.imageIndex
          if (index != null && index >= 0 && index < total) {
            const current = states[index]
            states[index] = event.imageState ?? (current === 'waiting' ? 'running' : current)
          }
          return { imageBatches: { ...state.imageBatches, [requestId]: { total, states } } }
        })
      },
      clearImageBatch: (requestId) =>
        set((state) => {
          if (!state.imageBatches[requestId]) return state
          const imageBatches = { ...state.imageBatches }
          delete imageBatches[requestId]
          return { imageBatches }
        }),
      settleInterruptedConversations: () =>
        set((state) => ({
          pending: {},
          conversations: settleInterruptedConversations(state.conversations)
        }))
    }),
    {
      name: 'local-agent-studio',
      version: 23,
      storage: bufferedPersistStorage,
      skipHydration: true,
      migrate: (persisted) => {
        const state = persisted as Partial<AppStore>
        if (state.model?.model === 'qwen3:8b') {
          state.model = { ...defaultModel }
        }
        state.model = stripLegacyPreset(migrateLegacyOllamaModel(state.model))
        if (state.workspaceRoot && !state.workspaceRoots?.length) {
          state.workspaceRoots = [state.workspaceRoot]
        }
        const legacyPermissionMode = state.agentPermissionMode as string | undefined
        state.agentPermissionMode =
          legacyPermissionMode === 'no-access'
            ? 'no-access'
            : legacyPermissionMode === 'read-only'
            ? 'read-only'
            : legacyPermissionMode === 'machine-access'
              ? 'root-access'
              : legacyPermissionMode === 'full-access' || legacyPermissionMode === 'root-access'
                ? legacyPermissionMode
                : legacyPermissionMode === 'auto-edit' || legacyPermissionMode === 'full-auto'
                  ? 'read-write-auto'
                  : legacyPermissionMode === 'read-write-auto'
                    ? 'read-write-auto'
                    : 'read-write-manual'
        if (!state.editorTheme) state.editorTheme = 'one-dark-pro'
        if (typeof state.editorLineHeight !== 'number') state.editorLineHeight = 24
        if (typeof state.confirmCreateDelete !== 'boolean') state.confirmCreateDelete = true
        if (typeof state.readMinimumLines !== 'number') state.readMinimumLines = 0
        if (typeof state.grepContextLines !== 'number') state.grepContextLines = 1
        if (!state.customModels) state.customModels = []
        // 旧 Ollama 自定义连接已不可用，直接剔除。
        state.customModels = state.customModels.filter((item) => item.provider === 'openai')
        state.customModels = state.customModels.map((item) =>
          stripLegacyPreset(applyKnownRemoteModelProfile(item))
        )
        if (!state.modelThinkingModes) state.modelThinkingModes = {}
        if (!state.expandedWorkspacePaths) state.expandedWorkspacePaths = {}
        if (!state.openFiles) state.openFiles = []
        if (!state.activeFilePath) state.activeFilePath = ''
        if (!state.tokenUsageRecords) state.tokenUsageRecords = []
        if (!Array.isArray(state.agentCheckpoints)) state.agentCheckpoints = []
        if (typeof state.reviewCheckpointId !== 'string') state.reviewCheckpointId = ''
        if (!state.comfyBaseUrl) state.comfyBaseUrl = 'http://127.0.0.1:8188'
        if (!state.comfyWorkflows) state.comfyWorkflows = []
        if (!state.selectedComfyWorkflowId) state.selectedComfyWorkflowId = ''
        state.workspaceTrees = {}
        state.conversations = settleInterruptedConversations(state.conversations).map(
          (conversation) => {
            // 旧 Ollama 会话模型已不可用，回退到当前全局模型。
            const migratedModel = conversation.model
              ? migrateLegacyOllamaModel(conversation.model)
              : null
            return {
              ...conversation,
              model: applyKnownRemoteModelProfile(
                migratedModel && migratedModel.model
                  ? migratedModel
                  : persistedModel(state.model ?? defaultModel)
              ),
              thinkingMode: conversation.thinkingMode ?? 'auto',
              reasoningEffort: conversation.reasoningEffort ?? 'xhigh'
            }
          }
        )
        const activeConversation = state.conversations.find(
          (conversation) => conversation.id === state.activeConversationId
        )
        state.model = applyKnownRemoteModelProfile(
          restoreConversationModel(activeConversation, state.model ?? defaultModel)
        )
        return state as AppStore
      },
      partialize: projectPersistedState
    }
  )
)

let conversationPersistenceReady = useAppStore.persist.hasHydrated()
const conversationWriteChains = new Map<string, Promise<void>>()

function conversationMetadata(
  conversation: PersistedConversation
): Omit<PersistedConversation, 'messages'> {
  const { messages: _messages, ...metadata } = conversation
  return metadata
}

function conversationMetadataChanged(
  previous: PersistedConversation,
  current: PersistedConversation
): boolean {
  return (
    previous.title !== current.title ||
    previous.mode !== current.mode ||
    previous.model !== current.model ||
    previous.thinkingMode !== current.thinkingMode ||
    previous.reasoningEffort !== current.reasoningEffort ||
    previous.skillIds !== current.skillIds ||
    previous.createdAt !== current.createdAt
  )
}

function enqueueConversationWrite(
  conversationId: string,
  write: () => Promise<void>
): void {
  const previous = conversationWriteChains.get(conversationId) ?? Promise.resolve()
  const next = previous.catch(() => undefined).then(write)
  conversationWriteChains.set(conversationId, next)
  void next.finally(() => {
    if (conversationWriteChains.get(conversationId) === next) {
      conversationWriteChains.delete(conversationId)
    }
  })
}

function shouldPersistMessage(message: ChatMessage): boolean {
  return message.role === 'user' || message.status === 'done' || message.status === 'error'
}

useAppStore.subscribe((state, previousState) => {
  if (!conversationPersistenceReady || state.conversations === previousState.conversations) {
    return
  }
  const previousById = new Map(
    previousState.conversations.map((conversation) => [conversation.id, conversation])
  )
  const currentIds = new Set(state.conversations.map((conversation) => conversation.id))
  for (const previousConversation of previousState.conversations) {
    if (currentIds.has(previousConversation.id)) continue
    enqueueConversationWrite(previousConversation.id, async () => {
      await window.localAgent.conversations.delete(previousConversation.id)
    })
  }
  for (const conversation of state.conversations) {
    const previousConversation = previousById.get(conversation.id)
    if (previousConversation === conversation) continue
    const isNew = !previousConversation
    const persistMetadata =
      isNew || conversationMetadataChanged(previousConversation, conversation)
    const previousMessages = new Map(
      (previousConversation?.messages ?? []).map((message) => [message.id, message])
    )
    const changedMessages = conversation.messages.filter((message) => {
      if (!shouldPersistMessage(message)) return false
      return previousMessages.get(message.id) !== message
    })
    if (!persistMetadata && changedMessages.length === 0) continue
    enqueueConversationWrite(conversation.id, async () => {
      if (persistMetadata) {
        await window.localAgent.conversations.upsertMetadata(
          conversationMetadata(conversation)
        )
      }
      for (const message of changedMessages) {
        await window.localAgent.conversations.upsertMessage(
          conversation.id,
          message,
          conversation.updatedAt
        )
      }
    })
  }
})

useAppStore.persist.onFinishHydration(() => {
  conversationPersistenceReady = true
})
