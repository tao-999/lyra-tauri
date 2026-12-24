// 网页搜索与抓取子系统：搜索入口、结果排行、正文抓取/解析、站点黑名单与缓存。
// 从 agent.ts 抽取，行为保持不变；agent 循环只通过下方导出的入口与之交互。
import { app, BrowserWindow, session, type Session } from 'electron'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  cachePdfResponse,
  formatPaperCacheSummary,
  isPdfWebResponse
} from './paper-cache'

function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}
function decodeHtml(value: string): string {
  const entities: Record<string, string> = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    nbsp: ' '
  }
  return value
    .replace(/&#(\d+);/g, (_match, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&#x([\da-f]+);/gi, (_match, code: string) =>
      String.fromCodePoint(Number.parseInt(code, 16))
    )
    .replace(/&([a-z]+);/gi, (match, name: string) => entities[name.toLowerCase()] ?? match)
}

function stripHtmlNoise(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|template|canvas|iframe)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<(nav|aside|form|button|select|header|footer)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
}

function htmlToText(html: string): string {
  return decodeHtml(
    stripHtmlNoise(html)
      .replace(/<\/(p|div|article|section|main|header|footer|h[1-6]|li|tr|pre|blockquote)>/gi, '\n')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<[^>]+>/g, ' ')
  )
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function normalizeCharset(value?: string | null): string | null {
  if (!value) return null
  const charset = value.trim().replace(/^["']|["']$/g, '').toLocaleLowerCase()
  if (!charset) return null
  if (/^(?:gb2312|gb_2312|gbk|gb18030)$/i.test(charset)) return 'gb18030'
  if (/^(?:utf8|utf-8)$/i.test(charset)) return 'utf-8'
  return charset
}

function decodeBytes(bytes: Uint8Array, declaredCharset?: string | null): string {
  const preview = new TextDecoder('utf-8').decode(bytes.slice(0, 8192))
  const metaCharset =
    preview.match(/<meta[^>]+charset\s*=\s*["']?([^"'\s/>]+)/i)?.[1] ??
    preview.match(/<meta[^>]+content\s*=\s*["'][^"']*charset\s*=\s*([^"';\s]+)/i)?.[1]
  const candidates = [
    normalizeCharset(declaredCharset),
    normalizeCharset(metaCharset),
    'utf-8',
    'gb18030',
    'windows-1252'
  ].filter((item, index, all): item is string => Boolean(item) && all.indexOf(item) === index)
  let best = ''
  let bestBadness = Number.POSITIVE_INFINITY
  for (const charset of candidates) {
    try {
      const decoded = new TextDecoder(charset).decode(bytes)
      const badness = (decoded.match(/\uFFFD/g) ?? []).length
      if (badness < bestBadness) {
        best = decoded
        bestBadness = badness
      }
      if (badness === 0) return decoded
    } catch {
      // Ignore unsupported charset and try fallback.
    }
  }
  return best || new TextDecoder().decode(bytes)
}

async function readResponseText(response: Response, maxBytes = 2 * 1024 * 1024): Promise<string> {
  if (!response.body) return ''
  const reader = response.body.getReader()
  const declaredCharset = response.headers
    .get('content-type')
    ?.match(/charset\s*=\s*["']?([^;"'\s]+)/i)?.[1]
  const chunks: Uint8Array[] = []
  let received = 0
  let finished = false
  while (received < maxBytes) {
    const { value, done } = await reader.read()
    if (done) {
      finished = true
      break
    }
    const remaining = maxBytes - received
    const chunk = value.byteLength > remaining ? value.slice(0, remaining) : value
    chunks.push(chunk)
    received += chunk.byteLength
  }
  if (!finished) void reader.cancel().catch(() => undefined)
  const bytes = new Uint8Array(received)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return decodeBytes(bytes, declaredCharset)
}

function assertPublicWebUrl(value: string): URL {
  const url = new URL(value)
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('仅支持 HTTP 与 HTTPS 网页')
  }
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  const privateHost =
    hostname === 'localhost' ||
    hostname === '::1' ||
    hostname === '0.0.0.0' ||
    hostname.endsWith('.local') ||
    /^127\./.test(hostname) ||
    /^10\./.test(hostname) ||
    /^192\.168\./.test(hostname) ||
    /^169\.254\./.test(hostname) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(hostname)
  if (privateHost) throw new Error('网页工具禁止访问本机或局域网地址')
  return url
}

let systemWebSessionPromise: Promise<Session> | null = null
export let lastResolvedWebProxy = '尚未解析系统代理'

function describeProxyRoute(route: string): string {
  const normalized = route.trim()
  if (!normalized || normalized === 'DIRECT') return '系统直连'
  return normalized
    .split(';')
    .map((item) => item.trim())
    .filter(Boolean)
    .join(' → ')
}

async function systemWebSession(): Promise<Session> {
  if (!systemWebSessionPromise) {
    systemWebSessionPromise = (async () => {
      const webSession = session.defaultSession
      await webSession.setProxy({ mode: 'system' })
      return webSession
    })().catch((error) => {
      systemWebSessionPromise = null
      throw error
    })
  }
  return systemWebSessionPromise
}

export async function commandEnvironment(): Promise<NodeJS.ProcessEnv> {
  const environment = { ...process.env }
  environment.PYTHONUNBUFFERED = '1'
  if (environment.HTTP_PROXY || environment.HTTPS_PROXY || environment.ALL_PROXY) {
    return environment
  }
  try {
    const webSession = await systemWebSession()
    const route = await webSession.resolveProxy('https://download.pytorch.org/')
    const proxy = route
      .split(';')
      .map((item) => item.trim())
      .find((item) => /^(?:PROXY|HTTPS?)\s+/i.test(item))
    if (!proxy) return environment
    const address = proxy.replace(/^(?:PROXY|HTTPS?)\s+/i, '').trim()
    if (!address) return environment
    const proxyUrl = `http://${address}`
    environment.HTTP_PROXY = proxyUrl
    environment.HTTPS_PROXY = proxyUrl
    environment.http_proxy = proxyUrl
    environment.https_proxy = proxyUrl
  } catch {
    // Commands keep the inherited environment when proxy resolution is unavailable.
  }
  return environment
}

async function fetchPublicPage(value: string, signal: AbortSignal): Promise<Response> {
  let current = assertPublicWebUrl(value)
  const webSession = await systemWebSession()
  for (let redirect = 0; redirect < 6; redirect += 1) {
    const route = await webSession.resolveProxy(current.toString()).catch(() => 'UNKNOWN')
    lastResolvedWebProxy = describeProxyRoute(route)
    let response: Response
    try {
      response = await webSession.fetch(current.toString(), {
        redirect: 'manual',
        signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]),
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126 Safari/537.36',
          Accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.7',
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.6'
        }
      })
    } catch (error) {
      throw new Error(`${errorMessage(error)}；网络通道：${lastResolvedWebProxy}`)
    }
    if (![301, 302, 303, 307, 308].includes(response.status)) return response
    const location = response.headers.get('location')
    if (!location) return response
    current = assertPublicWebUrl(new URL(location, current).toString())
  }
  throw new Error('网页重定向次数过多')
}

type WebSearchMode = 'auto' | 'general' | 'site' | 'encyclopedia' | 'community' | 'news'

type WebSearchResult = {
  title: string
  url: string
  snippet: string
  sourceRank?: number
}

type WebSearchEndpoint = {
  label: string
  url: string
  parse: (value: string, limit: number) => WebSearchResult[]
}

type WebSearchProbe =
  | {
      ok: true
      label: string
      url: string
      status: number
      durationMs: number
      count: number
      results: WebSearchResult[]
    }
  | {
      ok: false
      label: string
      url: string
      durationMs: number
      error: string
    }

const webSearchCache = new Map<string, { expiresAt: number; value: string }>()
const webPageCache = new Map<string, { expiresAt: number; value: string }>()

const WEB_BLOCKLIST_FILENAME = 'web-blocklist.json'
const WEB_BLOCKLIST_TTL_MS = 30 * 24 * 60 * 60 * 1000
const WEB_BLOCKLIST_MAX_ENTRIES = 400
// 连续失败达到该次数后，站点才判定为不可访问；期间允许继续尝试。
const WEB_BLOCKLIST_FAIL_THRESHOLD = 3
type WebBlocklistEntry = {
  url?: string
  hostname: string
  reason: string
  updatedAt: number
  failCount: number
}
let webBlocklistLoaded = false
const webBlocklist = new Map<string, WebBlocklistEntry>()
let webBlocklistSaveTimer: ReturnType<typeof setTimeout> | null = null
let webBlocklistDirty = false

function webBlocklistPath(): string {
  const base = typeof app !== 'undefined' && typeof app.getPath === 'function'
    ? (() => {
        try {
          return app.getPath('userData')
        } catch {
          return os.tmpdir()
        }
      })()
    : os.tmpdir()
  return path.join(base, WEB_BLOCKLIST_FILENAME)
}

async function loadWebBlocklist(force = false): Promise<void> {
  if (webBlocklistLoaded && !force) return
  try {
    const raw = await fs.readFile(webBlocklistPath(), 'utf8')
    const parsed: unknown = JSON.parse(raw)
    webBlocklist.clear()
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [key, value] of Object.entries(parsed as Record<string, WebBlocklistEntry>)) {
        if (
          value &&
          typeof value === 'object' &&
          typeof value.hostname === 'string' &&
          typeof value.updatedAt === 'number'
        ) {
          webBlocklist.set(key, {
            hostname: value.hostname,
            updatedAt: value.updatedAt,
            url: typeof value.url === 'string' ? value.url : undefined,
            reason: typeof value.reason === 'string' && value.reason ? value.reason : '',
            failCount:
              typeof value.failCount === 'number' && Number.isFinite(value.failCount)
                ? Math.max(1, Math.floor(value.failCount))
                : WEB_BLOCKLIST_FAIL_THRESHOLD
          })
        }
      }
    }
  } catch {
    // Absent or corrupted blocklist means no known-bad hosts yet.
  }
  webBlocklistLoaded = true
}

