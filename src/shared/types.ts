export type AppSection = 'explorer' | 'search' | 'settings'

export type FileNode = {
  name: string
  path: string
  kind: 'file' | 'directory'
  children?: FileNode[]
}

export type SearchResult = {
  path: string
  line: number
  preview: string
  matches?: string[]
  contextStart?: number
  contextEnd?: number
  context?: string
}

export type FileEncoding =
  | 'utf8'
  | 'utf8bom'
  | 'gbk'
  | 'gb18030'
  | 'big5'
  | 'utf16le'
  | 'utf16be'

export type TextFileReadResult = {
  content: string
  encoding: FileEncoding
}

export type ModelProvider = 'openai'

export type ThinkingMode = 'auto' | 'on' | 'off'

export type ReasoningEffort = 'high' | 'medium' | 'low' | 'xhigh'

export type PublicReasoningOption =
  | 'off'
  | 'on'
  | 'minimal'
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh'

/**
 * Agent 配置弹框里的全局采样参数。请求时按字段下发：
 * undefined（或 topK <= 0、repeatPenalty <= 1、presencePenalty == 0、dryMultiplier <= 0）
 * 表示不发送该字段，沿用服务端默认值。
 */
export type ModelSamplingParams = {
  temperature?: number
  topP?: number
  topK?: number
  /** 重复惩罚：1 = 关闭（不发送，沿用服务端默认）；> 1 时对重复内容降权。 */
  repeatPenalty?: number
  /** 存在惩罚：0 = 关闭（不发送）；对出现过的 Token 施加固定惩罚，不论出现次数。 */
  presencePenalty?: number
  /** DRY 惩罚：0 = 关闭（不发送）；惩罚重复的连续文本片段，越大压制越强。 */
  dryMultiplier?: number
  /** DRY 基数：惩罚增长基数，片段越长惩罚增长越快；llama.cpp 默认 1.75。 */
  dryBase?: number
  /** DRY 允许长度：≤ 此长度的重复片段不罚；llama.cpp 默认 2。 */
  dryAllowedLength?: number
  /** DRY 检查窗口：检查最近多少 Token 的重复；0 = 不发送（服务端默认全部）。 */
  dryPenaltyLastN?: number
}

export type ModelConfig = {
  provider: ModelProvider
  baseUrl: string
  model: string
  apiKey?: string
  connectionId?: string
  contextLength?: number
  maxContextLength?: number
  /** 本地服务元数据确认的视觉能力；undefined = 未知，不会因此禁用图片附件或 read_image。 */
  supportsVision?: boolean
  thinkingMode?: ThinkingMode
  reasoningEffort?: ReasoningEffort
  reasoningOptions?: PublicReasoningOption[]
  defaultReasoningOption?: PublicReasoningOption
  /** 发起请求时由渲染层从全局设置合并进来，不随模型配置持久化。 */
  sampling?: ModelSamplingParams
}

export type SkillDefinition = {
  id: string
  name: string
  description: string
  instructions: string
  enabled: boolean
  sourcePath?: string
}

export type ModelOption = {
  id: string
  name: string
  provider: ModelProvider
  baseUrl: string
  source: 'LM Studio' | 'llama.cpp' | '自定义'
  connectionId?: string
  contextLength?: number
  maxContextLength?: number
  reasoningOptions?: PublicReasoningOption[]
  defaultReasoningOption?: PublicReasoningOption
  /** 服务端元数据确认的是否支持图片输入；undefined 表示未知，不当作不支持。 */
  supportsVision?: boolean
}

export type ChatRole = 'system' | 'user' | 'assistant' | 'tool'

export type AgentPermissionMode = 'no-access' | 'read-only' | 'read-write-manual' | 'read-write-auto' | 'full-access' | 'root-access'

export type AgentStep = {
  id: string
  title: string
  detail?: string
  toolName?: string
  status: 'running' | 'waiting' | 'done' | 'error'
  startedAt: number
  completedAt?: number
}

export type AgentTask = {
  id: string
  content: string
  status: 'pending' | 'in_progress' | 'completed'
}

