import type { ModelConfig } from './types'

export type KnownModelContext = {
  contextLength: number
  maxContextLength: number
  source: string
}

const TOKENHUB_HOSTS = new Set([
  'tokenhub.tencentmaas.com',
  'tokenhub-intl.tencentmaas.com',
  'tokenhub.tencentcloudmaas.com',
  'tokenhub-intl.tencentcloudmaas.com'
])

function hostname(value: string): string {
  try {
    return new URL(value).hostname.toLocaleLowerCase()
  } catch {
    return ''
  }
}

export function isTencentTokenHubEndpoint(baseUrl: string): boolean {
  return TOKENHUB_HOSTS.has(hostname(baseUrl))
}

/** LM Studio 本地服务的默认端口；思考参数走它自己的链路，与 llama.cpp / Strata 不同。 */
export function isLmStudioEndpoint(model: Pick<ModelConfig, 'baseUrl'>): boolean {
  return /^(?:https?:\/\/)?(?:127\.0\.0\.1|localhost):1234(?:\/|$)/i.test(model.baseUrl)
}

/** 回环地址即本地推理服务（端口不固定）；本地端点的探测窗口可以保留在配置里。 */
export function isLocalEndpoint(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname.toLocaleLowerCase().replace(/^\[|\]$/g, '')
    return host === 'localhost' || host === '::1' || host.startsWith('127.')
  } catch {
    return false
  }
}

export function isTokenHubHy3Model(
  model: Pick<ModelConfig, 'provider' | 'baseUrl' | 'model'>
): boolean {
  return (
    model.provider === 'openai' &&
    isTencentTokenHubEndpoint(model.baseUrl) &&
    /^hy3(?:-preview)?$/i.test(model.model.trim())
  )
}

/**
 * 腾讯混元 HY3/HY4 系列，含本地 GGUF 量化名（如 hy4-flash-sq-96）。
 * 官方模型卡：chat template 的 reasoning_effort 仅接受 "high"（默认思考）
 * 与 "no_think"（直接回答）两档。
 */
export function isHyReasoningModel(model: Pick<ModelConfig, 'model'>): boolean {
  return /(?:^|[-_.\s])hy[34](?:[-_.\s]|$)/i.test(model.model.trim())
}

export function knownRemoteModelContext(
  model: Pick<ModelConfig, 'provider' | 'baseUrl' | 'model'>
): KnownModelContext | null {
  if (!isTokenHubHy3Model(model)) return null
  return {
    // TokenHub documents a 256K model window, a 192K maximum input and a
    // 128K maximum output. `contextLength` is the application's prompt budget,
    // so use the real maximum input instead of allowing a 256K prompt.
    contextLength: 192 * 1024,
    maxContextLength: 256 * 1024,
    source: '腾讯 TokenHub HY3 官方配置'
  }
}

export function applyKnownRemoteModelProfile(model: ModelConfig): ModelConfig {
  const context = knownRemoteModelContext(model)
  // 用户手动声明的上下文窗口：最高优先级，生效窗口同步为该值，任何路径都不得清空。
  if (model.userContextLength && model.userContextLength > 0) {
    return {
      ...model,
      contextLength: model.userContextLength,
      maxContextLength: model.userContextLength
    }
  }
  if (!context) {
    // 远程 openai 端点由服务端自行管理窗口，客户端不预算；
    // 本地端点（回环地址）保留已探测的真实窗口，使「未手动设置 = 跟随服务端」成立。
    if (
      model.provider === 'openai' &&
      model.connectionId &&
      !isLocalEndpoint(model.baseUrl)
    ) {
      return {
        ...model,
        contextLength: undefined,
        maxContextLength: undefined
      }
    }
    return model
  }
  if (
    model.contextLength === context.contextLength &&
    model.maxContextLength === context.maxContextLength
  ) {
    return model
  }
  return {
    ...model,
    contextLength: context.contextLength,
    maxContextLength: context.maxContextLength
  }
}

export function resolveOpenAiEndpoint(baseUrl: string, suffix: string): string {
  const normalizedSuffix = suffix.startsWith('/') ? suffix : `/${suffix}`
  let base = baseUrl.trim().replace(/\/+$/, '')

  // Accept either an OpenAI Base URL or a complete endpoint copied from a
  // provider console. Strip a known terminal endpoint before composing the
  // requested one, which prevents duplicated `/v1/chat/completions` paths.
  base = base.replace(/\/(?:chat\/completions|responses|models)$/i, '')

  if (/\/v\d+(?:beta)?$/i.test(base)) return `${base}${normalizedSuffix}`
  return `${base}/v1${normalizedSuffix}`
}

export function hyThinkingOptions(
  model: Pick<ModelConfig, 'provider' | 'baseUrl' | 'model'>,
  enabled: boolean
): Record<string, unknown> {
  if (!isHyReasoningModel(model)) return {}
  const effort = enabled ? 'high' : 'no_think'
  // TokenHub 托管 API 识别顶层 reasoning_effort；本地 vLLM/llama.cpp 需按
  // tencent/Hy4-flash 模型卡经 chat_template_kwargs 注入 chat template。
  return isTencentTokenHubEndpoint(model.baseUrl)
    ? { reasoning_effort: effort }
    : { chat_template_kwargs: { reasoning_effort: effort } }
}
