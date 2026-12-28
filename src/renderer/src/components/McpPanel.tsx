import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  AlertCircle,
  ChevronDown,
  ChevronRight,
  Pencil,
  Play,
  Plug,
  Plus,
  Power,
  PowerOff,
  RefreshCw,
  Trash2,
  X
} from 'lucide-react'
import type {
  McpServerConfig,
  McpServerSnapshot,
  McpTransportKind
} from '../../../shared/types'

type McpPanelProps = {
  /** 浮层模式下的关闭回调；embedded 模式不需要。 */
  onClose?: () => void
  /** 嵌入设置弹框：渲染为 .settings-group，不带浮层头部与关闭钮。 */
  embedded?: boolean
}

type McpDraft = {
  id?: string
  name: string
  transport: McpTransportKind
  command: string
  args: string
  env: string
  url: string
  headers: string
  enabled: boolean
  autoConnect: boolean
}

const emptyDraft = (): McpDraft => ({
  name: '',
  transport: 'stdio',
  command: '',
  args: '',
  env: '',
  url: '',
  headers: '',
  enabled: true,
  autoConnect: true
})

const draftFromConfig = (config: McpServerConfig): McpDraft => ({
  id: config.id,
  name: config.name,
  transport: config.transport,
  command: config.command ?? '',
  args: (config.args ?? []).join(' '),
  env: Object.entries(config.env ?? {})
    .map(([key, value]) => `${key}=${value}`)
    .join('\n'),
  url: config.url ?? '',
  headers: Object.entries(config.headers ?? {})
    .map(([key, value]) => `${key}=${value}`)
    .join('\n'),
  enabled: config.enabled,
  autoConnect: config.autoConnect
})

/** 每行 KEY=VALUE 解析成对象；忽略空行与无 = 的行。 */
const parseKeyValueLines = (text: string): Record<string, string> => {
  const result: Record<string, string> = {}
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const index = trimmed.indexOf('=')
    if (index <= 0) continue
    result[trimmed.slice(0, index).trim()] = trimmed.slice(index + 1).trim()
  }
  return result
}

/** 参数按空白分隔。 */
const parseArgs = (text: string): string[] =>
  text
    .split(/\s+/)
    .map((part) => part.trim())
    .filter(Boolean)

const statusLabel = (
  state: McpServerSnapshot['statuses'][string] | undefined,
  toolCount: number
): string => {
  if (!state) return '未连接'
  switch (state.state) {
    case 'connected':
      return `已连接 · ${state.toolCount ?? toolCount} 个工具`
    case 'connecting':
      return '连接中…'
    case 'error':
      return '错误'
    default:
      return '未连接'
  }
}

const statusColor = (state: McpServerSnapshot['statuses'][string] | undefined): string => {
  if (!state) return '#596477'
  switch (state.state) {
    case 'connected':
      return '#48cf89'
    case 'connecting':
      return '#e8b34b'
    case 'error':
      return '#ef6a78'
    default:
      return '#596477'
  }
}

