import { useEffect, useState } from 'react'

type ConfirmRequest = {
  message: string
  resolve: (value: boolean) => void
}

let pendingRequest: ConfirmRequest | null = null
const listeners = new Set<() => void>()

function emitChange(): void {
  for (const listener of listeners) listener()
}

/**
 * 应用内非阻塞确认弹窗，替代 window.confirm。
 *
 * window.confirm 是同步原生对话框：弹出时阻塞渲染进程并抢走窗口焦点，
 * 关闭后 Chromium 的焦点追踪可能卡死，导致普通输入框「点击无法聚焦」，
 * 只能最小化/恢复窗口才能重置（Monaco 因程序化 .focus() 不受影响）。
 * 这里改为纯 DOM 弹窗，不触碰窗口焦点，从根上避开该问题。
 */
export function confirmDialog(message: string): Promise<boolean> {
  // 同一时刻只保留一个请求：旧请求按「取消」结算，避免 Promise 悬挂。
  pendingRequest?.resolve(false)
  return new Promise<boolean>((resolve) => {
    pendingRequest = { message, resolve }
    emitChange()
  })
}

export function ConfirmDialogHost(): React.JSX.Element | null {
  const [request, setRequest] = useState<ConfirmRequest | null>(pendingRequest)

  useEffect(() => {
    const update = (): void => setRequest(pendingRequest)
    listeners.add(update)
    return () => {
      listeners.delete(update)
    }
  }, [])

  const settle = (value: boolean): void => {
    const current = pendingRequest
    pendingRequest = null
    current?.resolve(value)
    emitChange()
  }

  useEffect(() => {
    if (!request) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        settle(false)
      } else if (event.key === 'Enter') {
        event.preventDefault()
        settle(true)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
    // settle 只读写模块级 pendingRequest，无需随渲染重建监听。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request])

  if (!request) return null
  return (
    <div
      className="app-confirm-backdrop"
      role="presentation"
      onPointerDown={() => settle(false)}
    >
      <div
        className="app-confirm-dialog"
        role="alertdialog"
        aria-modal="true"
        onPointerDown={(event) => event.stopPropagation()}
      >
        <p>{request.message}</p>
        <div className="app-confirm-actions">
          <button type="button" onClick={() => settle(false)}>
            取消
          </button>
          <button
            type="button"
            className="app-confirm-primary"
            onClick={() => settle(true)}
          >
            确定
          </button>
        </div>
      </div>
    </div>
  )
}