export type AgentExecutionBlock =
  | {
      id: string
      type: 'operation'
      title: string
      detail?: string
      command?: string
      output?: string
      toolName?: string
      path?: string
      line?: number
      status: 'running' | 'waiting' | 'done' | 'error'
      startedAt: number
      completedAt?: number
      approvalId?: string
      operationId?: string
      diffStats?: { added: number; removed: number }
      /** read_file 实际返回的行区间（非模型请求参数，含自动扩展/预算裁剪后的真实值）。 */
      lineEnd?: number
      lineTotal?: number
      /** 写类工具实际改动的行区间，多段时逐个展示。 */
      editRanges?: Array<{ start: number; end: number }>
    }
  | {
      id: string
      type: 'thinking'
      content: string
      status?: 'running' | 'done'
      createdAt: number
      updatedAt: number
    }
  | {
      id: string
      type: 'response'
      content: string
      createdAt: number
    }
  | {
      id: string
      type: 'tasks'
      title: string
      items: AgentTask[]
      createdAt: number
      updatedAt: number
    }
  | {
      id: string
      type: 'guidance'
      content: string
      createdAt: number
    }
  | {
      id: string
      type: 'image'
      images: ChatAttachment[]
      title?: string
      /** generate_image 实际使用的英文 Prompt；图片块内展示并支持一键复制。 */
      prompt?: string
      createdAt: number
    }

export type TokenUsage = {
  promptTokens: number
  completionTokens: number
  totalTokens: number
  cachedPromptTokens?: number
  estimated?: boolean
  generationDurationMs?: number
  tokensPerSecond?: number
  /** 预填充（读提示词）速度：引擎实测 tok/s，与 Basalt「Prefill」数字同源。 */
  prefillTokensPerSecond?: number
}

export type ContextWindowState = {
  usedTokens: number
  limitTokens: number
  estimated?: boolean
  compacting?: boolean
  updatedAt: number
}

export type TokenUsageRecord = TokenUsage & {
  id: string
  timestamp: number
  model: string
  provider: ModelProvider
  kind: 'chat' | 'agent' | 'image'
}

export type ConversationMode = 'chat' | 'agent' | 'image'

export type ComfyWorkflowNode = {
  class_type: string
  inputs: Record<string, unknown>
  _meta?: Record<string, unknown>
}

export type ComfyWorkflow = {
  id: string
  name: string
  sourcePath: string
  workflow: Record<string, ComfyWorkflowNode>
  promptNodeId: string
  promptInputName: string
  stepsNodeId: string
  stepsInputName: string
  widthNodeId?: string
  widthInputName?: string
  heightNodeId?: string
  heightInputName?: string
  sizeMode?: 'dimensions' | 'aspect_ratio' | 'workflow'
  aspectRatioNodeId?: string
  aspectRatioInputName?: string
  aspectRatioNodeClass?: string
  megapixelsNodeId?: string
  megapixelsInputName?: string
  multipleNodeId?: string
  multipleInputName?: string
  aspectRatioOptions?: string[]
  modelNodeId: string
  modelInputName: string
  modelNodeClass: string
  defaultSteps: number
  defaultWidth?: number
  defaultHeight?: number
  defaultAspectRatio?: string
  defaultMegapixels?: number
  defaultMultiple?: number
  defaultModel: string
  selectedSteps?: number
  selectedWidth?: number
  selectedHeight?: number
  selectedAspectRatio?: string
  selectedMegapixels?: number
  selectedMultiple?: number
  selectedModel?: string
}

export type ComfyWorkflowInspection = {
  connected: boolean
  message: string
  models: string[]
  aspectRatios?: string[]
}

export type ImageGenerationRequest = {
  requestId: string
  model: ModelConfig
  baseUrl: string
  workflow: ComfyWorkflow
  prompt: string
  contextMessages: ChatContextMessage[]
  historyArchive?: ChatContextMessage[]
  workspaceRoot: string
  steps: number
  width: number
  height: number
  aspectRatio?: string
  megapixels?: number
  multiple?: number
  checkpoint: string
}

export type ImageGenerationEvent = {
  requestId: string
  type: 'status' | 'reasoning' | 'chunk' | 'prompt' | 'progress' | 'done' | 'error'
  content?: string
  enhancedPrompt?: string
  progress?: number
  images?: ChatAttachment[]
  usage?: TokenUsage
  /** 本条消息的批次图片总数；队列据此展开逐张子行，单张时不下发。 */
  imageTotal?: number
  /** 当前事件所属图片的 0 基序号。 */
  imageIndex?: number
  /** imageIndex 对应图片的生命周期：running=生成中，done=完成，failed=失败。 */
  imageState?: 'running' | 'done' | 'failed'
}

