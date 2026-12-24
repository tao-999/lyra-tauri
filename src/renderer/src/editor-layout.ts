import { isPanelResizing, onPanelResize } from './panel-resize'

type LayoutTarget = {
  layout: () => void
  getContainer?: () => HTMLElement
  getDomNode?: () => HTMLElement | null
}

/**
 * 接管编辑器布局：容器尺寸变化（CSS 结果）才驱动 layout，并按帧合并。
 *
 * 拖拽分隔条时只有网格列宽在变，容器每变一帧就 layout 一次会让 Monaco 重排
 * 视图、重绘 minimap，肉眼就是闪烁。因此拖拽期间完全不 layout（容器随 CSS
 * 变宽，编辑器保持上一次视口），抬起指针后补一次。
 */
export function attachEditorLayout(target: LayoutTarget): () => void {
  const container =
    target.getContainer?.() ?? target.getDomNode?.()?.parentElement ?? null
  if (!container) return () => undefined
  let frame = 0
  const flush = (): void => {
    frame = 0
    target.layout()
  }
  const schedule = (): void => {
    if (isPanelResizing() || frame) return
    frame = window.requestAnimationFrame(flush)
  }
  /**
   * 拖拽结束时强制重绘。拖拽期间容器已经是最终尺寸而 layout 被跳过，抬起指针后
   * 容器不会再变，ResizeObserver 也就不会再触发，所以必须由这里补上；
   * 再隔一帧补一次是为了覆盖 React 提交宽度在 layout 之后才生效的情况。
   */
  const settle = (): void => {
    if (frame) window.cancelAnimationFrame(frame)
    frame = window.requestAnimationFrame(() => {
      frame = window.requestAnimationFrame(() => {
        frame = 0
        target.layout()
      })
      target.layout()
    })
  }
  const observer = new ResizeObserver(schedule)
  observer.observe(container)
  // 订阅时会回放当前拖拽态（拖拽中途挂载的情形），因此只在
  // “正在拖拽 → 结束”的转变上强制补一次重绘，不在挂载时白白 layout。
  let wasResizing = isPanelResizing()
  const releaseGate = onPanelResize((resizing) => {
    const finished = wasResizing && !resizing
    wasResizing = resizing
    if (finished) settle()
  })
  return () => {
    observer.disconnect()
    if (frame) window.cancelAnimationFrame(frame)
    releaseGate()
  }
}
