import { app } from 'electron'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { ToolParameterSchema } from './models'

/**
 * MCP（Model Context Protocol）服务管理器。
 *
 * 职责：
 * - 持久化 MCP 服务配置（userData/mcp-servers.json）；
 * - 管理 stdio / Streamable HTTP 两种传输的连接生命周期（连接、断开、重启）；
 * - 连接成功后发现工具并做命名空间化（mcp__<服务>__<工具>），供 agent 注入；
 * - 按命名空间名路由工具调用，并把 MCP 结果格式化为文本。
 *
 * 状态变化通过 onStatusChange 推送给主进程，由 IPC 转发到渲染层。
 */

import type {
  McpServerConfig,
  McpServerSnapshot,
  McpServerState,
  McpServerStatus,
  McpToolInfo,
  McpTransportKind
} from '../shared/types'

// 类型定义统一放在 shared/types，这里重新导出方便主进程内部引用。
export type {
  McpServerConfig,
  McpServerSnapshot,
  McpServerState,
  McpServerStatus,
  McpToolInfo,
  McpTransportKind
}

type Connection = {
  client?: Client
  tools: McpToolInfo[]
  status: McpServerStatus
}

const CONNECT_TIMEOUT_MS = 30_000

/** 把服务名 / 工具名压成 OpenAI 工具名允许的安全片段。 */
function sanitizeNamePart(value: string): string {
  const cleaned = value
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .replace(/_{2,}/g, '_')
    .replace(/^_+|_+$/g, '')
  return cleaned.slice(0, 40) || 'tool'
}

/** 把 MCP callTool 结果拼成给模型/用户看的文本。 */
function formatMcpToolResult(result: { content?: unknown; isError?: boolean }): string {
  const parts: string[] = []
  const content = Array.isArray(result.content) ? result.content : []
  for (const item of content) {
    if (item && typeof item === 'object' && 'type' in item) {
      const entry = item as { type: string; text?: string; data?: string; mimeType?: string }
      if (entry.type === 'text') {
        parts.push(entry.text ?? '')
      } else if (entry.type === 'image') {
        const bytes = Math.round(((entry.data?.length ?? 0) * 3) / 4)
        parts.push(`[image ${entry.mimeType ?? 'image'} ~${Math.max(1, Math.round(bytes / 1024))}KB]`)
      } else if (entry.type === 'resource') {
        parts.push('[resource]')
      } else {
        parts.push(`[${entry.type}]`)
      }
    }
  }
  const text = parts.join('\n').trim()
  if (result.isError) return `MCP 工具返回错误：\n${text || '（无错误信息）'}`
  return text || '（空结果）'
}

/** 把 MCP 工具的 inputSchema 转成 Lyra 的 ToolParameterSchema（保留 type/properties/required）。 */
export function mcpSchemaToToolParameters(inputSchema: unknown): ToolParameterSchema {
  const schema = (inputSchema ?? {}) as Record<string, unknown>
  const parameters: ToolParameterSchema = { type: 'object' }
  if (Array.isArray(schema.required)) {
    parameters.required = schema.required.filter((item): item is string => typeof item === 'string')
  }
  if (schema.properties && typeof schema.properties === 'object') {
    parameters.properties = schema.properties as ToolParameterSchema['properties']
  }
  return parameters
}

class McpManager {
  private configs: McpServerConfig[] = []
  private connections = new Map<string, Connection>()
  private toolRegistry = new Map<string, { serverId: string; toolName: string }>()
  private statusListeners = new Set<(snapshot: McpServerSnapshot) => void>()
  private configPath = ''
  private initialized = false

  private async resolveConfigPath(): Promise<string> {
    if (!this.configPath) {
      this.configPath = path.join(app.getPath('userData'), 'mcp-servers.json')
    }
    return this.configPath
  }

