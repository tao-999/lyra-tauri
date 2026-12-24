/** 将设置中配置的“消息前缀”以方括号包裹拼接到发给模型的正文开头；前缀为空（或纯空白）时原样返回。 */
export function applyMessagePrefix(prefix: string, text: string): string {
  const trimmed = prefix.trim()
  return trimmed ? `[${trimmed}]${text}` : text
}
