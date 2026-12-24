import type {
  ModelConfig,
  PublicReasoningOption,
  ReasoningEffort,
  ThinkingMode
} from './types'
import {
  isHyReasoningModel,
  isLmStudioEndpoint,
  isTokenHubHy3Model
} from './model-profiles.ts'

export type ThinkingCapability = 'supported' | 'unsupported' | 'always' | 'unknown'

const normalizedModelName = (model: Pick<ModelConfig, 'model'>): string =>
  model.model.trim().toLocaleLowerCase()

/**
 * 只要模型名以 qwen 开头就视为 Qwen 系思考模型（qwen3.8 / qwen4 / qwen4.1 / qwen5 …），
 * 不再写死具体版本号；非 qwen 开头（如 my-qwen-model）不算。
 */
export function isQwenModel(model: Pick<ModelConfig, 'model'>): boolean {
  return /^qwen/i.test(normalizedModelName(model))
}

/**
 * Qwen 系思考档位与 strata 对齐：off / low / medium / high。旧配置里持久化的
 * xhigh 是模板侧 high 的别名，这里统一归一化为 high。
 */
export function qwenReasoningEffort(
  model: Pick<ModelConfig, 'model' | 'reasoningEffort'>,
  enabled: boolean
): ReasoningEffort | undefined {
  if (!enabled || !isQwenModel(model)) return undefined
  const effort = model.reasoningEffort ?? 'high'
  return effort === 'xhigh' ? 'high' : effort
}

export function qwenLmStudioThinkingOptions(
  model: Pick<ModelConfig, 'model' | 'reasoningEffort'>,
  enabled: boolean
): Record<string, unknown> {
  const effort = qwenReasoningEffort(model, enabled)
  return {
    ...(effort ? { reasoning_effort: effort } : {}),
    chat_template_kwargs: {
      enable_thinking: enabled,
      preserve_thinking: enabled
    }
  }
}

/**
 * LM Studio /v1/responses follows the OpenAI Responses schema: thinking is only
 * controlled by a nested "reasoning": { "effort" } object. Top-level
 * reasoning_effort or chat_template_kwargs are ignored there, so Qwen must not
 * reuse the chat/completions template options on that endpoint.
 */
export function qwenLmStudioResponsesThinkingOptions(
  model: Pick<ModelConfig, 'model' | 'reasoningEffort'>,
  enabled: boolean
): Record<string, unknown> {
  const effort = qwenReasoningEffort(model, enabled)
  return { reasoning: { effort: effort ?? 'none' } }
}

const REASONING_EFFORT_VALUES: readonly string[] = [
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh'
]

/**
 * 服务端元数据（chat template 解析或 LM Studio capabilities）是否声明了
 * 真正的思考档位。'off'/'on' 只是开关，不算档位声明。
 */
export function declaresReasoningEffort(
  model: Pick<ModelConfig, 'reasoningOptions'>
): boolean {
  return Boolean(
    model.reasoningOptions?.some((option) =>
      REASONING_EFFORT_VALUES.includes(option)
    )
  )
}

export function supportsReasoningEffort(
  model: Pick<ModelConfig, 'model' | 'reasoningOptions'>
): boolean {
  if (isQwenModel(model)) return true
  return declaresReasoningEffort(model)
}

/**
 * 是否按服务端元数据声明的思考档位原样下发：只适用于经 /props 暴露 chat
 * template 的本地服务（Strata / llama.cpp）。LM Studio 参数语义不同，仍走
 * 各自的既有链路，不参与服务端档位声明。
 */
export function usesServerDeclaredThinking(
  model: Pick<ModelConfig, 'baseUrl' | 'reasoningOptions'>
): boolean {
  return declaresReasoningEffort(model) && !isLmStudioEndpoint(model)
}

/**
 * 思考档位的 UI 展示列表：服务端声明的档位原样展示（保持模板声明顺序，
 * 不做中文映射）；缺少 'off' 时补一个关闭入口。服务端没有声明档位时返回
 * undefined，UI 回退到既有的模型名控件。
 */
