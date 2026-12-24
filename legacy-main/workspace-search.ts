import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import type { SearchResult } from '../shared/types'
import {
  SEARCH_ABORTED,
  searchWorkspaceCore,
  type SearchJobMessage,
  type SearchOrder,
  type SearchReplyMessage,
  type SearchRequest,
  type WorkspaceSearchSummary
} from './workspace-search-core.ts'
import type { WorkspaceRootRef } from './workspace-text.ts'

export type { SearchOrder, WorkspaceSearchSummary } from './workspace-search-core.ts'

/**
 * 主进程侧的检索门面。
 *
 * ripgrep 本身早就是子进程，但它的 JSON 输出解析、命中聚合、排序与上下文补全
 * 全是纯 JS。这些阶段此前跑在 Electron 主进程事件循环上，命中一多就会连带整个
 * 窗口卡顿，所以搬进 worker_threads，主进程只做派发与收包。
 */

const MAX_WORKERS = 2
const IDLE_TTL_MS = 60_000
const REQUEST_TIMEOUT_MS = 120_000
/** 取消后等待 worker 回收 ripgrep 子进程的兜底时限。 */
const DRAIN_TIMEOUT_MS = 5_000

export class SearchAbortedError extends Error {
  constructor() {
    super('检索已取消')
    this.name = 'SearchAbortedError'
  }
}

/** worker 起不来或中途崩溃，调用方应退回主进程内联执行而不是当作检索错误。 */
class SearchWorkerUnavailableError extends Error {}

type WorkerHandle = {
  worker: Worker
  busy: boolean
  idleTimer?: NodeJS.Timeout
}

const pool: WorkerHandle[] = []
const waiters: Array<() => void> = []
let poolDisabled = false

function resolveWorkerEntry(): URL {
  const bundled = new URL('./workspace-search-worker.js', import.meta.url)
  // 单元测试用原生 TS 直接跑 src/，未经过打包，此时只有 .ts 入口存在。
  if (existsSync(fileURLToPath(bundled))) return bundled
  return new URL('./workspace-search-worker.ts', import.meta.url)
}

function removeHandle(handle: WorkerHandle): void {
  const index = pool.indexOf(handle)
  if (index >= 0) pool.splice(index, 1)
  wakeWaiters()
}

function wakeWaiters(): void {
  while (waiters.length && pool.some((handle) => !handle.busy)) {
    waiters.shift()?.()
  }
}

function createWorker(): WorkerHandle {
  let worker: Worker
  try {
    worker = new Worker(resolveWorkerEntry())
  } catch (error) {
    throw new SearchWorkerUnavailableError(
      `检索 worker 启动失败：${error instanceof Error ? error.message : String(error)}`
    )
  }
  const handle: WorkerHandle = { worker, busy: false }
  // 空闲时不要吊住事件循环，否则测试进程或退出流程会被常驻 worker 拖住。
  worker.unref()
  worker.on('error', () => removeHandle(handle))
  worker.on('exit', () => removeHandle(handle))
  return handle
}

function acquire(): Promise<WorkerHandle> {
  const idle = pool.find((handle) => !handle.busy)
  if (idle) {
    if (idle.idleTimer) {
      clearTimeout(idle.idleTimer)
      idle.idleTimer = undefined
    }
    idle.busy = true
    idle.worker.ref()
    return Promise.resolve(idle)
  }
  if (pool.length < MAX_WORKERS) {
    const created = createWorker()
    created.busy = true
    created.worker.ref()
    pool.push(created)
    return Promise.resolve(created)
  }
  return new Promise<WorkerHandle>((resolve, reject) => {
    waiters.push(() => {
      acquire().then(resolve, reject)
    })
  })
}

/** 归还 worker；若它刚被取消过，先等当前任务真正结束再复用。 */
function release(handle: WorkerHandle): void {
  if (!pool.includes(handle)) return
  handle.busy = false
  handle.worker.unref()
  handle.idleTimer = setTimeout(() => {
    removeHandle(handle)
    void handle.worker.terminate()
  }, IDLE_TTL_MS)
  handle.idleTimer.unref?.()
  wakeWaiters()
}

let requestId = 0

