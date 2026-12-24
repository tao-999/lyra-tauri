import type { ModelConfig, ModelOption } from './types'

const normalizedEndpoint = (value: string): string => value.trim().replace(/\/+$/, '').toLowerCase()

/**
 * 在线探测结果的唯一键：baseUrl 去尾斜杠 + 模型名原样拼接。
 * 主进程 checkModelsOnline 用它写结果，渲染层 displayedModels 过滤用它查结果，
 * 两侧必须逐字一致，故收敛到同一函数。
 */
export function onlineModelKey(baseUrl: string, model: string): string {
  return `${baseUrl.trim().replace(/\/+$/, '')}::${model}`
}

const sameEndpoint = (option: ModelOption, model: ModelConfig): boolean =>
  option.provider === model.provider &&
  normalizedEndpoint(option.baseUrl) === normalizedEndpoint(model.baseUrl)

export function shouldShowSavedModelFallback(
  model: ModelConfig,
  available: ModelOption[],
  discovered: ModelOption[]
): boolean {
  if (!model.model) return false
  if (
    available.some(
      (item) => sameEndpoint(item, model) && item.name === model.model
    )
  ) {
    return false
  }

  const isLocalDiscoveredModel = !model.connectionId
  const endpointCatalogIsAvailable = discovered.some((item) => sameEndpoint(item, model))

  // A responsive local catalog is authoritative. Do not resurrect a stale saved
  // alias (for example qwen3.8-27b) beside the concrete installed quantizations.
  if (isLocalDiscoveredModel && endpointCatalogIsAvailable) return false

  // Keep an unavailable saved cloud/custom selection visible so the user can
  // repair credentials or a temporarily unreachable endpoint.
  return true
}
