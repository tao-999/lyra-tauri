import type { LlmMessage } from './models'
import type { SkillDefinition } from '../shared/types'

/**
 * Skill 全文只出现在请求最前的系统提示里，长上下文下会被距离和竞争规则稀释，
 * 实测表现为模型直接无视。这里生成一节点名块：只列名称与说明，不重复正文，
 * 代价约每个技能几十 token，作用是把系统提示里的 Skill 拉回模型注意力末端。
 * 块体由 pinSkillReminder 挂到本次请求末尾，不写回会话历史，
 * 因此取消勾选立即失效，也不会随步骤累积。
 */
export function skillReminderBlock(skills: SkillDefinition[]): string {
  const active = skills.filter((skill) => skill.enabled && skill.name.trim())
  if (!active.length) return ''
  const lines = active
    .map((skill) => `- ${skill.name.trim()}：${skill.description.trim() || '见系统提示中的技能全文'}`)
    .join('\n')
  return (
    '\n\n<active_skills>\n' +
    `必须遵守系统提示中以下 ${active.length} 个技能（<skill> 块）的全文要求，` +
    '逐条对照执行，结束前自检是否违反：\n' +
    `${lines}\n</active_skills>`
  )
}

/**
 * 把提醒钉到本次请求末尾。Agent 多步循环不断向历史追加工具结果，
 * 如果提醒只写在任务消息里，几十步后它又会回到上下文中部。这里只修改
 * 每次请求临时拼出的副本，不反写会话消息，所以永远只有一份且不会累积。
 *
 * 必须是「新增一条尾消息」而不是改写已有消息：服务端 prefix KV cache 只
 * 能复用两段请求的最长相同前缀。以前挂在最后一条工具结果上，下一轮那条
 * 消息会退回复原样、挂载点后移，前缀在它那里就分叉，导致整条（可能上万
 * token 的）工具结果被重新 prefill。现在每轮只多算本提醒本身的 token。
 */
export function pinSkillReminder(messages: LlmMessage[], reminder: string): void {
  if (!reminder) return
  messages.push({ role: 'user', content: reminder.trim() })
}