export function serverReasoningOptions(
  model: Pick<ModelConfig, 'baseUrl' | 'reasoningOptions'>
): PublicReasoningOption[] | undefined {
  if (!usesServerDeclaredThinking(model)) return undefined
  const displayable: readonly string[] = ['off', ...REASONING_EFFORT_VALUES]
  const options = (model.reasoningOptions ?? []).filter((option) =>
    displayable.includes(option)
  )
  if (!options.length) return undefined
  return options.includes('off') ? options : ['off', ...options]
}

/**
 * 按服务端模板声明的档位构造实际要发送的思考参数。服务端没有声明档位
 * （或 LM Studio 端点）时返回 undefined，调用方回退原有分支：
 * - 关闭时优先模板的 'off' 档；模板未声明 'off' 时回退 enable_thinking；
 * - 开启时优先会话已选档位，其次 high，再次第一个已声明档位。
 */
export function declaredReasoningRequestOptions(
  model: Pick<ModelConfig, 'baseUrl' | 'reasoningOptions' | 'reasoningEffort'>,
  enabled: boolean
): Record<string, unknown> | undefined {
  if (!usesServerDeclaredThinking(model)) return undefined
  const options = model.reasoningOptions ?? []
  if (!enabled) {
    return options.includes('off')
      ? { reasoning_effort: 'off' }
      : {
          chat_template_kwargs: {
            enable_thinking: false,
            preserve_thinking: false
          }
        }
  }
  const efforts = options.filter(
    (option): option is ReasoningEffort =>
      option === 'low' ||
      option === 'medium' ||
      option === 'high' ||
      option === 'xhigh'
  )
  const selected = model.reasoningEffort
  const effort =
    selected && efforts.includes(selected)
      ? selected
      : efforts.includes('high')
        ? 'high'
        : efforts[0]
  if (!effort) {
    // 模板只声明了非档位的开关选项：回退 chat template 的思考开关。
    return {
      chat_template_kwargs: { enable_thinking: true, preserve_thinking: true }
    }
  }
  return { reasoning_effort: effort }
}

export function thinkingModelKey(
  model: Pick<ModelConfig, 'provider' | 'baseUrl' | 'model' | 'connectionId'>
): string {
  return [
    model.provider,
    model.connectionId ?? '',
    model.baseUrl.replace(/\/+$/, '').toLocaleLowerCase(),
    normalizedModelName(model)
  ].join('|')
}

export function inferThinkingCapability(
  model: Pick<
    ModelConfig,
    'provider' | 'baseUrl' | 'model' | 'reasoningOptions'
  >
): ThinkingCapability {
  const name = normalizedModelName(model)
  if (!name) return 'unknown'
  if (isTokenHubHy3Model(model) || isHyReasoningModel(model)) return 'supported'
  // 服务端元数据声明了思考档位时以声明为准，不再靠模型名猜。
  if (usesServerDeclaredThinking(model)) return 'supported'
  if (/(?:^|[-_.\s])(?:qwq|deepseek[-_.]?r1|reasoner)(?:$|[-_.\s])/.test(name)) return 'always'
  if (/(?:embed|embedding|rerank|whisper|speech|tts|image|vision-encoder)/.test(name)) {
    return 'unsupported'
  }
  if (
    isQwenModel(model) ||
    /(?:gpt-oss|thinking|reasoning|claude.*(?:thinking|opus|sonnet)|gemini[-_.]?(?:2\.5|3)|(?:^|[-_.])o[134](?:$|[-_.])|gpt[-_.]?5)/.test(
      name
    )
  ) {
    return 'supported'
  }
  return 'unknown'
}

export function resolveThinkingEnabled(
  model: Pick<
    ModelConfig,
    'provider' | 'baseUrl' | 'model' | 'thinkingMode' | 'reasoningOptions'
  >,
  overrideMode?: ThinkingMode
): boolean | undefined {
  const capability = inferThinkingCapability(model)
  if (capability === 'always') return true
  if (capability === 'unsupported') return undefined
  const mode = overrideMode ?? model.thinkingMode ?? 'auto'
  if (mode === 'on') return true
  if (mode === 'off') return false
  return capability === 'supported' ? true : undefined
}