  /** 加载配置并自动连接「启用 + 自动连接」的服务。应用启动时调用一次。 */
  async init(): Promise<void> {
    if (this.initialized) return
    this.initialized = true
    try {
      const file = await this.resolveConfigPath()
      const raw = await fs.readFile(file, 'utf8')
      const parsed = JSON.parse(raw) as unknown
      this.configs = Array.isArray(parsed)
        ? parsed.filter(
            (item): item is McpServerConfig =>
              Boolean(item && typeof item === 'object' && typeof (item as McpServerConfig).id === 'string')
          )
        : []
    } catch {
      this.configs = []
    }
    this.rebuildToolRegistry()
    this.emitStatus()
    for (const config of this.configs) {
      if (config.enabled && config.autoConnect) void this.connect(config.id)
    }
  }

  private async persist(): Promise<void> {
    const file = await this.resolveConfigPath()
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, JSON.stringify(this.configs, null, 2), 'utf8')
  }

  snapshot(): McpServerSnapshot {
    const statuses: Record<string, McpServerStatus> = {}
    for (const config of this.configs) {
      statuses[config.id] = this.connections.get(config.id)?.status ?? { state: 'disconnected' }
    }
    return {
      configs: this.configs.map((config) => ({ ...config })),
      statuses,
      tools: this.getAvailableTools()
    }
  }

  /** 当前「已启用且已连接」的服务所提供、可注入 agent 的工具。 */
  getAvailableTools(): McpToolInfo[] {
    const tools: McpToolInfo[] = []
    for (const config of this.configs) {
      if (!config.enabled) continue
      const connection = this.connections.get(config.id)
      if (!connection || connection.status.state !== 'connected') continue
      tools.push(...connection.tools)
    }
    return tools
  }

  private rebuildToolRegistry(): void {
    this.toolRegistry.clear()
    for (const config of this.configs) {
      const connection = this.connections.get(config.id)
      if (!connection) continue
      for (const tool of connection.tools) {
        this.toolRegistry.set(tool.namespacedName, { serverId: config.id, toolName: tool.name })
      }
    }
  }

  private buildNamespacedName(serverName: string, toolName: string, used: Set<string>): string {
    const base = `mcp__${sanitizeNamePart(serverName)}__${sanitizeNamePart(toolName)}`
    if (!used.has(base)) return base
    let index = 2
    while (used.has(`${base}__${index}`)) index += 1
    return `${base}__${index}`
  }

  /** 新增或更新服务配置；改动后自动重连。 */
  async saveServer(input: Omit<McpServerConfig, 'id'> & { id?: string }): Promise<McpServerConfig> {
    const name = input.name.trim() || '未命名服务'
    const transport: McpTransportKind = input.transport === 'http' ? 'http' : 'stdio'
    const config: McpServerConfig = {
      id:
        input.id?.trim() ||
        `mcp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      name,
      transport,
      command: transport === 'stdio' ? (input.command ?? '').trim() || undefined : undefined,
      args: transport === 'stdio' && input.args?.length ? input.args : undefined,
      env:
        transport === 'stdio' && input.env && Object.keys(input.env).length ? input.env : undefined,
      url: transport === 'http' ? (input.url ?? '').trim() || undefined : undefined,
      headers:
        transport === 'http' && input.headers && Object.keys(input.headers).length
          ? input.headers
          : undefined,
      enabled: input.enabled !== false,
      autoConnect: input.autoConnect !== false
    }
    if (transport === 'stdio' && !config.command) throw new Error('stdio 服务必须填写启动命令')
    if (transport === 'http' && !config.url) throw new Error('HTTP 服务必须填写 URL')
    const existingIndex = this.configs.findIndex((item) => item.id === config.id)
    if (existingIndex >= 0) {
      await this.disconnect(config.id)
      this.configs[existingIndex] = config
    } else {
      this.configs.push(config)
    }
    await this.persist()
    this.rebuildToolRegistry()
    this.emitStatus()
    if (config.enabled && config.autoConnect) void this.connect(config.id)
    return config
  }

  async deleteServer(id: string): Promise<void> {
    await this.disconnect(id)
    this.configs = this.configs.filter((item) => item.id !== id)
    await this.persist()
    this.rebuildToolRegistry()
    this.emitStatus()
  }

  async connect(id: string): Promise<void> {
    const config = this.configs.find((item) => item.id === id)
    if (!config) throw new Error(`未找到 MCP 服务：${id}`)
    const existing = this.connections.get(id)
    if (existing && (existing.status.state === 'connected' || existing.status.state === 'connecting')) {
      return
    }
    await this.disconnect(id)

    const status: McpServerStatus = { state: 'connecting' }
    this.connections.set(id, { tools: [], status })
    this.emitStatus()

    let client: Client | undefined
    try {
      client = new Client({ name: 'lyra', version: '1.0.0' })
      const transport =
        config.transport === 'http'
          ? new StreamableHTTPClientTransport(new URL(config.url ?? ''), {
              requestInit: config.headers ? { headers: config.headers } : undefined
            })
          : new StdioClientTransport({
              command: config.command ?? '',
              args: config.args ?? [],
              env: config.env,
              stderr: 'pipe'
            })
      const connectPromise = client.connect(transport)
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined
      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        timeoutHandle = setTimeout(
          () => reject(new Error('连接超时（30 秒）')),
          CONNECT_TIMEOUT_MS
        )
        timeoutHandle.unref?.()
      })
      try {
        await Promise.race([connectPromise, timeoutPromise])
      } finally {
        if (timeoutHandle) clearTimeout(timeoutHandle)
      }
      const listed = await client.listTools()
      const used = new Set(this.toolRegistry.keys())
      const tools: McpToolInfo[] = (listed.tools ?? []).map((tool) => {
        const namespacedName = this.buildNamespacedName(config.name, tool.name, used)
        used.add(namespacedName)
        return {
          serverId: config.id,
          serverName: config.name,
          namespacedName,
          name: tool.name,
          description: tool.description,
          inputSchema: (tool.inputSchema ?? {}) as Record<string, unknown>
        }
      })
      this.connections.set(id, {
        client,
        tools,
        status: { state: 'connected', toolCount: tools.length, connectedAt: Date.now() }
      })
      this.rebuildToolRegistry()
      this.emitStatus()
    } catch (error) {
      if (client) await client.close().catch(() => undefined)
      this.connections.set(id, {
        tools: [],
        status: {
          state: 'error',
          error: error instanceof Error ? error.message : String(error)
        }
      })
      this.rebuildToolRegistry()
      this.emitStatus()
    }
  }

  async disconnect(id: string): Promise<void> {
    const connection = this.connections.get(id)
    this.connections.delete(id)
    this.rebuildToolRegistry()
    if (connection?.client) {
      await connection.client.close().catch(() => undefined)
    }
    this.emitStatus()
  }

  async restart(id: string): Promise<void> {
    await this.disconnect(id)
    await this.connect(id)
  }

  /** 按命名空间名调用工具，返回格式化文本结果。 */
  async callTool(namespacedName: string, args: Record<string, unknown>): Promise<string> {
    const entry = this.toolRegistry.get(namespacedName)
    if (!entry) throw new Error(`未注册的 MCP 工具：${namespacedName}`)
    const connection = this.connections.get(entry.serverId)
    if (!connection || connection.status.state !== 'connected' || !connection.client) {
      throw new Error(`MCP 服务未连接：${namespacedName}`)
    }
    const tool = connection.tools.find((item) => item.name === entry.toolName)
    if (!tool) throw new Error(`未找到 MCP 工具：${entry.toolName}`)
    const result = await connection.client.callTool({ name: tool.name, arguments: args })
    return formatMcpToolResult(result as { content?: unknown; isError?: boolean })
  }

  onStatusChange(listener: (snapshot: McpServerSnapshot) => void): () => void {
    this.statusListeners.add(listener)
    return () => {
      this.statusListeners.delete(listener)
    }
  }

  private emitStatus(): void {
    const snapshot = this.snapshot()
    for (const listener of this.statusListeners) listener(snapshot)
  }

  async shutdown(): Promise<void> {
    for (const id of [...this.connections.keys()]) {
      const connection = this.connections.get(id)
      this.connections.delete(id)
      if (connection?.client) await connection.client.close().catch(() => undefined)
    }
    this.rebuildToolRegistry()
  }
}

export const mcpManager = new McpManager()