function pruneWebBlocklist(now: number): void {
  for (const [key, entry] of [...webBlocklist]) {
    if (now - entry.updatedAt >= WEB_BLOCKLIST_TTL_MS) webBlocklist.delete(key)
  }
  while (webBlocklist.size > WEB_BLOCKLIST_MAX_ENTRIES) {
    let oldestKey: string | null = null
    let oldestTime = Number.POSITIVE_INFINITY
    for (const [key, entry] of webBlocklist) {
      if (entry.updatedAt < oldestTime) {
        oldestTime = entry.updatedAt
        oldestKey = key
      }
    }
    if (!oldestKey) break
    webBlocklist.delete(oldestKey)
  }
}

function scheduleWebBlocklistSave(): void {
  webBlocklistDirty = true
  if (webBlocklistSaveTimer) return
  webBlocklistSaveTimer = setTimeout(() => {
    webBlocklistSaveTimer = null
    void persistWebBlocklist()
  }, 500)
}

async function persistWebBlocklist(): Promise<void> {
  const dirty = webBlocklistDirty
  webBlocklistDirty = false
  if (!dirty) return
  try {
    const targetPath = webBlocklistPath()
    await fs.mkdir(path.dirname(targetPath), { recursive: true })
    await fs.writeFile(
      targetPath,
      JSON.stringify(Object.fromEntries(webBlocklist), null, 2),
      'utf8'
    )
  } catch {
    // Persistence is best-effort; in-memory entries still protect this session.
  }
}

function webHostnameOf(urlValue: string): string | null {
  try {
    return new URL(urlValue).hostname.toLocaleLowerCase().replace(/^www\./, '') || null
  } catch {
    return null
  }
}

class WebAccessBlockedError extends Error {}


function isWebInfraErrorMessage(message: string): boolean {
  return /(?:ENOTFOUND|EAI_AGAIN|getaddrinfo|DNS 解析失败|ECONNREFUSED|ERR_CONNECTION_ABORTED|代理连接失败)/i.test(
    message
  )
}

function isWebUrlBlocked(canonical: string): boolean {
  const entry = webBlocklist.get(canonical)
  if (entry && entry.failCount >= WEB_BLOCKLIST_FAIL_THRESHOLD) return true
  const hostname = webHostnameOf(canonical) ?? ''
  const hostEntry = hostname ? webBlocklist.get(hostname) : undefined
  return Boolean(hostEntry && hostEntry.failCount >= WEB_BLOCKLIST_FAIL_THRESHOLD)
}

async function assertUrlNotBlocked(urlValue: string): Promise<void> {
  await loadWebBlocklist()
  const canonical = canonicalWebUrl(urlValue)
  if (!isWebUrlBlocked(canonical)) return
  const entry = webBlocklist.get(canonical) ?? webBlocklist.get(webHostnameOf(canonical) ?? '')
  throw new WebAccessBlockedError(
    `该地址已被标记为不可访问（连续 ${entry?.failCount ?? WEB_BLOCKLIST_FAIL_THRESHOLD} 次失败：${entry?.reason ?? '未知原因'}），已跳过本次无效请求。请改用其他来源或公开镜像。`
  )
}

