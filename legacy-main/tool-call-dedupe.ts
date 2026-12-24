type NamedToolCall = {
  name: string
  arguments: Record<string, unknown>
}

function stableValue(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableValue).join(',')}]`
  if (value && typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, nested]) => `${JSON.stringify(key)}:${stableValue(nested)}`)
      .join(',')}}`
  }
  return JSON.stringify(value)
}

/**
 * 跨轮重复工具调用的签名：把一组调用按 name + 参数稳定序列化拼接。
 * Agent 主循环用它与上一轮签名比对：连续两轮逐字相同（例如重复 grep 同一内容）
 * 即判定为工具调用死循环，截断重发并警告模型。
 */
export function toolCallLoopSignature(calls: NamedToolCall[]): string {
  if (calls.length === 0) return ''
  return calls.map((call) => `${call.name}\u0000${stableValue(call.arguments)}`).join('\u0001')
}

export function dedupeToolCalls<T extends NamedToolCall>(calls: T[]): T[] {
  const seen = new Set<string>()
  return calls.filter((call) => {
    const signature = `${call.name}\u0000${stableValue(call.arguments)}`
    if (seen.has(signature)) return false
    seen.add(signature)
    return true
  })
}