function searchInWorker(request: SearchRequest, signal?: AbortSignal): Promise<WorkspaceSearchSummary> {
  return acquire().then(
    (handle) => {
      // acquire 是异步的，排队期间调用方可能已经取消。
      if (signal?.aborted) {
        release(handle)
        return Promise.reject(new SearchAbortedError())
      }
      return new Promise<WorkspaceSearchSummary>((resolve, reject) => {
        const id = (requestId += 1)
        let replied = false
        let callerSettled = false
        let drainTimer: NodeJS.Timeout | undefined
        let timer: NodeJS.Timeout
        let detached = false

        const detach = (): void => {
          if (detached) return
          detached = true
          clearTimeout(timer)
          if (drainTimer) clearTimeout(drainTimer)
          signal?.removeEventListener('abort', onAbort)
          handle.worker.off('message', onMessage)
          handle.worker.off('error', onBroken)
          handle.worker.off('exit', onBroken)
          release(handle)
        }
        const settleCaller = (error?: Error, summary?: WorkspaceSearchSummary): void => {
          if (callerSettled) return
          callerSettled = true
          if (error) reject(error)
          else resolve(summary as WorkspaceSearchSummary)
        }

        function onMessage(reply: SearchReplyMessage): void {
          if (reply.id !== id) return
          replied = true
          if (reply.ok && reply.summary) settleCaller(undefined, reply.summary)
          else if (reply.code === SEARCH_ABORTED) settleCaller(new SearchAbortedError())
          else settleCaller(new Error(reply.error || '工作区检索失败'))
          detach()
        }
        function onBroken(): void {
          if (replied) return
          removeHandle(handle)
          settleCaller(new SearchWorkerUnavailableError('检索 worker 已中断'))
          detach()
        }
        function onAbort(): void {
          // 只发取消消息、不直接 terminate：worker 线程被杀并不会带走它 spawn 的
          // ripgrep 子进程，必须由 core 里的 AbortController 去 kill 掉子进程。
          handle.worker.postMessage({ kind: 'cancel', id } satisfies SearchJobMessage)
          settleCaller(new SearchAbortedError())
          if (replied) detach()
          else drainTimer = setTimeout(onBroken, DRAIN_TIMEOUT_MS)
        }

        timer = setTimeout(onAbort, REQUEST_TIMEOUT_MS)
        handle.worker.on('message', onMessage)
        handle.worker.once('error', onBroken)
        handle.worker.once('exit', onBroken)
        signal?.addEventListener('abort', onAbort, { once: true })
        handle.worker.postMessage({ kind: 'start', id, request } satisfies SearchJobMessage)
      })
    }
  )
}

export async function searchWorkspaceDetailed(
  root: WorkspaceRootRef,
  query: string,
  scopePath = '',
  limit = 160,
  order: SearchOrder = 'asc',
  offset = 0,
  summaryFileLimit = 40,
  regex = false,
  contextRadius = 1,
  signal?: AbortSignal
): Promise<WorkspaceSearchSummary> {
  const request: SearchRequest = {
    root,
    query,
    scopePath,
    limit,
    order,
    offset,
    summaryFileLimit,
    regex,
    contextRadius
  }
  if (signal?.aborted) throw new SearchAbortedError()
  if (!poolDisabled) {
    try {
      return await searchInWorker(request, signal)
    } catch (error) {
      if (error instanceof SearchWorkerUnavailableError) {
        if (!poolDisabled) console.warn(`[search] ${error.message}，已退回主进程内检索`)
        poolDisabled = true
      } else throw error
    }
  }
  return searchWorkspaceCore(request, signal)
}

export async function searchWorkspace(
  root: WorkspaceRootRef,
  query: string,
  scopePath = '',
  limit = 160,
  order: SearchOrder = 'asc',
  offset = 0,
  signal?: AbortSignal
): Promise<SearchResult[]> {
  const detailed = await searchWorkspaceDetailed(
    root,
    query,
    scopePath,
    limit,
    order,
    offset,
    40,
    false,
    1,
    signal
  )
  return detailed.results
}

/** 供测试与诊断使用：确认检索确实走 worker 而不是主进程兜底。 */
export function searchWorkerStatus(): { poolDisabled: boolean; workers: number } {
  return { poolDisabled, workers: pool.length }
}

/** 应用退出时回收常驻 worker。 */
export function terminateSearchWorkers(): void {
  for (const handle of pool.splice(0)) {
    if (handle.idleTimer) clearTimeout(handle.idleTimer)
    void handle.worker.terminate()
  }
}
