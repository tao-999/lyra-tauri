import { parentPort } from 'node:worker_threads'
import {
  SEARCH_ABORTED,
  isSearchAborted,
  searchWorkspaceCore,
  type SearchJobMessage,
  type SearchReplyMessage
} from './workspace-search-core.ts'

/**
 * 检索 worker 入口：把 ripgrep 输出解析、命中聚合、排序与上下文补全
 * 全部放在独立线程，避免阻塞 Electron 主进程事件循环。
 */

if (!parentPort) throw new Error('workspace-search-worker 只能作为 worker_threads 入口运行')

const controllers = new Map<number, AbortController>()

async function handle(message: SearchJobMessage): Promise<void> {
  if (message.kind === 'cancel') {
    controllers.get(message.id)?.abort()
    return
  }
  const controller = new AbortController()
  controllers.set(message.id, controller)
  let reply: SearchReplyMessage
  try {
    reply = { kind: 'done', id: message.id, ok: true, summary: await searchWorkspaceCore(message.request, controller.signal) }
  } catch (error) {
    reply = {
      kind: 'done',
      id: message.id,
      ok: false,
      code: isSearchAborted(error) ? SEARCH_ABORTED : 'ERROR',
      error: error instanceof Error ? error.message : String(error)
    }
  } finally {
    controllers.delete(message.id)
  }
  parentPort?.postMessage(reply)
}

parentPort.on('message', (message: SearchJobMessage) => {
  void handle(message)
})