export type ChatMessage = {
  id: string
  role: ChatRole
  content: string
  createdAt: number
  status?: 'streaming' | 'done' | 'error'
  meta?: string
  startedAt?: number
  completedAt?: number
  agentSteps?: AgentStep[]
  agentBlocks?: AgentExecutionBlock[]
  checkpointId?: string
  usage?: TokenUsage
  contextState?: ContextWindowState
  stoppedByUser?: boolean
  excludeFromContext?: boolean
  attachments?: Array<{
    name: string
    kind: 'image' | 'text' | 'file'
    mimeType: string
    size: number
    thumbnail?: string
    data?: string
    text?: string
    /** 文本附件落盘后的本地路径：上下文只发「路径+预览」，模型按需 read_file。 */
    path?: string
  }>
}

export type ChatAttachment = {
  name: string
  kind: 'image' | 'text' | 'file'
  mimeType: string
  size: number
  data?: string
  text?: string
  thumbnail?: string
  /** 文本附件落盘后的本地路径：上下文只发「路径+预览」，模型按需 read_file。 */
  path?: string
}

export type ChatContextMessage = Pick<ChatMessage, 'role' | 'content'> & {
  images?: string[]
  /** 会话全量历史中的稳定序号；窗口滑动时保持不变，避免历史包装文本破坏前缀缓存。 */
  historyIndex?: number
}

/**
 * 图片生成工具配置：渲染层始终随 chat/agent 请求附带，主进程据此始终注册 generate_image 工具。
 * 图片配置属于软件层：未选中工作流时工具仍暴露给模型，调用时由主进程返回配置提示。
 */
export type ImageToolConfig = {
  comfyBaseUrl: string
  /** 未选中工作流时为空：工具照常注册，调用时由软件层返回配置提示。 */
  workflow?: ComfyWorkflow
  /** 从 ComfyUI object_info 实抓的宽高比可选项清单；优先于工作流 JSON 解析出的选项喂给 AI。 */
  aspectRatioOptions?: string[]
}

export type ChatStartRequest = {
  requestId: string
  model: ModelConfig
  instructions: string
  skills: SkillDefinition[]
  attachments: ChatAttachment[]
  webSearch: boolean
  /** generate_image 工具配置；工具始终注册，workflow 缺省时调用返回配置提示。 */
  imageTool?: ImageToolConfig
  historyEnabled?: boolean
  /** 会话 ID：主进程据此维护连续上下文消息账本。 */
  conversationId?: string
  /** 连续上下文：同 AgentStartRequest.continuousContext。 */
  continuousContext?: boolean
  messages: ChatContextMessage[]
  historyArchive?: ChatContextMessage[]
  workspaceRoot: string
}

export type ChatEvent = {
  requestId: string
  type: 'chunk' | 'reasoning' | 'status' | 'tool' | 'context' | 'done' | 'error'
  title?: string
  content?: string
  toolName?: string
  toolArgs?: Record<string, unknown>
  contextState?: ContextWindowState
  usage?: TokenUsage
  /** generate_image 工具产出：渲染层据此插入图片块。 */
  images?: ChatAttachment[]
  /** 本批图片实际使用的英文 Prompt；随图片块展示供用户复制。 */
  prompt?: string
}

export type AgentStartRequest = {
  requestId: string
  model: ModelConfig
  objective: string
  workspaceRoot: string
  instructions: string
  skills: SkillDefinition[]
  attachments: ChatAttachment[]
  permissionMode: AgentPermissionMode
  historyEnabled?: boolean
  /** 连续上下文：主进程按会话保留上轮完整消息数组并在尾部追加，false 时回退为每轮重建并清空账本。 */
  continuousContext?: boolean
  /** read_file 区间读取的最小行数；不足时以区间中点为锚自动扩展，0 或缺省表示不扩展。 */
  readMinimumLines?: number
  /** grep 每条命中上下各返回的上下文行数；缺省为 1。 */
  grepContextLines?: number
  contextMessages: ChatContextMessage[]
  historyArchive?: ChatContextMessage[]
  /**
   * 渲染层会话锚点：主进程在重载后可据此把运行中的 agent 重新接回
   * 对应会话消息（事件环形缓冲 + agent:sessions/agent:replay）。
   */
  session?: {
    conversationId: string
    assistantMessageId: string
    modelLabel: string
    provider: ModelConfig['provider']
  }
  /** generate_image 工具配置；工具始终注册，workflow 缺省时调用返回配置提示。 */
  imageTool?: ImageToolConfig
}

/** 主进程为运行中的 agent 保留的可重连会话元信息。 */
export type LiveAgentSessionMeta = NonNullable<AgentStartRequest['session']> & {
  requestId: string
}

export type AgentGuideRequest = {
  requestId: string
  content: string
  displayContent: string
  attachments: ChatAttachment[]
}

export type AgentChange = {
  path: string
  before: string
  after: string
  beforeExists?: boolean
  afterExists?: boolean
}

