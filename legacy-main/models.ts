import type {
  ModelConfig,
  ModelOption,
  PublicReasoningOption,
  TokenUsage
} from '../shared/types'
import {
  declaredReasoningRequestOptions,
  isQwenModel,
  qwenLmStudioThinkingOptions,
  qwenLmStudioResponsesThinkingOptions,
  qwenReasoningEffort,
  resolveThinkingEnabled
} from '../shared/thinking'
import { parseToolArgumentsJson } from './tool-json'
import {
  PRIVATE_MODEL_TOOL_BLOCK_TAGS,
  stripPrivateModelOutput
} from './protocol-output'
import {
  hyThinkingOptions,
  isHyReasoningModel,
  isLmStudioEndpoint,
  knownRemoteModelContext,
  resolveOpenAiEndpoint
} from '../shared/model-profiles'
import { onlineModelKey } from '../shared/model-options'
import {
  cachedPromptTokensFromOpenAiPayload,
  generationDurationFromOpenAiTimings,
  mergeOpenAiTimingsPayload,
  mergeOpenAiUsagePayload,
  prefillSpeedFromOpenAiTimings,
  type OpenAiTimingsPayload,
  type OpenAiUsagePayload
} from './model-usage'
import { normalizeSystemMessageOrder } from './message-order'
import {
  buildResponsesRequest,
  parseResponsesOutput,
  type ResponsesOutputItem
} from './responses-api'
import {
  subscribeLmStudioLiveStats,
  type LmStudioLiveStats
} from './lm-studio-live-stats'
import {
  createStreamRepetitionGuard,
  type StreamRepetitionDetection
} from './stream-repetition-guard'
import { attachRemoteGenerationDuration } from './remote-model-runtime'
import {
  resolveCompatibleToolChoice
} from './tool-choice-compat'

export type LlmMessage = {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string
  reasoning_content?: string
  tool_call_id?: string
  tool_calls?: unknown[]
  images?: string[]
}

type JsonSchemaProperty = {
  type: 'string' | 'integer' | 'number' | 'boolean' | 'array' | 'object'
  description?: string
  enum?: unknown[]
  minimum?: number
  maximum?: number
  items?: Record<string, unknown>
}

type ToolConditionalRequiredRule = {
  if: { properties?: Record<string, { enum?: unknown[] }>; required?: string[] }
  then: { required: string[] }
}

export type ToolParameterSchema = {
  type: 'object'
  required?: string[]
  additionalProperties?: boolean
  conditionalRequired?: ToolConditionalRequiredRule[]
  properties?: Record<string, JsonSchemaProperty>
}

export type ToolDefinition = {
  type: 'function'
  function: {
    name: string
    description: string
    parameters: ToolParameterSchema
  }
}

export type ToolCall = {
  id: string
  name: string
  arguments: Record<string, unknown>
}

export type CompletionResult = {
  content: string
  reasoning?: string
  toolCalls: ToolCall[]
  toolCallParseError?: string
  rawMessage: LlmMessage
  usage: TokenUsage
  contextTokens: number
  contextEstimated: boolean
  finishReason?: string
}

function createUsage(
  promptTokens: number,
  completionTokens: number,
  estimated = false,
  generationDurationMs?: number,
  cachedPromptTokens = 0
): TokenUsage {
  const safePromptTokens = Math.max(0, Math.round(promptTokens))
  const safeCompletionTokens = Math.max(0, Math.round(completionTokens))
  const safeDuration =
    typeof generationDurationMs === 'number' && generationDurationMs > 0
      ? generationDurationMs
      : undefined
  return {
    promptTokens: safePromptTokens,
    completionTokens: safeCompletionTokens,
    totalTokens: safePromptTokens + safeCompletionTokens,
    ...(cachedPromptTokens > 0
      ? {
          cachedPromptTokens: Math.min(
            safePromptTokens,
            Math.max(0, Math.round(cachedPromptTokens))
          )
        }
      : {}),
    estimated,
    ...(safeDuration
      ? {
          generationDurationMs: safeDuration,
          tokensPerSecond: safeCompletionTokens / (safeDuration / 1000)
        }
      : {})
  }
}

function attachGenerationDuration(usage: TokenUsage, generationDurationMs?: number): TokenUsage {
  return createUsage(
    usage.promptTokens,
    usage.completionTokens,
    Boolean(usage.estimated),
    usage.generationDurationMs ?? generationDurationMs,
    usage.cachedPromptTokens ?? 0
  )
}

export function addUsage(left: TokenUsage, right: TokenUsage): TokenUsage {
  const base = createUsage(
    left.promptTokens + right.promptTokens,
    left.completionTokens + right.completionTokens,
    Boolean(left.estimated || right.estimated),
    (left.generationDurationMs ?? 0) + (right.generationDurationMs ?? 0) || undefined,
    (left.cachedPromptTokens ?? 0) + (right.cachedPromptTokens ?? 0)
  )
  // 预填充速度不可加：取最近一次实测值（>0），否则保留先前值。
  const prefill =
    right.prefillTokensPerSecond && right.prefillTokensPerSecond > 0
      ? right.prefillTokensPerSecond
      : left.prefillTokensPerSecond
  return prefill ? { ...base, prefillTokensPerSecond: prefill } : base
}

/**
 * 同一请求两次实测 usage 之间的逐字段增量（clamp ≥0）：
 * 流式期间实时增量记账用，避免最终 usage 到达时重复计数。
 */
export function usageDelta(next: TokenUsage, prev: TokenUsage): TokenUsage {
  const durationMs = (next.generationDurationMs ?? 0) - (prev.generationDurationMs ?? 0)
  const base = createUsage(
    next.promptTokens - prev.promptTokens,
    next.completionTokens - prev.completionTokens,
    false,
    durationMs > 0 ? durationMs : undefined,
    (next.cachedPromptTokens ?? 0) - (prev.cachedPromptTokens ?? 0)
  )
  // 预填充速度不是增量：取最近一次实测值（>0），否则保留先前值。
  const prefill =
    next.prefillTokensPerSecond && next.prefillTokensPerSecond > 0
      ? next.prefillTokensPerSecond
      : prev.prefillTokensPerSecond
  return prefill ? { ...base, prefillTokensPerSecond: prefill } : base
}

function usageFromLmStudioLiveStats(stats: LmStudioLiveStats, promptTokens = 0): TokenUsage {
  const speed = stats.final
    ? stats.averageTokensPerSecond
    : stats.recentTokensPerSecond
  return createUsage(
    promptTokens,
    stats.decodedTokens,
    false,
    speed > 0 ? (stats.decodedTokens / speed) * 1000 : undefined,
    0
  )
}


/**
 * 用 LM Studio server 日志里 eval time 的速度覆盖本轮速度。
 * 直接采用 LM 返回的 t/s（不自行重算）；若 API 响应自带 timings，也以日志的 eval time 为准——
 * 它才是本地服务真实测得的生成速度。每轮结束时调用一次，会话级平均由 agent 对各轮取算术平均。
 */
function attachLmStudioFinalStats(
  usage: TokenUsage,
  stats?: LmStudioLiveStats
): TokenUsage {
  if (!stats || !stats.final || stats.averageTokensPerSecond <= 0) return usage
  return createUsage(
    usage.promptTokens,
    usage.completionTokens,
    Boolean(usage.estimated),
    usage.completionTokens > 0
      ? (usage.completionTokens / stats.averageTokensPerSecond) * 1000
      : undefined,
    usage.cachedPromptTokens ?? 0
  )
}


export function tokenUsageFromOpenAiPayload(
  usage?: OpenAiUsagePayload,
  timings?: OpenAiTimingsPayload
): TokenUsage | null {
  if (!usage && !timings) return null
  const cachedPromptTokens = cachedPromptTokensFromOpenAiPayload(usage, timings)
  const promptTokens = Math.max(
    usage?.prompt_tokens ?? 0,
    usage?.input_tokens ?? 0,
    Math.max(0, (timings?.prompt_n ?? 0) + cachedPromptTokens)
  )
  const completionTokens = usage?.completion_tokens ?? usage?.output_tokens ?? timings?.predicted_n ?? 0
  const result = createUsage(
    promptTokens,
    completionTokens,
    false,
    generationDurationFromOpenAiTimings(completionTokens, timings),
    cachedPromptTokens
  )
  // 纯解码速度：服务端 timings.predicted_per_second 是引擎实测的解码速率
  // （生成 token ÷ 解码时长，不含读提示词/思考/排队）。直接采用它，
  // 不用 completionTokens ÷ 本地时长重算——后者会把非解码时间混进来，速度偏低。
  const decodeSpeed = timings?.predicted_per_second
  const withDecode =
    typeof decodeSpeed === 'number' && decodeSpeed > 0
      ? {
          ...result,
          tokensPerSecond: decodeSpeed,
          ...(completionTokens > 0
            ? { generationDurationMs: (completionTokens / decodeSpeed) * 1000 }
            : {})
        }
      : result
  // 预填充速度：服务端 timings.prompt_per_second（或 prompt_n/prompt_ms 反推），
  // 即引擎实测的读提示词速度，与 Basalt「Prefill」数字同源。
  const prefillSpeed = prefillSpeedFromOpenAiTimings(timings)
  return prefillSpeed ? { ...withDecode, prefillTokensPerSecond: prefillSpeed } : withDecode
}

function normalizeBaseUrl(value: string): string {
  return value.replace(/\/+$/, '')
}

function openAiEndpoint(baseUrl: string, suffix: string): string {
  return resolveOpenAiEndpoint(baseUrl, suffix)
}

async function fetchModel(
  input: string | Request,
  init?: RequestInit
): Promise<Response> {
  return fetch(input, init)
}

function sanitizeUnicodeString(value: string): string {
  let output = ''
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        output += value[index] + value[index + 1]
        index += 1
      } else {
        output += '\ufffd'
      }
      continue
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      output += '\ufffd'
      continue
    }
    output += value[index]
  }
  return output
}

function sanitizeJsonValue<T>(value: T): T {
  if (typeof value === 'string') return sanitizeUnicodeString(value) as T
  if (Array.isArray(value)) return value.map((item) => sanitizeJsonValue(item)) as T
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [
        key,
        sanitizeJsonValue(item)
      ])
    ) as T
  }
  return value
}

function safeJsonBody(value: unknown): string {
  return JSON.stringify(sanitizeJsonValue(value))
}

/**
 * 全局「模型参数」设置里的采样字段。未设置或 top_k <= 0、repeat_penalty <= 1、
 * presence_penalty == 0、dry_multiplier <= 0 时不发送，保持服务端默认行为；
 * 字段名按 OpenAI 兼容接口的 snake_case 下发。
 * 注意：Basalt 的 repetition_penalty 真名是 repetition_penalty（不是 repeat_penalty），
 * 发错名字会被 Basalt 的 checked_sampling 静默忽略。
 */
function samplingBodyParams(model: ModelConfig): Record<string, number> {
  const sampling = model.sampling
  if (!sampling) return {}
  return {
    ...(Number.isFinite(sampling.temperature) ? { temperature: sampling.temperature! } : {}),
    ...(Number.isFinite(sampling.topP) ? { top_p: sampling.topP! } : {}),
    ...(Number.isFinite(sampling.topK) && sampling.topK! > 0 ? { top_k: sampling.topK! } : {}),
    ...(Number.isFinite(sampling.repeatPenalty) && sampling.repeatPenalty! > 1
      ? { repetition_penalty: sampling.repeatPenalty! }
      : {}),
    ...(Number.isFinite(sampling.presencePenalty) && sampling.presencePenalty !== 0
      ? { presence_penalty: sampling.presencePenalty! }
      : {}),
    ...(Number.isFinite(sampling.dryMultiplier) && sampling.dryMultiplier! > 0
      ? { dry_multiplier: sampling.dryMultiplier! }
      : {}),
    ...(Number.isFinite(sampling.dryBase) && sampling.dryBase! > 0
      ? { dry_base: sampling.dryBase! }
      : {}),
    ...(Number.isFinite(sampling.dryAllowedLength) && sampling.dryAllowedLength! > 0
      ? { dry_allowed_length: sampling.dryAllowedLength! }
      : {}),
    ...(Number.isFinite(sampling.dryPenaltyLastN) && sampling.dryPenaltyLastN! > 0
      ? { dry_penalty_last_n: sampling.dryPenaltyLastN! }
      : {})
  }
}

function parseArguments(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object') {
    return sanitizeJsonValue(value as Record<string, unknown>)
  }
  if (typeof value !== 'string' || value.trim() === '') return {}
  const parsed = parseToolArgumentsJson(value)
  if (parsed) return sanitizeJsonValue(parsed)
  const tagged = parseTaggedToolArguments(value)
  if (Object.keys(tagged).length) return sanitizeJsonValue(tagged)
  return { value: sanitizeUnicodeString(value) }
}

