import type { TokenUsage } from '../shared/types'

export type OpenAiUsagePayload = {
  prompt_tokens?: number
  completion_tokens?: number

  input_tokens?: number
  output_tokens?: number
  total_tokens?: number
  cached_tokens?: number
  prompt_cache_hit_tokens?: number
  cache_read_input_tokens?: number
  prompt_tokens_details?: { cached_tokens?: number }
  input_tokens_details?: { cached_tokens?: number }
}

export type OpenAiTimingsPayload = {
  cache_n?: number
  prompt_n?: number
  prompt_ms?: number
  prompt_per_second?: number
  predicted_n?: number
  predicted_ms?: number
  predicted_per_second?: number
}

function maxDefined(left?: number, right?: number): number | undefined {
  if (left === undefined && right === undefined) return undefined
  return Math.max(0, left ?? 0, right ?? 0)
}

export function mergeOpenAiUsagePayload(
  previous: OpenAiUsagePayload | undefined,
  incoming: OpenAiUsagePayload
): OpenAiUsagePayload {
  const promptDetailsCached = maxDefined(
    previous?.prompt_tokens_details?.cached_tokens,
    incoming.prompt_tokens_details?.cached_tokens
  )
  const inputDetailsCached = maxDefined(
    previous?.input_tokens_details?.cached_tokens,
    incoming.input_tokens_details?.cached_tokens
  )
  return {
    prompt_tokens: maxDefined(previous?.prompt_tokens, incoming.prompt_tokens),
    completion_tokens: maxDefined(previous?.completion_tokens, incoming.completion_tokens),
    input_tokens: maxDefined(previous?.input_tokens, incoming.input_tokens),
    output_tokens: maxDefined(previous?.output_tokens, incoming.output_tokens),
    total_tokens: maxDefined(previous?.total_tokens, incoming.total_tokens),
    cached_tokens: maxDefined(previous?.cached_tokens, incoming.cached_tokens),
    prompt_cache_hit_tokens: maxDefined(
      previous?.prompt_cache_hit_tokens,
      incoming.prompt_cache_hit_tokens
    ),
    cache_read_input_tokens: maxDefined(
      previous?.cache_read_input_tokens,
      incoming.cache_read_input_tokens
    ),
    ...(promptDetailsCached !== undefined
      ? { prompt_tokens_details: { cached_tokens: promptDetailsCached } }
      : {}),
    ...(inputDetailsCached !== undefined
      ? { input_tokens_details: { cached_tokens: inputDetailsCached } }
      : {})
  }
}

export function mergeOpenAiTimingsPayload(
  previous: OpenAiTimingsPayload | undefined,
  incoming: OpenAiTimingsPayload
): OpenAiTimingsPayload {
  return {
    cache_n: maxDefined(previous?.cache_n, incoming.cache_n),
    prompt_n: maxDefined(previous?.prompt_n, incoming.prompt_n),
    prompt_ms: maxDefined(previous?.prompt_ms, incoming.prompt_ms),
    predicted_n: maxDefined(previous?.predicted_n, incoming.predicted_n),
    predicted_ms: maxDefined(previous?.predicted_ms, incoming.predicted_ms),
    predicted_per_second:
      incoming.predicted_per_second ?? previous?.predicted_per_second,
    prompt_per_second:
      incoming.prompt_per_second ?? previous?.prompt_per_second
  }
}

/**
 * 预填充（读提示词）速度：优先服务端 timings.prompt_per_second（引擎实测），
 * 缺失时用 prompt_n ÷ prompt_ms 反推。无预填充数据时返回 undefined。
 */
export function prefillSpeedFromOpenAiTimings(
  timings?: OpenAiTimingsPayload
): number | undefined {
  if (typeof timings?.prompt_per_second === 'number' && timings.prompt_per_second > 0) {
    return timings.prompt_per_second
  }
  const promptN = timings?.prompt_n ?? 0
  const promptMs = timings?.prompt_ms ?? 0
  if (promptN > 0 && promptMs > 0) {
    return promptN / (promptMs / 1000)
  }
  return undefined
}

export function generationDurationFromOpenAiTimings(
  completionTokens: number,
  timings?: OpenAiTimingsPayload
): number | undefined {
  if (typeof timings?.predicted_ms === 'number' && timings.predicted_ms > 0) {
    return timings.predicted_ms
  }
  if (
    completionTokens > 0 &&
    typeof timings?.predicted_per_second === 'number' &&
    timings.predicted_per_second > 0
  ) {
    return (completionTokens / timings.predicted_per_second) * 1000
  }
  return undefined
}


/**
 * 会话级平均 tok 速度：与 Strata monitor 的 averageDecodeSpeed 同源——Token 加权（总输出 Token ÷ 总解码时长），
 * 而不是各轮速度的算术平均，避免短轮次掩盖长轮次的真实权重。仅统计输出 ≥2 Token 且有有效解码时长的轮次
 *（单 Token 轮次没有首尾跨度，Strata 同样排除）；汇总时长仅用于展示，由平均速度反推。
 */
export function applyAverageSpeed(
  usage: TokenUsage,
  roundUsages: Array<Pick<TokenUsage, 'completionTokens' | 'generationDurationMs'> | undefined>
): TokenUsage {
  let weightedTokens = 0
  let weightedMs = 0
  for (const round of roundUsages) {
    const roundMs = round?.generationDurationMs
    if (!round || typeof roundMs !== 'number' || roundMs <= 0 || round.completionTokens < 2) continue
    weightedTokens += round.completionTokens
    weightedMs += roundMs
  }
  if (weightedTokens <= 0 || usage.completionTokens <= 0) return usage
  const average = weightedTokens / (weightedMs / 1000)
  return {
    ...usage,
    generationDurationMs: (usage.completionTokens * 1000) / average,
    tokensPerSecond: average
  }
}

export function cachedPromptTokensFromOpenAiPayload(
  usage?: OpenAiUsagePayload,
  timings?: OpenAiTimingsPayload
): number {
  return Math.max(
    0,
    usage?.prompt_tokens_details?.cached_tokens ?? 0,
    usage?.input_tokens_details?.cached_tokens ?? 0,
    usage?.prompt_cache_hit_tokens ?? 0,
    usage?.cache_read_input_tokens ?? 0,
    usage?.cached_tokens ?? 0,
    timings?.cache_n ?? 0
  )
}