function recordWebSuccess(urlValue: string): void {
  const url = canonicalWebUrl(urlValue)
  if (webBlocklist.delete(url)) scheduleWebBlocklistSave()
  const hostname = webHostnameOf(urlValue)
  if (hostname && webBlocklist.delete(hostname)) scheduleWebBlocklistSave()
}

function recordWebFailure(rawUrl: string, message: string): void {
  try {
    new URL(rawUrl)
  } catch {
    return
  }
  const canonical = canonicalWebUrl(rawUrl)
  if (!/^https?:\/\//i.test(canonical)) return
  const hostname = webHostnameOf(canonical) ?? ''
  if (!hostname) return
  // 黑名单只记录“站点属性”导致的失败：登录墙、反爬拦截、无权限。
  // 网络故障、超时、服务器错误（5xx）、解析失败都属于临时状态，不入黑名单。
  let reason: string | null = null
  if (isWebInfraErrorMessage(message)) return
  if (/(?:timeout|timed out|请求超时)/i.test(message)) return
  if (/\b(?:408|500|502|503|504)\b/.test(message)) return
  if (/(?:captcha|verify you are human|access denied|enable javascript|登录后继续|请完成验证|安全验证|访问过于频繁|人机验证|验证码)/i.test(message)) {
    reason = '登录墙/反爬拦截'
  } else if (/401|403/.test(message)) {
    reason = `无权限（${message.slice(0, 60)}）`
  }
  if (!reason) return
  const now = Date.now()
  pruneWebBlocklist(now)
  const previous = webBlocklist.get(canonical)
  // 失败计数按最近一次访问的时间窗口累计；超过 TTL 视为站点状态已变化，重新计数。
  const failCount =
    previous && now - previous.updatedAt < WEB_BLOCKLIST_TTL_MS
      ? previous.failCount + 1
      : 1
  webBlocklist.set(canonical, {
    url: canonical,
    hostname,
    reason,
    updatedAt: now,
    failCount
  })
  if (webBlocklist.size > WEB_BLOCKLIST_MAX_ENTRIES) pruneWebBlocklist(now)
  scheduleWebBlocklistSave()
}

function filterBlockedSearchResults(results: WebSearchResult[]): {
  kept: WebSearchResult[]
  excludedHosts: string[]
} {
  const kept: WebSearchResult[] = []
  const excludedHosts = new Set<string>()
  for (const item of results) {
    if (!item.url || !isWebUrlBlocked(canonicalWebUrl(item.url))) {
      kept.push(item)
      continue
    }
    const hostname = webHostnameOf(item.url)
    if (hostname && !webBlocklist.has(hostname)) excludedHosts.add(hostname)
  }
  return { kept, excludedHosts: [...excludedHosts] }
}

function cachedWebValue(
  cache: Map<string, { expiresAt: number; value: string }>,
  key: string
): string | null {
  const cached = cache.get(key)
  if (!cached) return null
  if (cached.expiresAt <= Date.now()) {
    cache.delete(key)
    return null
  }
  return cached.value
}

function storeWebValue(
  cache: Map<string, { expiresAt: number; value: string }>,
  key: string,
  value: string,
  ttlMs: number,
  maxEntries: number
): void {
  cache.set(key, { expiresAt: Date.now() + ttlMs, value })
  while (cache.size > maxEntries) {
    const oldest = cache.keys().next().value
    if (typeof oldest !== 'string') break
    cache.delete(oldest)
  }
}
function normalizeSearchUrl(rawValue: string): string {
  try {
    const url = new URL(decodeHtml(rawValue), 'https://www.bing.com')
    const duckTarget = url.hostname.endsWith('duckduckgo.com')
      ? url.searchParams.get('uddg')
      : null
    if (duckTarget) return duckTarget
    const googleTarget =
      url.hostname.endsWith('google.com') && url.pathname === '/url'
        ? url.searchParams.get('q') || url.searchParams.get('url')
        : null
    if (googleTarget) return googleTarget
    if (url.hostname.endsWith('bing.com') && url.pathname.startsWith('/ck/a')) {
      const encoded = url.searchParams.get('u')
      if (encoded?.startsWith('a1')) {
        return Buffer.from(encoded.slice(2), 'base64url').toString('utf8')
      }
    }
    return url.toString()
  } catch {
    return decodeHtml(rawValue)
  }
}

function parseBingResults(html: string, limit: number): WebSearchResult[] {
  const results: WebSearchResult[] = []
  const blocks = html.match(/<li[^>]*class=(?:"[^"]*\bb_algo\b[^"]*"|'[^']*\bb_algo\b[^']*')[^>]*>[\s\S]*?<\/li>/gi)
  const fallbackBlocks = [...html.matchAll(/<h2[^>]*>[\s\S]*?<a[^>]+href=(?:"([^"]+)"|'([^']+)')[^>]*>([\s\S]*?)<\/a>[\s\S]*?<\/h2>/gi)].map(
    (match) => `<a href="${match[1] ?? match[2] ?? ''}">${match[3]}</a>`
  )
  for (const block of blocks?.length ? blocks : fallbackBlocks) {
    const link =
      block.match(/<h2[^>]*>[\s\S]*?<a[^>]+href=(?:"([^"]+)"|'([^']+)')[^>]*>([\s\S]*?)<\/a>/i) ??
      block.match(/<a[^>]+href=(?:"([^"]+)"|'([^']+)')[^>]*>([\s\S]*?)<\/a>/i)
    if (!link) continue
    const snippet = block.match(/<p[^>]*>([\s\S]*?)<\/p>/i)
    results.push({
      title: htmlToText(link[3]),
      url: normalizeSearchUrl(link[1] ?? link[2]),
      snippet: snippet ? htmlToText(snippet[1]) : ''
    })
    if (results.length >= limit) break
  }
  return results
}

function parseDuckResults(html: string, limit: number): WebSearchResult[] {
  const links = [
    ...html.matchAll(
      /<a[^>]*class=(?:"[^"]*result__a[^"]*"|'[^']*result__a[^']*')[^>]*href=(?:"([^"]+)"|'([^']+)')[^>]*>([\s\S]*?)<\/a>/gi
    )
  ]
  const snippets = [
    ...html.matchAll(/<(?:a|div)[^>]*class=(?:"[^"]*result__snippet[^"]*"|'[^']*result__snippet[^']*')[^>]*>([\s\S]*?)<\//gi)
  ]
  return links.slice(0, limit).map((link, index) => {
    const rawUrl = decodeHtml(link[1] ?? link[2] ?? '')
    return {
      title: htmlToText(link[3]),
      url: normalizeSearchUrl(rawUrl),
      snippet: snippets[index] ? htmlToText(snippets[index][1]) : ''
    }
  })
}

function parseBingRssResults(xml: string, limit: number): WebSearchResult[] {
  return [...xml.matchAll(/<item>([\s\S]*?)<\/item>/gi)]
    .slice(0, limit)
    .flatMap((match) => {
      const item = match[1]
      const title = htmlToText(item.match(/<title>([\s\S]*?)<\/title>/i)?.[1] ?? '')
      const url = decodeHtml(item.match(/<link>([\s\S]*?)<\/link>/i)?.[1] ?? '').trim()
      const snippet = htmlToText(
        item.match(/<description>([\s\S]*?)<\/description>/i)?.[1] ?? ''
      )
      return title && url ? [{ title, url, snippet }] : []
    })
}

function parseWikipediaSearchResults(
  json: string,
  limit: number,
  origin: string
): WebSearchResult[] {
  try {
    const data = JSON.parse(json) as {
      query?: { search?: Array<{ title?: string; snippet?: string }> }
    }
    return (data.query?.search ?? []).slice(0, limit).flatMap((item) =>
      item.title
        ? [{
            title: item.title,
            url: `${origin}/wiki/${encodeURIComponent(item.title.replace(/\s+/g, '_'))}`,
            snippet: htmlToText(item.snippet ?? '')
          }]
        : []
    )
  } catch {
    return []
  }
}

function searchQueryTerms(query: string): string[] {
  const normalized = query.toLocaleLowerCase()
  const quoted = [...normalized.matchAll(/["“”']([^"“”']{2,})["“”']/g)].map((match) =>
    match[1].trim()
  )
  const words = normalized
    .replace(/\b(?:site|filetype):[^\s]+/gi, ' ')
    .split(/[\s,，。、“”"'：:；;！？!?（）()【】[\]<>|]+/)
    .map((term) => term.trim())
    .filter(
      (term) =>
        term.length >= 2 &&
        !/^(?:搜索|查询|查找|资料|网页|最新|新闻|内容|信息|结果|site|or|and|http|https|www|com|cn|org|net)$/.test(
          term
        )
    )
  return [...new Set([...quoted, ...words])].slice(0, 16)
}

function canonicalWebUrl(value: string): string {
  try {
    const url = new URL(value)
    url.hash = ''
    for (const key of [...url.searchParams.keys()]) {
      if (/^(?:utm_|spm$|from$|ref$|source$|share_|campaign$)/i.test(key)) {
        url.searchParams.delete(key)
      }
    }
    if (url.pathname.length > 1) url.pathname = url.pathname.replace(/\/+$/, '')
    return url.toString()
  } catch {
    return value.replace(/#.*$/, '')
  }
}

function sourceModeScore(urlValue: string, mode: WebSearchMode): number {
  const kind = webSourceKind(urlValue)
  if (mode === 'encyclopedia') return kind === '百科' ? 16 : -4
  if (mode === 'community') return kind === '社区讨论' ? 16 : -4
  if (mode === 'news') {
    try {
      const hostname = new URL(urlValue).hostname.toLocaleLowerCase()
      return /(?:news|reuters|apnews|bbc|cnn|xinhuanet|people|cctv)/.test(hostname) ? 10 : 0
    } catch {
      return 0
    }
  }
  return kind === '机构来源' ? 6 : kind === '百科' ? 3 : 0
}

function rankSearchResults(
  query: string,
  results: WebSearchResult[],
  limit: number,
  mode: WebSearchMode = 'general'
): WebSearchResult[] {
  const terms = searchQueryTerms(query)
  const scored = results.flatMap((result, index) => {
    const normalizedUrl = canonicalWebUrl(result.url)
    if (!/^https?:\/\//i.test(normalizedUrl)) return []
    let hostname = ''
    try {
      hostname = new URL(normalizedUrl).hostname.toLocaleLowerCase()
    } catch {
      return []
    }
    if (
      hostname.endsWith('bing.com') ||
      hostname.endsWith('duckduckgo.com') ||
      hostname.endsWith('google.com')
    ) {
      return []
    }
    const title = result.title.toLocaleLowerCase()
    const snippet = result.snippet.toLocaleLowerCase()
    const matchedTerms = terms.filter((term) => title.includes(term) || snippet.includes(term))
    const coverage = terms.length ? matchedTerms.length / terms.length : 1
    const exactTitle = terms.reduce((sum, term) => sum + (title.includes(term) ? 8 : 0), 0)
    const snippetScore = terms.reduce((sum, term) => sum + (snippet.includes(term) ? 3 : 0), 0)
    const exactQueryScore = title.includes(query.toLocaleLowerCase().trim()) ? 18 : 0
    const rankBonus = Math.max(0, 6 - (result.sourceRank ?? index) * 0.35)
    const spamPenalty = /(?:免费下载|破解版|无限金币|点击进入|全网最全|合集下载)/.test(
      `${title}\n${snippet}`
    )
      ? 12
      : 0
    const score =
      exactTitle +
      snippetScore +
      exactQueryScore +
      coverage * 24 +
      rankBonus +
      sourceModeScore(normalizedUrl, mode) -
      spamPenalty
    if (terms.length >= 3 && coverage < 0.25 && exactTitle === 0) return []
    return [{ ...result, url: normalizedUrl, score }]
  })
  const seenUrls = new Set<string>()
  const seenTitles = new Set<string>()
  const domainCounts = new Map<string, number>()
  return scored
    .sort((left, right) => right.score - left.score)
    .filter((result) => {
      const titleKey = result.title.toLocaleLowerCase().replace(/\s+/g, '').slice(0, 120)
      if (seenUrls.has(result.url) || (titleKey && seenTitles.has(titleKey))) return false
      const hostname = new URL(result.url).hostname.toLocaleLowerCase()
      const count = domainCounts.get(hostname) ?? 0
      if (count >= 2) return false
      seenUrls.add(result.url)
      if (titleKey) seenTitles.add(titleKey)
      domainCounts.set(hostname, count + 1)
      return true
    })
    .slice(0, limit)
    .map(({ score: _score, ...result }) => result)
}

export function webSourceKind(value: string): string {
  try {
    const hostname = new URL(value).hostname.toLocaleLowerCase()
    if (
      hostname.includes('baike.baidu.com') ||
      hostname.includes('wikipedia.org') ||
      hostname.includes('britannica.com')
    ) {
      return '百科'
    }
    if (
      hostname.includes('reddit.com') ||
      hostname.includes('zhihu.com') ||
      hostname.includes('quora.com')
    ) {
      return '社区讨论'
    }
    if (
      hostname.includes('gov.') ||
      hostname.endsWith('.gov') ||
      hostname.includes('edu.') ||
      hostname.endsWith('.edu')
    ) {
      return '机构来源'
    }
    return '独立网页'
  } catch {
    return '网页'
  }
}

function htmlAttribute(tag: string, name: string): string {
  const match = tag.match(new RegExp(`${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'))
  return decodeHtml(match?.[1] ?? match?.[2] ?? match?.[3] ?? '').trim()
}

function extractMetaDescription(html: string): string {
  for (const tag of html.match(/<meta\b[^>]*>/gi) ?? []) {
    const name = htmlAttribute(tag, 'name').toLocaleLowerCase()
    const property = htmlAttribute(tag, 'property').toLocaleLowerCase()
    if (
      ['description', 'og:description', 'twitter:description'].includes(name) ||
      ['description', 'og:description', 'twitter:description'].includes(property)
    ) {
      const content = htmlAttribute(tag, 'content')
      if (content) return content
    }
  }
  return ''
}

function htmlDocumentToText(html: string): string {
  const cleaned = stripHtmlNoise(html)
  const candidates: string[] = []
  for (const pattern of [
    /<(article|main)[^>]*>[\s\S]*?<\/\1>/gi,
    /<section[^>]*(?:id|class)\s*=\s*["'][^"']*(?:content|article|post|entry|lemma|markdown|body|main|wiki)[^"']*["'][^>]*>[\s\S]*?<\/section>/gi,
    /<div[^>]*(?:id|class)\s*=\s*["'][^"']*(?:content|article|post|entry|lemma|markdown|body|main|wiki)[^"']*["'][^>]*>[\s\S]*?<\/div>/gi
  ]) {
    for (const match of cleaned.match(pattern) ?? []) {
      const textContent = htmlToText(match)
      if (textContent.length >= 120) candidates.push(textContent)
    }
  }
  const description = extractMetaDescription(html)
  const fallback = htmlToText(cleaned)
  const best = candidates.sort((left, right) => right.length - left.length)[0] ?? fallback
  return [description, best]
    .map((item) => item.trim())
    .filter((item, index, all) => item && all.findIndex((other) => other.includes(item)) === index)
    .join('\n\n')
    .trim()
}

function normalizeWebHosts(hosts: string[]): string[] {
  return [
    ...new Set(
      hosts
        .map((host) => host.trim().toLocaleLowerCase().replace(/^www\./, ''))
        .filter(Boolean)
    )
  ]
}

function webHostAllowed(urlValue: string, allowedHosts: string[]): boolean {
  if (!allowedHosts.length) return true
  try {
    const hostname = new URL(urlValue).hostname.toLocaleLowerCase().replace(/^www\./, '')
    return allowedHosts.some((host) => hostname === host || hostname.endsWith(`.${host}`))
  } catch {
    return false
  }
}

function assertWebHostAllowed(urlValue: string, allowedHosts: string[]): void {
  if (webHostAllowed(urlValue, allowedHosts)) return
  throw new Error(`用户已限定网页来源，只允许访问：${allowedHosts.join('、')}`)
}

export function requestedWebHosts(value: string): string[] {
  const hosts: string[] = []
  for (const match of value.matchAll(/https?:\/\/[^\s<>"']+/gi)) {
    try {
      hosts.push(new URL(match[0]).hostname)
    } catch {
      // Ignore malformed user-provided URLs.
    }
  }
  for (const match of value.matchAll(/\bsite:([a-z0-9.-]+\.[a-z]{2,})\b/gi)) {
    hosts.push(match[1])
  }
  for (const match of value.matchAll(
    /\b((?:[a-z0-9-]+\.)+(?:com|org|net|io|cn|tv|gg|dev|app|co|me))\b/gi
  )) {
    hosts.push(match[1])
  }
  const scopePrefix = '(?:只查|仅查|限定|指定|访问|打开|读取|抓取|从|在|搜索|查询|查找|看看|查看)'
  const scopeSuffix =
    '(?:官网|网站|站点|页面|链接|网址|商城|商店|社区|词条|条目|内容|仓库|视频|专栏|上|里|内|站内)'
  const namedSources: Array<{ aliases: string[]; hosts: string[] }> = [
    { aliases: ['\\bsteam\\b', '蒸汽平台'], hosts: ['steampowered.com', 'steamcommunity.com'] },
    { aliases: ['\\bgithub\\b'], hosts: ['github.com'] },
    { aliases: ['\\breddit\\b'], hosts: ['reddit.com'] },
    { aliases: ['\\bwikipedia\\b', '维基百科'], hosts: ['wikipedia.org'] },
    { aliases: ['百度百科'], hosts: ['baike.baidu.com'] },
    { aliases: ['知乎', '\\bzhihu\\b'], hosts: ['zhihu.com'] },
    { aliases: ['哔哩哔哩', '\\bbilibili\\b'], hosts: ['bilibili.com'] },
    { aliases: ['\\byoutube\\b', '油管'], hosts: ['youtube.com'] },
    { aliases: ['\\bepic\\b'], hosts: ['epicgames.com'] },
    { aliases: ['\\bitch\\.io\\b'], hosts: ['itch.io'] }
  ]
  for (const source of namedSources) {
    const alias = `(?:${source.aliases.join('|')})`
    const explicitScopePattern = new RegExp(
      `${scopePrefix}.{0,12}${alias}|${alias}.{0,12}${scopeSuffix}`,
      'i'
    )
    if (explicitScopePattern.test(value)) hosts.push(...source.hosts)
  }
  return normalizeWebHosts(hosts)
}

function errorMessage(error: unknown): string {
  if (!(error instanceof Error)) return String(error)
  const cause = (error as Error & { cause?: unknown }).cause
  const causeMessage =
    cause instanceof Error
      ? cause.message
      : cause && typeof cause === 'object' && 'code' in cause
        ? String((cause as { code?: unknown }).code)
        : ''
  const raw = [error.message, causeMessage].filter(Boolean).join('；')
  if (/aborted|abort/i.test(raw)) return '请求已取消'
  if (/timeout|timed out|signal timed out/i.test(raw)) return '请求超时，可能是网络、代理或目标站响应过慢'
  if (/certificate|tls|ssl/i.test(raw)) return `TLS/证书握手失败：${raw}`
  if (/ENOTFOUND|EAI_AGAIN|DNS|getaddrinfo/i.test(raw)) return `DNS 解析失败：${raw}`
  if (/ECONNREFUSED|ECONNRESET|socket|network|fetch failed/i.test(raw)) {
    return `网络请求失败，可能是代理、防火墙、DNS 或搜索站拦截：${raw}`
  }
  return raw || error.name
}

function shortWebUrl(value: string): string {
  try {
    const url = new URL(value)
    const query = url.searchParams.get('q') || url.searchParams.get('srsearch') || ''
    return `${url.hostname}${url.pathname}${query ? `?q=${query.slice(0, 80)}` : ''}`
  } catch {
    return value.slice(0, 140)
  }
}

function formatWebSearchDiagnostics(
  query: string,
  allowedHosts: string[],
  probes: WebSearchProbe[],
  collectedCount: number,
  eligibleCount: number
): string {
  const failed = probes.filter((probe) => !probe.ok)
  const succeeded = probes.filter((probe) => probe.ok)
  const reason =
    collectedCount === 0
      ? '所有搜索入口均未返回候选结果'
      : allowedHosts.length && eligibleCount === 0
        ? '用户指定站点未命中可用候选'
        : '候选结果排序后为空'
  return [
    `网页搜索失败：${reason}`,
    `关键词：${query}`,
    allowedHosts.length ? `限定来源：${allowedHosts.join('、')}` : '',
    `网络通道：${lastResolvedWebProxy}`,
    `入口统计：成功 ${succeeded.length}/${probes.length}，失败 ${failed.length}/${probes.length}，候选 ${collectedCount}，可用候选 ${eligibleCount}`,
    '入口明细：',
    ...probes.map((probe, index) =>
      probe.ok
        ? `${index + 1}. ✅ ${probe.label} · ${probe.status} · ${probe.durationMs}ms · 结果 ${probe.count} · ${shortWebUrl(probe.url)}`
        : `${index + 1}. ❌ ${probe.label} · ${probe.durationMs}ms · ${probe.error} · ${shortWebUrl(probe.url)}`
    ),
    '建议：检查本机网络、代理、防火墙、DNS；或改用更精准关键词、直接提供目标网址。'
  ]
    .filter(Boolean)
    .join('\n')
}

function formatWebSearchEmptyResult(
  query: string,
  mode: WebSearchMode,
  probes: WebSearchProbe[],
  eligibleResults: WebSearchResult[]
): string {
  const succeeded = probes.filter((probe) => probe.ok)
  const failed = probes.filter((probe) => !probe.ok)
  return [
    `<web_search_empty query="${query.replace(/"/g, '&quot;')}" mode="${mode}">`,
    '搜索入口已经正常返回候选，但本地相关性排序未发现可作为证据的页面。此结果不属于网络故障或工具执行失败。',
    `入口状态：成功 ${succeeded.length}/${probes.length}，失败 ${failed.length}/${probes.length}，候选 ${eligibleResults.length}。`,
    '可能原因：查询同时混入互不相属的人物、作品或限定词；请拆成单一实体与单一事实重新搜索，禁止原样重复查询。',
    eligibleResults.length
      ? `被过滤候选预览：\n${eligibleResults
          .slice(0, 5)
          .map((item, index) => `${index + 1}. ${item.title}\n   ${item.url}`)
          .join('\n')}`
      : '',
    '</web_search_empty>'
  ]
    .filter(Boolean)
    .join('\n')
}

async function runSearchEndpoint(
  endpoint: WebSearchEndpoint,
  limit: number,
  signal: AbortSignal
): Promise<WebSearchProbe> {
  const started = Date.now()
  try {
    const response = await fetchPublicPage(endpoint.url, signal)
    const status = response.status
    if (!response.ok) {
      const body = await readResponseText(response, 4096)
      const blocked =
        /(?:captcha|verify you are human|access denied|enable javascript|登录后继续|请完成验证|安全验证|访问过于频繁|人机验证|验证码)/i.test(
          body
        )
      throw new Error(
        blocked
          ? `搜索服务返回 ${status}，疑似验证码、登录墙或反爬页面`
          : `搜索服务返回 ${status} ${response.statusText}`
      )
    }
    const results = endpoint.parse(await readResponseText(response), limit)
    return {
      ok: true,
      label: endpoint.label,
      url: endpoint.url,
      status,
      durationMs: Date.now() - started,
      count: results.length,
      results
    }
  } catch (error) {
    return {
      ok: false,
      label: endpoint.label,
      url: endpoint.url,
      durationMs: Date.now() - started,
      error: errorMessage(error)
    }
  }
}

function normalizeSearchMode(
  value: unknown,
  query: string,
  allowedHosts: string[]
): WebSearchMode {
  if (allowedHosts.length) return 'site'
  const requested = text(value).trim().toLocaleLowerCase()
  if (requested === 'site') return 'general'
  if (['general', 'site', 'encyclopedia', 'community', 'news'].includes(requested)) {
    return requested as WebSearchMode
  }
  if (/(?:百科|词条|wikipedia|wiki)/i.test(query)) return 'encyclopedia'
  if (/(?:reddit|知乎|论坛|社区|讨论帖|用户评价)/i.test(query)) return 'community'
  if (/(?:最新|新闻|今日|今天|刚刚|近期|本周|本月|动态|进展)/i.test(query)) return 'news'
  return 'general'
}

function buildSearchEndpoints(
  query: string,
  mode: WebSearchMode,
  allowedHosts: string[],
  fallback = false
): WebSearchEndpoint[] {
  const siteScope = allowedHosts.map((host) => `site:${host}`).join(' OR ')
  const scopedQuery = siteScope
    ? `${query} (${siteScope})`
    : mode === 'community'
      ? `${query} (site:reddit.com OR site:zhihu.com)`
      : mode === 'news'
        ? `${query} 新闻`
        : query
  if (fallback) {
    return [
      {
        label: mode === 'site' ? 'Bing HTML 限定来源兜底' : 'Bing HTML 搜索兜底',
        url: `https://www.bing.com/search?q=${encodeURIComponent(scopedQuery)}&setlang=zh-hans`,
        parse: parseBingResults
      }
    ]
  }
  if (mode === 'encyclopedia') {
    const encyclopediaQuery = `${query} (site:baike.baidu.com OR site:wikipedia.org)`
    return [
      {
        label: '中文维基 API',
        url: `https://zh.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(query)}&format=json&origin=*`,
        parse: (value: string, max: number) =>
          parseWikipediaSearchResults(value, max, 'https://zh.wikipedia.org')
      },
      {
        label: '英文维基 API',
        url: `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(query)}&format=json&origin=*`,
        parse: (value: string, max: number) =>
          parseWikipediaSearchResults(value, max, 'https://en.wikipedia.org')
      },
      {
        label: 'Bing RSS 百科搜索',
        url: `https://www.bing.com/search?format=rss&q=${encodeURIComponent(encyclopediaQuery)}`,
        parse: parseBingRssResults
      }
    ]
  }
  if (mode === 'community') {
    const communityQuery = `${query} (site:reddit.com OR site:zhihu.com)`
    return [
      {
        label: 'Bing RSS 社区搜索',
        url: `https://www.bing.com/search?format=rss&q=${encodeURIComponent(communityQuery)}`,
        parse: parseBingRssResults
      },
      {
        label: 'DuckDuckGo HTML 社区搜索',
        url: `https://html.duckduckgo.com/html/?q=${encodeURIComponent(communityQuery)}&kl=cn-zh`,
        parse: parseDuckResults
      }
    ]
  }
  if (mode === 'news') {
    return [
      {
        label: 'Bing News RSS',
        url: `https://www.bing.com/news/search?format=rss&q=${encodeURIComponent(query)}`,
        parse: parseBingRssResults
      },
      {
        label: 'DuckDuckGo HTML 最新信息搜索',
        url: `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}&kl=cn-zh`,
        parse: parseDuckResults
      }
    ]
  }
  return [
    {
      label: mode === 'site' ? 'Bing RSS 限定来源' : 'Bing RSS 常规搜索',
      url: `https://www.bing.com/search?format=rss&q=${encodeURIComponent(scopedQuery)}`,
      parse: parseBingRssResults
    },
    {
      label: mode === 'site' ? 'DuckDuckGo HTML 限定来源' : 'DuckDuckGo HTML 常规搜索',
      url: `https://html.duckduckgo.com/html/?q=${encodeURIComponent(scopedQuery)}&kl=cn-zh`,
      parse: parseDuckResults
    }
  ]
}

export async function searchPublicWeb(
  queryValue: string,
  maxResults: number,
  signal: AbortSignal,
  allowedHostsValue: string[] = [],
  modeValue: unknown = 'auto'
): Promise<string> {
  const query = queryValue.trim()
  if (!query) throw new Error('搜索关键词不能为空')
  const allowedHosts = normalizeWebHosts(allowedHostsValue)
  const mode = normalizeSearchMode(modeValue, query, allowedHosts)
  const limit = Math.max(3, Math.min(8, maxResults || 6))
  const cacheKey = JSON.stringify({ query: query.toLocaleLowerCase(), allowedHosts, mode, limit })
  const cached = cachedWebValue(webSearchCache, cacheKey)
  if (cached) return cached
  const endpoints = buildSearchEndpoints(query, mode, allowedHosts)
  const searched: WebSearchProbe[] = await Promise.all(
    endpoints.map((endpoint) => runSearchEndpoint(endpoint, limit, signal))
  )
  const blocklistFilter = filterBlockedSearchResults(
    searched.flatMap((result) => (result.ok ? result.results : []))
  )
  let collected = blocklistFilter.kept
  if (collected.length < Math.min(3, limit) && mode !== 'encyclopedia') {
    const fallback = await Promise.all(
      buildSearchEndpoints(query, mode, allowedHosts, true).map((endpoint) =>
        runSearchEndpoint(endpoint, limit, signal)
      )
    )
    searched.push(...fallback)
    collected = searched.flatMap((result) => (result.ok ? result.results : []))
  }
  collected = collected.map((item, index) => ({ ...item, sourceRank: index }))
  const eligibleResults = allowedHosts.length
    ? collected.filter((item) => webHostAllowed(item.url, allowedHosts))
    : collected
  const results = rankSearchResults(query, eligibleResults, limit, mode)
  if (!results.length) {
    const emptyResult = formatWebSearchEmptyResult(
      query,
      mode,
      searched,
      eligibleResults
    )
    storeWebValue(webSearchCache, cacheKey, emptyResult, 2 * 60 * 1000, 160)
    return emptyResult
  }
  const fetchedAt = new Date().toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai',
    hour12: false
  })
  const output = [
    `<web_search_results query="${query.replace(/"/g, '&quot;')}" mode="${mode}" fetched_at="${fetchedAt}">`,
    allowedHosts.length
      ? `搜索已在 ${fetchedAt} 通过实时 HTTP 完成，严格限定来源：${allowedHosts.join('、')}。以下仅为候选清单，不是页面正文。`
      : `搜索已在 ${fetchedAt} 通过实时 HTTP 完成，返回 ${results.length} 个排序后的候选。以下仅为候选清单，不是页面正文。`,
    blocklistFilter.excludedHosts.length
      ? `已提前排除历史不可访问站点：${blocklistFilter.excludedHosts.join('、')}。`
      : '',
    ...results.map(
      (item, index) =>
        `${index + 1}. ${item.title || '未提供标题'}\n   地址：${item.url}\n   来源类型：${webSourceKind(item.url)}${item.snippet ? `\n   摘要：${item.snippet.slice(0, 220)}` : ''}`
    ),
    '下一步：先根据标题与摘要判断相关性，再对真正需要核验的 1～3 条调用 fetch_webpage(url)，url 必须原样取自上方地址字段；摘要已能回答的问题无需抓页，无关候选直接忽略。'
  ]
    .filter(Boolean)
    .join('\n\n') + '\n</web_search_results>'
  storeWebValue(webSearchCache, cacheKey, output, 10 * 60 * 1000, 120)
  return output
}

async function parsePublicWebpageResponse(
  response: Response,
  requestedUrl: string,
  maxCharsValue: number,
  displayUrl?: string
): Promise<string> {
  const maxChars = Math.max(2000, Math.min(30000, maxCharsValue || 18000))
  const contentType = response.headers.get('content-type') ?? ''
  const normalizedContentType = contentType.toLocaleLowerCase()
  if (isPdfWebResponse(response, requestedUrl)) {
    if (!response.ok) throw new Error(`PDF 返回 ${response.status} ${response.statusText}`)
    const record = await cachePdfResponse(response, requestedUrl)
    return formatPaperCacheSummary(record)
  }
  if (
    contentType &&
    !normalizedContentType.includes('text/') &&
    !normalizedContentType.includes('html') &&
    !normalizedContentType.includes('json') &&
    !normalizedContentType.includes('xml')
  ) {
    throw new Error(`暂不支持此网页内容类型：${contentType}`)
  }
  const source = await readResponseText(response)
  if (!response.ok) {
    const blockedPagePattern =
      /(?:captcha|verify you are human|access denied|enable javascript|登录后继续|请完成验证|安全验证|访问过于频繁|人机验证|验证码)/i
    if (blockedPagePattern.test(source.slice(0, 2400))) {
      throw new Error(`网页返回 ${response.status}，疑似验证码、登录墙或反爬页面`)
    }
    throw new Error(`网页返回 ${response.status} ${response.statusText}`)
  }
  const htmlTitle = htmlToText(source.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '')
  const plainTitle = source.match(/^Title:\s*(.+)$/im)?.[1]?.trim() ?? ''
  const title = htmlTitle || plainTitle
  const isHtml =
    normalizedContentType.includes('html') || /<(?:!doctype\s+html|html|head|body)\b/i.test(source)
  const plainContent = source.match(/Markdown Content:\s*([\s\S]*)/i)?.[1]?.trim() ?? source.trim()
  const content = isHtml ? htmlDocumentToText(source) : plainContent
  const blockedPagePattern =
    /(?:captcha|verify you are human|access denied|enable javascript|登录后继续|请完成验证|安全验证|访问过于频繁|人机验证|验证码)/i
  if (blockedPagePattern.test(`${title}\n${content.slice(0, 1600)}`)) {
    throw new Error('网页返回验证码、登录墙或反爬页面，已拒绝作为有效来源')
  }
  // 首页/导航页即使能解析也没有证据价值；提示模型改用更具体的关键词搜索。
  const requestedPath = new URL(requestedUrl).pathname.replace(/\/+$/, '')
  if (requestedPath.length <= 1 && content.length < 800) {
    throw new Error(
      '该地址是站点首页或入口页，正文只有导航内容，不含可核验信息。请改用 search_web 搜索带具体主题词的页面（如“site:域名 主题词”）。'
    )
  }
  const readable = content || title
  if (readable.length < 60) {
    throw new Error('网页正文过短或依赖脚本渲染，解析失败')
  }
  const finalUrl = displayUrl || response.url || requestedUrl
  return `标题：${title || '未提供标题'}\n地址：${finalUrl}\n来源类型：${webSourceKind(finalUrl)}\n解析字符数：${readable.length}\n\n正文：\n${readable.slice(0, maxChars)}${
    readable.length > maxChars ? '\n\n[正文已截断]' : ''
  }`
}

async function renderPublicWebpageLocally(
  url: string,
  maxCharsValue: number,
  signal: AbortSignal
): Promise<string> {
  const renderer = new BrowserWindow({
    show: false,
    width: 1024,
    height: 768,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  })
  renderer.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  let timeout: ReturnType<typeof setTimeout> | null = null
  let abortListener: (() => void) | null = null
  const abortPromise = new Promise<never>((_resolve, reject) => {
    abortListener = (): void => reject(new Error('请求已取消'))
    if (signal.aborted) abortListener()
    else signal.addEventListener('abort', abortListener, { once: true })
  })
  try {
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timeout = setTimeout(() => reject(new Error('本地渲染网页超时')), 20000)
    })
    await Promise.race([
      renderer.loadURL(url, {
        userAgent:
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126 Safari/537.36'
      }),
      timeoutPromise,
      abortPromise
    ])
    await new Promise((resolve) => setTimeout(resolve, 450))
    const finalUrl = renderer.webContents.getURL() || url
    assertPublicWebUrl(finalUrl)
    const html = await renderer.webContents.executeJavaScript(
      'document.documentElement ? document.documentElement.outerHTML : ""',
      true
    )
    const title = renderer.webContents.getTitle()
    const content = htmlDocumentToText(String(html))
    if (content.length < 60) throw new Error('本地渲染完成，但正文仍然过短')
    const maxChars = Math.max(2000, Math.min(30000, maxCharsValue || 18000))
    return `标题：${title || '未提供标题'}\n地址：${finalUrl}\n来源类型：${webSourceKind(finalUrl)}\n解析字符数：${content.length}\n\n正文：\n${content.slice(0, maxChars)}${
      content.length > maxChars ? '\n\n[正文已截断]' : ''
    }`
  } finally {
    if (timeout) clearTimeout(timeout)
    if (abortListener) signal.removeEventListener('abort', abortListener)
    if (!renderer.isDestroyed()) renderer.destroy()
  }
}

