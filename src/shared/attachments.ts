/** 文本附件进入模型上下文时保留的预览字符数：全文落盘，模型按需 read_file。 */
export const ATTACHMENT_PREVIEW_CHARS = 1000

/**
 * 把文本附件统一格式化为「路径 + 预览」：全文不再整段塞进上下文，
 * 模型用 read_file 按需从磁盘读取。无路径（旧会话存档）时退化为截断预览。
 * 渲染层历史回放与主进程任务构建共用此格式，保证两条链路输出一致。
 */
export function formatTextAttachmentForModel(attachment: {
  name: string
  size?: number
  path?: string
  text?: string
}): string {
  const fullText = attachment.text ?? ''
  const preview = fullText.slice(0, ATTACHMENT_PREVIEW_CHARS)
  const total = attachment.size || fullText.length
  const pathAttr = attachment.path ? ` path="${attachment.path}"` : ''
  const tail = attachment.path
    ? `…[全文 ${total.toLocaleString('zh-CN')} 字符已存于上述路径，请用 read_file 按需分段读取]`
    : `…[全文 ${total.toLocaleString('zh-CN')} 字符；未落盘，仅预览可用]`
  return ``
}