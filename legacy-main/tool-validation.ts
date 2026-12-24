import type { ToolDefinition, ToolParameterSchema } from './models'

/**
 * 工具参数错误。kind='invalid-json' 表示模型输出无法安全恢复为 JSON 对象，
 * 应触发“重新生成合法 arguments”纠错；其余 kind 表示参数缺失或类型不符，
 * 由调用方按普通工具失败处理并回传可操作的纠正信息。
 */
export class ToolArgumentError extends Error {
  readonly kind: 'invalid-json' | 'missing-or-invalid'

  constructor(kind: 'invalid-json' | 'missing-or-invalid', message: string) {
    super(message)
    this.name = 'ToolArgumentError'
    this.kind = kind
  }
}

function matchesCondition(
  args: Record<string, unknown>,
  condition: { properties?: Record<string, { enum?: unknown[] }>; required?: string[] }
): boolean {
  for (const key of condition.required ?? []) {
    if (!Object.prototype.hasOwnProperty.call(args, key)) return false
  }
  for (const [key, spec] of Object.entries(condition.properties ?? {})) {
    const value = args[key]
    if (!Object.prototype.hasOwnProperty.call(args, key)) continue
    if (spec.enum?.length && !spec.enum.includes(value)) return false
  }
  return true
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 删除或空行语义的合法空字符串参数：工具执行层显式支持“空内容=清空文件”，
 * 不能被“禁止空串”的全局规则误拦。edit_file 的 new_text 空串在数组子项内，不走这里。
 */
const emptyStringAllowedParams = new Set([
  'write_file.content',
  'edit_file.edits'
])

/**
 * 弱模型常把 path 误写成 file_path/filepath/file 等别名。在 Schema 校验前按工具声明
 * 无损归一（仅当工具声明了 path 且未声明该别名），避免整轮纠错空转。
 */
export const pathArgumentAliases = ['file_path', 'filepath', 'file', 'relative_path', 'filename']

/**
 * grep 的入参名归一：本工具的 `pattern` 默认按字面文本匹配，`regex` 是布尔开关，
 * 因此训练语料里把模式字段叫 `query` 或直接叫 `regex`（Zed 风）的模型都要能接住。
 * 当模式以字符串形式落在 `regex` 上时，根据是否含正则元字元推断开关取值。
 */
const REGEX_METACHARACTERS = /\\[swWdDbB]|\(\?|[.{[*+]|\|\||\)\)/

export function normalizeGrepPatternArgument(
  args: Record<string, unknown>
): { arguments: Record<string, unknown>; alias?: string } {
  const currentPattern = args.pattern
  const next: Record<string, unknown> = { ...args }
  const aliases: string[] = []
  if (typeof currentPattern !== 'string' || !currentPattern.trim()) {
    if (typeof next.regex === 'string' && next.regex.trim()) {
      const pattern = next.regex
      delete next.regex
      next.pattern = pattern
      next.regex = REGEX_METACHARACTERS.test(pattern)
      aliases.push(next.regex ? 'regex→pattern（已启用正则）' : 'regex→pattern（仍按字面）')
    } else if (typeof next.query === 'string' && next.query.trim()) {
      next.pattern = next.query
      delete next.query
      aliases.push('query→pattern')
    }
  }
  if (
    next.include_pattern === undefined &&
    typeof next.path === 'string' &&
    next.path.trim()
  ) {
    next.include_pattern = next.path
    delete next.path
    aliases.push('path→include_pattern')
  }
  return aliases.length ? { arguments: next, alias: aliases.join('、') } : { arguments: args }
}

export function normalizePathArgumentAlias(
  definition: ToolDefinition,
  args: Record<string, unknown>
): { arguments: Record<string, unknown>; alias?: string } {
  const properties = definition.function.parameters.properties
  const currentPath = args.path
  if (
    !properties?.path ||
    (typeof currentPath === 'string' && currentPath.trim())
  ) {
    return { arguments: args }
  }
  for (const alias of pathArgumentAliases) {
    if (properties[alias]) continue
    const value = args[alias]
    if (typeof value !== 'string' || !value.trim()) continue
    const nextArguments: Record<string, unknown> = { ...args, path: value }
    delete nextArguments[alias]
    return { arguments: nextArguments, alias }
  }
  return { arguments: args }
}

/**
 * 从工具 JSON Schema（单一事实来源）派生运行时参数校验：
 * required、字段类型（string/integer/number/boolean/array/object）、enum。
 * Schema 未定义的可选字段保持宽松，不阻断弱模型的额外输出。
 */
export function validateToolArguments(definition: ToolDefinition, args: unknown): void {
  const name = definition.function.name
  if (!isPlainObject(args)) {
    throw new ToolArgumentError(
      'missing-or-invalid',
      `${name} 参数必须是 JSON 对象，实际收到 ${formatValue(args)}`
    )
  }

  const schema: ToolParameterSchema = definition.function.parameters
  const requiredKeys = [...(schema.required ?? [])]
  for (const rule of schema.conditionalRequired ?? []) {
    if (!matchesCondition(args, rule.if)) continue
    for (const key of rule.then.required) {
      if (!requiredKeys.includes(key)) requiredKeys.push(key)
    }
  }
  const problems: string[] = []
  for (const key of requiredKeys) {
    if (!Object.prototype.hasOwnProperty.call(args, key)) {
      problems.push(`缺少必填参数 ${key}`)
      continue
    }
    checkValue(name, key, args[key], schema.properties?.[key], problems)
  }
  for (const [key, value] of Object.entries(args)) {
    if (requiredKeys.includes(key)) continue
    const property = schema.properties?.[key]
    if (!property) continue
    if (value === null || value === undefined) continue
    checkValue(name, key, value, property, problems)
  }

  if (problems.length) {
    // 附上实际收到的参数键：否则模型只能盲猜是漏写还是拼错别名，会连续无效重试。
    const receivedKeys = Object.keys(args)
    throw new ToolArgumentError(
      'missing-or-invalid',
      `${name} 参数缺失或类型错误：${problems.join('；')}。本次实际收到的参数键：${
        receivedKeys.length ? receivedKeys.join('、') : '（空）'
      }。请依据该工具 JSON Schema 用完整参数重新调用 ${name}`
    )
  }
}

function checkValue(
  name: string,
  key: string,
  value: unknown,
  property: { type: string; enum?: unknown[] } | undefined,
  problems: string[]
): void {
  if (property?.type && !matchesType(value, property.type)) {
    problems.push(`${key} 应为 ${describeType(property.type)}，实际收到 ${formatValue(value)}`)
    return
  }
  if (
    value !== null &&
    typeof value === 'string' &&
    value.trim() === '' &&
    (name !== 'write_file' || key === 'path') &&
    !emptyStringAllowedParams.has(`${name}.${key}`)
  ) {
    problems.push(`${key} 不能为空字符串`)
    return
  }
  if (property?.enum?.length && !property.enum.includes(value)) {
    problems.push(
      `${key} 必须是 ${property.enum.map((item) => String(item)).join('、')} 之一，实际收到 ${formatValue(value)}`
    )
  }
}


function matchesType(value: unknown, type: string): boolean {
  switch (type) {
    case 'string':
      return typeof value === 'string'
    case 'integer':
      return Number.isInteger(value)
    case 'number':
      return typeof value === 'number' && Number.isFinite(value)
    case 'boolean':
      return typeof value === 'boolean'
    case 'array':
      return Array.isArray(value)
    case 'object':
      return isPlainObject(value)
    default:
      return true
  }
}

function describeType(type: string): string {
  switch (type) {
    case 'string':
      return '字符串'
    case 'integer':
      return '整数'
    case 'number':
      return '数字'
    case 'boolean':
      return '布尔值'
    case 'array':
      return '数组'
    case 'object':
      return '对象'
    default:
      return type
  }
}

function formatValue(value: unknown): string {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return `"${trimmed.length > 120 ? `${trimmed.slice(0, 120)}…` : trimmed}"`
  }
  try {
    const serialized = JSON.stringify(value)
    if (serialized !== undefined) {
      return serialized.length > 160 ? `${serialized.slice(0, 160)}…` : serialized
    }
  } catch {
    // Fall through to String() for values that cannot be serialized.
  }
  return String(value)
}