export async function fetchPublicWebpage(
  urlValue: string,
  maxCharsValue: number,
  signal: AbortSignal,
  titleHint = ''
): Promise<string> {
  const url = assertPublicWebUrl(urlValue.trim()).toString()
  await assertUrlNotBlocked(url)
  const cacheKey = `${url}\n${Math.max(2000, Math.min(30000, maxCharsValue || 18000))}`
  const cached = cachedWebValue(webPageCache, cacheKey)
  if (cached) return cached
  let directError: Error | null = null
  let directWasPdf = false
  try {
    const response = await fetchPublicPage(url, signal)
    directWasPdf = isPdfWebResponse(response, url)
    const content = directWasPdf
      ? formatPaperCacheSummary(await cachePdfResponse(response, url, titleHint))
      : await parsePublicWebpageResponse(response, url, maxCharsValue)
    storeWebValue(webPageCache, cacheKey, content, 30 * 60 * 1000, 240)
    recordWebSuccess(url)
    return content
  } catch (error) {
    if (signal.aborted) throw error
    directError = error instanceof Error ? error : new Error(String(error))
    recordWebFailure(url, directError.message)
    if (directWasPdf) throw directError
  }
  try {
    const content = await renderPublicWebpageLocally(url, maxCharsValue, signal)
    storeWebValue(webPageCache, cacheKey, content, 30 * 60 * 1000, 240)
    recordWebSuccess(url)
    return content
  } catch (error) {
    if (signal.aborted) throw error
    const fallbackError = error instanceof Error ? error.message : String(error)
    recordWebFailure(url, `${directError.message}；本地渲染解析失败：${fallbackError}`)
    throw new Error(`${directError.message}；本地渲染解析失败：${fallbackError}`)
  }
}