export default function McpPanel({ onClose, embedded = false }: McpPanelProps): React.JSX.Element {
  const [snapshot, setSnapshot] = useState<McpServerSnapshot | null>(null)
  const [showForm, setShowForm] = useState(false)
  const [draft, setDraft] = useState<McpDraft>(emptyDraft)
  const [expandedServers, setExpandedServers] = useState<Set<string>>(new Set())
  const [expandedTools, setExpandedTools] = useState<Set<string>>(new Set())
  const [toolArgs, setToolArgs] = useState<Record<string, string>>({})
  const [toolResults, setToolResults] = useState<Record<string, string>>({})
  const [notice, setNotice] = useState<string | null>(null)

  const refresh = useCallback(async (): Promise<void> => {
    try {
      setSnapshot(await window.localAgent.mcp.list())
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error))
    }
  }, [])

  useEffect(() => {
    void refresh()
    return window.localAgent.mcp.onStatus((next) => setSnapshot(next))
  }, [refresh])

  const toolsByServer = useMemo(() => {
    const map = new Map<string, McpServerSnapshot['tools']>()
    for (const tool of snapshot?.tools ?? []) {
      const list = map.get(tool.serverId) ?? []
      list.push(tool)
      map.set(tool.serverId, list)
    }
    return map
  }, [snapshot])

  const toggleSet = (
    setter: React.Dispatch<React.SetStateAction<Set<string>>>,
    key: string
  ): void => {
    setter((current) => {
      const next = new Set(current)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const openCreateForm = (): void => {
    setDraft(emptyDraft())
    setShowForm(true)
  }

  const openEditForm = (config: McpServerConfig): void => {
    setDraft(draftFromConfig(config))
    setShowForm(true)
  }

  const saveDraft = async (): Promise<void> => {
    const name = draft.name.trim()
    if (!name) {
      setNotice('请填写服务名称')
      return
    }
    if (draft.transport === 'stdio' && !draft.command.trim()) {
      setNotice('stdio 服务需要填写启动命令')
      return
    }
    if (draft.transport === 'http' && !draft.url.trim()) {
      setNotice('http 服务需要填写 URL')
      return
    }
    const config: Omit<McpServerConfig, 'id'> & { id?: string } = {
      id: draft.id,
      name,
      transport: draft.transport,
      command: draft.transport === 'stdio' ? draft.command.trim() : undefined,
      args: draft.transport === 'stdio' ? parseArgs(draft.args) : undefined,
      env: draft.transport === 'stdio' ? parseKeyValueLines(draft.env) : undefined,
      url: draft.transport === 'http' ? draft.url.trim() : undefined,
      headers: draft.transport === 'http' ? parseKeyValueLines(draft.headers) : undefined,
      enabled: draft.enabled,
      autoConnect: draft.autoConnect
    }
    try {
      const saved = await window.localAgent.mcp.save(config)
      setShowForm(false)
      setNotice(`已保存「${saved.name}」`)
      await refresh()
      if (saved.enabled && saved.autoConnect) {
        await window.localAgent.mcp.connect(saved.id)
      }
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error))
    }
  }

  const deleteServer = async (id: string, name: string): Promise<void> => {
    try {
      await window.localAgent.mcp.delete(id)
      setNotice(`已删除「${name}」`)
      await refresh()
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error))
    }
  }

  const runServerAction = async (
    action: 'connect' | 'disconnect' | 'restart',
    id: string
  ): Promise<void> => {
    try {
      if (action === 'connect') await window.localAgent.mcp.connect(id)
      else if (action === 'disconnect') await window.localAgent.mcp.disconnect(id)
      else await window.localAgent.mcp.restart(id)
      await refresh()
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error))
    }
  }

  const toggleEnabled = async (config: McpServerConfig): Promise<void> => {
    try {
      await window.localAgent.mcp.save({ ...config, enabled: !config.enabled })
      await refresh()
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error))
    }
  }

  const callTool = async (namespacedName: string): Promise<void> => {
    const raw = toolArgs[namespacedName] ?? '{}'
    let args: Record<string, unknown>
    try {
      const parsed: unknown = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        setToolResults((current) => ({
          ...current,
          [namespacedName]: '参数必须是 JSON 对象'
        }))
        return
      }
      args = parsed as Record<string, unknown>
    } catch (error) {
      setToolResults((current) => ({
        ...current,
        [namespacedName]: `JSON 解析失败：${error instanceof Error ? error.message : String(error)}`
      }))
      return
    }
    setToolResults((current) => ({ ...current, [namespacedName]: '调用中…' }))
    try {
      const result = await window.localAgent.mcp.call(namespacedName, args)
      setToolResults((current) => ({ ...current, [namespacedName]: result }))
    } catch (error) {
      setToolResults((current) => ({
        ...current,
        [namespacedName]: error instanceof Error ? error.message : String(error)
      }))
    }
  }

  const configs = snapshot?.configs ?? []

  // 主体（提示条 + 添加/编辑表单 + 空态 + 服务卡片）在浮层与设置弹框两种模式共用。
  const body = (
    <>
      {notice && (
        <div className="test-result">
          <AlertCircle size={13} />
          <span style={{ flex: 1 }}>{notice}</span>
          <button
            className="ghost-button"
            style={{ minHeight: 18, padding: 0 }}
            onClick={() => setNotice(null)}
          >
            <X size={12} />
          </button>
        </div>
      )}

      {showForm && (
        <div className="mcp-form">
          <h3>{draft.id ? '编辑服务' : '添加 MCP 服务'}</h3>
          <label className="field-label">
            名称
            <input
              value={draft.name}
              onChange={(event) => setDraft((current) => ({ ...current, name: event.target.value }))}
              placeholder="例如 blender-mcp"
            />
          </label>
          <label className="field-label">
            传输方式
            <select
              value={draft.transport}
              onChange={(event) =>
                setDraft((current) => ({
                  ...current,
                  transport: event.target.value as McpTransportKind
                }))
              }
            >
              <option value="stdio">stdio（本地进程）</option>
              <option value="http">http（Streamable HTTP）</option>
            </select>
          </label>
          {draft.transport === 'stdio' ? (
            <>
              <label className="field-label">
                启动命令
                <input
                  value={draft.command}
                  onChange={(event) => setDraft((current) => ({ ...current, command: event.target.value }))}
                  placeholder="例如 blender-mcp 或 npx"
                />
              </label>
              <label className="field-label">
                参数（空格分隔）
                <input
                  value={draft.args}
                  onChange={(event) => setDraft((current) => ({ ...current, args: event.target.value }))}
                  placeholder="例如 --flag value"
                />
              </label>
              <label className="field-label">
                环境变量（每行 KEY=VALUE）
                <textarea
                  rows={3}
                  value={draft.env}
                  onChange={(event) => setDraft((current) => ({ ...current, env: event.target.value }))}
                />
              </label>
            </>
          ) : (
            <>
              <label className="field-label">
                URL
                <input
                  value={draft.url}
                  onChange={(event) => setDraft((current) => ({ ...current, url: event.target.value }))}
                  placeholder="http://localhost:8765/mcp"
                />
              </label>
              <label className="field-label">
                请求头（每行 KEY=VALUE）
                <textarea
                  rows={3}
                  value={draft.headers}
                  onChange={(event) => setDraft((current) => ({ ...current, headers: event.target.value }))}
                />
              </label>
            </>
          )}
          <label className="field-label" style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
            <input
              type="checkbox"
              style={{ width: 14, height: 14 }}
              checked={draft.enabled}
              onChange={(event) => setDraft((current) => ({ ...current, enabled: event.target.checked }))}
            />
            启用
          </label>
          <label className="field-label" style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
            <input
              type="checkbox"
              style={{ width: 14, height: 14 }}
              checked={draft.autoConnect}
              onChange={(event) => setDraft((current) => ({ ...current, autoConnect: event.target.checked }))}
            />
            启动时自动连接
          </label>
          <div className="form-actions">
            <button className="secondary-button" onClick={() => setShowForm(false)}>
              取消
            </button>
            <button className="primary-button" onClick={() => void saveDraft()}>
              保存
            </button>
          </div>
        </div>
      )}

      {configs.length === 0 && !showForm && (
        <div className="small-empty">
          <Plug size={22} />
          <p style={{ margin: '8px 0 0', fontSize: 11 }}>还没有 MCP 服务，点击「添加服务」开始。</p>
        </div>
      )}

      <div className="mcp-server-grid">
      {configs.map((config) => {
        const status = snapshot?.statuses[config.id]
        const serverTools = toolsByServer.get(config.id) ?? []
        const expanded = expandedServers.has(config.id)
        const summary =
          config.transport === 'stdio'
            ? [config.command, ...(config.args ?? [])].filter(Boolean).join(' ')
            : config.url
        return (
          <div className="mcp-server-card" key={config.id}>
            <div className="mcp-server-head">
              <button
                className="mcp-server-name"
                style={{
                  border: 0,
                  background: 'transparent',
                  cursor: 'pointer',
                  color: 'inherit',
                  padding: 0,
                  textAlign: 'left'
                }}
                onClick={() => toggleSet(setExpandedServers, config.id)}
              >
                {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                <div>
                  <strong style={{ fontSize: 12, color: '#dce1e9' }}>{config.name}</strong>
                  <small>{summary || config.transport}</small>
                </div>
              </button>
            </div>
            <div className="server-summary">
              <span style={{ color: statusColor(status) }}>
                ● {statusLabel(status, serverTools.length)}
              </span>
              <span>{config.transport}</span>
              {!config.enabled && <span>已停用</span>}
              {config.autoConnect && config.enabled && <span>自动连接</span>}
              <div className="server-actions">
                <button
                  className="icon-button"
                  title={status?.state === 'connected' ? '断开' : '连接'}
                  onClick={() =>
                    void runServerAction(
                      status?.state === 'connected' ? 'disconnect' : 'connect',
                      config.id
                    )
                  }
                >
                  {status?.state === 'connected' ? <PowerOff size={14} /> : <Power size={14} />}
                </button>
                <button
                  className="icon-button"
                  title="重启"
                  onClick={() => void runServerAction('restart', config.id)}
                >
                  <RefreshCw size={14} />
                </button>
                <button
                  className="icon-button"
                  title={config.enabled ? '停用' : '启用'}
                  onClick={() => void toggleEnabled(config)}
                >
                  <Plug size={14} style={{ opacity: config.enabled ? 1 : 0.4 }} />
                </button>
                <button className="icon-button" title="编辑" onClick={() => openEditForm(config)}>
                  <Pencil size={13} />
                </button>
                <button
                  className="icon-button"
                  title="删除"
                  onClick={() => void deleteServer(config.id, config.name)}
                >
                  <Trash2 size={13} />
                </button>
              </div>
            </div>
            {status?.error && (
              <div className="server-error" style={{ color: '#ef6a78' }}>
                <AlertCircle size={12} />
                <span>{status.error}</span>
              </div>
            )}
            {expanded && serverTools.length === 0 && (
              <div className="server-summary">连接后显示工具列表。</div>
            )}
            {expanded &&
              serverTools.map((tool) => {
                const toolExpanded = expandedTools.has(tool.namespacedName)
                return (
                  <div className="mcp-tool" key={tool.namespacedName}>
                    <button
                      className="mcp-tool-title"
                      onClick={() => toggleSet(setExpandedTools, tool.namespacedName)}
                    >
                      {toolExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                      <span style={{ fontSize: 11 }}>{tool.name}</span>
                    </button>
                    {toolExpanded && (
                      <div className="mcp-tool-body">
                        {tool.description && <p>{tool.description}</p>}
                        <textarea
                          rows={3}
                          value={toolArgs[tool.namespacedName] ?? '{}'}
                          onChange={(event) =>
                            setToolArgs((current) => ({
                              ...current,
                              [tool.namespacedName]: event.target.value
                            }))
                          }
                          placeholder='{"参数": "JSON 对象"}'
                        />
                        <div style={{ display: 'flex', gap: 6 }}>
                          <button
                            className="secondary-button"
                            style={{ minHeight: 28 }}
                            onClick={() => void callTool(tool.namespacedName)}
                          >
                            <Play size={12} /> 调用测试
                          </button>
                        </div>
                        {toolResults[tool.namespacedName] !== undefined && (
                          <div className="mcp-result">
                            <div className="result-title">调用结果</div>
                            <pre>{toolResults[tool.namespacedName]}</pre>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )
              })}
          </div>
        )
      })}
      </div>
    </>
  )

  if (embedded) {
    return (
      <div className="settings-group">
        <div className="settings-title-row">
          <div>
            <h3>
              <Plug size={15} className="accent-icon" /> MCP 服务
            </h3>
            <p>通过 Model Context Protocol 接入外部工具服务；已连接服务的工具会自动注入 Agent 使用。</p>
          </div>
          <div className="header-actions">
            <button className="icon-button" onClick={openCreateForm} title="添加服务">
              <Plus size={15} />
            </button>
          </div>
        </div>
        {body}
      </div>
    )
  }

  return (
    <section className="mcp-content" style={{ height: '100%', overflowY: 'auto' }}>
      <div
        className="mcp-form"
        style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}
      >
        <h3 style={{ margin: 0, color: '#dce1e9', fontSize: 12 }}>MCP 服务</h3>
        <div style={{ display: 'flex', gap: 6 }}>
          <button className="icon-button" style={{ minHeight: 28 }} onClick={openCreateForm} title="添加服务">
            <Plus size={15} />
          </button>
          {onClose && (
            <button className="ghost-button" style={{ minHeight: 28 }} onClick={onClose} title="关闭">
              <X size={14} />
            </button>
          )}
        </div>
      </div>
      {body}
    </section>
  )
}