/**
 * Renderer-facing live edit payload.
 *
 * AgentChange remains the durable review/checkpoint format. Streaming file
 * updates use a compact patch so a one-line edit does not copy two complete
 * files through Electron IPC.
 */
export type AgentFilePatch = {
  path: string
  startOffset: number
  endOffset: number
  text: string
  beforeLength: number
  beforeExists?: boolean
  afterExists?: boolean
}

export type WorkspaceChangePayload = {
  root: string
  kind: 'content' | 'structure'
  paths: string[]
  source: 'agent' | 'user' | 'external' | 'mixed'
}

export type AgentApproval = {
  requestId: string
  approvalId: string
  title: string
  description: string
  toolName: string
  toolArgs: Record<string, unknown>
  risk: 'write' | 'create' | 'delete' | 'command'
  changes?: AgentChange[]
}

export type AgentEvent = {
  requestId: string
  type:
    | 'status'
    | 'reasoning'
    | 'chunk'
    | 'message'
    | 'tool'
    | 'tool_progress'
    | 'file_change'
    | 'tasks'
    | 'guidance'
    | 'context'
    | 'approval'
    | 'checkpoint'
    | 'done'
    | 'error'
  title?: string
  content?: string
  toolName?: string
  streamKind?: 'stdout' | 'stderr'
  toolArgs?: Record<string, unknown>
  changes?: AgentChange[]
  filePatches?: AgentFilePatch[]
  approval?: AgentApproval
  tasks?: AgentTask[]
  contextState?: ContextWindowState
  usage?: TokenUsage
  /**
   * 工具事件的结构化生命周期标记，替代对中文 title 的字符串匹配。
   * start=开始执行，result=执行结果（含成功/失败），skipped=因前序失败而跳过。
   */
  phase?: 'start' | 'result' | 'skipped'
  ok?: boolean
  toolCallId?: string
  /** 写类工具成功时附带的行级增量统计，渲染层在操作块上显示 +a/−r。 */
  diffStats?: { added: number; removed: number }
  /** read_file 结果附带的实际返回行区间。 */
  lineRange?: { start: number; end: number; totalLines: number }
  /** 写类工具成功时实际改动的行区间（multi_edit 可多段），操作块标题直接展示。 */
  editRanges?: Array<{ start: number; end: number }>
  /** generate_image 工具产出：渲染层据此插入图片块。 */
  images?: ChatAttachment[]
  /** 本批图片实际使用的英文 Prompt；随图片块展示供用户复制。 */
  prompt?: string
}

export type CommandRequest = {
  id: string
  command: string
  cwd: string
}

export type CommandEvent = {
  id: string
  type: 'stdout' | 'stderr' | 'exit' | 'error'
  content: string
}

export type CodeRunRequest = {
  language: string
  code: string
  cwd: string
}

export type CodeRunResult = {
  stdout: string
  stderr: string
  exitCode: number
  timedOut: boolean
}

export type TerminalCreateRequest = {
  id: string
  cwd: string
  cols: number
  rows: number
}

export type TerminalDataEvent = {
  id: string
  type: 'data' | 'exit'
  data: string
}

export type PersistedConversation = {
  id: string
  title: string
  mode: ConversationMode
  model?: ModelConfig
  thinkingMode?: ThinkingMode
  reasoningEffort?: ReasoningEffort
  skillIds?: string[]
  messages: ChatMessage[]
  createdAt: number
  updatedAt: number
}

// —— MCP（Model Context Protocol）服务 ——
// 三端共用：主进程管理器、preload 桥接、渲染层管理界面都引用这里的类型。

export type McpTransportKind = 'stdio' | 'http'

export type McpServerConfig = {
  id: string
  name: string
  transport: McpTransportKind
  /** stdio：启动命令（如 uvx / npx / blender-mcp）。 */
  command?: string
  args?: string[]
  env?: Record<string, string>
  /** http：Streamable HTTP 服务地址。 */
  url?: string
  headers?: Record<string, string>
  enabled: boolean
  autoConnect: boolean
}

export type McpServerState = 'disconnected' | 'connecting' | 'connected' | 'error'

export type McpServerStatus = {
  state: McpServerState
  error?: string
  toolCount?: number
  connectedAt?: number
}

export type McpToolInfo = {
  serverId: string
  serverName: string
  namespacedName: string
  name: string
  description?: string
  inputSchema: Record<string, unknown>
}

export type McpServerSnapshot = {
  configs: McpServerConfig[]
  statuses: Record<string, McpServerStatus>
  tools: McpToolInfo[]
}
