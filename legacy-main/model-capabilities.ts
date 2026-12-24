import type { PublicReasoningOption } from '../shared/types'

/**
 * 从各家本地推理服务的模型元数据里判断能力（图片输入 / 思考档位），单独成模块以便单元测试。
 * Strata / llama.cpp 写在 `modalities.vision` 或 `architecture.input_modalities`，
 * LM Studio 写在 `capabilities`。拿不到就返回 undefined（未知），而不是当成不支持。
 */

/** 模板里可能出现的思考档位词汇；'on' 不是档位，识别时剔除。 */
const EFFORT_VOCABULARY = new Set<string>([
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh'
])

/**
 * 从本地服务 /props 暴露的 chat template 里解析 reasoning_effort 的合法档位集合。
 * Qwen 系模板用 `reasoning_effort not in ('xhigh', 'high', 'low', 'off')` 做校验，
 * raise_exception 文案里也会枚举合法值，两处互为备份。解析不出就返回
 * undefined（未知），调用方回退到模型名匹配，不能瞎猜档位。
 */
export const extractReasoningEffortOptions = (
  metadata: unknown
): PublicReasoningOption[] | undefined => {
  if (!metadata || typeof metadata !== 'object') return undefined
  const template = (metadata as Record<string, unknown>).chat_template
  if (typeof template !== 'string' || !template.trim()) return undefined
  const candidates: string[] = []
  const validation = /reasoning_effort\s+(?:not\s+)?in\s*\(([^)]*)\)/.exec(template)
  if (validation) {
    for (const token of validation[1].matchAll(/'([^']+)'|"([^"]+)"/g)) {
      candidates.push(token[1] ?? token[2] ?? '')
    }
  }
  if (!candidates.length) {
    const message = /Supported efforts are ([^.'\n]+)/.exec(template)
    if (message) {
      for (const part of message[1].split(/,| and /)) candidates.push(part)
    }
  }
  const options: PublicReasoningOption[] = []
  for (const candidate of candidates) {
    const value = candidate.trim().toLocaleLowerCase()
    if (
      EFFORT_VOCABULARY.has(value) &&
      value !== 'on' &&
      !options.includes(value as PublicReasoningOption)
    ) {
      options.push(value as PublicReasoningOption)
    }
  }
  return options.length ? options : undefined
}

export const extractVisionSupport = (metadata: unknown): boolean | undefined => {
  if (!metadata || typeof metadata !== 'object') return undefined
  const item = metadata as Record<string, unknown>
  const modalities = item.modalities as Record<string, unknown> | undefined
  if (typeof modalities?.vision === 'boolean') return modalities.vision
  const capabilities = item.capabilities as Record<string, unknown> | undefined
  if (typeof capabilities?.vision === 'boolean') return capabilities.vision
  if (typeof item.supports_vision === 'boolean') return item.supports_vision
  const architecture = item.architecture as Record<string, unknown> | undefined
  const inputModalities = architecture?.input_modalities ?? item.input_modalities
  if (Array.isArray(inputModalities))
    return inputModalities.some((value) => /image|vision/i.test(String(value)))
  // 带多模态 projector 文件的就是视觉模型。
  if (typeof item.mmproj === 'string' && item.mmproj.trim()) return true
  return undefined
}
