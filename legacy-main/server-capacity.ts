import type { ModelConfig } from '../shared/types'

/**
 * 子 Agent 并发上限按服务端真实容量决定，而不是客户端猜一个数：
 * llama.cpp / Strata 的 `GET {origin}/props` 会返回 `total_slots`，那就是能同时解码的请求数。
 * 探测失败时按本机/远端分别兜底，绝不让探测本身把任务打断。
 */

const PROBE_TTL_MS = 60_000
const PROBE_TIMEOUT_MS = 2_500
/** 即便服务端报了更大的值也不放太多：每路子任务都会占一份 KV 与一份上下文预算。 */
const MAX_SLOTS = 8
/** 拿不到 total_slots 的远端 OpenAI 兼容服务给的保守默认值。 */
const REMOTE_DEFAULT_SLOTS = 3

const text = (value: unknown): string => (typeof value === 'string' ? value : '')

const isLocalBaseUrl = (baseUrl: string): boolean => {
  try {
    const host = new URL(baseUrl).hostname.toLocaleLowerCase()
    return host === '127.0.0.1' || host === 'localhost' || host === '::1'
  } catch {
    return false
  }
}

/** 从 `/props` 响应里读 `total_slots`；缺失或非法返回 null。 */
export const parseTotalSlots = (body: unknown): number | null => {
  if (!body || typeof body !== 'object') return null
  const value = Number((body as Record<string, unknown>).total_slots)
  if (!Number.isSafeInteger(value) || value < 1) return null
  return Math.min(value, MAX_SLOTS)
}

/** 探测失败时的兜底：本机单实例保守取 1，远端 API 取 3。 */
export const fallbackSlots = (baseUrl: string): number =>
  isLocalBaseUrl(baseUrl) ? 1 : REMOTE_DEFAULT_SLOTS

const probes = new Map<string, { slots: number; note: string; probedAt: number }>()

/**
 * 返回该模型可同时承载的请求数。同一 baseUrl 结果缓存 60 秒，
 * 避免每次委派子任务都多打一次 HTTP 探测。
 */
export const resolveModelConcurrency = async (
  model: ModelConfig
): Promise<{ slots: number; note: string }> => {
  const baseUrl = text(model.baseUrl).trim()
  if (!baseUrl) return { slots: 1, note: '未配置服务地址，子任务串行执行' }
  const origin = (() => {
    try {
      return new URL(baseUrl).origin
    } catch {
      return baseUrl
    }
  })()
  const cached = probes.get(origin)
  if (cached && Date.now() - cached.probedAt < PROBE_TTL_MS) return cached
  try {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (model.apiKey) headers.Authorization = `Bearer ${model.apiKey}`
    const response = await fetch(`${origin}/props`, {
      headers,
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS)
    })
    const slots = response.ok ? parseTotalSlots(await response.json()) : null
    const result =
      slots !== null
        ? { slots, note: `服务端 total_slots=${slots}` }
        : {
            slots: fallbackSlots(baseUrl),
            note: `服务端未报告 total_slots，按${isLocalBaseUrl(baseUrl) ? '本机' : '远端'}默认取 ${fallbackSlots(baseUrl)}`
          }
    probes.set(origin, { ...result, probedAt: Date.now() })
    return result
  } catch {
    const result = {
      slots: fallbackSlots(baseUrl),
      note: `读取服务端并发信息失败，按${isLocalBaseUrl(baseUrl) ? '本机' : '远端'}默认取 ${fallbackSlots(baseUrl)}`
    }
    probes.set(origin, { ...result, probedAt: Date.now() })
    return result
  }
}

/** 仅用于测试：清掉并发探测缓存。 */
export const clearModelConcurrencyCache = (): void => probes.clear()

/** 最小信号量：超出上限的调用排队等待，而不是直接失败。 */
export class Semaphore {
  private available: number
  private readonly limitValue: number
  private readonly waiters: Array<() => void> = []

  constructor(limit: number) {
    this.limitValue = Math.max(1, Math.trunc(limit) || 1)
    this.available = this.limitValue
  }

  get concurrencyLimit(): number {
    return this.limitValue
  }

  get queued(): number {
    return this.waiters.length
  }

  acquire(): Promise<() => void> {
    if (this.available > 0) {
      this.available -= 1
      return Promise.resolve(this.releaseToken())
    }
    return new Promise((resolve) => {
      this.waiters.push(() => resolve(this.releaseToken()))
    })
  }

  async runExclusive<T>(task: () => Promise<T>): Promise<T> {
    const release = await this.acquire()
    try {
      return await task()
    } finally {
      release()
    }
  }

  private releaseToken(): () => void {
    let released = false
    return () => {
      if (released) return
      released = true
      const next = this.waiters.shift()
      if (next) next()
      else this.available += 1
    }
  }
}
