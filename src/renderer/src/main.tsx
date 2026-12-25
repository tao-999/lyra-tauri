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
  // 异步状态完全恢复后再挂载界面，避免首屏默认状态抢先覆盖旧会话。
  // 旧启动画面（boot-scene 3D 街景 + 4 秒最短显示）已按用户要求移除：恢复完即渲染。
  await useAppStore.persist.rehydrate()
  ReactDOM.createRoot(document.getElementById('root')!).render(<App />)
}

void bootstrap()
