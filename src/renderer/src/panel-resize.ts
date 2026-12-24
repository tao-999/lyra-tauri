/**
 * 分隔条拖拽期间的全局开关。
 *
 * 每改变一次布局，Monaco 都会重排视图并重绘 minimap，连续拖动时肉眼就是
 * 右侧缩略图闪烁。组件树同样不该为拖拽逐帧重渲染，因此宽度只在抬起指针时
 * 提交给 React，拖拽过程中只写 CSS 变量。这里把“正在拖拽”广播给需要临时
 * 降级的订阅者（目前是编辑器的 minimap）。
 */
const RESIZE_EVENT = 'app:panel-resize'

type ResizeDetail = { resizing?: boolean }

export type ResizeAxis = 'horizontal' | 'vertical'

let resizingNow = false

const resizeClass = (axis: ResizeAxis): string =>
  axis === 'horizontal' ? 'is-resizing' : 'is-resizing-vertical'

export function beginPanelResize(axis: ResizeAxis = 'horizontal'): void {
  resizingNow = true
  document.body.classList.add(resizeClass(axis))
  window.dispatchEvent(new CustomEvent<ResizeDetail>(RESIZE_EVENT, { detail: { resizing: true } }))
}

export function endPanelResize(axis: ResizeAxis = 'horizontal'): void {
  resizingNow = false
  window.dispatchEvent(new CustomEvent<ResizeDetail>(RESIZE_EVENT, { detail: { resizing: false } }))
  // 先让订阅者把 layout 补完，再让靠 CSS 隐藏的 minimap 回来，
  // 否则它会以旧几何闪现一帧。
  window.requestAnimationFrame(() => {
    document.body.classList.remove(resizeClass(axis))
  })
}

export function onPanelResize(listener: (resizing: boolean) => void): () => void {
  const handle = (event: Event): void => {
    resizingNow = Boolean((event as CustomEvent<ResizeDetail>).detail?.resizing)
    listener(resizingNow)
  }
  window.addEventListener(RESIZE_EVENT, handle)
  // 新订阅者立即同步当前状态，避免拖拽过程中才挂载的组件卡在临时降级上。
  listener(resizingNow)
  return () => window.removeEventListener(RESIZE_EVENT, handle)
}

/** 当前是否正在拖动分隔条。拖拽期间只该改 CSS 尺寸，不该驱动组件内部重布局。 */
export function isPanelResizing(): boolean {
  return resizingNow
}
