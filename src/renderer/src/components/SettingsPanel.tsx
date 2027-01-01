import { useEffect, useMemo, useRef, useState } from 'react'
import {
  BarChart3,
  Bot,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  FileInput,
  LoaderCircle,
  Pencil,
  Plus,
  RefreshCw,
  Rocket,
  Save,
  Trash2,
  Wrench,
  X
} from 'lucide-react'
import type {
  ComfyWorkflowInspection,
  ModelConfig,
  ModelOption,
  SkillDefinition,
  TokenUsageRecord
} from '../../../shared/types'
import { defaultModelParams, useAppStore } from '../store'
import { MacDatePicker } from './MacDatePicker'
import { MacSelect } from './MacSelect'
import McpPanel from './McpPanel'

const uid = (): string => crypto.randomUUID()

/** 小弹框里的模型配置草稿，仅用于自定义 OpenAI 兼容服务。 */
type ModelDialogDraft = {
  baseUrl: string
  model: string
  apiKey: string
  /** 上下文窗口草稿文本；留空 = 跟随服务端探测值。 */
  context: string
}

/** 编辑已有自定义模型的弹框草稿；connectionId 定位被编辑的配置。 */
type ModelEditDraft = ModelDialogDraft & {
  connectionId: string
}

type ModelRow = {
  key: string
  kind: 'local' | 'custom'
  name: string
  subtitle: string
  online: boolean
  active: boolean
  connectionId?: string
  option?: ModelOption
}

/** 「模型参数」滑条字段定义；key 对应 ModelSamplingParams 的字段名。 */
type ModelParamFieldDef = {
  key:
    | 'temperature'
    | 'topP'
    | 'topK'
    | 'repeatPenalty'
    | 'presencePenalty'
    | 'dryMultiplier'
    | 'dryBase'
    | 'dryAllowedLength'
    | 'dryPenaltyLastN'
  label: string
  min: number
  max: number
  step: number
  fallback: number
  hint: string
}

function formatTokens(value: number): string {
  const formatter = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 })
  if (value >= 100_000_000) return `${formatter.format(value / 100_000_000)}亿`
  if (value >= 10_000) return `${formatter.format(value / 10_000)}万`
  return value.toLocaleString()
}

/** 上下文窗口大小展示：500K / 1M 风格，与模型列表、下拉菜单口径一致。 */
function formatContextTokens(tokens: number): string {
  if (tokens >= 1_000_000) {
    const millions = tokens / 1_000_000
    return `${Number.isInteger(millions) ? millions : millions.toFixed(1)}M`
  }
  if (tokens >= 1_000) {
    const thousands = tokens / 1_000
    return `${Number.isInteger(thousands) ? thousands : thousands.toFixed(1)}K`
  }
  return String(tokens)
}

/** 解析上下文窗口输入：留空返回 undefined（跟随服务端）；非法或过小返回 null（报错）。 */
function parseContextInput(raw: string): number | undefined | null {
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  const parsed = Number(trimmed)
  if (!Number.isFinite(parsed) || parsed < 1024) return null
  return Math.trunc(parsed)
}

function TokenCalendar({
  records,
  onOpenDay
}: {
  records: TokenUsageRecord[]
  onOpenDay: (day: string) => void
}): React.JSX.Element {
  const [month, setMonth] = useState(() => {
    const today = new Date()
    return new Date(today.getFullYear(), today.getMonth(), 1)
  })
  const year = month.getFullYear()
  const monthIndex = month.getMonth()
  const days = new Date(year, monthIndex + 1, 0).getDate()
  const keyFor = (day: number): string =>
    `${year}-${String(monthIndex + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`
  const daily = new Map<string, TokenUsageRecord[]>()
  records.forEach((record) => {
    const date = new Date(record.timestamp)
    const key = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
    daily.set(key, [...(daily.get(key) ?? []), record])
  })
  // 逐日聚合输入/输出/调用：横向柱状图，每日总 Token 一横条。
  const dayStats = Array.from({ length: days }, (_, index) => {
    const items = daily.get(keyFor(index + 1)) ?? []
    return {
      input: items.reduce((sum, item) => sum + item.promptTokens, 0),
      output: items.reduce((sum, item) => sum + item.completionTokens, 0),
      total: items.reduce((sum, item) => sum + item.totalTokens, 0),
      calls: items.length
    }
  })
  const monthTotal = dayStats.reduce((sum, item) => sum + item.total, 0)
  const monthCalls = dayStats.reduce((sum, item) => sum + item.calls, 0)
  const maxDaily = Math.max(1, ...dayStats.map((item) => item.total))
  const activeDays = dayStats.filter((item) => item.total > 0).length
  const dailyAverage = activeDays > 0 ? Math.round(monthTotal / activeDays) : 0

  return (
    <div className="token-calendar">
      <header>
        <button
          className="icon-button"
          onClick={() => setMonth(new Date(year, monthIndex - 1, 1))}
        >
          <ChevronLeft size={14} />
        </button>
        <div>
          <strong>
            {year} 年 {monthIndex + 1} 月
          </strong>
          <span>
            月累计 {formatTokens(monthTotal)} Token · {monthCalls} 次调用 · 日均{' '}
            {formatTokens(dailyAverage)}
          </span>
        </div>
        <button
          className="icon-button"
          onClick={() => setMonth(new Date(year, monthIndex + 1, 1))}
        >
          <ChevronRight size={14} />
        </button>
      </header>
      <div className="token-bar-chart">
        {dayStats.map((stat, index) => {
          const day = index + 1
          const key = keyFor(day)
          const ratio = stat.total / maxDaily
          return (
            <button
              key={key}
              className="token-bar-col"
              onDoubleClick={() => onOpenDay(key)}
              title={
                stat.total > 0
                  ? `${key}\n输入 ${formatTokens(stat.input)} · 输出 ${formatTokens(stat.output)}\n合计 ${formatTokens(stat.total)} Token · ${stat.calls} 次调用`
                  : `${key} · 无记录`
              }
            >
              {stat.total > 0 && (
                <span className="token-bar-value">{formatTokens(stat.total)}</span>
              )}
              <span
                className={`token-bar${stat.total > 0 ? '' : ' empty'}`}
                style={{
                  height: `${Math.max(2, Math.round(ratio * 110))}px`,
                  background:
                    stat.total > 0
                      ? `linear-gradient(180deg, hsl(212 92% ${Math.round(60 - ratio * 24)}%), hsl(212 92% ${Math.round(76 - ratio * 24)}%))`
                      : undefined
                }}
              />
              <span className="token-bar-day">{day}</span>
            </button>
          )
        })}
      </div>
    </div>
  )
}

type TokenChartRange = 'all' | 'day' | '30d' | 'month' | 'custom'

function localDateKey(value: Date): string {
  return `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, '0')}-${String(value.getDate()).padStart(2, '0')}`
}

function dateBoundary(value: string, endOfDay = false): number {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return endOfDay ? Number.MAX_SAFE_INTEGER : 0
  const [year, month, day] = value.split('-').map(Number)
  return endOfDay
    ? new Date(year, month - 1, day, 23, 59, 59, 999).getTime()
    : new Date(year, month - 1, day).getTime()
}