export async function fetchWebpageEvidence(
  urlValue: string,
  signal: AbortSignal,
  allowedHosts: string[] = []
): Promise<string> {
  const trimmed = urlValue.trim()
  assertWebHostAllowed(trimmed, allowedHosts)
  const content = await fetchPublicWebpage(trimmed, 14000, signal)
  // 重定向后的最终地址也必须落在用户限定域名内。
  const finalUrl = content.match(/^地址：(.+)$/m)?.[1]?.trim()
  if (finalUrl) assertWebHostAllowed(finalUrl, allowedHosts)
  return content
}

export function isWebTool(name: string): boolean {
  return name === 'search_web' || name === 'fetch_webpage'
}

export function webToolFailed(result: string): boolean {
  return /^(?:网页工具执行失败|工具执行失败|网页相关性校验失败)/.test(result.trim())
}

export function webSearchReturnedNoEvidence(result: string): boolean {
  return result.trimStart().startsWith('<web_search_empty ')
}

export function webInfrastructureFailed(result: string): boolean {
  return (
    webToolFailed(result) &&
    /(?:ENOTFOUND|EAI_AGAIN|getaddrinfo|DNS 解析失败|ECONNREFUSED|代理连接失败|所有搜索入口均未返回候选结果[\s\S]{0,1200}成功 0\/\d+)/i.test(
      result
    )
  )
}

export function toolResultPreview(result: string): string {
  return result
}
