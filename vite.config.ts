import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// Tauri 前端构建：与 Electron 版 electron.vite.config.ts 的 renderer 段等价。
// dev server 固定端口 1420（tauri.conf.json 的 devUrl 指向它）。
const projectRoot = fileURLToPath(new URL('.', import.meta.url))

export default defineConfig({
  // index.html 与 public/ 都在 src/renderer 下；root 必须指过去，
  // 否则 dev server 在根路径找不到 index.html（404）。
  root: resolve(projectRoot, 'src/renderer'),
  // Tauri 期望相对路径资源，避免 WebView2 下绝对路径问题。
  base: './',
  clearScreen: false,
  server: {
    host: 'localhost',
    port: 1420,
    strictPort: true
  },
  build: {
    // root 改变后 outDir 相对 root 解析，必须锚回工程根的 dist（tauri.conf frontendDist）。
    outDir: resolve(projectRoot, 'dist'),
    minify: 'esbuild',
    sourcemap: false,
    rollupOptions: {
      output: {
        // Monaco 体积大，单独分包避免主 bundle 过大拖慢首屏。
        manualChunks: {
          monaco: ['monaco-editor'],
          three: ['three']
        }
      }
    }
  },
  optimizeDeps: {
    include: ['monaco-editor/esm/vs/editor/editor.main']
  },
  resolve: {
    alias: {
      '@renderer': resolve(projectRoot, 'src/renderer/src'),
      '@shared': resolve(projectRoot, 'src/shared')
    }
  },
  plugins: [react()]
})