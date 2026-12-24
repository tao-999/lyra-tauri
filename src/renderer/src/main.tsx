// Tauri 桥接：preload 模块副作用导入后把 window.localAgent 挂好（替代 Electron contextBridge）。
import '../../preload'
import ReactDOM from 'react-dom/client'
import './monacoSetup'
import App from './App'
import { useAppStore } from './store'
import './styles.css'
import './macos.css'

// 性能看门狗：渲染主线程长任务（>500ms）记入控制台，配合主进程侧的循环滞后日志定位卡死。
try {
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      if (entry.duration > 500) console.warn(`[perf] 渲染主线程长任务 ${Math.round(entry.duration)}ms`)
    }
  }).observe({ entryTypes: ['longtask'] })
} catch {
  // 不支持 longtask 时静默跳过。
}

async function bootstrap(): Promise<void> {
  try {
    // 异步状态完全恢复后再挂载界面，避免首屏默认状态抢先覆盖旧会话。
    await useAppStore.persist.rehydrate()
    ReactDOM.createRoot(document.getElementById('root')!).render(<App />)
  } finally {
    dismissBootSplash()
  }
}

// 启动画面最短显示时间：3D 场景淡入 + 相机前推动效需要约 3 秒才完整，
// 用户反馈 2 秒根本看不全。React 再快也补足最短显示时间后才淡出；
// performance.now() 是自导航起的毫秒数，即 splash 已经展示的时长。
const MIN_SPLASH_MS = 4000

// 内联启动画面盖住 rehydrate + 首次 render 的空窗期；等首帧真正提交后再淡出，避免闪成白屏。
function dismissBootSplash(): void {
  const remaining = Math.max(0, MIN_SPLASH_MS - performance.now())
  window.setTimeout(() => {
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        const splash = document.getElementById('boot-splash')
        if (!splash) return
        splash.classList.add('done')
        window.setTimeout(() => splash.remove(), 320)
      })
    })
  }, remaining)
}

void bootstrap()
