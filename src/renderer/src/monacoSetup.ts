import { loader } from '@monaco-editor/react'
// 本地 Monaco（node_modules/monaco-editor）：通过 Vite 预构建的 ESM 副本加载，
// 不再走 @monaco-editor/react 默认的 jsDelivr CDN —— 离线可用且首开文件无需下载。
import * as monaco from 'monaco-editor'

loader.config({ monaco })