function parseTaggedToolArguments(value: string): Record<string, unknown> {
  const output: Record<string, unknown> = {}
  const parameterPattern =
    /<parameter(?:\s*=\s*|\s+name\s*=\s*)["']?([A-Za-z_][\w.-]*)["']?\s*>([\s\S]*?)(?=<\/parameter\s*>|<parameter(?:\s*=|\s+name\s*=)|<\/(?:function|tool_call|function_call)\s*>|$)/gi
  for (const parameter of value.matchAll(parameterPattern)) {
    output[parameter[1]] = parseXmlParameter(parameter[2])
  }
  if (Object.keys(output).length) return output
  const argumentBody = value.match(
    /<arguments\b[^>]*>([\s\S]*?)(?:<\/arguments\s*>|<\/(?:function|tool_call|function_call)\s*>|$)/i
  )?.[1]
  if (!argumentBody) return output
  const decoded = decodeXmlText(argumentBody).trim()
  return parseToolArgumentsJson(decoded) ?? output
}

function normalizeStructuredToolCall(
  value: unknown,
  index: number,
  prefix: string
): ToolCall {
  const call = value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
  const functionValue =
    call.function && typeof call.function === 'object'
      ? (call.function as Record<string, unknown>)
      : {}
  const toolValue =
    call.tool && typeof call.tool === 'object' ? (call.tool as Record<string, unknown>) : {}
  const nameValue = functionValue.name ?? call.name ?? toolValue.name
  const argumentsValue =
    functionValue.arguments ??
    functionValue.parameters ??
    call.arguments ??
    call.parameters ??
    call.input ??
    toolValue.arguments ??
    toolValue.parameters
  return {
    id:
      typeof call.id === 'string' && call.id.trim()
        ? call.id
        : `${prefix}-${Date.now()}-${index}`,
    name: typeof nameValue === 'string' ? nameValue.trim() : '',
    arguments: parseArguments(argumentsValue)
  }
}

function mergeStreamingFragment(current: string, incoming: string): string {
  if (!incoming) return current
  if (!current) return incoming
  if (incoming === current || current.startsWith(incoming)) return current
  if (incoming.startsWith(current)) return incoming
  return current + incoming
}

function decodeXmlText(value: string): string {
  return value
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&')
}

function parseXmlParameter(value: string): unknown {
  const decoded = decodeXmlText(value).trim()
  if (!decoded) return ''
  try {
    return JSON.parse(decoded) as unknown
  } catch {
    return decoded
  }
}

const PRIVATE_HOST_BLOCK_TAGS = [
  'current_task',
  'active_skills',
  'turn_boundary',
  'completed_history_input',
  'completed_history_result',
  'user_guidance',
  'user_guidance_history',
  'message_attachments',
  'task_state',
  'interaction_event',
  'selected_code',
  'current_file',
  'file_reference',
  'file',
  'attachment',
  'skill',
  'task_understanding',
  'post_edit_file',
  'post_edit_review',
  'host_runtime_context',
  'live_web_evidence',
  'web_search_results',
  'local_resource_index',
  'grep_history_results',
  'conversation_history_results',
  'web_search_empty',
  'runtime_model_error',
  'runtime_research_gate',
  'runtime_web_status',
  'runtime_history_status',
  'runtime_local_search_status',
  'runtime_completion_guard',
  'runtime_replace_recovery',
  'runtime_anchor_context',
  'tool_runtime_observation',
  ...PRIVATE_MODEL_TOOL_BLOCK_TAGS
] as const

const privateHostBlockPattern = (): RegExp =>
  new RegExp(
    `<(${PRIVATE_HOST_BLOCK_TAGS.join('|')}|(?:runtime|host_runtime)_[a-z0-9_]+)\\b[^>]*>[\\s\\S]*?<\\/\\1\\s*>`,
    'gi'
  )

const privateHostTagPattern = (): RegExp =>
  new RegExp(
    `<\\/?(?:${PRIVATE_HOST_BLOCK_TAGS.join('|')}|(?:runtime|host_runtime)_[a-z0-9_]+)\\b[^>]*>`,
    'gi'
  )

// 服务端可能返回的 <system_warning> 类提示标签：剥去标签壳、以 emoji 前缀区分类型展示为正文。
const SYSTEM_TAG_EMOJI: Record<string, string> = {
  warning: '⚠️',
  warn: '⚠️',
  error: '❌',
  err: '❌',
  critical: '🛑',
  fatal: '🛑',
  info: 'ℹ️',
  notice: 'ℹ️',
  note: '📝',
  success: '✅',
  ok: '✅',
  debug: '🔍'
}

function systemTagEmoji(name: string): string {
  return SYSTEM_TAG_EMOJI[name.toLocaleLowerCase()] ?? '🔔'
}

function stripToolCallMarkup(value: string): string {
  return stripPrivateModelOutput(value)
    .replace(privateHostBlockPattern(), '')
    .replace(privateHostTagPattern(), '')
    .replace(
      /<\|channel\|>\s*(?:thought|analysis|reasoning|commentary|final)\s*(?:<\|channel\|>|<\|message\|>)?/gi,
      ''
    )
    .replace(/<\|(?:message|end_of_turn|start_of_turn)\|>/gi, '')
    .replace(/<tool_call\b[^>]*>[\s\S]*?<\/tool_call\s*>/gi, '')
    .replace(/<tool_call\b[^>]*>[\s\S]*$/gi, '')
    .replace(/<function_call\b[^>]*>[\s\S]*?<\/function_call\s*>/gi, '')
    .replace(/<function_call\b[^>]*>[\s\S]*$/gi, '')
    .replace(
      /<[\|｜]tool[_▁]calls[_▁]begin[\|｜]>[\s\S]*?<[\|｜]tool[_▁]calls[_▁]end[\|｜]>/gi,
      ''
    )
    .replace(/<[\|｜]tool[_▁]calls[_▁]begin[\|｜]>[\s\S]*$/gi, '')
    .replace(/<\|python_tag\|>[\s\S]*$/gi, '')
    .replace(
      /<system_([a-z0-9_]+)\b[^>]*>([\s\S]*?)<\/system_\1\s*>/gi,
      (_match, name: string, inner: string) => `${systemTagEmoji(name)}${inner}`
    )
    .replace(/<system_([a-z0-9_]+)\b[^>]*>/gi, (_match, name: string) => systemTagEmoji(name))
    .replace(/<\/system_[a-z0-9_]+[^>]*>/gi, '')
    .replace(/\[tool_calls\][\s\S]*$/gi, '')
    .replace(
      /<\|tool_calls_section_begin\|>[\s\S]*?<\|tool_calls_section_end\|>/gi,
      ''
    )
    .replace(/<\|tool_calls_section_begin\|>[\s\S]*$/gi, '')
    .replace(
      /<\|tool_call_begin\|>[\s\S]*?<\|tool_call_end\|>/gi,
      ''
    )
    .replace(/<\|tool_call_begin\|>[\s\S]*$/gi, '')
    .replace(
      /(?:^|[\r\n]|<\|tool_calls_section_end\|>)\s*[A-Za-z_][\w.-]*\s*:\s*\d+\s*<\|tool_call_argument_begin\|>[\s\S]*?<\|tool_call_end\|>\s*(?:<\|tool_calls_section_end\|>)?/gi,
      '\n'
    )
    .replace(
      /<\|(?:tool_calls_section_begin|tool_call_begin|tool_call_argument_begin|tool_call_end|tool_calls_section_end)\|>/gi,
      ''
    )
    .replace(/```tool_code[\s\S]*?```/gi, '')
    .replace(/<function\s*=\s*["']?[A-Za-z_][\w.-]*["']?\s*>[\s\S]*?<\/function\s*>/gi, '')
    .replace(
      /<\/?(?:tool_call|function_call|function|parameter|arguments)\b[^>]*>/gi,
      ''
    )
    .replace(/<\/?(?:think|thinking|thought|analysis|reasoning)\b[^>]*>/gi, '')
}

type TextToolPayload = {
  name?: unknown
  tool?: unknown
  arguments?: unknown
  parameters?: unknown
  input?: unknown
  function?: {
    name?: unknown
    arguments?: unknown
    parameters?: unknown
  }
}

type ToolNameInference = {
  name?: string
  candidates: string[]
}

function inferToolNameFromArguments(
  argumentsValue: Record<string, unknown>,
  tools: ToolDefinition[]
): ToolNameInference {
  const argumentKeys = Object.keys(argumentsValue)
  if (!argumentKeys.length) return { candidates: [] }
  const candidates = tools
    .filter((tool) => {
      const schema = tool.function.parameters
      const properties =
        schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties)
          ? (schema.properties as Record<string, unknown>)
          : {}
      const required = Array.isArray(schema.required)
        ? schema.required.filter((value): value is string => typeof value === 'string')
        : []
      return (
        Object.keys(properties).length > 0 &&
        required.every((key) => Object.prototype.hasOwnProperty.call(argumentsValue, key)) &&
        argumentKeys.every((key) => Object.prototype.hasOwnProperty.call(properties, key))
      )
    })
    .map((tool) => tool.function.name)
  return candidates.length === 1 ? { name: candidates[0], candidates } : { candidates }
}

function kimiLinearToolNameFromId(
  callId: string,
  allowed: Set<string>
): string {
  const cleaned = callId.trim().replace(/^functions?\./i, '')
  if (allowed.has(cleaned)) return cleaned
  const beforeIndex = cleaned.replace(/:\d+$/, '')
  if (allowed.has(beforeIndex)) return beforeIndex
  const matchingName = [...allowed]
    .sort((left, right) => right.length - left.length)
    .find((name) => cleaned === name || cleaned.startsWith(`${name}:`))
  return matchingName ?? ''
}

type ToolProtocol =
  | 'gpt-oss-harmony'
  | 'kimi-linear'
  | 'qwen-xml'
  | 'hermes-json'
  | 'llama-python'
  | 'mistral-json'
  | 'deepseek'
  | 'auto'

function preferredToolProtocol(modelName: string): ToolProtocol {
  const value = modelName.toLocaleLowerCase()
  if (/gpt[-_. ]?oss/.test(value)) return 'gpt-oss-harmony'
  if (/kimi|moonshot/.test(value)) return 'kimi-linear'
  if (/qwen/.test(value)) return 'qwen-xml'
  if (/hermes|nous/.test(value)) return 'hermes-json'
  if (/llama|granite/.test(value)) return 'llama-python'
  if (/mistral|mixtral|ministral/.test(value)) return 'mistral-json'
  if (/deepseek/.test(value)) return 'deepseek'
  return 'auto'
}

function jsonPayloadCandidates(value: string): string[] {
  const cleaned = decodeXmlText(value)
    .replace(/```(?:json)?/gi, '')
    .replace(/```/g, '')
    .trim()
  const candidates = [cleaned]
  const arrayStart = cleaned.indexOf('[')
  const arrayEnd = cleaned.lastIndexOf(']')
  if (arrayStart >= 0 && arrayEnd > arrayStart) {
    candidates.push(cleaned.slice(arrayStart, arrayEnd + 1))
  }
  const objectStart = cleaned.indexOf('{')
  const objectEnd = cleaned.lastIndexOf('}')
  if (objectStart >= 0 && objectEnd > objectStart) {
    candidates.push(cleaned.slice(objectStart, objectEnd + 1))
  }
  return [...new Set(candidates.filter(Boolean))]
}

export function parseTextToolCalls(
  content: string,
  reasoning: string,
  tools: ToolDefinition[],
  modelName = ''
): { content: string; reasoning: string; toolCalls: ToolCall[]; toolCallParseError?: string } {
  const source = `${reasoning}\n${content}`
  const allowed = new Set(tools.map((tool) => tool.function.name))
  const calls: ToolCall[] = []
  const seen = new Set<string>()
  const protocol = preferredToolProtocol(modelName)
  let consumedBareContent = false
  let consumedBareReasoning = false
  let toolCallParseError = ''
  const addCall = (
    nameValue: unknown,
    argsValue: unknown,
    inferMissingName = false,
    idValue?: unknown
  ): void => {
    let name = typeof nameValue === 'string' ? nameValue.trim() : ''
    const argumentsValue = parseArguments(argsValue)
    if (!name && inferMissingName) {
      const inferred = inferToolNameFromArguments(argumentsValue, tools)
      name = inferred.name ?? ''
      if (!name && inferred.candidates.length > 0) {
        toolCallParseError = `模型只输出了工具参数 JSON，缺少函数名；匹配到多个候选工具：${inferred.candidates.join('、')}`
      }
    }
    if (!name || !allowed.has(name)) return
    const signature = `${name}:${JSON.stringify(argumentsValue)}`
    if (seen.has(signature)) return
    seen.add(signature)
    calls.push({
      id:
        typeof idValue === 'string' && idValue.trim()
          ? idValue.trim()
          : `text-tool-${Date.now()}-${calls.length}`,
      name,
      arguments: argumentsValue
    })
  }
  const addJsonPayload = (value: string): boolean => {
    for (const candidate of jsonPayloadCandidates(value)) {
      let parsed: TextToolPayload | TextToolPayload[] | null = null
      try {
        parsed = JSON.parse(candidate) as TextToolPayload | TextToolPayload[]
      } catch {
        parsed = parseToolArgumentsJson(candidate) as TextToolPayload | null
      }
      if (!parsed) continue
      const payloads = Array.isArray(parsed) ? parsed : [parsed]
      let added = false
      for (const payload of payloads) {
        const before = calls.length
        const explicitName = payload.name ?? payload.tool ?? payload.function?.name
        const envelopedArguments =
          payload.arguments ??
          payload.parameters ??
          payload.input ??
          payload.function?.arguments ??
          payload.function?.parameters
        addCall(
          explicitName,
          envelopedArguments ?? (explicitName ? {} : payload),
          !explicitName
        )
        if (calls.length > before) added = true
      }
      if (added) return true
    }
    return false
  }
  const addPythonPayload = (value: string): boolean => {
    const cleaned = value
      .replace(/```(?:python|tool_code)?/gi, '')
      .replace(/```/g, '')
      .trim()
      .replace(/^print\(([\s\S]*)\)$/i, '$1')
      .replace(/^default_api\./i, '')
    const match = cleaned.match(/^([A-Za-z_][\w.-]*)\s*\(([\s\S]*)\)\s*$/)
    if (!match || !allowed.has(match[1])) return false
    const args: Record<string, unknown> = {}
    const parameterPattern =
      /([A-Za-z_][\w.-]*)\s*=\s*("(?:\\.|[^"])*"|'(?:\\.|[^'])*'|-?\d+(?:\.\d+)?|true|false|null)/gi
    for (const parameter of match[2].matchAll(parameterPattern)) {
      const raw = parameter[2]
      args[parameter[1]] =
        raw.startsWith("'") && raw.endsWith("'")
          ? raw.slice(1, -1).replace(/\\'/g, "'")
          : parseXmlParameter(raw)
    }
    addCall(match[1], args)
    return true
  }
  const addXmlBody = (bodyValue: string): void => {
    const body = bodyValue.trim()
    if (addJsonPayload(body)) return
    let name = ''
    let argumentsValue: Record<string, unknown> = {}
    name =
      body.match(/<function\s*=\s*["']?([A-Za-z_][\w.-]*)["']?\s*>/i)?.[1] ??
      body.match(/<function\b[^>]*\bname\s*=\s*["']([^"']+)["'][^>]*>/i)?.[1] ??
      body.match(/<name>\s*([A-Za-z_][\w.-]*)\s*<\/name>/i)?.[1] ??
      ''
    argumentsValue = parseTaggedToolArguments(body)
    if (!Object.keys(argumentsValue).length) {
      const rawArguments = body.match(/<arguments\b[^>]*>([\s\S]*?)<\/arguments\s*>/i)?.[1]
      const functionBody = body.match(
        /<function(?:\s*=\s*["']?[A-Za-z_][\w.-]*["']?|\b[^>]*)>([\s\S]*?)<\/function\s*>/i
      )?.[1]
      if (rawArguments) {
        argumentsValue = parseArguments(decodeXmlText(rawArguments).trim())
      } else if (functionBody && /^[\s`]*(?:\{|\[)/.test(functionBody)) {
        argumentsValue = parseArguments(
          decodeXmlText(functionBody).replace(/```(?:json)?/gi, '').replace(/```/g, '').trim()
        )
      }
    }
    addCall(name, argumentsValue, !name)
  }

  const adapters: Array<() => void> = [
    () => {
      for (const block of source.matchAll(
        /<(?:tool_call|function_call)\b[^>]*>([\s\S]*?)<\/(?:tool_call|function_call)\s*>/gi
      )) {
        addXmlBody(block[1])
      }
      const unwrappedSource = source
        .replace(/<tool_call\b[^>]*>[\s\S]*?<\/tool_call\s*>/gi, '')
        .replace(/<function_call\b[^>]*>[\s\S]*?<\/function_call\s*>/gi, '')
      for (const block of unwrappedSource.matchAll(
        /<function\s*=\s*["']?([A-Za-z_][\w.-]*)["']?\s*>([\s\S]*?)<\/function\s*>/gi
      )) {
        const argumentBody = block[2]
        const before = calls.length
        addXmlBody(`<function=${block[1]}>${argumentBody}</function>`)
        if (calls.length === before) addCall(block[1], argumentBody)
      }
      const lowerSource = source.toLocaleLowerCase()
      const lastToolOpen = Math.max(
        lowerSource.lastIndexOf('<tool_call'),
        lowerSource.lastIndexOf('<function_call')
      )
      const lastToolClose = Math.max(
        lowerSource.lastIndexOf('</tool_call>'),
        lowerSource.lastIndexOf('</function_call>')
      )
      if (lastToolOpen > lastToolClose) addXmlBody(source.slice(lastToolOpen))
      const lastFunctionOpen = lowerSource.lastIndexOf('<function=')
      const lastFunctionClose = lowerSource.lastIndexOf('</function>')
      if (lastFunctionOpen > lastFunctionClose) addXmlBody(source.slice(lastFunctionOpen))
    },
    () => {
      for (const match of source.matchAll(/<\|python_tag\|>([\s\S]*?)(?=$|<\|eot_id\|>)/gi)) {
        if (!addJsonPayload(match[1])) addPythonPayload(match[1])
      }
    },
    () => {
      for (const match of source.matchAll(/\[tool_calls\]\s*([\s\S]*)$/gi)) {
        addJsonPayload(match[1])
      }
    },
    () => {
      const deepSeekPattern =
        /<[\|｜]tool[_▁]call[_▁]begin[\|｜]>\s*(?:function\s*)?<[\|｜]tool[_▁]sep[\|｜]>\s*([A-Za-z_][\w.-]*)\s*([\s\S]*?)(?=<[\|｜]tool[_▁]call[_▁]end[\|｜]>)/gi
      for (const match of source.matchAll(deepSeekPattern)) {
        let added = false
        for (const candidate of jsonPayloadCandidates(match[2])) {
          try {
            addCall(match[1], JSON.parse(candidate) as unknown)
            added = true
            break
          } catch {
            // Keep checking candidates.
          }
        }
        if (!added) addCall(match[1], match[2])
      }
    },
    () => {
      for (const [channel, value] of [
        ['content', content],
        ['reasoning', reasoning]
      ] as const) {
        const trimmed = value
          .trim()
          .replace(/^```(?:json|tool_code)?\s*/i, '')
          .replace(/\s*```$/i, '')
          .trim()
        if (
          (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
          (trimmed.startsWith('[') && trimmed.endsWith(']'))
        ) {
          const before = calls.length
          const priorParseError = toolCallParseError
          addJsonPayload(trimmed)
          if (calls.length > before) {
            if (channel === 'content') consumedBareContent = true
            else consumedBareReasoning = true
          } else if (toolCallParseError && toolCallParseError !== priorParseError) {
            if (channel === 'content') consumedBareContent = true
            else consumedBareReasoning = true
          }
        } else if (addPythonPayload(trimmed)) {
          if (channel === 'content') consumedBareContent = true
          else consumedBareReasoning = true
        }
      }
    },
    () => {
      const addKimiLinearMatch = (match: RegExpMatchArray): void => {
        const callId = match[1].trim()
        const toolName = kimiLinearToolNameFromId(callId, allowed)
        addCall(toolName, match[2], !toolName, callId)
      }
      const officialPattern =
        /<\|tool_call_begin\|>\s*([^<\r\n]+?)\s*<\|tool_call_argument_begin\|>\s*([\s\S]*?)<\|tool_call_end\|>/gi
      for (const match of source.matchAll(officialPattern)) addKimiLinearMatch(match)
      const compactPattern =
        /(?:^|[\r\n]|<\|tool_calls_section_begin\|>|<\|tool_calls_section_end\|>)\s*([^<\r\n]+?)\s*<\|tool_call_argument_begin\|>\s*([\s\S]*?)<\|tool_call_end\|>/gi
      for (const match of source.matchAll(compactPattern)) addKimiLinearMatch(match)
    }
  ]
  const priority: Record<ToolProtocol, number[]> = {
    'gpt-oss-harmony': [1, 4, 0, 2, 3, 5],
    'kimi-linear': [5, 0, 4, 1, 2, 3],
    'qwen-xml': [0, 4, 1, 2, 3, 5],
    'hermes-json': [0, 4, 1, 2, 3, 5],
    'llama-python': [1, 4, 0, 2, 3, 5],
    'mistral-json': [2, 4, 0, 1, 3, 5],
    deepseek: [3, 4, 0, 1, 2, 5],
    auto: [5, 0, 1, 2, 3, 4]
  }
  for (const index of priority[protocol]) {
    adapters[index]()
  }
  if (calls.length === 0) {
    for (const [channel, value] of [
      ['content', content],
      ['reasoning', reasoning]
    ] as const) {
      const declaredCall = value.match(
        /(?:调用|call(?:ing)?)\s+`?([A-Za-z_][\w.-]*)`?[\s\S]{0,240}?```json\s*([\s\S]*?)```/i
      )
      if (!declaredCall || !allowed.has(declaredCall[1])) continue
      const argumentBody = declaredCall[2].trim()
      if (argumentBody) {
        addCall(declaredCall[1], argumentBody)
      } else {
        toolCallParseError = `模型声明调用 ${declaredCall[1]}，但 JSON 参数为空，实际工具尚未执行`
      }
      if (channel === 'content') consumedBareContent = true
      else consumedBareReasoning = true
    }
  }
  return {
    content: consumedBareContent ? '' : stripToolCallMarkup(content),
    reasoning: consumedBareReasoning ? '' : stripToolCallMarkup(reasoning),
    toolCalls: calls,
    ...(toolCallParseError && calls.length === 0 ? { toolCallParseError } : {})
  }
}

function createToolMarkupFilter(
  onVisible: (content: string) => void,
  options: { deferLeadingJson?: boolean } = {}
): { push: (content: string) => void; flush: (suppressDeferredJson?: boolean) => void } {
  const deferLeadingJson = options.deferLeadingJson ?? true
  let buffer = ''
  let activeCloseTag: string | null | undefined
  let deferredJson = false
  const markers = [
    ...PRIVATE_HOST_BLOCK_TAGS.map((tag) => ({ open: `<${tag}`, close: `</${tag}>` })),
    {
      open: '<details><summary>本次会话结构统计',
      close: '</details>'
    },
    {
      open: '不好意思，好像出错了。希望以下内容对你有帮助',
      close: null
    },
    {
      open: '任务类型判断错误，导致工具调用不符合预期',
      close: null
    },
    { open: '## 工作流提示', close: null },
    { open: '<tool_call', close: '</tool_call>' },
    { open: '<function_call', close: '</function_call>' },
    { open: '<function=', close: '</function>' },
    { open: '</parameter', close: '' },
    { open: '</arguments', close: '' },
    { open: '</function', close: '' },
    { open: '</tool_call', close: '' },
    { open: '</function_call', close: '' },
    { open: '<｜tool▁calls▁begin｜>', close: '<｜tool▁calls▁end｜>' },
    { open: '<|tool_calls_begin|>', close: '<|tool_calls_end|>' },
    { open: '<|python_tag|>', close: null },
    { open: '[tool_calls]', close: null },
    { open: '<|tool_calls_section_begin|>', close: '<|tool_calls_section_end|>' },
    { open: '<|tool_call_begin|>', close: '<|tool_call_end|>' },
    { open: '<|tool_call_argument_begin|>', close: '<|tool_call_end|>' },
    { open: '<|tool_call_end|>', close: '' },
    { open: '<|tool_calls_section_end|>', close: '' },
    { open: '```tool_code', close: '```' }
  ]
  const partialMarkerLength = (value: string): number => {
    let keep = 0
    for (const marker of markers) {
      const limit = Math.min(value.length, marker.open.length - 1)
      for (let length = 1; length <= limit; length += 1) {
        if (value.endsWith(marker.open.slice(0, length))) keep = Math.max(keep, length)
      }
    }
    const toolHeader = value.match(
      /(?:^|[\r\n])([A-Za-z_][\w.-]*\s*:\s*\d+\s*(?:<\|tool_call_argument_begin\|>)?)$/i
    )
    if (toolHeader?.[1]) keep = Math.max(keep, toolHeader[1].length)
    const genericRuntimeTag = value.match(/<(?:(?:runtime|host_runtime)_[a-z0-9_]*)$/i)
    if (genericRuntimeTag?.[0]) keep = Math.max(keep, genericRuntimeTag[0].length)
    // 跨块未闭合的 <system_…> / </system_…> 标签壳先扣住，避免半截标签漏显。
    const partialSystemTag = value.match(/<\/?system_[a-z0-9_]*$/i)
    if (partialSystemTag?.[0]) keep = Math.max(keep, partialSystemTag[0].length)
    return keep
  }
  return {
    push: (content) => {
      buffer += content
      while (buffer) {
        const lower = buffer.toLocaleLowerCase()
        if (activeCloseTag !== undefined) {
          if (activeCloseTag === null) {
            buffer = ''
            break
          }
          const closeIndex = lower.indexOf(activeCloseTag)
          if (closeIndex >= 0) {
            buffer = buffer.slice(closeIndex + activeCloseTag.length)
            activeCloseTag = undefined
            continue
          }
          const keep = Math.min(activeCloseTag.length - 1, buffer.length)
          if (buffer.length <= keep) break
          buffer = buffer.slice(-keep)
          break
        }
        const candidates = markers
          .map((marker) => ({ marker, index: lower.indexOf(marker.open) }))
          .filter((item) => item.index >= 0)
        const genericRuntimeBlock = lower.match(/<((?:runtime|host_runtime)_[a-z0-9_]+)\b/i)
        if (genericRuntimeBlock?.index !== undefined) {
          candidates.push({
            marker: {
              open: genericRuntimeBlock[0],
              close: `</${genericRuntimeBlock[1]}>`
            },
            index: genericRuntimeBlock.index
          })
        }
        // <system_warning> 这类服务端提示：只剥标签壳，开标签换成 emoji 前缀，标签内文字仍按正文透传。
        const systemShellTag = lower.match(/<\/?system_[a-z0-9_]+[^>]*>/i)
        if (systemShellTag?.index !== undefined) {
          candidates.push({
            marker: { open: systemShellTag[0], close: '' },
            index: systemShellTag.index
          })
        }
        const found = candidates.sort((left, right) => left.index - right.index)[0]
        if (found) {
          let visibleEnd = found.index
          if (found.marker.open === '<|tool_call_argument_begin|>') {
            const header = buffer
              .slice(0, found.index)
              .match(/([A-Za-z_][\w.-]*\s*:\s*\d+\s*)$/i)
            if (header?.[1]) visibleEnd -= header[1].length
          }
          onVisible(buffer.slice(0, visibleEnd))
          const systemShell = found.marker.open.match(/^<(\/?)system_([a-z0-9_]+)/i)
          if (systemShell) {
            if (!systemShell[1]) onVisible(systemTagEmoji(systemShell[2]))
            buffer = buffer.slice(found.index + found.marker.open.length)
            continue
          }
          buffer = buffer.slice(found.index)
          const tagEnd = buffer.indexOf('>')
          if (found.marker.open.startsWith('[') || found.marker.open.startsWith('```')) {
            buffer = buffer.slice(found.marker.open.length)
          } else {
            if (tagEnd < 0) break
            buffer = buffer.slice(tagEnd + 1)
          }
          activeCloseTag = found.marker.close
          continue
        }
        if (deferLeadingJson && !deferredJson && buffer.trimStart().startsWith('{')) {
          deferredJson = true
        }
        if (deferredJson) break
        const keep = partialMarkerLength(lower)
        if (buffer.length <= keep) break
        onVisible(buffer.slice(0, buffer.length - keep))
        buffer = keep > 0 ? buffer.slice(-keep) : ''
        break
      }
    },
    flush: (suppressDeferredJson = false) => {
      if (
        activeCloseTag === undefined &&
        (!deferredJson || !suppressDeferredJson)
      ) {
        onVisible(buffer)
      }
      buffer = ''
    }
  }
}

function createChannelRouter(
  onContent: (content: string) => void,
  onReasoning: (content: string) => void
): { push: (content: string) => void; flush: () => void } {
  const openTag = '<|channel|>'
  const closeTags = ['<|channel|>', '<|message|>']
  let buffer = ''
  let channel: 'content' | 'reasoning' = 'content'
  let readingLabel = false
  const emit = (value: string): void => {
    if (!value) return
    if (channel === 'reasoning') onReasoning(value)
    else onContent(value)
  }
  const partialOpenLength = (value: string): number => {
    const limit = Math.min(value.length, openTag.length - 1)
    for (let length = limit; length > 0; length -= 1) {
      if (value.endsWith(openTag.slice(0, length))) return length
    }
    return 0
  }
  return {
    push: (content) => {
      buffer += content
      while (buffer) {
        const lower = buffer.toLocaleLowerCase()
        if (readingLabel) {
          const close = closeTags
            .map((tag) => ({ tag, index: lower.indexOf(tag) }))
            .filter((item) => item.index >= 0)
            .sort((left, right) => left.index - right.index)[0]
          if (!close) {
            if (buffer.length > 80) {
              buffer = ''
              readingLabel = false
            }
            break
          }
          const label = lower.slice(0, close.index).trim()
          if (/^(?:thought|analysis|reasoning|commentary)$/.test(label)) {
            channel = 'reasoning'
          } else if (label === 'final') {
            channel = 'content'
          }
          buffer = buffer.slice(close.index + close.tag.length)
          readingLabel = false
          continue
        }
        const openIndex = lower.indexOf(openTag)
        if (openIndex < 0) {
          const keep = partialOpenLength(lower)
          if (buffer.length <= keep) break
          emit(buffer.slice(0, buffer.length - keep))
          buffer = keep ? buffer.slice(-keep) : ''
          break
        }
        emit(buffer.slice(0, openIndex))
        buffer = buffer.slice(openIndex + openTag.length)
        readingLabel = true
      }
    },
    flush: () => {
      if (!readingLabel && !buffer.toLocaleLowerCase().startsWith(openTag)) emit(buffer)
      buffer = ''
      readingLabel = false
    }
  }
}

function headers(model: ModelConfig): Record<string, string> {
  const result: Record<string, string> = { 'Content-Type': 'application/json' }
  if (model.apiKey) result.Authorization = `Bearer ${model.apiKey}`
  return result
}

async function responseError(response: Response): Promise<string> {
  const body = await response.text().catch(() => '')
  if (!body.trim()) return `${response.status} ${response.statusText}`.trim()
  try {
    const parsed = JSON.parse(body) as {
      error?: { message?: string; code?: string } | string
      message?: string
    }
    const detail =
      typeof parsed.error === 'string'
        ? parsed.error
        : parsed.error?.message || parsed.message || body
    return `${response.status} ${detail}`.trim()
  } catch {
    return `${response.status} ${body.slice(0, 800)}`.trim()
  }
}

function textField(value: unknown): string {
  return typeof value === 'string' ? sanitizeUnicodeString(value) : ''
}

function isRemoteOpenAiEndpoint(model: ModelConfig): boolean {
  if (model.provider !== 'openai') return false
  try {
    const host = new URL(model.baseUrl).hostname.toLocaleLowerCase()
    return host !== '127.0.0.1' && host !== 'localhost' && host !== '::1'
  } catch {
    return false
  }
}

/** 宽口径：模型名任意位置含 qwen 独立词即算（dashscope 兼容判断与兜底分支用）。 */
function isQwenFamilyModel(model: ModelConfig): boolean {
  return /(?:^|[^a-z0-9])qwen(?:[^a-z0-9]|$)/i.test(model.model)
}

function responsesThinkingOptions(model: ModelConfig): Record<string, unknown> {
  const enabled = resolveThinkingEnabled(model)
  if (isLmStudioEndpoint(model) && isQwenModel(model) && typeof enabled === 'boolean') {
    // /v1/responses only honors the OpenAI-style nested object, e.g.
    // "reasoning": { "effort": "low" } — never top-level reasoning_effort or
    // chat_template_kwargs used by /chat/completions.
    return qwenLmStudioResponsesThinkingOptions(model, enabled)
  }
  if (enabled === false) return { reasoning: { effort: 'none' } }
  const available = model.reasoningOptions ?? []
  const selected = model.reasoningEffort
  return enabled === true && selected && available.includes(selected)
    ? { reasoning: { effort: selected } }
    : {}
}

function responsesRequestParts(messages: LlmMessage[], tools: ToolDefinition[]) {
  const serialized = normalizeToolMessageSequence(normalizeSystemMessageOrder(messages)).map(
    (message) => ({
      ...message,
      content:
        message.role === 'tool'
          ? message.content
          : serializeHostMarkupForModel(message.content)
    })
  )
  return buildResponsesRequest(serialized, tools)
}

function openAiThinkingOptions(
  model: ModelConfig,
  overrideEnabled?: boolean
): Record<string, unknown> {
  const enableThinking =
    typeof overrideEnabled === 'boolean' ? overrideEnabled : resolveThinkingEnabled(model)
  if (typeof enableThinking !== 'boolean') return {}
  if (isHyReasoningModel(model)) {
    return hyThinkingOptions(model, enableThinking)
  }
  if (/dashscope\.aliyuncs\.com|dashscope-intl\.aliyuncs\.com/i.test(model.baseUrl)) {
    const reasoningEffort = qwenReasoningEffort(model, enableThinking)
    return isQwenFamilyModel(model)
      ? {
          enable_thinking: enableThinking,
          ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {})
        }
      : {}
  }
  // 本地服务（Strata / llama.cpp）经 /props 的 chat template 声明了思考档位时，
  // 按声明原样下发：非法值会被服务端静默丢弃，因此只发模板认得的值，
  // 不再靠模型名猜档位。
  const declared = declaredReasoningRequestOptions(model, enableThinking)
  if (declared) return declared
  const lmStudioOpenAiEndpoint = isLmStudioEndpoint(model)
  if (lmStudioOpenAiEndpoint && isQwenModel(model)) {
    return qwenLmStudioThinkingOptions(model, enableThinking)
  }
  if (isQwenModel(model)) {
    // llama.cpp 的 OpenAI 服务直接识别顶层 reasoning_effort（none/low/medium/high）
    // 并据此控制模板思考，无需再叠加 chat_template_kwargs。
    return {
      reasoning_effort: enableThinking ? qwenReasoningEffort(model, true) ?? 'high' : 'none'
    }
  }
  if (!lmStudioOpenAiEndpoint && !isQwenFamilyModel(model)) return {}
  return {
    ...(lmStudioOpenAiEndpoint
      ? { reasoning_effort: enableThinking ? 'medium' : 'none' }
      : {}),
    chat_template_kwargs: {
      enable_thinking: enableThinking,
      preserve_thinking: enableThinking
    }
  }
}

function compatibleToolRequest(
  model: ModelConfig,
  messages: LlmMessage[],
  tools: ToolDefinition[],
  requested: 'auto' | 'required'
): { messages: LlmMessage[]; toolChoice?: 'auto' | 'required' } {
  const toolChoice = resolveCompatibleToolChoice(model, requested)
  if (toolChoice === requested) return { messages, toolChoice }
  const names = tools.map((tool) => tool.function.name).join('、')
  return {
    messages: [
      ...messages,
      {
        // 必须是 user：system 角色会被 normalizeSystemMessageOrder 合并进首条 system，
        // 看似挂在尾部、实际改写了提示词开头，整段历史前缀缓存当场作废。
        role: 'user',
        content: `当前步骤必须调用一个可用工具后再继续，禁止直接结束任务。可用工具：${names}`
      }
    ],
    toolChoice
  }
}

function hostAttribute(attributes: string, name: string): string {
  const match = attributes.match(
    new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i')
  )
  return decodeXmlText(match?.[1] ?? match?.[2] ?? '').trim()
}

function hostSection(title: string, body: string, details: string[] = []): string {
  const metadata = details.filter(Boolean).join('\n')
  return [`\n\n## ${title}`, metadata, body.trim()].filter(Boolean).join('\n')
}

/**
 * Host metadata used to be embedded in messages as arbitrary XML. Qwen3.6 owns an
 * XML-shaped tool protocol, so app-only tags must never reach its chat template.
 * Keep the internal representation backward compatible and serialize it to plain
 * Markdown immediately before sending it to a model service.
 */
export function serializeHostMarkupForModel(value: string): string {
  let output = value
  const contextualBlocks: Array<{
    tag: string
    title: string
    detail?: (attributes: string) => string[]
  }> = [
    {
      tag: 'selected_code',
      title: '编辑器选区',
      detail: (attributes) => [
        `文件：${hostAttribute(attributes, 'path')}`,
        `行号：${hostAttribute(attributes, 'lines')}`
      ]
    },
    {
      tag: 'current_file',
      title: '当前文件',
      detail: (attributes) => [`文件：${hostAttribute(attributes, 'path')}`]
    },
    {
      tag: 'file',
      title: '引用文件',
      detail: (attributes) => [`文件：${hostAttribute(attributes, 'path')}`]
    },
    {
      tag: 'file_reference',
      title: '文件引用',
      detail: (attributes) => [
        `文件：${hostAttribute(attributes, 'path')}`,
        `总行数：${hostAttribute(attributes, 'total_lines')}`
      ]
    },
    {
      tag: 'attachment',
      title: '附件',
      detail: (attributes) => [`名称：${hostAttribute(attributes, 'name')}`]
    },
    {
      tag: 'skill',
      title: '已启用技能',
      detail: (attributes) => [`名称：${hostAttribute(attributes, 'name')}`]
    },
    {
      tag: 'post_edit_file',
      title: '编辑后复查区间',
      detail: (attributes) => [
        `文件：${hostAttribute(attributes, 'path')}`,
        `修改行：${hostAttribute(attributes, 'changed_lines')}`,
        `读取行：${hostAttribute(attributes, 'read_lines')}`
      ]
    }
  ]
  for (const block of contextualBlocks) {
    const pattern = new RegExp(
      `<${block.tag}\\b([^>]*)>([\\s\\S]*?)<\\/${block.tag}\\s*>`,
      'gi'
    )
    output = output.replace(pattern, (_match, attributes: string, body: string) =>
      hostSection(block.title, body, block.detail?.(attributes) ?? [])
    )
    const selfClosingPattern = new RegExp(`<${block.tag}\\b([^>]*)\\/\\s*>`, 'gi')
    output = output.replace(selfClosingPattern, (_match, attributes: string) =>
      hostSection(block.title, '', block.detail?.(attributes) ?? [])
    )
  }

  const simpleBlocks: Array<[string, string]> = [
    ['current_task', '当前任务'],
    ['turn_boundary', '当前任务边界'],
    ['completed_history_input', '已完成历史输入'],
    ['completed_history_result', '已完成历史结果'],
    ['user_guidance', '用户补充'],
    ['user_guidance_history', '历史补充'],
    ['message_attachments', '消息附件'],
    ['task_state', '任务状态'],
    ['interaction_event', '交互事件'],
    ['host_runtime_context', '宿主运行环境'],
    ['live_web_evidence', '实时网页证据'],
    ['web_search_results', '实时搜索结果清单'],
    ['local_resource_index', '本地资料索引'],
    ['grep_history_results', 'grep 会话历史命中'],
    ['runtime_model_error', '模型运行错误'],
    ['task_understanding', '任务理解'],
    ['runtime_completion_guard', '任务完成检查'],
    ['runtime_replace_recovery', '精确替换恢复'],
    ['runtime_anchor_context', '选区上下文状态'],
    ['runtime_research_gate', '资料检索约束'],
    ['runtime_web_status', '网页检索状态'],
    ['runtime_history_status', '会话历史检索状态'],
    ['runtime_local_search_status', '本地检索状态'],
    ['tool_runtime_observation', '工具运行观察'],
    ['post_edit_review', '编辑后复查']
  ]
  for (const [tag, title] of simpleBlocks) {
    const pattern = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}\\s*>`, 'gi')
    output = output.replace(pattern, (_match, body: string) => hostSection(title, body))
    output = output.replace(new RegExp(`<\\/?${tag}\\b[^>]*>`, 'gi'), `【${title}】`)
  }
  output = output.replace(
    /<((?:runtime|host_runtime)_[a-z0-9_]+)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi,
    (_match, tag: string, body: string) => hostSection('运行时约束', body, [`类型：${tag}`])
  )
  output = output.replace(/<\/?(?:runtime|host_runtime)_[a-z0-9_]+\b[^>]*>/gi, '')
  return output.replace(/\n{4,}/g, '\n\n\n').trim()
}

function createStreamingTextNormalizer(
  onDelta: (content: string) => void
): { push: (content: string) => void; flush: () => void } {
  let mode: 'unknown' | 'delta' | 'snapshot' = 'unknown'
  let first = ''
  let snapshotCandidate = ''
  let snapshot = ''
  return {
    push: (incoming) => {
      if (!incoming) return
      if (mode === 'delta') {
        onDelta(incoming)
        return
      }
      if (mode === 'snapshot') {
        if (incoming.startsWith(snapshot)) {
          const delta = incoming.slice(snapshot.length)
          snapshot = incoming
          if (delta) onDelta(delta)
          return
        }
        if (snapshot.startsWith(incoming)) return
        mode = 'delta'
        onDelta(incoming)
        return
      }

      if (!first) {
        first = incoming
        onDelta(incoming)
        return
      }
      if (snapshotCandidate) {
        if (
          incoming.length >= snapshotCandidate.length &&
          incoming.startsWith(snapshotCandidate)
        ) {
          mode = 'snapshot'
          snapshot = incoming
          const delta = incoming.slice(first.length)
          first = ''
          snapshotCandidate = ''
          if (delta) onDelta(delta)
          return
        }
        mode = 'delta'
        onDelta(snapshotCandidate)
        snapshotCandidate = ''
        first = ''
        onDelta(incoming)
        return
      }

      if (incoming.length >= first.length && incoming.startsWith(first)) {
        snapshotCandidate = incoming
        return
      }

      mode = 'delta'
      first = ''
      onDelta(incoming)
    },
    flush: () => {
      if (snapshotCandidate) {
        const delta = snapshotCandidate.slice(first.length)
        if (delta) onDelta(delta)
      }
      first = ''
      snapshotCandidate = ''
    }
  }
}

function createReasoningTagFilter(
  onVisible: (content: string) => void
): { push: (content: string) => void; flush: () => void } {
  const tags = ['think', 'thinking', 'thought', 'analysis', 'reasoning'].flatMap((name) => [
    `<${name}>`,
    `</${name}>`
  ])
  let buffer = ''
  const partialTagLength = (value: string): number => {
    let keep = 0
    const lower = value.toLocaleLowerCase()
    for (const tag of tags) {
      const limit = Math.min(lower.length, tag.length - 1)
      for (let length = 1; length <= limit; length += 1) {
        if (lower.endsWith(tag.slice(0, length))) keep = Math.max(keep, length)
      }
    }
    return keep
  }
  return {
    push: (content) => {
      buffer += content
      while (buffer) {
        const lower = buffer.toLocaleLowerCase()
        const found = tags
          .map((tag) => ({ tag, index: lower.indexOf(tag) }))
          .filter((item) => item.index >= 0)
          .sort((left, right) => left.index - right.index)[0]
        if (found) {
          onVisible(buffer.slice(0, found.index))
          buffer = buffer.slice(found.index + found.tag.length)
          continue
        }
        const keep = partialTagLength(buffer)
        if (buffer.length <= keep) break
        onVisible(buffer.slice(0, buffer.length - keep))
        buffer = keep ? buffer.slice(-keep) : ''
        break
      }
    },
    flush: () => {
      onVisible(buffer.replace(/<\/?(?:think|thinking|thought|analysis|reasoning)\b[^>]*>/gi, ''))
      buffer = ''
    }
  }
}

function createThinkRouter(
  onContent: (content: string) => void,
  onReasoning: (content: string) => void
): { push: (chunk: string) => void; flush: () => void } {
  let buffer = ''
  let activeCloseTag = ''
  const tagPairs = ['think', 'thinking', 'thought', 'analysis', 'reasoning'].map((name) => ({
    open: `<${name}>`,
    close: `</${name}>`
  }))
  const allTags = tagPairs.flatMap((pair) => [pair.open, pair.close])
  const emit = (content: string): void => {
    if (!content) return
    if (activeCloseTag) onReasoning(content)
    else onContent(content)
  }
  const partialTagLength = (value: string): number => {
    let keep = 0
    for (const tag of allTags) {
      const limit = Math.min(value.length, tag.length - 1)
      for (let length = 1; length <= limit; length += 1) {
        if (value.endsWith(tag.slice(0, length))) keep = Math.max(keep, length)
      }
    }
    return keep
  }
  return {
    push: (chunk) => {
      buffer += chunk
      while (buffer) {
        const lower = buffer.toLocaleLowerCase()
        if (activeCloseTag) {
          const closeIndex = lower.indexOf(activeCloseTag)
          if (closeIndex >= 0) {
            emit(buffer.slice(0, closeIndex))
            buffer = buffer.slice(closeIndex + activeCloseTag.length)
            activeCloseTag = ''
            continue
          }
          const keep = partialTagLength(lower)
          if (buffer.length <= keep) break
          emit(buffer.slice(0, buffer.length - keep))
          buffer = keep ? buffer.slice(-keep) : ''
          break
        }
        const found = [
          ...tagPairs.map((pair) => ({ tag: pair.open, close: pair.close, opening: true })),
          ...tagPairs.map((pair) => ({ tag: pair.close, close: '', opening: false }))
        ]
          .map((item) => ({ ...item, index: lower.indexOf(item.tag) }))
          .filter((item) => item.index >= 0)
          .sort((left, right) => left.index - right.index)[0]
        if (found) {
          emit(buffer.slice(0, found.index))
          buffer = buffer.slice(found.index + found.tag.length)
          activeCloseTag = found.opening ? found.close : ''
          continue
        }
        const keep = partialTagLength(lower)
        if (buffer.length <= keep) break
        emit(buffer.slice(0, buffer.length - keep))
        buffer = keep ? buffer.slice(-keep) : ''
        break
      }
    },
    flush: () => {
      emit(buffer.replace(/<\/?(?:think|thinking|thought|analysis|reasoning)\b[^>]*>/gi, ''))
      buffer = ''
    }
  }
}

function toolCallIds(message: LlmMessage): string[] {
  if (message.role !== 'assistant' || !Array.isArray(message.tool_calls)) return []
  return message.tool_calls.flatMap((call) => {
    if (!call || typeof call !== 'object') return []
    const id = (call as { id?: unknown }).id
    return typeof id === 'string' && id.trim() ? [id] : []
  })
}

/**
 * OpenAI-compatible endpoints require every assistant tool_calls entry to be
 * followed immediately by one tool message for each id. Runtime guidance can be
 * produced while parallel tools are being executed, so collect the matching tool
 * results ahead of that guidance before the request leaves the app. Missing
 * results are represented explicitly instead of sending an invalid conversation.
 */
export function normalizeToolMessageSequence(messages: LlmMessage[]): LlmMessage[] {
  const normalized: LlmMessage[] = []
  const consumedToolIndexes = new Set<number>()

  for (let index = 0; index < messages.length; index += 1) {
    if (consumedToolIndexes.has(index)) continue
    const message = messages[index]
    const expectedIds = toolCallIds(message)
    if (!expectedIds.length) {
      if (message.role !== 'tool') normalized.push(message)
      continue
    }

    normalized.push(message)
    const matchingResults = new Map<string, { index: number; message: LlmMessage }>()
    for (let cursor = index + 1; cursor < messages.length; cursor += 1) {
      const candidate = messages[cursor]
      if (candidate.role === 'assistant') break
      if (
        candidate.role === 'tool' &&
        candidate.tool_call_id &&
        expectedIds.includes(candidate.tool_call_id) &&
        !matchingResults.has(candidate.tool_call_id)
      ) {
        matchingResults.set(candidate.tool_call_id, { index: cursor, message: candidate })
      }
    }

    for (const id of expectedIds) {
      const matched = matchingResults.get(id)
      if (matched) {
        consumedToolIndexes.add(matched.index)
        normalized.push(matched.message)
      } else {
        normalized.push({
          role: 'tool',
          tool_call_id: id,
          content: '工具调用未产生可用结果：执行被中断、取消或历史裁剪。请重新评估后再决定是否调用。'
        })
      }
    }
  }

  return normalized
}

function providerMessages(model: ModelConfig, messages: LlmMessage[]): unknown[] {
  const serialized = normalizeToolMessageSequence(normalizeSystemMessageOrder(messages)).map((message) => ({
    ...message,
    content:
      message.role === 'tool' ? message.content : serializeHostMarkupForModel(message.content)
  }))
  return serialized.map((message) => {
    if (!message.images?.length) return message
    return {
      ...message,
      images: undefined,
      content: [
        { type: 'text', text: message.content },
        ...message.images.map((image) => ({
          type: 'image_url',
          image_url: { url: image }
        }))
      ]
    }
  })
}

export function estimateTextTokens(value: string): number {
  let ascii = 0
  let other = 0
  for (const character of value) {
    if (character.charCodeAt(0) <= 127) ascii += 1
    else other += 1
  }
  return Math.ceil(ascii / 4 + other)
}

/**
 * 抽样估算：用于“文件是否过大”这类只影响提示文案的判断。
 * 对几 MB 文本，全量逐字符迭代的开销可达数十毫秒，而抽样误差不到 0.1%。
 */
export function estimateTextTokensSampled(value: string, stride = 4096, window = 256): number {
  if (value.length <= stride * 2) return estimateTextTokens(value)
  let ascii = 0
  let other = 0
  let sampled = 0
  for (let start = 0; start + window <= value.length; start += stride) {
    const chunk = value.slice(start, start + window)
    sampled += chunk.length
    for (const character of chunk) {
      if (character.charCodeAt(0) <= 127) ascii += 1
      else other += 1
    }
  }
  if (!sampled) return estimateTextTokens(value)
  return Math.ceil(((ascii / 4 + other) * value.length) / sampled)
}

function shortenContent(value: string, tokenLimit: number): string {
  if (estimateTextTokens(value) <= tokenLimit) return value
  const characterLimit = Math.max(800, tokenLimit * 2)
  const headLength = Math.floor(characterLimit * 0.62)
  const tailLength = characterLimit - headLength
  return `${value.slice(0, headLength)}\n\n[内容因上下文窗口限制已裁剪]\n\n${value.slice(-tailLength)}`
}



























export function sameModel(left?: ModelConfig | null, right?: ModelConfig | null): boolean {
  if (!left || !right) return false
  return (
    left.provider === right.provider &&
    normalizeBaseUrl(left.baseUrl) === normalizeBaseUrl(right.baseUrl) &&
    left.model === right.model
  )
}

export async function unloadLocalModel(model: ModelConfig): Promise<{
  ok: boolean
  message: string
}> {
  if (!model.baseUrl || !model.model) {
    return { ok: true, message: '未选择模型，无需卸载' }
  }
  try {

    const origin = new URL(model.baseUrl).origin
    const unloadInstance = async (instanceId: string): Promise<boolean> => {
      const response = await fetchModel(`${origin}/api/v1/models/unload`, {
        method: 'POST',
        headers: headers(model),
        signal: AbortSignal.timeout(6000),
        body: safeJsonBody({ instance_id: instanceId })
      })
      return response.ok
    }

    const listResponse = await fetchModel(`${origin}/api/v1/models`, {
      headers: headers(model),
      signal: AbortSignal.timeout(3000)
    })
    if (listResponse.ok) {
      const data = (await listResponse.json()) as {
        models?: Array<{
          key?: string
          display_name?: string
          loaded_instances?: Array<{ id?: string }>
        }>
      }
      const matched = (data.models ?? []).filter(
        (item) =>
          item.key === model.model ||
          item.display_name === model.model ||
          item.loaded_instances?.some((instance) => instance.id === model.model)
      )
      const instanceIds = [
        ...new Set(
          matched.flatMap((item) =>
            (item.loaded_instances ?? []).map((instance) => instance.id).filter(Boolean)
          ) as string[]
        )
      ]
      if (instanceIds.length) {
        const results = await Promise.all(instanceIds.map((id) => unloadInstance(id)))
        const count = results.filter(Boolean).length
        return {
          ok: count > 0,
          message: count
            ? `已卸载 LM Studio 模型实例：${count}/${instanceIds.length}`
            : `LM Studio 返回失败，未能卸载：${model.model}`
        }
      }
    }

    const direct = await unloadInstance(model.model)
    return {
      ok: direct,
      message: direct
        ? `已卸载 LM Studio 模型：${model.model}`
        : `当前 OpenAI 兼容服务未提供可用卸载接口：${model.model}`
    }
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : String(error)
    }
  }
}

import {
  extractReasoningEffortOptions,
  extractVisionSupport
} from './model-capabilities'
export { extractReasoningEffortOptions, extractVisionSupport }

export async function inspectModelContext(
  model: ModelConfig
): Promise<{
  contextLength: number
  maxContextLength: number
  source: string
  supportsVision?: boolean
  reasoningOptions?: PublicReasoningOption[]
}> {
  const knownContext = knownRemoteModelContext(model)
  if (knownContext) return knownContext
  if (isRemoteOpenAiEndpoint(model)) {
    return {
      contextLength: 0,
      maxContextLength: 0,
      source: '远程接口无需客户端传入上下文大小'
    }
  }
  const fallback = Math.max(2048, model.contextLength || 8192)
  if (!model.baseUrl || !model.model) {
    return { contextLength: fallback, maxContextLength: fallback, source: '保守默认值' }
  }
  try {

    const origin = new URL(model.baseUrl).origin
    const response = await fetchModel(`${origin}/api/v1/models`, {
      headers: headers(model),
      signal: AbortSignal.timeout(3000)
    })
    if (response.ok) {
      const data = (await response.json()) as {
        models?: Array<{
          key?: string
          display_name?: string
          max_context_length?: number
          loaded_instances?: Array<{ id?: string; config?: { context_length?: number } }>
        }>
      }
      const item = (data.models ?? []).find(
        (candidate) =>
          candidate.key === model.model ||
          candidate.display_name === model.model ||
          candidate.loaded_instances?.some((instance) => instance.id === model.model)
      )
      if (item) {
        const loaded = item.loaded_instances?.find((instance) => instance.id === model.model) ??
          item.loaded_instances?.[0]
        const contextLength =
          loaded?.config?.context_length || item.max_context_length || fallback
        return {
          contextLength,
          maxContextLength: item.max_context_length || contextLength,
          source: loaded?.config?.context_length ? 'LM Studio 已加载配置' : 'LM Studio 模型上限',
          supportsVision: extractVisionSupport(item)
        }
      }
    }

    // Basalt / llama.cpp server 的 OpenAI /v1/models：Basalt 在顶层 context_length
    // （service_core.py）或 meta.n_ctx 里报告真实窗口；模型加载中时省略该字段。
    const openAiModelsResponse = await fetchModel(openAiEndpoint(model.baseUrl, '/models'), {
      headers: headers(model),
      signal: AbortSignal.timeout(2500)
    })
    if (openAiModelsResponse.ok) {
      const data = (await openAiModelsResponse.json()) as {
        data?: Array<{ id?: string; context_length?: number; meta?: { n_ctx?: number } }>
      }
      const item = (data.data ?? []).find(
        (candidate) => (candidate.id ?? '').toLocaleLowerCase() === model.model.toLocaleLowerCase()
      )
      const reported = Number(item?.context_length || item?.meta?.n_ctx || 0)
      if (item && reported > 0) {
        return {
          contextLength: reported,
          maxContextLength: reported,
          source: 'OpenAI 兼容服务元数据',
          supportsVision: extractVisionSupport(item)
        }
      }
    }

    const propsResponse = await fetchModel(`${origin}/props`, {
      signal: AbortSignal.timeout(1800)
    })
    if (propsResponse.ok) {
      const props = (await propsResponse.json()) as {
        default_generation_settings?: { n_ctx?: number }
      }
      const contextLength = props.default_generation_settings?.n_ctx || fallback
      return {
        contextLength,
        maxContextLength: contextLength,
        source: '本地服务配置',
        supportsVision: extractVisionSupport(props),
        // 从 chat template 解析服务端实际认得的思考档位；解析不出保持未知。
        reasoningOptions: extractReasoningEffortOptions(props)
      }
    }
  } catch {
    // Older compatible servers may not expose model metadata.
  }
  return {
    contextLength: fallback,
    maxContextLength: model.maxContextLength || fallback,
    source: '保守默认值'
  }
}

export async function discoverLocalModels(): Promise<ModelOption[]> {
  const discovered: ModelOption[] = []
  const probeOpenAiCompatible = async (
    baseUrl: string,
    source: ModelOption['source']
  ): Promise<void> => {
    try {
      const response = await fetch(`${baseUrl}/models`, {
        signal: AbortSignal.timeout(1800)
      })
      if (!response.ok) return
      const data = (await response.json()) as { data?: Array<{ id?: string }> }
      for (const item of data.data ?? []) {
        if (!item.id) continue
        if (/(^|[-_/])(embed|embedding)([-_/]|$)/i.test(item.id)) continue
        discovered.push({
          id: `${source}:${item.id}`,
          name: item.id,
          provider: 'openai',
          baseUrl,
          source
        })
      }
    } catch {
      // Local service is optional.
    }
  }

  // 以后只以 llama.cpp 本地服务为访问入口；LM Studio 不再探测，清单中亦不现其组。
  await probeOpenAiCompatible('http://127.0.0.1:8080/v1', 'llama.cpp')

  await Promise.all(
    discovered.map(async (item) => {
      const info = await inspectModelContext({
        provider: item.provider,
        baseUrl: item.baseUrl,
        model: item.name
      })
      // 保守默认值（8192）不是真实窗口：留空未知，避免 UI 显示假 8K。
      const conservative = info.source === '保守默认值'
      item.contextLength = conservative ? undefined : info.contextLength
      item.maxContextLength = conservative ? undefined : info.maxContextLength
      // /props chat template 识别出的思考档位；不覆盖 LM Studio 原生元数据里的既有声明。
      if (!item.reasoningOptions && info.reasoningOptions) {
        item.reasoningOptions = info.reasoningOptions
      }
    })
  )

  return discovered.filter(
    (item, index, all) =>
      all.findIndex(
        (candidate) =>
          candidate.provider === item.provider &&
          candidate.baseUrl === item.baseUrl &&
          candidate.name === item.name
      ) === index
  )
}

export type OnlineProbeTarget = {
  baseUrl: string
  model: string
  /** 可选 API key；主进程 IPC 会按 connectionId 从安全凭据里补齐。 */
  apiKey?: string
}

/**
 * 探测每个模型是否真在线：按解析后的 /models URL 分组，每个端点只探一次，
 * 模型名大小写不敏感匹配。服务不可达、响应非 2xx、或模型不在清单 → false。
 * 返回键由 onlineModelKey 生成，与渲染层过滤侧逐字一致。
 */
export async function checkModelsOnline(
  targets: OnlineProbeTarget[]
): Promise<Record<string, boolean>> {
  const result: Record<string, boolean> = {}
  const byEndpoint = new Map<string, OnlineProbeTarget[]>()
  for (const target of targets) {
    if (!target.baseUrl || !target.model) continue
    const endpoint = openAiEndpoint(target.baseUrl, '/models')
    const bucket = byEndpoint.get(endpoint)
    if (bucket) bucket.push(target)
    else byEndpoint.set(endpoint, [target])
  }
  await Promise.all(
    [...byEndpoint.entries()].map(async ([endpoint, bucket]) => {
      const apiKey = bucket.find((item) => item.apiKey)?.apiKey
      let loaded: string[] | null = null
      try {
        const response = await fetchModel(endpoint, {
          headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined,
          // 2.5s 足够本地服务响应 /models；远程慢接口宁可判离线，也不拖住整份清单刷新。
          signal: AbortSignal.timeout(2500)
        })
        if (response.ok) {
          const data = (await response.json()) as { data?: Array<{ id?: string }> }
          loaded = (data.data ?? [])
            .map((item) => (item.id ?? '').toLocaleLowerCase())
            .filter(Boolean)
        }
      } catch {
        loaded = null
      }
      for (const target of bucket) {
        result[onlineModelKey(target.baseUrl, target.model)] = loaded
          ? loaded.includes(target.model.toLocaleLowerCase())
          : false
      }
    })
  )
  return result
}

export async function streamChat(
  model: ModelConfig,
  messages: LlmMessage[],
  onChunk: (content: string) => void,
  signal: AbortSignal,
  onReasoning: (content: string) => void = () => undefined,
  options: {
    disableThinking?: boolean
    maxOutputTokens?: number
  } = {}
): Promise<TokenUsage> {
  const preparedMessages = normalizeSystemMessageOrder(messages)
  const estimatedPrompt = preparedMessages.reduce(
    (sum, message) => sum + estimateTextTokens(message.content),
    0
  )
  let output = ''
  const visibleContent = createToolMarkupFilter((content) => {
    output += content
    onChunk(content)
  })
  // 思考通道中的 JSON 也可能是模型正常输出的分析内容。工具调用已经有
  // 独立的标记解析链路，不能因为首字符是 `{` 就把整段思考扣到流结束。
  const visibleReasoning = createToolMarkupFilter(
    (content) => {
      onReasoning(content)
    },
    { deferLeadingJson: false }
  )
  const reasoningTagFilter = createReasoningTagFilter((content) =>
    visibleReasoning.push(content)
  )
  const thinkRouter = createThinkRouter(
    (content) => visibleContent.push(content),
    (content) => reasoningTagFilter.push(content)
  )
  const channelRouter = createChannelRouter(
    (content) => thinkRouter.push(content),
    (content) => reasoningTagFilter.push(content)
  )
  const normalizedContent = createStreamingTextNormalizer((content) =>
    channelRouter.push(content)
  )
  const normalizedReasoning = createStreamingTextNormalizer((content) =>
    reasoningTagFilter.push(content)
  )
  const response = await fetchModel(openAiEndpoint(model.baseUrl, '/chat/completions'), {
    method: 'POST',
    headers: headers(model),
    signal,
    body: safeJsonBody({
      model: model.model,
      messages: providerMessages(model, preparedMessages),
      stream: true,
      stream_options: { include_usage: true },
      ...samplingBodyParams(model),
      ...openAiThinkingOptions(model, options.disableThinking ? false : undefined),
      ...(options.maxOutputTokens ? { max_tokens: options.maxOutputTokens } : {})
    })
  })
  if (!response.ok || !response.body) {
    throw new Error(`模型请求失败：${response.status} ${await response.text()}`)
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let providerUsage: TokenUsage | null = null
  let latestUsagePayload: OpenAiUsagePayload | undefined
  let latestTimingsPayload: OpenAiTimingsPayload | undefined
  let generationStartedAt: number | undefined
  let generationUpdatedAt: number | undefined
  const markGenerated = (): void => {
    const now = Date.now()
    generationStartedAt ??= now
    generationUpdatedAt = now
  }
  openAiChatStream: while (true) {
    const { value, done } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    const lines = buffer.split('\n')
    buffer = lines.pop() ?? ''
    for (const line of lines) {
      if (!line.startsWith('data:')) continue
      const payload = line.slice(5).trim()
      if (!payload || payload === '[DONE]') continue
      const data = JSON.parse(payload) as {
        error?:
          | string
          | { message?: string; type?: string; code?: string | number }
        choices?: Array<{
          delta?: {
            content?: string
            reasoning_content?: string
            reasoning?: string
            thinking?: string
          }
        }>
        usage?: OpenAiUsagePayload
        timings?: OpenAiTimingsPayload
      }
      const delta = data.choices?.[0]?.delta
      const reasoning =
        textField(delta?.reasoning_content) || textField(delta?.reasoning) || textField(delta?.thinking)
      if (reasoning) {
        markGenerated()
        normalizedReasoning.push(reasoning)
      }
      const content = delta?.content
      if (content) {
        markGenerated()
        normalizedContent.push(content)
      }
      if (data.usage) {
        latestUsagePayload = mergeOpenAiUsagePayload(latestUsagePayload, data.usage)
      }
      if (data.timings) {
        latestTimingsPayload = mergeOpenAiTimingsPayload(latestTimingsPayload, data.timings)
      }
      providerUsage =
        tokenUsageFromOpenAiPayload(latestUsagePayload, latestTimingsPayload) ?? providerUsage
    }
  }
  normalizedContent.flush()
  normalizedReasoning.flush()
  channelRouter.flush()
  thinkRouter.flush()
  reasoningTagFilter.flush()
  visibleContent.flush()
  visibleReasoning.flush()
  return providerUsage
    ? attachRemoteGenerationDuration(
          providerUsage,
          generationStartedAt,
          generationUpdatedAt
    )
    : createUsage(estimatedPrompt, estimateTextTokens(output), true)
}

async function streamCompleteWithTools(
  model: ModelConfig,
  messages: LlmMessage[],
  tools: ToolDefinition[],
  signal: AbortSignal,
  toolChoice: 'auto' | 'required',
  onReasoning: (content: string) => void,
  onContent: (content: string) => void,
  options: {
    stopStrings?: string[]
    onUsageProgress?: (usage: TokenUsage) => void
    shouldInterruptGeneration?: () => boolean
    useResponsesApi?: boolean
    maxOutputTokens?: number
  } = {}
): Promise<CompletionResult> {
  const preparedMessages = normalizeSystemMessageOrder(messages)
  const compatible = compatibleToolRequest(model, preparedMessages, tools, toolChoice)
  const estimatedPrompt =
    compatible.messages.reduce(
      (sum, message) => sum + estimateTextTokens(message.content),
      0
    ) + estimateTextTokens(JSON.stringify(tools))
  const reportProviderUsage = (usage: TokenUsage | null): void => {
    if (!usage || usage.estimated) return
    options.onUsageProgress?.(usage)
  }
  // 实时上下文 = 服务端实测 prompt（SSE usage 一到即替换）+ 本地估算兑底 + 日志实时解码量，
  // 让上下文环在生成过程中跟随服务端跳动，而不是整轮结束后才刷新。
  let serverPromptTokens: number | undefined
  let liveStatsArrived = false
  const reportLiveStats = (stats: LmStudioLiveStats): void => {
    liveStatsArrived = true
    reportProviderUsage(usageFromLmStudioLiveStats(stats, serverPromptTokens ?? estimatedPrompt))
  }
  // 通用流式实时兑底：非 LM Studio 端点先探测 Strata 的 GET /status（引擎实测 busy/generated/
  // prompt_tokens，Strata 自己的界面就是这么轮询的）；探测失败才降级为本地字符估算。
  let lastStreamEstimateAt = 0
  let streamStatusInFlight = false
  let streamStatusProbeFailed = false
  let streamSettled = false
  let strataStatusUrl: string | null = null
  let basaltMetricsUrl: string | null = null
  try {
    const endpointUrl = new URL(openAiEndpoint(model.baseUrl, '/chat/completions'))
    strataStatusUrl = `${endpointUrl.origin}/status`
    basaltMetricsUrl = `${endpointUrl.origin}/metrics`
  } catch {
    strataStatusUrl = null
    basaltMetricsUrl = null
  }
  // Basalt /metrics 的 live.prefill_tok_s_mean：读提示词期间引擎实测的预填充速度
  // （与 Basalt 界面「Prefill」数字同源）；非 Basalt 服务或探测失败时返回 undefined。
  const readLivePrefillSpeed = async (): Promise<number | undefined> => {
    if (!basaltMetricsUrl) return undefined
    try {
      const metricsResponse = await fetchModel(basaltMetricsUrl, {
        headers: { ...headers(model), Accept: 'application/json' },
        signal
      })
      if (!metricsResponse.ok) return undefined
      const metricsBody = (await metricsResponse.json()) as {
        live?: { prefill_tok_s_mean?: number }
      }
      const prefill = Number(metricsBody.live?.prefill_tok_s_mean ?? 0)
      return Number.isFinite(prefill) && prefill > 0 ? prefill : undefined
    } catch {
      return undefined
    }
  }
  const reportServerOrEstimatedProgress = async (): Promise<void> => {
    streamStatusInFlight = true
    try {
      if (strataStatusUrl && !streamStatusProbeFailed) {
        try {
          const statusResponse = await fetchModel(strataStatusUrl, {
            headers: headers(model),
            signal
          })
          const statusBody = statusResponse.ok
            ? (await statusResponse.json()) as {
                busy?: boolean
                prompt_tokens?: number
                generated?: number
                tokens_per_s?: number
                tokens_per_s_mean?: number
              }
            : null
          // 本轮流已结束就丢弃迟到的探测结果，避免覆盖紧接其后的真实终值。
          if (streamSettled) return
          if (statusBody && typeof statusBody.busy === 'boolean') {
            if (statusBody.busy) {
              const serverPrompt = Number(statusBody.prompt_tokens ?? 0)
              const serverGenerated = Number(statusBody.generated ?? 0)
              if (Number.isFinite(serverPrompt) && Number.isFinite(serverGenerated)) {
                // 与 Strata 界面同源：tokens_per_s（窗口实时）优先，缺失时用 tokens_per_s_mean；
                // 通过等效时长让 createUsage 推导出同一速度值。
                const serverTokensPerSecond =
                  Number(statusBody.tokens_per_s) || Number(statusBody.tokens_per_s_mean) || 0
                const livePrefillSpeed = await readLivePrefillSpeed()
                const progressUsage = createUsage(
                  serverPrompt,
                  serverGenerated,
                  false,
                  serverTokensPerSecond > 0 && serverGenerated > 0
                    ? (serverGenerated / serverTokensPerSecond) * 1000
                    : undefined
                )
                options.onUsageProgress?.(
                  livePrefillSpeed
                    ? { ...progressUsage, prefillTokensPerSecond: livePrefillSpeed }
                    : progressUsage
                )
                return
              }
            } else {
              return
            }
          }
          streamStatusProbeFailed = true
        } catch {
          if (signal.aborted) return
          streamStatusProbeFailed = true
        }
      }
      options.onUsageProgress?.(
        createUsage(
          serverPromptTokens ?? estimatedPrompt,
          estimateTextTokensSampled(content) + estimateTextTokensSampled(reasoning),
          true
        )
      )
    } finally {
      streamStatusInFlight = false
    }
  }
  const maybeReportStreamEstimate = (): void => {
    if (streamSettled || liveStatsArrived || streamStatusInFlight) return
    const now = Date.now()
    if (now - lastStreamEstimateAt < 1000) return
    lastStreamEstimateAt = now
    void reportServerOrEstimatedProgress()
  }
  // prefill 阶段没有内容块触发轮询：用定时器驱动 /status + /metrics 探测，
  // 让读提示词期间也能实时看到预填充速度（值由记账管线保留，解码阶段不丢）。
  const prefillPollTimer = setInterval(() => maybeReportStreamEstimate(), 800)
  let content = ''
  let reasoning = ''
  let manuallyInterrupted = false
  let repetitionDetection: StreamRepetitionDetection | null = null
  const reasoningRepetitionGuard = createStreamRepetitionGuard('reasoning')
  const contentRepetitionGuard = createStreamRepetitionGuard('content')
  const stopForManualInterrupt = (): boolean => {
    if (!manuallyInterrupted && options.shouldInterruptGeneration?.()) {
      manuallyInterrupted = true
    }
    return manuallyInterrupted
  }
  const stopForGenerationInterrupt = (): boolean =>
    stopForManualInterrupt() || Boolean(repetitionDetection)
  const visibleContent = createToolMarkupFilter(onContent)
  // 仅正文通道保留“疑似裸工具 JSON”延迟判定；思考必须逐块透传，
  // 否则模型以 JSON/对象形式分析时，前端会在整个生成期间保持空白。
  const visibleReasoning = createToolMarkupFilter(onReasoning, {
    deferLeadingJson: false
  })
  const appendContent = (value: string): void => {
    if (!value) return
    content += value
    visibleContent.push(value)
    repetitionDetection ??= contentRepetitionGuard.push(value)
    maybeReportStreamEstimate()
  }
  const appendReasoning = (value: string): void => {
    if (!value) return
    reasoning += value
    visibleReasoning.push(value)
    repetitionDetection ??= reasoningRepetitionGuard.push(value)
    maybeReportStreamEstimate()
  }
  const reasoningTagFilter = createReasoningTagFilter(appendReasoning)
  const emitReasoning = (value: string): void => reasoningTagFilter.push(value)
  const thinkRouter = createThinkRouter(
    appendContent,
    emitReasoning
  )
  const channelRouter = createChannelRouter(
    (value) => thinkRouter.push(value),
    emitReasoning
  )
  const normalizedContent = createStreamingTextNormalizer((value) =>
    channelRouter.push(value)
  )
  const normalizedReasoning = createStreamingTextNormalizer(emitReasoning)

  if (options.useResponsesApi && isLmStudioEndpoint(model)) {
    const liveStatsSession = await subscribeLmStudioLiveStats(
      model.model,
      '/v1/responses',
      reportLiveStats
    )
    try {
      const parts = responsesRequestParts(compatible.messages, tools)
      const response = await fetchModel(openAiEndpoint(model.baseUrl, '/responses'), {
        method: 'POST',
        headers: headers(model),
        signal,
        body: safeJsonBody({
          model: model.model,
          ...parts,
          ...samplingBodyParams(model),
          ...(tools.length > 0 && compatible.toolChoice
            ? { tool_choice: compatible.toolChoice }
            : {}),
          stream: true,
          ...responsesThinkingOptions(model)
        })
      })
    if (!response.ok || !response.body) {
      throw new Error(`模型请求失败：${await responseError(response)}`)
    }
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let latestUsagePayload: OpenAiUsagePayload | undefined
    let latestTimingsPayload: OpenAiTimingsPayload | undefined
    let responseStatus = ''
    const pendingToolCalls = new Map<number, { id?: string; name: string; arguments: string }>()

    responsesStream: while (true) {
      const { value, done } = await reader.read()
      if (done) break
      if (stopForGenerationInterrupt()) {
        await reader.cancel().catch(() => undefined)
        break
      }
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        if (!line.startsWith('data:')) continue
        const payload = line.slice(5).trim()
        if (!payload || payload === '[DONE]') continue
        const event = JSON.parse(payload) as {
          type?: string
          delta?: string
          output_index?: number
          item?: ResponsesOutputItem
          arguments?: string
          response?: {
            status?: string
            output?: ResponsesOutputItem[]
            usage?: OpenAiUsagePayload
            timings?: OpenAiTimingsPayload
            stats?: {
              input_tokens?: number
              total_output_tokens?: number
              tokens_per_second?: number
            }
            error?: { message?: string }
          }
          timings?: OpenAiTimingsPayload
          stats?: {
            input_tokens?: number
            total_output_tokens?: number
            tokens_per_second?: number
          }
          error?: { message?: string } | string
        }
        if (event.error || event.type === 'error' || event.type === 'response.failed') {
          const message =
            typeof event.error === 'string'
              ? event.error
              : event.error?.message || event.response?.error?.message || payload
          throw new Error(`模型流返回错误：${message}`)
        }
        if (
          event.type === 'response.reasoning_text.delta' ||
          event.type === 'response.reasoning_summary_text.delta'
        ) {
          normalizedReasoning.push(event.delta ?? '')
        } else if (event.type === 'response.output_text.delta') {
          normalizedContent.push(event.delta ?? '')
        }
        if (
          (event.type === 'response.output_item.added' ||
            event.type === 'response.output_item.done') &&
          event.item?.type === 'function_call'
        ) {
          const index = event.output_index ?? pendingToolCalls.size
          const call = pendingToolCalls.get(index) ?? { name: '', arguments: '' }
          call.id = event.item.call_id || event.item.id || call.id
          call.name = event.item.name || call.name
          if (event.item.arguments !== undefined) call.arguments = event.item.arguments
          pendingToolCalls.set(index, call)
        }
        if (event.type === 'response.function_call_arguments.delta') {
          const index = event.output_index ?? 0
          const call = pendingToolCalls.get(index) ?? { name: '', arguments: '' }
          call.arguments = mergeStreamingFragment(call.arguments, event.delta ?? '')
          pendingToolCalls.set(index, call)
        } else if (event.type === 'response.function_call_arguments.done') {
          const index = event.output_index ?? 0
          const call = pendingToolCalls.get(index) ?? { name: '', arguments: '' }
          if (event.arguments !== undefined) call.arguments = event.arguments
          pendingToolCalls.set(index, call)
        }
        if (event.type === 'response.completed') {
          responseStatus = event.response?.status ?? 'completed'
          const stats = event.response?.stats ?? event.stats
          latestUsagePayload = mergeOpenAiUsagePayload(
            latestUsagePayload,
            {
              ...(event.response?.usage ?? {}),
              ...(stats?.input_tokens !== undefined ? { input_tokens: stats.input_tokens } : {}),
              ...(stats?.total_output_tokens !== undefined
                ? { output_tokens: stats.total_output_tokens }
                : {})
            }
          )
          latestTimingsPayload = mergeOpenAiTimingsPayload(
            latestTimingsPayload,
            {
              ...(event.response?.timings ?? event.timings ?? {}),
              ...(stats?.total_output_tokens !== undefined
                ? { predicted_n: stats.total_output_tokens }
                : {}),
              ...(stats?.tokens_per_second !== undefined
                ? { predicted_per_second: stats.tokens_per_second }
                : {})
            }
          )
          const completedUsage = tokenUsageFromOpenAiPayload(latestUsagePayload, latestTimingsPayload)
          if (completedUsage && !completedUsage.estimated)
            serverPromptTokens = completedUsage.promptTokens
          reportProviderUsage(completedUsage)
          const parsed = parseResponsesOutput(event.response?.output ?? [])
          if (!content && parsed.content) normalizedContent.push(parsed.content)
          if (!reasoning && parsed.reasoning) normalizedReasoning.push(parsed.reasoning)
          for (const [index, rawCall] of parsed.rawToolCalls.entries()) {
            pendingToolCalls.set(index, {
              id: rawCall.id,
              name: rawCall.function?.name ?? '',
              arguments: rawCall.function?.arguments ?? '{}'
            })
          }
        }
      }
    }
    normalizedContent.flush()
    normalizedReasoning.flush()
    channelRouter.flush()
    thinkRouter.flush()
    reasoningTagFilter.flush()
    const rawToolCalls = [...pendingToolCalls.entries()]
      .sort(([left], [right]) => left - right)
      .map(([index, call]) => ({
        id: call.id ?? `responses-${Date.now()}-${index}`,
        type: 'function',
        function: { name: call.name, arguments: call.arguments || '{}' }
      }))
    const parsedTextCalls = parseTextToolCalls(content, reasoning, tools, model.model)
    visibleContent.flush(rawToolCalls.length > 0 || parsedTextCalls.toolCalls.length > 0)
    visibleReasoning.flush(rawToolCalls.length > 0 || parsedTextCalls.toolCalls.length > 0)
    const structuredToolCalls = rawToolCalls.map((call, index) =>
      normalizeStructuredToolCall(call, index, 'responses')
    )
    const toolCalls =
      structuredToolCalls.length > 0 ? structuredToolCalls : parsedTextCalls.toolCalls
    const finalRawToolCalls =
      structuredToolCalls.length > 0
        ? rawToolCalls
        : toolCalls.map((call) => ({
            id: call.id,
            type: 'function',
            function: { name: call.name, arguments: JSON.stringify(call.arguments) }
          }))
    const liveFinalStats = await liveStatsSession?.waitForFinal()
    const providerUsage = attachLmStudioFinalStats(
      tokenUsageFromOpenAiPayload(latestUsagePayload, latestTimingsPayload) ??
        createUsage(
          estimatedPrompt,
          estimateTextTokens(content) + estimateTextTokens(JSON.stringify(rawToolCalls)),
          true
        ),
      liveFinalStats ?? liveStatsSession?.latest()
    )
    const providerFinalUsage = providerUsage
    reportProviderUsage(providerFinalUsage)
    const finalUsage = providerFinalUsage
      return {
        content: parsedTextCalls.content,
        reasoning: parsedTextCalls.reasoning,
        toolCalls,
        toolCallParseError: parsedTextCalls.toolCallParseError,
        rawMessage: {
          role: 'assistant',
          content: parsedTextCalls.content,
          reasoning_content: parsedTextCalls.reasoning,
          tool_calls: finalRawToolCalls
        },
        usage: finalUsage,
        // 上下文占用必须含本轮生成：下一轮 prompt 会携带这段回复，否则环形指示永远滞后一轮。
        contextTokens: providerFinalUsage.promptTokens + providerFinalUsage.completionTokens,
        contextEstimated: Boolean(providerFinalUsage.estimated),
        finishReason: manuallyInterrupted
          ? 'manual_interrupt'
          : repetitionDetection
            ? 'repetition_interrupt'
          : toolCalls.length
            ? 'tool_calls'
            : responseStatus || 'completed'
      }
    } finally {
      streamSettled = true
      clearInterval(prefillPollTimer)
      liveStatsSession?.close()
    }
  }

  const liveStatsSession = isLmStudioEndpoint(model)
    ? await subscribeLmStudioLiveStats(model.model, '/v1/chat/completions', reportLiveStats)
    : null
  try {
    const response = await fetchModel(openAiEndpoint(model.baseUrl, '/chat/completions'), {
      method: 'POST',
      headers: headers(model),
      signal,
      body: safeJsonBody({
        model: model.model,
        messages: providerMessages(model, compatible.messages),
        ...(tools.length > 0
          ? {
              tools,
              ...(compatible.toolChoice ? { tool_choice: compatible.toolChoice } : {})
            }
          : {}),
        stream: true,
        stream_options: { include_usage: true },
        ...samplingBodyParams(model),
        ...openAiThinkingOptions(model),
        ...(options.stopStrings?.length ? { stop: options.stopStrings } : {})
      })
    })
  if (!response.ok || !response.body) {
    throw new Error(`模型请求失败：${response.status} ${await response.text()}`)
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let providerUsage: TokenUsage | null = null
  let latestUsagePayload: OpenAiUsagePayload | undefined
  let latestTimingsPayload: OpenAiTimingsPayload | undefined
  let finishReason: string | undefined
  let generationStartedAt: number | undefined
  let generationUpdatedAt: number | undefined
  const markGenerated = (): void => {
    const now = Date.now()
    generationStartedAt ??= now
    generationUpdatedAt = now
  }
  const pendingToolCalls = new Map<
    number,
    { id?: string; name: string; arguments: string }
  >()
  openAiToolStream: while (true) {
    const { value, done } = await reader.read()
    if (done) break
    if (stopForGenerationInterrupt()) {
      await reader.cancel().catch(() => undefined)
      break
    }
    buffer += decoder.decode(value, { stream: true })
    const lines = buffer.split('\n')
    buffer = lines.pop() ?? ''
    for (const line of lines) {
      if (!line.startsWith('data:')) continue
      const payload = line.slice(5).trim()
      if (!payload || payload === '[DONE]') continue
      const data = JSON.parse(payload) as {
        error?:
          | string
          | { message?: string; type?: string; code?: string | number }
        choices?: Array<{
          finish_reason?: string
          delta?: {
            content?: string
            reasoning_content?: string
            reasoning?: string
            thinking?: string
            tool_calls?: Array<{
              index?: number
              id?: string
              function?: { name?: string; arguments?: string }
            }>
          }
        }>
        usage?: OpenAiUsagePayload
        timings?: OpenAiTimingsPayload
      }
      if (data.error) {
        const detail =
          typeof data.error === 'string'
            ? data.error
            : [data.error.message, data.error.type, data.error.code]
                .filter((value) => value !== undefined && value !== '')
                .join(' · ')
        throw new Error(`模型流返回错误：${detail || JSON.stringify(data.error)}`)
      }
      const choice = data.choices?.[0]
      const delta = choice?.delta
      const thought =
        textField(delta?.reasoning_content) ||
        textField(delta?.reasoning) ||
        textField(delta?.thinking)
      if (thought) {
        markGenerated()
        normalizedReasoning.push(thought)
      }
      if (delta?.content) {
        markGenerated()
        normalizedContent.push(delta.content)
      }
      for (const toolDelta of delta?.tool_calls ?? []) {
        if (
          toolDelta.id ||
          toolDelta.function?.name ||
          toolDelta.function?.arguments
        ) {
          markGenerated()
        }
        const index = toolDelta.index ?? 0
        const current = pendingToolCalls.get(index) ?? { name: '', arguments: '' }
        if (toolDelta.id) current.id = toolDelta.id
        if (toolDelta.function?.name) {
          current.name = mergeStreamingFragment(current.name, toolDelta.function.name)
        }
        if (toolDelta.function?.arguments) {
          current.arguments = mergeStreamingFragment(
            current.arguments,
            toolDelta.function.arguments
          )
        }
        pendingToolCalls.set(index, current)
      }
      if (manuallyInterrupted || repetitionDetection) {
        await reader.cancel().catch(() => undefined)
        break openAiToolStream
      }
      if (choice?.finish_reason) finishReason = choice.finish_reason
      if (data.usage) {
        latestUsagePayload = mergeOpenAiUsagePayload(latestUsagePayload, data.usage)
      }
      if (data.timings) {
        latestTimingsPayload = mergeOpenAiTimingsPayload(latestTimingsPayload, data.timings)
      }
      providerUsage =
        tokenUsageFromOpenAiPayload(latestUsagePayload, latestTimingsPayload) ?? providerUsage
      if (providerUsage && !providerUsage.estimated)
        serverPromptTokens = providerUsage.promptTokens
      reportProviderUsage(
        providerUsage
          ? attachRemoteGenerationDuration(
              providerUsage,
              generationStartedAt,
              generationUpdatedAt
            )
          : null
      )
    }
  }
  normalizedContent.flush()
  normalizedReasoning.flush()
  channelRouter.flush()
  thinkRouter.flush()
  reasoningTagFilter.flush()
  const parsedTextCalls = parseTextToolCalls(
    content,
    reasoning,
    tools,
    model.model
  )
  visibleContent.flush(parsedTextCalls.toolCalls.length > 0)
  visibleReasoning.flush(parsedTextCalls.toolCalls.length > 0)
  const rawToolCalls = [...pendingToolCalls.entries()]
    .sort(([left], [right]) => left - right)
    .map(([index, call]) => ({
      id: call.id ?? `openai-${Date.now()}-${index}`,
      type: 'function',
      function: {
        name: call.name,
        arguments: call.arguments
      }
    }))
  const structuredToolCalls = rawToolCalls.map((call, index) =>
    normalizeStructuredToolCall(call, index, 'openai')
  )
  const toolCalls =
    structuredToolCalls.length > 0 ? structuredToolCalls : parsedTextCalls.toolCalls
  const finalRawToolCalls =
    structuredToolCalls.length > 0
      ? rawToolCalls
      : toolCalls.map((call) => ({
          id: call.id,
          type: 'function',
          function: { name: call.name, arguments: JSON.stringify(call.arguments) }
        }))
  const liveFinalStats = await liveStatsSession?.waitForFinal()
  const providerFinalUsage = attachRemoteGenerationDuration(
    attachLmStudioFinalStats(
      providerUsage
      ? providerUsage
      : createUsage(
          estimatedPrompt,
          estimateTextTokens(content) + estimateTextTokens(JSON.stringify(rawToolCalls)),
          true
        ),
      liveFinalStats ?? liveStatsSession?.latest()
    ),
    generationStartedAt,
    generationUpdatedAt
  )
  reportProviderUsage(providerFinalUsage)
  const finalUsage = providerFinalUsage
  return {
    content: parsedTextCalls.content,
    reasoning: parsedTextCalls.reasoning,
    toolCalls,
    toolCallParseError: parsedTextCalls.toolCallParseError,
    rawMessage: {
      role: 'assistant',
      content: parsedTextCalls.content,
      reasoning_content: parsedTextCalls.reasoning,
      tool_calls: finalRawToolCalls
    },
    usage: finalUsage,
      contextTokens: providerFinalUsage.promptTokens + providerFinalUsage.completionTokens,
      contextEstimated: Boolean(providerFinalUsage.estimated),
      finishReason: manuallyInterrupted
        ? 'manual_interrupt'
        : repetitionDetection
          ? 'repetition_interrupt'
        : toolCalls.length
          ? 'tool_calls'
          : finishReason
    }
  } finally {
    streamSettled = true
    clearInterval(prefillPollTimer)
    liveStatsSession?.close()
  }
}

export async function completeWithTools(
  model: ModelConfig,
  messages: LlmMessage[],
  tools: ToolDefinition[],
  signal: AbortSignal,
  toolChoice: 'auto' | 'required' = 'auto',
  onReasoning?: (content: string) => void,
  onContent?: (content: string) => void,
  options: {
    stopStrings?: string[]
    onUsageProgress?: (usage: TokenUsage) => void
    shouldInterruptGeneration?: () => boolean
    useResponsesApi?: boolean
    maxOutputTokens?: number
  } = {}
): Promise<CompletionResult> {
  if (onReasoning || onContent) {
    return streamCompleteWithTools(
      model,
      messages,
      tools,
      signal,
      toolChoice,
      onReasoning ?? (() => undefined),
      onContent ?? (() => undefined),
      options
    )
  }
  const preparedMessages = normalizeSystemMessageOrder(messages)
  const compatible = compatibleToolRequest(model, preparedMessages, tools, toolChoice)
  const estimatedPrompt =
    compatible.messages.reduce(
      (sum, message) => sum + estimateTextTokens(message.content),
      0
  ) + estimateTextTokens(JSON.stringify(tools))
  if (options.useResponsesApi && isLmStudioEndpoint(model)) {
    const parts = responsesRequestParts(compatible.messages, tools)
    const response = await fetchModel(openAiEndpoint(model.baseUrl, '/responses'), {
      method: 'POST',
      headers: headers(model),
      signal,
      body: safeJsonBody({
        model: model.model,
        ...parts,
        ...samplingBodyParams(model),
        ...(tools.length > 0 && compatible.toolChoice
          ? { tool_choice: compatible.toolChoice }
          : {}),
        stream: false,
        ...(options.maxOutputTokens
          ? { max_output_tokens: Math.max(1, Math.floor(options.maxOutputTokens)) }
          : {}),
        ...responsesThinkingOptions(model)
      })
    })
    if (!response.ok) throw new Error(`模型请求失败：${await responseError(response)}`)
    const data = (await response.json()) as {
      status?: string
      output?: ResponsesOutputItem[]
      usage?: OpenAiUsagePayload
    }
    const parsed = parseResponsesOutput(data.output ?? [])
    const structuredToolCalls = parsed.rawToolCalls.map((call, index) =>
      normalizeStructuredToolCall(call, index, 'responses')
    )
    const parsedTextCalls = parseTextToolCalls(
      parsed.content,
      parsed.reasoning,
      tools,
      model.model
    )
    const toolCalls =
      structuredToolCalls.length > 0 ? structuredToolCalls : parsedTextCalls.toolCalls
    const finalRawToolCalls =
      structuredToolCalls.length > 0
        ? parsed.rawToolCalls
        : toolCalls.map((call) => ({
            id: call.id,
            type: 'function',
            function: { name: call.name, arguments: JSON.stringify(call.arguments) }
          }))
    const providerUsage =
      tokenUsageFromOpenAiPayload(data.usage) ??
      createUsage(
        estimatedPrompt,
        estimateTextTokens(parsed.content) +
          estimateTextTokens(JSON.stringify(parsed.rawToolCalls)),
        true
      )
    return {
      content: parsedTextCalls.content,
      reasoning: parsedTextCalls.reasoning,
      toolCalls,
      toolCallParseError: parsedTextCalls.toolCallParseError,
      rawMessage: {
        role: 'assistant',
        content: parsedTextCalls.content,
        reasoning_content: parsedTextCalls.reasoning,
        tool_calls: finalRawToolCalls
      },
      usage: providerUsage,
      contextTokens: providerUsage.promptTokens + providerUsage.completionTokens,
      contextEstimated: Boolean(providerUsage.estimated),
      finishReason: toolCalls.length ? 'tool_calls' : data.status
    }
  }
  const response = await fetchModel(openAiEndpoint(model.baseUrl, '/chat/completions'), {
    method: 'POST',
    headers: headers(model),
    signal,
    body: safeJsonBody({
      model: model.model,
      messages: providerMessages(model, compatible.messages),
      ...(tools.length > 0
        ? {
            tools,
            ...(compatible.toolChoice ? { tool_choice: compatible.toolChoice } : {})
          }
        : {}),
      stream: false,
      ...samplingBodyParams(model),
      ...(options.maxOutputTokens
        ? { max_tokens: Math.max(1, Math.floor(options.maxOutputTokens)) }
        : {}),
      ...openAiThinkingOptions(model),
      ...(options.stopStrings?.length ? { stop: options.stopStrings } : {})
    })
  })
  if (!response.ok) throw new Error(`模型请求失败：${response.status} ${await response.text()}`)
  const data = (await response.json()) as {
    choices?: Array<{
      finish_reason?: string
      message?: {
        content?: string
        reasoning?: string
        reasoning_content?: string
        thinking?: string
        tool_calls?: Array<{
          id?: string
          function?: { name?: string; arguments?: string }
        }>
      }
    }>
    usage?: OpenAiUsagePayload
    timings?: OpenAiTimingsPayload
  }
  const message = data.choices?.[0]?.message ?? {}
  const structuredToolCalls = (message.tool_calls ?? []).map((call, index) =>
    normalizeStructuredToolCall(call, index, 'openai')
  )
  const rawReasoning =
    textField(message.reasoning_content) ||
    textField(message.reasoning) ||
    textField(message.thinking)
  const parsedTextCalls = parseTextToolCalls(
    message.content ?? '',
    rawReasoning,
    tools,
    model.model
  )
  const toolCalls =
    structuredToolCalls.length > 0 ? structuredToolCalls : parsedTextCalls.toolCalls
  const finalRawToolCalls =
    structuredToolCalls.length > 0
      ? message.tool_calls ?? []
      : toolCalls.map((call) => ({
          id: call.id,
          type: 'function',
          function: { name: call.name, arguments: JSON.stringify(call.arguments) }
        }))
  const rawMessage: LlmMessage = {
    role: 'assistant',
    content: parsedTextCalls.content,
    reasoning_content: parsedTextCalls.reasoning,
    tool_calls: finalRawToolCalls
  }
  const providerUsage =
    tokenUsageFromOpenAiPayload(data.usage, data.timings) ??
    createUsage(
        estimatedPrompt,
        estimateTextTokens(message.content ?? '') +
          estimateTextTokens(JSON.stringify(message.tool_calls ?? [])),
        true
      )
  return {
    content: parsedTextCalls.content,
    reasoning: parsedTextCalls.reasoning,
    toolCalls,
    toolCallParseError: parsedTextCalls.toolCallParseError,
    rawMessage,
    usage: providerUsage,
    contextTokens: providerUsage.promptTokens + providerUsage.completionTokens,
    contextEstimated: Boolean(providerUsage.estimated),
    finishReason: toolCalls.length ? 'tool_calls' : data.choices?.[0]?.finish_reason
  }
}
