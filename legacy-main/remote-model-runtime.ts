type RuntimeModel = {
  provider: string
  baseUrl: string
  contextLength?: number
  maxContextLength?: number
}

type RuntimeUsage = {
  promptTokens: number
  completionTokens: number
  totalTokens: number
  cachedPromptTokens?: number
  estimated?: boolean
  generationDurationMs?: number
  tokensPerSecond?: number
}

function isRemoteOpenAiEndpoint(model: RuntimeModel): boolean {
  if (model.provider !== 'openai') return false
  try {
    const host = new URL(model.baseUrl).hostname.toLocaleLowerCase()
    return host !== '127.0.0.1' && host !== 'localhost' && host !== '::1'
  } catch {
    return false
  }
}

export function runtimeContextLength(model: RuntimeModel): number | undefined {
  const configured = Number(model.contextLength || model.maxContextLength || 0)
  if (Number.isFinite(configured) && configured >= 2048) return Math.floor(configured)
  return isRemoteOpenAiEndpoint(model) ? undefined : 8192
}

/**
 * 服务端已给出真实生成耗时（`usage.generationDurationMs`）时一律以服务端为准；
 * 只有完全拿不到耗时时才用本地流式区间兜底，不区分具体服务或端口。
 */
export function attachRemoteGenerationDuration<T extends RuntimeUsage>(
  usage: T,
  startedAt?: number,
  endedAt = Date.now()
): T & RuntimeUsage {
  if (usage.estimated || usage.generationDurationMs || !startedAt) return usage
  const generationDurationMs = Math.max(1, endedAt - startedAt)
  return {
    ...usage,
    generationDurationMs,
    tokensPerSecond: usage.completionTokens / (generationDurationMs / 1000)
  }
}