function TokenModelChartModal({
  records,
  initialDay,
  onClose
}: {
  records: TokenUsageRecord[]
  initialDay?: string
  onClose: () => void
}): React.JSX.Element {
  const [range, setRange] = useState<TokenChartRange>(initialDay ? 'day' : 'all')
  const today = new Date()
  const todayKey = localDateKey(today)
  const [selectedDay, setSelectedDay] = useState(initialDay || todayKey)
  const [rangeStart, setRangeStart] = useState(
    localDateKey(new Date(today.getFullYear(), today.getMonth(), 1))
  )
  const [rangeEnd, setRangeEnd] = useState(todayKey)
  const [selectedModelKey, setSelectedModelKey] = useState('')
  const [detailPage, setDetailPage] = useState(1)
  const summary = useMemo(() => {
    const now = new Date()
    let startAt = 0
    let endAt = Number.MAX_SAFE_INTEGER
    if (range === 'day') {
      startAt = dateBoundary(selectedDay)
      endAt = dateBoundary(selectedDay, true)
    } else if (range === '30d') {
      startAt = Date.now() - 30 * 24 * 60 * 60 * 1000
    } else if (range === 'month') {
      startAt = new Date(now.getFullYear(), now.getMonth(), 1).getTime()
    } else if (range === 'custom') {
      const first = dateBoundary(rangeStart)
      const last = dateBoundary(rangeEnd, true)
      startAt = Math.min(first, dateBoundary(rangeEnd))
      endAt = Math.max(dateBoundary(rangeStart, true), last)
    }
    const groups = new Map<
      string,
      {
        key: string
        model: string
        provider: string
        promptTokens: number
        cachedPromptTokens: number
        completionTokens: number
        totalTokens: number
        calls: number
        timedCompletionTokens: number
        generationDurationMs: number
        speedTimeMs: number
        speedTokens: number
        records: TokenUsageRecord[]
      }
    >()
    records
      .filter((record) => record.timestamp >= startAt && record.timestamp <= endAt)
      .forEach((record) => {
        const modelName = record.model?.trim() || '未命名模型'
        const key = `${record.provider}:${modelName}`
        const current = groups.get(key) ?? {
          key,
          model: modelName,
          provider: record.provider,
          promptTokens: 0,
          cachedPromptTokens: 0,
          completionTokens: 0,
          totalTokens: 0,
          calls: 0,
          timedCompletionTokens: 0,
          generationDurationMs: 0,
          speedTimeMs: 0,
          speedTokens: 0,
          records: []
        }
        current.promptTokens += record.promptTokens
        current.cachedPromptTokens += record.cachedPromptTokens ?? 0
        current.completionTokens += record.completionTokens
        current.totalTokens += record.totalTokens
        current.calls += 1
        current.records.push(record)
        if ((record.generationDurationMs ?? 0) > 0) {
          current.timedCompletionTokens += record.completionTokens
          current.generationDurationMs += record.generationDurationMs ?? 0
        }
        if ((record.tokensPerSecond ?? 0) > 0) {
          current.speedTimeMs += (record.completionTokens / (record.tokensPerSecond ?? 1)) * 1000
          current.speedTokens += record.completionTokens
        }
        groups.set(key, current)
      })
    const models = [...groups.values()].sort((left, right) => right.totalTokens - left.totalTokens)
    models.forEach((item) => item.records.sort((left, right) => right.timestamp - left.timestamp))
    return {
      models,
      promptTokens: models.reduce((sum, item) => sum + item.promptTokens, 0),
      cachedPromptTokens: models.reduce((sum, item) => sum + item.cachedPromptTokens, 0),
      completionTokens: models.reduce((sum, item) => sum + item.completionTokens, 0),
      totalTokens: models.reduce((sum, item) => sum + item.totalTokens, 0),
      calls: models.reduce((sum, item) => sum + item.calls, 0),
      maxTokens: Math.max(1, ...models.map((item) => item.totalTokens))
    }
  }, [range, rangeEnd, rangeStart, records, selectedDay])
  const selectedModel = summary.models.find((item) => item.key === selectedModelKey)
  const visibleSummary = selectedModel ?? summary
  useEffect(() => {
    setDetailPage(1)
  }, [range, rangeEnd, rangeStart, selectedDay])
  useEffect(() => {
    if (selectedModelKey && !summary.models.some((item) => item.key === selectedModelKey)) {
      setSelectedModelKey('')
    }
  }, [selectedModelKey, summary.models])
  const detailPageSize = 30
  const detailPageCount = selectedModel
    ? Math.max(1, Math.ceil(selectedModel.records.length / detailPageSize))
    : 1
  const detailRecords = selectedModel
    ? selectedModel.records.slice((detailPage - 1) * detailPageSize, detailPage * detailPageSize)
    : []
  const detailMaxTokens = Math.max(1, ...detailRecords.map((record) => record.totalTokens))

  return (
    <div className="token-chart-overlay" role="presentation" onMouseDown={onClose}>
      <section
        className="token-chart-modal"
        role="dialog"
        aria-modal="true"
        aria-label="模型 Token 统计"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <header className="token-chart-header">
          <div>
            <span className="eyebrow">用量分析</span>
            <h2>{selectedModel ? `${selectedModel.model} Token 图表` : '模型 Token 图表'}</h2>
          </div>
          <button className="icon-button" onClick={onClose} title="关闭图表">
            <X size={17} />
          </button>
        </header>

        <div className="token-chart-content">
          <div className="token-chart-toolbar">
            <div className="token-chart-ranges" role="group" aria-label="统计时间范围">
              {([
                ['all', '全部'],
                ['day', '指定日期'],
                ['30d', '近 30 天'],
                ['month', '本月'],
                ['custom', '日期区间']
              ] as const).map(([value, label]) => (
                <button
                  key={value}
                  className={range === value ? 'active' : ''}
                  onClick={() => setRange(value)}
                >
                  {label}
                </button>
              ))}
            </div>
            <div className="token-chart-legend">
              <span><i className="input" />输入</span>
              <span><i className="output" />输出</span>
            </div>
          </div>

          {range === 'day' && (
            <div className="token-chart-date-filter">
              <label>
                统计日期
                <MacDatePicker
                  value={selectedDay}
                  ariaLabel="统计日期"
                  onChange={(value) => setSelectedDay(value || todayKey)}
                />
              </label>
            </div>
          )}

          {range === 'custom' && (
            <div className="token-chart-date-filter range">
              <label>
                开始日期
                <MacDatePicker
                  value={rangeStart}
                  ariaLabel="开始日期"
                  onChange={(value) => setRangeStart(value || todayKey)}
                />
              </label>
              <span>至</span>
              <label>
                结束日期
                <MacDatePicker
                  value={rangeEnd}
                  ariaLabel="结束日期"
                  onChange={(value) => setRangeEnd(value || todayKey)}
                />
              </label>
            </div>
          )}

          <div className="token-chart-summary">
            <article><span>输入</span><strong>{formatTokens(visibleSummary.promptTokens)}</strong></article>
            <article><span>缓存命中</span><strong>{formatTokens(visibleSummary.cachedPromptTokens)}</strong></article>
            <article><span>输出</span><strong>{formatTokens(visibleSummary.completionTokens)}</strong></article>
            <article><span>合计</span><strong>{formatTokens(visibleSummary.totalTokens)}</strong></article>
            <article><span>调用</span><strong>{visibleSummary.calls.toLocaleString()}</strong></article>
            <article>
              <span>缓存命中率</span>
              <strong>
                {visibleSummary.promptTokens > 0
                  ? `${((visibleSummary.cachedPromptTokens / visibleSummary.promptTokens) * 100).toFixed(1)}%`
                  : '0%'}
              </strong>
            </article>
          </div>

          {summary.models.length === 0 ? (
            <div className="token-chart-empty">
              <BarChart3 size={28} />
              <span>当前范围还没有 Token 记录</span>
            </div>
          ) : selectedModel ? (
            <div className="token-call-detail">
              <header className="token-call-detail-header">
                <button
                  className="ghost-button"
                  onClick={() => {
                    setSelectedModelKey('')
                    setDetailPage(1)
                  }}
                >
                  <ChevronLeft size={13} /> 返回模型总览
                </button>
                <div>
                  <strong>{selectedModel.model}</strong>
                  <span>{selectedModel.records.length.toLocaleString()} 次调用</span>
                </div>
              </header>
              <div className="token-call-list">
                {detailRecords.map((record, index) => {
                  const inputWidth = (record.promptTokens / detailMaxTokens) * 100
                  const outputWidth = (record.completionTokens / detailMaxTokens) * 100
                  const speed =
                    record.tokensPerSecond ??
                    ((record.generationDurationMs ?? 0) > 0
                      ? record.completionTokens / ((record.generationDurationMs ?? 1) / 1000)
                      : 0)
                  return (
                    <article className="token-call-row" key={record.id}>
                      <div className="token-call-heading">
                        <div>
                          <b>#{(detailPage - 1) * detailPageSize + index + 1}</b>
                          <strong>{new Date(record.timestamp).toLocaleString('zh-CN')}</strong>
                          <span>{record.kind}</span>
                        </div>
                        <b>{formatTokens(record.totalTokens)} Token</b>
                      </div>
                      <div className="token-model-bar">
                        <i className="input" style={{ width: `${inputWidth}%` }} />
                        <i className="output" style={{ width: `${outputWidth}%` }} />
                      </div>
                      <div className="token-model-metrics">
                        <span>输入 {formatTokens(record.promptTokens)}</span>
                        <span>缓存 {formatTokens(record.cachedPromptTokens ?? 0)}</span>
                        <span>输出 {formatTokens(record.completionTokens)}</span>
                        <span>{speed > 0 ? `${speed.toFixed(2)} Tok/s` : '速度暂无'}</span>
                      </div>
                    </article>
                  )
                })}
              </div>
              {detailPageCount > 1 && (
                <footer className="token-call-pagination">
                  <button
                    className="icon-button"
                    disabled={detailPage <= 1}
                    onClick={() => setDetailPage((value) => Math.max(1, value - 1))}
                    title="上一页"
                  >
                    <ChevronLeft size={14} />
                  </button>
                  <span>{detailPage} / {detailPageCount}</span>
                  <button
                    className="icon-button"
                    disabled={detailPage >= detailPageCount}
                    onClick={() => setDetailPage((value) => Math.min(detailPageCount, value + 1))}
                    title="下一页"
                  >
                    <ChevronRight size={14} />
                  </button>
                </footer>
              )}
            </div>
          ) : (
            <div className="token-model-list">
              {summary.models.map((item) => {
                const inputWidth = (item.promptTokens / summary.maxTokens) * 100
                const outputWidth = (item.completionTokens / summary.maxTokens) * 100
                const speed =
                  item.speedTokens > 0
                    ? item.speedTokens / (item.speedTimeMs / 1000)
                    : 0
                return (
                  <article className="token-model-row" key={`${item.provider}:${item.model}`}>
                    <div className="token-model-heading">
                      <div>
                        <strong title={item.model}>{item.model}</strong>
                        <span>{item.provider}</span>
                      </div>
                      <b>{formatTokens(item.totalTokens)} Token</b>
                    </div>
                    <div className="token-model-bar" aria-label={`${item.model} Token 分布`}>
                      <i className="input" style={{ width: `${inputWidth}%` }} />
                      <i className="output" style={{ width: `${outputWidth}%` }} />
                    </div>
                    <div className="token-model-metrics">
                      <span>输入 {formatTokens(item.promptTokens)}</span>
                      <span>缓存 {formatTokens(item.cachedPromptTokens)}</span>
                      <span>输出 {formatTokens(item.completionTokens)}</span>
                      <span>{item.calls.toLocaleString()} 次</span>
                      <span>均次 {formatTokens(Math.round(item.totalTokens / item.calls))}</span>
                      {speed > 0 ? (
                        <span>{speed.toFixed(2)} Tok/s</span>
                      ) : (
                        <span title="历史记录未保存实测解码速度">速度暂无</span>
                      )}
                      <button
                        className="token-model-drilldown"
                        onClick={() => {
                          setSelectedModelKey(item.key)
                          setDetailPage(1)
                        }}
                      >
                        查看逐次调用
                      </button>
                    </div>
                  </article>
                )
              })}
            </div>
          )}
        </div>
      </section>
    </div>
  )
}

export function SettingsPanel({ onClose }: { onClose: () => void }): React.JSX.Element {
  const model = useAppStore((state) => state.model)
  const setModel = useAppStore((state) => state.setModel)
  const customModels = useAppStore((state) => state.customModels)
  const saveCustomModel = useAppStore((state) => state.saveCustomModel)
  const deleteCustomModel = useAppStore((state) => state.deleteCustomModel)
  const globalInstructions = useAppStore((state) => state.globalInstructions)
  const setGlobalInstructions = useAppStore((state) => state.setGlobalInstructions)
  const terminalShell = useAppStore((state) => state.terminalShell)
  const setTerminalShell = useAppStore((state) => state.setTerminalShell)
  const instructionsRef = useRef<HTMLTextAreaElement | null>(null)
  const messagePrefix = useAppStore((state) => state.messagePrefix)
  const setMessagePrefix = useAppStore((state) => state.setMessagePrefix)
  const modelParams = useAppStore((state) => state.modelParams)
  const setModelParams = useAppStore((state) => state.setModelParams)
  const skills = useAppStore((state) => state.skills)
  const tokenUsageRecords = useAppStore((state) => state.tokenUsageRecords)
  const setSkills = useAppStore((state) => state.setSkills)
  const [localModels, setLocalModels] = useState<ModelOption[]>([])
  const [discovering, setDiscovering] = useState(false)
  const [modelDialog, setModelDialog] = useState<ModelDialogDraft | null>(null)
  const [modelDialogResult, setModelDialogResult] = useState('')
  const [savingModel, setSavingModel] = useState(false)
  const [editingModel, setEditingModel] = useState<ModelEditDraft | null>(null)
  const [editingModelResult, setEditingModelResult] = useState('')
  const [savingEditingModel, setSavingEditingModel] = useState(false)
  const [editingSkill, setEditingSkill] = useState<SkillDefinition | null>(null)
  const [tokenChartOpen, setTokenChartOpen] = useState(false)
  const [tokenChartInitialDay, setTokenChartInitialDay] = useState('')
  const comfyBaseUrl = useAppStore((state) => state.comfyBaseUrl)
  const setComfyBaseUrl = useAppStore((state) => state.setComfyBaseUrl)
  const comfyWorkflows = useAppStore((state) => state.comfyWorkflows)
  const setComfyWorkflows = useAppStore((state) => state.setComfyWorkflows)
  const selectedComfyWorkflowId = useAppStore((state) => state.selectedComfyWorkflowId)
  const setSelectedComfyWorkflowId = useAppStore((state) => state.setSelectedComfyWorkflowId)
  const updateComfyWorkflow = useAppStore((state) => state.updateComfyWorkflow)
  const [discoveringWorkflows, setDiscoveringWorkflows] = useState(false)
  const [comfyNotice, setComfyNotice] = useState('')
  const [comfyInspection, setComfyInspection] = useState<ComfyWorkflowInspection | null>(null)

  const discover = async (): Promise<void> => {
    setDiscovering(true)
    try {
      setLocalModels(await window.localAgent.model.discover())
    } finally {
      setDiscovering(false)
    }
  }

  useEffect(() => {
    void discover()
    // 本地服务可能随时装卸模型，列表按固定节奏自动重扫，因此不再提供手动刷新按钮。
    const timer = window.setInterval(() => void discover(), 10000)
    return () => window.clearInterval(timer)
  }, [])

  // 全局指令输入框默认一行高，随内容自动撑开/收回。
  useEffect(() => {
    const node = instructionsRef.current
    if (!node) return
    node.style.height = 'auto'
    node.style.height = `${node.scrollHeight}px`
  }, [globalInstructions])

  // ── 图片生成（ComfyUI）：与图片模式共用同一套 store 字段。
  // generate_image 工具始终对 Chat/Agent 开放，选中工作流属于软件层配置。──
  const selectedComfyWorkflow =
    comfyWorkflows.find((workflow) => workflow.id === selectedComfyWorkflowId) ??
    comfyWorkflows[0]
  const selectedImageModel =
    selectedComfyWorkflow?.selectedModel || selectedComfyWorkflow?.defaultModel || ''
  const discoverComfyWorkflows = async (): Promise<void> => {
    setDiscoveringWorkflows(true)
    try {
      const discovered = await window.localAgent.comfy.discoverWorkflows()
      const savedByPath = new Map(
        comfyWorkflows.map((workflow) => [workflow.sourcePath, workflow])
      )
      const next = discovered.map((workflow) => {
        const saved = savedByPath.get(workflow.sourcePath)
        return {
          ...workflow,
          selectedModel: saved?.selectedModel,
          selectedSteps: saved?.selectedSteps,
          selectedWidth: saved?.selectedWidth,
          selectedHeight: saved?.selectedHeight,
          selectedAspectRatio: saved?.selectedAspectRatio,
          selectedMegapixels: saved?.selectedMegapixels,
          selectedMultiple: saved?.selectedMultiple
        }
      })
      setComfyWorkflows(next)
      const selectedStillExists = next.some(
        (workflow) => workflow.id === selectedComfyWorkflowId
      )
      setSelectedComfyWorkflowId(
        selectedStillExists ? selectedComfyWorkflowId : next[0]?.id || ''
      )
      setComfyNotice(
        next.length
          ? `已刷新 ${next.length} 个可执行图片工作流`
          : '本地目录中未发现可执行的图片工作流'
      )
    } catch (error) {
      setComfyNotice(error instanceof Error ? error.message : String(error))
    } finally {
      setDiscoveringWorkflows(false)
    }
  }

  useEffect(() => {
    if (!comfyWorkflows.length) void discoverComfyWorkflows()
    // 只在面板打开且尚无工作流时自动扫描一次，手动刷新走按钮。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    if (!selectedComfyWorkflow) {
      setComfyInspection(null)
      return
    }
    let active = true
    const inspect = async (): Promise<void> => {
      try {
        const result = (await window.localAgent.comfy.inspect(
          comfyBaseUrl,
          selectedComfyWorkflow
        )) as ComfyWorkflowInspection
        if (active) setComfyInspection(result)
      } catch (error) {
        if (!active) return
        const message = (error instanceof Error ? error.message : String(error)).replace(
          /^Error invoking remote method '[^']+':\s*/,
          ''
        )
        setComfyInspection({
          connected: false,
          message,
          models: [selectedComfyWorkflow.defaultModel]
        })
      }
    }
    void inspect()
    return () => {
      active = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedComfyWorkflow?.id, comfyBaseUrl])

  const comfyModelOptions = [
    ...new Set(
      [
        selectedImageModel,
        ...(comfyInspection?.models ?? []),
        selectedComfyWorkflow?.defaultModel
      ].filter((value): value is string => Boolean(value))
    )
  ]
  // 分辨率（宽高比）选项：仅当工作流带分辨率参数（inspect 识别到比例节点）时才显示下拉框。
  const comfyResolutionOptions =
    comfyInspection?.aspectRatios && comfyInspection.aspectRatios.length
      ? comfyInspection.aspectRatios
      : selectedComfyWorkflow?.defaultAspectRatio
        ? [selectedComfyWorkflow.defaultAspectRatio]
        : []
  const comfyAspectRatioValue =
    selectedComfyWorkflow?.selectedAspectRatio ??
    selectedComfyWorkflow?.defaultAspectRatio ??
    comfyResolutionOptions[0] ??
    ''
  const comfyMegapixelsValue = String(
    selectedComfyWorkflow?.selectedMegapixels ??
      selectedComfyWorkflow?.defaultMegapixels ??
      1
  );
  const comfyMultipleValue = String(
    selectedComfyWorkflow?.selectedMultiple ??
      selectedComfyWorkflow?.defaultMultiple ??
      8
  );
  const modelRows = useMemo<ModelRow[]>(() => {
    const rows: ModelRow[] = []
    for (const item of customModels) {
      if (!item.connectionId || !item.model || !item.baseUrl) continue
      // 上下文来源标注：手动设置优先，其次服务端探测值。
      const contextLabel = item.userContextLength
        ? ` · ${formatContextTokens(item.userContextLength)} 上下文 · 手动`
        : item.contextLength
          ? ` · ${formatContextTokens(item.contextLength)} 上下文`
          : ''
      rows.push({
        key: `custom:${item.connectionId}`,
        kind: 'custom',
        connectionId: item.connectionId,
        name: item.model,
        subtitle: `自定义 · ${item.baseUrl}${contextLabel}`,
        online: true,
        active: model.connectionId === item.connectionId
      })
    }
    for (const item of localModels) {
      rows.push({
        key: `local:${item.source}:${item.baseUrl}:${item.name}`,
        kind: 'local',
        name: item.name,
        subtitle: `${item.source}${
          item.contextLength ? ` · ${formatContextTokens(item.contextLength)} 上下文` : ''
        }`,
        online: true,
        active:
          !model.connectionId &&
          model.model === item.name &&
          model.baseUrl === item.baseUrl &&
          model.provider === item.provider,
        option: item
      })
    }
    return rows
  }, [customModels, localModels, model])

  const activateModelRow = async (row: ModelRow): Promise<void> => {
    if (row.kind === 'custom') {
      const saved = customModels.find((item) => item.connectionId === row.connectionId)
      if (!saved?.connectionId) return
      const apiKey = await window.localAgent.credentials.getModelApiKey(saved.connectionId)
      setModel({ ...saved, connectionId: saved.connectionId, apiKey: apiKey || undefined })
      return
    }
    const option = row.option
    if (!option) return
    setModel({
      provider: option.provider,
      baseUrl: option.baseUrl,
      model: option.name,
      contextLength: option.contextLength,
      maxContextLength: option.maxContextLength,
      reasoningOptions: option.reasoningOptions,
      defaultReasoningOption: option.defaultReasoningOption
    })
  }

  const openNewModelDialog = (): void => {
    setModelDialogResult('')
    setModelDialog({
      baseUrl: 'http://127.0.0.1:1234/v1',
      model: '',
      apiKey: '',
      context: ''
    })
  }

  const closeModelDialog = (): void => {
    setModelDialog(null)
    setModelDialogResult('')
  }

  const openEditModelDialog = async (item: ModelConfig): Promise<void> => {
    setEditingModelResult('')
    const apiKey = item.connectionId
      ? (await window.localAgent.credentials.getModelApiKey(item.connectionId)) || ''
      : ''
    setEditingModel({
      connectionId: item.connectionId || '',
      baseUrl: item.baseUrl,
      model: item.model,
      apiKey,
      context: item.userContextLength ? String(item.userContextLength) : ''
    })
  }

  const closeEditModelDialog = (): void => {
    setEditingModel(null)
    setEditingModelResult('')
  }

  const saveModelDialog = async (): Promise<void> => {
    const draft = modelDialog
    if (!draft) return
    const modelId = draft.model.trim()
    const apiKey = draft.apiKey.trim()
    if (!modelId) {
      setModelDialogResult('请填写模型标识')
      return
    }
    const baseUrl = draft.baseUrl.trim()
    if (!baseUrl) {
      setModelDialogResult('请填写服务地址')
      return
    }
    const userContextLength = parseContextInput(draft.context)
    if (userContextLength === null) {
      setModelDialogResult('上下文窗口需为 ≥ 1024 的整数（Token），或留空跟随服务端')
      return
    }
    const connectionId = uid()
    const pending: ModelConfig = {
      provider: 'openai',
      baseUrl,
      model: modelId,
      apiKey: apiKey || undefined,
      connectionId
    }
    setSavingModel(true)
    setModelDialogResult('')
    try {
      const next: ModelConfig = userContextLength
        ? // 用户手动声明上下文窗口：直接使用，无需探测。
          { ...pending, userContextLength, contextLength: userContextLength, maxContextLength: userContextLength }
        : // 未设置：探测服务端窗口作为默认值。
          await (async () => {
            const context = await window.localAgent.model.context(pending)
            return {
              ...pending,
              contextLength: context.contextLength > 0 ? context.contextLength : undefined,
              maxContextLength: context.maxContextLength > 0 ? context.maxContextLength : undefined
            }
          })()
      await window.localAgent.credentials.setModelApiKey(connectionId, apiKey)
      saveCustomModel(next)
      setModel(next)
      closeModelDialog()
      void discover()
    } catch (error) {
      setModelDialogResult(error instanceof Error ? error.message : String(error))
    } finally {
      setSavingModel(false)
    }
  }

  const saveEditingModelDialog = async (): Promise<void> => {
    const draft = editingModel
    if (!draft) return
    const modelId = draft.model.trim()
    const baseUrl = draft.baseUrl.trim()
    if (!modelId) {
      setEditingModelResult('请填写模型标识')
      return
    }
    if (!baseUrl) {
      setEditingModelResult('请填写服务地址')
      return
    }
    const userContextLength = parseContextInput(draft.context)
    if (userContextLength === null) {
      setEditingModelResult('上下文窗口需为 ≥ 1024 的整数（Token），或留空跟随服务端')
      return
    }
    const existing = customModels.find((item) => item.connectionId === draft.connectionId)
    if (!existing) {
      setEditingModelResult('未找到该模型配置，可能已被删除')
      return
    }
    setSavingEditingModel(true)
    setEditingModelResult('')
    try {
      const pending: ModelConfig = {
        ...existing,
        baseUrl,
        model: modelId,
        userContextLength,
        // 清空旧值，由下方重新推导，避免残留过期窗口。
        contextLength: undefined,
        maxContextLength: undefined
      }
      const next: ModelConfig = userContextLength
        ? { ...pending, contextLength: userContextLength, maxContextLength: userContextLength }
        : await (async () => {
            const context = await window.localAgent.model.context(pending)
            return {
              ...pending,
              contextLength: context.contextLength > 0 ? context.contextLength : undefined,
              maxContextLength: context.maxContextLength > 0 ? context.maxContextLength : undefined
            }
          })()
      await window.localAgent.credentials.setModelApiKey(draft.connectionId, draft.apiKey.trim())
      saveCustomModel(next)
      // 被编辑的正是当前使用中的模型时，同步刷新全局模型。
      const latest = useAppStore.getState()
      if (latest.model.connectionId === draft.connectionId) {
        setModel({ ...next, apiKey: draft.apiKey.trim() || undefined })
      }
      closeEditModelDialog()
      void discover()
    } catch (error) {
      setEditingModelResult(error instanceof Error ? error.message : String(error))
    } finally {
      setSavingEditingModel(false)
    }
  }

  const removeCustomModel = async (connectionId: string): Promise<void> => {
    await window.localAgent.credentials.setModelApiKey(connectionId, '')
    deleteCustomModel(connectionId)
    void discover()
  }

  const saveSkill = (): void => {
    if (!editingSkill?.name.trim() || !editingSkill.instructions.trim()) return
    const next = skills.some((item) => item.id === editingSkill.id)
      ? skills.map((item) => (item.id === editingSkill.id ? editingSkill : item))
      : [...skills, editingSkill]
    setSkills(next)
    setEditingSkill(null)
  }

  const importSkill = async (): Promise<void> => {
    const imported = await window.localAgent.skills.import()
    if (!imported) return
    setSkills([
      ...skills,
      {
        id: uid(),
        name: imported.name,
        description: imported.description,
        instructions: imported.instructions,
        sourcePath: imported.sourcePath,
        enabled: true
      }
    ])
  }

  // 顶层采样参数（2 列网格）与 DRY 子模块（独立嵌套块）分开展示。
  const topLevelParamFields: ModelParamFieldDef[] = [
    {
      key: 'temperature',
      label: 'Temperature',
      min: 0,
      max: 2,
      step: 0.01,
      fallback: 1,
      hint: '0 = 永远选择最可能的词（精确、可复现），数值越大输出越发散随机'
    },
    {
      key: 'topP',
      label: 'Top-p',
      min: 0,
      max: 1,
      step: 0.01,
      fallback: 1,
      hint: '核采样累积概率阈值；1 = 不裁剪候选词表'
    },
    {
      key: 'topK',
      label: 'Top-k',
      min: 0,
      max: 200,
      step: 1,
      fallback: 0,
      hint: '仅从概率最高的前 k 个词中采样；0 = 关闭，不覆盖服务端默认值'
    },
    {
      key: 'repeatPenalty',
      label: 'Repeat Penalty',
      min: 1,
      max: 2,
      step: 0.01,
      fallback: 1,
      hint: '对重复内容降权，抑制车轱辘话与循环复读；1 = 关闭，不覆盖服务端默认值，越大压制越强'
    },
    {
      key: 'presencePenalty',
      label: 'Presence Penalty',
      min: 0,
      max: 2,
      step: 0.01,
      fallback: 0,
      hint: '对出现过的 Token 施加固定惩罚，不论出现次数，鼓励引入新话题；0 = 关闭，不覆盖服务端默认值'
    }
  ]
  const dryParamFields: ModelParamFieldDef[] = [
    {
      key: 'dryMultiplier',
      label: 'DRY Multiplier',
      min: 0,
      max: 1,
      step: 0.01,
      fallback: 0,
      hint: '惩罚强度：惩罚重复的连续文本片段，抑制长段复读；0 = 关闭，越大压制越强'
    },
    {
      key: 'dryBase',
      label: 'DRY Base',
      min: 1,
      max: 3,
      step: 0.05,
      fallback: 1.75,
      hint: '惩罚增长基数：重复片段越长，惩罚增长越快；默认 1.75'
    },
    {
      key: 'dryAllowedLength',
      label: 'DRY Allowed Length',
      min: 1,
      max: 32,
      step: 1,
      fallback: 2,
      hint: '允许重复的片段长度：不超过此长度的重复不罚；默认 2'
    },
    {
      key: 'dryPenaltyLastN',
      label: 'DRY Penalty Last N',
      min: 0,
      max: 4096,
      step: 1,
      fallback: 0,
      hint: '检查最近多少 Token 的重复片段；0 = 不发送，服务端默认检查全部'
    }
  ]

  const renderModelParamField = (field: ModelParamFieldDef): React.JSX.Element => {
    const value = modelParams[field.key] ?? field.fallback
    return (
      <div className="model-param-field" key={field.key}>
        <div className="model-param-head">
          <span>{field.label}</span>
          <strong>{field.step < 1 ? value.toFixed(2) : Math.round(value)}</strong>
        </div>
        <input
          type="range"
          min={field.min}
          max={field.max}
          step={field.step}
          value={value}
          onChange={(event) =>
            setModelParams({
              ...modelParams,
              [field.key]: Number(event.target.value)
            })
          }
        />
        <p className="model-param-hint">{field.hint}</p>
      </div>
    )
  }

  return (
    <section className="settings-panel settings-modal">
      <header className="panel-header">
        <div>
          <div className="eyebrow">设置</div>
          <h2>Agent 配置</h2>
        </div>
        <div className="header-actions">
          <Bot size={19} className="accent-icon" />
          <button className="icon-button" onClick={onClose} title="关闭设置">
            <X size={17} />
          </button>
        </div>
      </header>

      <div className="settings-content">
        <div className="settings-group">
          <div className="settings-title-row">
            <div>
              <h3>Token 用量</h3>
            </div>
            <button
              className="secondary-button token-chart-open"
              onClick={() => {
                setTokenChartInitialDay('')
                setTokenChartOpen(true)
              }}
              title="按模型查看 Token 图表"
            >
              <BarChart3 size={14} /> 模型图表
            </button>
          </div>
          <TokenCalendar
            records={tokenUsageRecords}
            onOpenDay={(day) => {
              setTokenChartInitialDay(day)
              setTokenChartOpen(true)
            }}
          />
        </div>

        <div className="settings-group">
          <div className="settings-title-row">
            <div>
              <h3>全局指令</h3>
            </div>
          </div>
          <textarea
            ref={instructionsRef}
            className="instructions-editor"
            rows={1}
            value={globalInstructions}
            onChange={(event) => setGlobalInstructions(event.target.value)}
            placeholder="例如：始终使用简体中文；修改文件前先阅读项目规则；回答保持简洁……"
          />
        </div>

        <div className="settings-group">
          <div className="settings-title-row">
            <div>
              <h3>Terminal</h3>
            </div>
          </div>
          <div className="terminal-shell-picker">
            {(['cmd', 'pwsh7', 'bash'] as const).map((shell) => (
              <label key={shell} className={`terminal-shell-option${terminalShell === shell ? ' active' : ''}`}>
                <input
                  type="radio"
                  name="terminal-shell"
                  value={shell}
                  checked={terminalShell === shell}
                  onChange={() => setTerminalShell(shell)}
                />
                <span>{shell === 'cmd' ? 'CMD' : shell === 'pwsh7' ? 'PowerShell 7' : 'Bash'}</span>
              </label>
            ))}
          </div>
        </div>

        <div className="settings-group">
          <div className="settings-title-row">
            <div>
              <h3>消息前缀</h3>
            </div>
          </div>
          <label className="field-label">
            <input
              autoComplete="off"
              spellCheck={false}
              value={messagePrefix}
              onChange={(event) => setMessagePrefix(event.target.value)}
              placeholder="例如：必须遵守项目规范"
            />
          </label>
        </div>

        <div className="settings-group">
          <div className="settings-title-row">
            <div>
              <h3>Skills</h3>
            </div>
            <div className="header-actions">
              <button className="icon-button" onClick={() => void importSkill()} title="导入 SKILL.md">
                <FileInput size={15} />
              </button>
              <button
                className="icon-button"
                onClick={() =>
                  setEditingSkill({
                    id: uid(),
                    name: '',
                    description: '',
                    instructions: '',
                    enabled: true
                  })
                }
                title="新建 Skill"
              >
                <Plus size={15} />
              </button>
            </div>
          </div>

          {skills.length === 0 ? (
            <div className="skills-empty">
              <Wrench size={22} />
              <span>还未添加 Skill</span>
            </div>
          ) : (
            <div className="skills-list">
              {skills.map((skill) => (
                <article className="skill-item" key={skill.id}>
                  <label className="skill-toggle" title={skill.enabled ? '已启用' : '已停用'}>
                    <input
                      type="checkbox"
                      checked={skill.enabled}
                      onChange={(event) =>
                        setSkills(
                          skills.map((item) =>
                            item.id === skill.id ? { ...item, enabled: event.target.checked } : item
                          )
                        )
                      }
                    />
                    <i />
                  </label>
                  <div className="skill-info">
                    <strong>{skill.name}</strong>
                    <p>{skill.description || '未填写说明'}</p>
                    {skill.sourcePath && <small title={skill.sourcePath}>{skill.sourcePath}</small>}
                  </div>
                  <div className="header-actions">
                    <button className="icon-button" onClick={() => setEditingSkill(skill)} title="编辑">
                      <Pencil size={14} />
                    </button>
                    <button
                      className="icon-button"
                      onClick={() => setSkills(skills.filter((item) => item.id !== skill.id))}
                      title="删除"
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                </article>
              ))}
            </div>
          )}
        </div>

        <McpPanel embedded />

        <div className="settings-group">
          <div className="settings-title-row">
            <div>
              <h3>模型参数</h3>
            </div>
            <button
              className="secondary-button compact"
              onClick={() => setModelParams({ ...defaultModelParams })}
              title="恢复 Temperature 1.00、Top-p 1.00、Top-k 关闭、Repeat / Presence / DRY Penalty 关闭"
            >
              恢复默认
            </button>
          </div>
          <div className="model-param-grid">
            {topLevelParamFields.map((field) => renderModelParamField(field))}
          </div>
          <div className="model-param-subgroup">
            <div className="model-param-subgroup-head">
              <strong>DRY Penalty</strong>
              <p>Don't Repeat Yourself：惩罚重复的连续文本片段，抑制长段复读。</p>
            </div>
            <div className="model-param-grid">
              {dryParamFields.map((field) => renderModelParamField(field))}
            </div>
          </div>
        </div>

        <div className="settings-group">
          <div className="settings-title-row">
            <div className="settings-title-main">
              <h3>模型</h3>
              {discovering && localModels.length === 0 && (
                <div className="model-list-hint">
                  <LoaderCircle size={13} className="spin" /> 正在自动扫描本地模型服务…
                </div>
              )}
            </div>
            <button className="icon-button" onClick={openNewModelDialog} title="新增模型">
              <Plus size={15} />
            </button>
          </div>
          <div className="model-list">
            {modelRows.map((row) => (
              <article
                className={`model-row${row.active ? ' active' : ''}`}
                key={row.key}
                onClick={() => void activateModelRow(row)}
              >
                <span className={`status-dot ${row.online ? 'online' : 'offline'}`} />
                <div className="model-info">
                  <strong>{row.name}</strong>
                  <small title={row.subtitle}>{row.subtitle}</small>
                </div>
                <div className="model-row-actions">
                  {row.active && <span className="model-current">当前使用</span>}
                  {row.kind === 'custom' && (
                    <>
                      <button
                        className="icon-button"
                        title="编辑模型"
                        onClick={(event) => {
                          event.stopPropagation()
                          const item = customModels.find(
                            (candidate) => candidate.connectionId === row.connectionId
                          )
                          if (item) void openEditModelDialog(item)
                        }}
                      >
                        <Pencil size={14} />
                      </button>
                      <button
                        className="icon-button"
                        title="删除模型"
                        onClick={(event) => {
                          event.stopPropagation()
                          void removeCustomModel(row.connectionId!)
                        }}
                      >
                        <Trash2 size={14} />
                      </button>
                    </>
                  )}
                </div>
              </article>
            ))}
          </div>
        </div>

        <div className="settings-group">
          <div className="settings-title-row">
            <div className="settings-title-main">
              <h3>
                图片生成
              </h3>
              {comfyInspection && (
                <div className="settings-autosave-status">
                  {comfyInspection.message} {comfyInspection.connected && <CheckCircle2 size={13} className="autosave-check" />}
                </div>
              )}
            </div>
            <button
              className="icon-button"
              onClick={() => void discoverComfyWorkflows()}
              disabled={discoveringWorkflows}
              title="刷新本地工作流"
            >
              {discoveringWorkflows ? (
                <LoaderCircle size={15} className="spin" />
              ) : (
                <RefreshCw size={15} />
              )}
            </button>
          </div>
          <div className="image-form-grid">
          <label className="field-label">
            ComfyUI 服务地址
            <input
              autoComplete="off"
              spellCheck={false}
              value={comfyBaseUrl}
              onChange={(event) => setComfyBaseUrl(event.target.value)}
              placeholder="http://127.0.0.1:8188"
            />
          </label>
          {comfyWorkflows.length === 0 ? (
            <div className="model-list-hint">
              {discoveringWorkflows ? (
                <>
                  <LoaderCircle size={13} className="spin" /> 正在扫描本地图片工作流…
                </>
              ) : (
                '本地目录中未发现可执行的图片工作流，点击右上角按钮刷新'
              )}
            </div>
          ) : (
            <>
              <label className="field-label">
                工作流
                <MacSelect
                  value={selectedComfyWorkflow?.id ?? ''}
                  ariaLabel="选择图片工作流"
                  groups={[
                    {
                      options: comfyWorkflows.map((workflow) => ({
                        value: workflow.id,
                        label: workflow.name
                      }))
                    }
                  ]}
                  onChange={(value) => setSelectedComfyWorkflowId(value)}
                />
              </label>
              <label className="field-label">
                模型
                <MacSelect
                  value={selectedImageModel}
                  ariaLabel="选择图片模型"
                  disabled={!comfyModelOptions.length}
                  groups={[
                    {
                      options: comfyModelOptions.map((item) => ({
                        value: item,
                        label: item
                      }))
                    }
                  ]}
                  onChange={(value) =>
                    selectedComfyWorkflow &&
                    updateComfyWorkflow(selectedComfyWorkflow.id, { selectedModel: value })
                  }
                />
              </label>
              {comfyResolutionOptions.length > 0 && (
                <label className="field-label">
                  宽高比
                  <MacSelect
                    value={comfyAspectRatioValue}
                    ariaLabel="选择图片宽高比"
                    groups={[
                      {
                        options: comfyResolutionOptions.map((item) => ({
                          value: item,
                          label: item
                        }))
                      }
                    ]}
                    onChange={(value) =>
                      selectedComfyWorkflow &&
                      updateComfyWorkflow(selectedComfyWorkflow.id, { selectedAspectRatio: value })
                    }
                  />
                </label>
              )}
              {selectedComfyWorkflow?.megapixelsInputName && (
                <label className="field-label">
                  分辨率
                  <input
                    key={selectedComfyWorkflow.id}
                    autoComplete="off"
                    spellCheck={false}
                    inputMode="decimal"
                    defaultValue={comfyMegapixelsValue}
                    onChange={(event) => {
                      const parsed = Number(event.target.value);
                      if (Number.isFinite(parsed) && parsed > 0) {
                        updateComfyWorkflow(selectedComfyWorkflow.id, { selectedMegapixels: parsed });
                      }
                    }}
                    placeholder="百万像素，如 1、2、4"
                  />
                </label>
              )}
              {selectedComfyWorkflow?.multipleInputName && (
                <label className="field-label">
                  倍数
                  <input
                    key={selectedComfyWorkflow.id}
                    autoComplete="off"
                    spellCheck={false}
                    inputMode="numeric"
                    defaultValue={comfyMultipleValue}
                    onChange={(event) => {
                      const parsed = Number(event.target.value);
                      if (Number.isFinite(parsed) && parsed > 0) {
                        updateComfyWorkflow(selectedComfyWorkflow.id, { selectedMultiple: parsed });
                      }
                    }}
                    placeholder="宽高倍数，如 8"
                  />
                </label>
              )}
            </>
          )}
          {comfyNotice && <div className="settings-autosave-status">{comfyNotice}</div>}
          </div>
        </div>

      </div>

      {modelDialog && (
        <div className="skill-editor-overlay model-dialog-overlay">
          <div className="skill-editor model-dialog">
            <header>
              <strong>新增模型</strong>
              <button className="icon-button" onClick={closeModelDialog} title="关闭">
                <X size={14} />
              </button>
            </header>
            <small className="model-dialog-note">
              兼容 OpenAI API（本地 LM Studio / llama.cpp 或远程服务）
            </small>
            <label className="field-label">
              服务地址
              <input
                autoComplete="off"
                spellCheck={false}
                value={modelDialog.baseUrl}
                onChange={(event) =>
                  setModelDialog({ ...modelDialog, baseUrl: event.target.value })
                }
                placeholder="http://127.0.0.1:1234/v1"
              />
            </label>
            <label className="field-label">
              模型标识
              <input
                autoComplete="off"
                spellCheck={false}
                value={modelDialog.model}
                onChange={(event) =>
                  setModelDialog({ ...modelDialog, model: event.target.value })
                }
                placeholder="服务提供的模型名"
              />
            </label>
            <label className="field-label">
              密钥，可留空
              <input
                type="password"
                autoComplete="off"
                value={modelDialog.apiKey}
                onChange={(event) =>
                  setModelDialog({ ...modelDialog, apiKey: event.target.value })
                }
              />
            </label>
            <label className="field-label">
              上下文窗口（Token），可留空
              <input
                type="number"
                min={1024}
                step={1024}
                value={modelDialog.context}
                onChange={(event) =>
                  setModelDialog({ ...modelDialog, context: event.target.value })
                }
                placeholder="留空 = 自动探测服务端窗口"
              />
            </label>
            <small className="model-dialog-note">
              模型真实上下文上限服务端通常不上报（如 Qwen4 支持 1M 但服务只报启动值）；
              留空时跟随服务端探测值，填写后以手动值为准。
            </small>
            {modelDialogResult && <div className="model-dialog-error">{modelDialogResult}</div>}
            <div className="form-actions">
              <button className="ghost-button" onClick={closeModelDialog}>
                取消
              </button>
              <button
                className="primary-button"
                disabled={savingModel || !modelDialog.model.trim() || !modelDialog.baseUrl.trim()}
                onClick={() => void saveModelDialog()}
              >
                {savingModel ? <LoaderCircle size={15} className="spin" /> : <Rocket size={15} />}
                保存并连接
              </button>
            </div>
          </div>
        </div>
      )}

      {editingModel && (() => {
        const existing = customModels.find(
          (item) => item.connectionId === editingModel.connectionId
        )
        const effectiveContext = existing?.userContextLength || existing?.contextLength || 0
        const contextSource = existing?.userContextLength
          ? '手动设置'
          : effectiveContext > 0
            ? '服务端探测'
            : '未知'
        return (
          <div className="skill-editor-overlay model-dialog-overlay">
            <div className="skill-editor model-dialog">
              <header>
                <strong>编辑模型</strong>
                <button className="icon-button" onClick={closeEditModelDialog} title="关闭">
                  <X size={14} />
                </button>
              </header>
              <small className="model-dialog-note">
                兼容 OpenAI API（本地 LM Studio / llama.cpp 或远程服务）
              </small>
              <label className="field-label">
                服务地址
                <input
                  autoComplete="off"
                  spellCheck={false}
                  value={editingModel.baseUrl}
                  onChange={(event) =>
                    setEditingModel({ ...editingModel, baseUrl: event.target.value })
                  }
                  placeholder="http://127.0.0.1:1234/v1"
                />
              </label>
              <label className="field-label">
                模型标识
                <input
                  autoComplete="off"
                  spellCheck={false}
                  value={editingModel.model}
                  onChange={(event) =>
                    setEditingModel({ ...editingModel, model: event.target.value })
                  }
                  placeholder="服务提供的模型名"
                />
              </label>
              <label className="field-label">
                密钥，可留空
                <input
                  type="password"
                  autoComplete="off"
                  value={editingModel.apiKey}
                  onChange={(event) =>
                    setEditingModel({ ...editingModel, apiKey: event.target.value })
                  }
                />
              </label>
              <label className="field-label">
                上下文窗口（Token），可留空
                <input
                  type="number"
                  min={1024}
                  step={1024}
                  value={editingModel.context}
                  onChange={(event) =>
                    setEditingModel({ ...editingModel, context: event.target.value })
                  }
                  placeholder="留空 = 跟随服务端探测值"
                />
              </label>
              <small className="model-dialog-note">
                {effectiveContext > 0
                  ? `当前生效：${formatContextTokens(effectiveContext)}（${contextSource}）；留空恢复跟随服务端，填写后以手动值为准。`
                  : '当前未探测到上下文窗口；留空跟随服务端，填写后以手动值为准。'}
              </small>
              {editingModelResult && (
                <div className="model-dialog-error">{editingModelResult}</div>
              )}
              <div className="form-actions">
                <button className="ghost-button" onClick={closeEditModelDialog}>
                  取消
                </button>
                <button
                  className="primary-button"
                  disabled={
                    savingEditingModel ||
                    !editingModel.model.trim() ||
                    !editingModel.baseUrl.trim()
                  }
                  onClick={() => void saveEditingModelDialog()}
                >
                  {savingEditingModel ? (
                    <LoaderCircle size={15} className="spin" />
                  ) : (
                    <Save size={15} />
                  )}
                  保存修改
                </button>
              </div>
            </div>
          </div>
        )
      })()}

      {editingSkill && (
        <div className="skill-editor-overlay">
          <div className="skill-editor">
            <header>
              <strong>{skills.some((item) => item.id === editingSkill.id) ? '编辑 Skill' : '新建 Skill'}</strong>
              <button className="icon-button" onClick={() => setEditingSkill(null)}>
                <Trash2 size={14} />
              </button>
            </header>
            <label className="field-label">
              名称
              <input
                value={editingSkill.name}
                onChange={(event) => setEditingSkill({ ...editingSkill, name: event.target.value })}
                placeholder="例如：代码审查"
              />
            </label>
            <label className="field-label">
              说明
              <input
                value={editingSkill.description}
                onChange={(event) =>
                  setEditingSkill({ ...editingSkill, description: event.target.value })
                }
                placeholder="此 Skill 适合处理什么任务"
              />
            </label>
            <label className="field-label">
              指令
              <textarea
                rows={13}
                value={editingSkill.instructions}
                onChange={(event) =>
                  setEditingSkill({ ...editingSkill, instructions: event.target.value })
                }
                placeholder="写入此 Skill 的具体流程、规则与注意事项"
              />
            </label>
            <div className="form-actions">
              <button className="ghost-button" onClick={() => setEditingSkill(null)}>
                取消
              </button>
              <button className="primary-button" onClick={saveSkill}>
                <Save size={15} /> 保存 Skill
              </button>
            </div>
          </div>
        </div>
      )}
      {tokenChartOpen && (
        <TokenModelChartModal
          records={tokenUsageRecords}
          initialDay={tokenChartInitialDay || undefined}
          onClose={() => setTokenChartOpen(false)}
        />
      )}
    </section>
  )
}
