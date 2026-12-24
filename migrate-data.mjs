// 一次性数据迁移：Electron 版 %APPDATA%/lyra → Tauri 版 %APPDATA%/com.lyra.app
// 1) mcp-servers.json 直接复制；2) local-agent-studio.json 的 skills 按 id 合并。
import fs from 'node:fs'
import path from 'node:path'

const appdata = process.env.APPDATA
const src = path.join(appdata, 'lyra')
const dst = path.join(appdata, 'com.lyra.app')

// 1) MCP 服务配置
const mcpSrc = path.join(src, 'mcp-servers.json')
const mcpDst = path.join(dst, 'mcp-servers.json')
if (fs.existsSync(mcpSrc)) {
  fs.copyFileSync(mcpSrc, mcpDst)
  console.log('mcp-servers.json copied ->', mcpDst)
} else {
  console.log('no electron mcp-servers.json')
}

// 2) skills 合并进 Tauri 版 state 文件
const srcStatePath = path.join(src, 'state', 'local-agent-studio.json')
const dstStatePath = path.join(dst, 'state', 'local-agent-studio.json')
if (!fs.existsSync(srcStatePath)) {
  console.log('no electron state file')
  process.exit(0)
}
const srcState = JSON.parse(fs.readFileSync(srcStatePath, 'utf8'))
const dstState = fs.existsSync(dstStatePath)
  ? JSON.parse(fs.readFileSync(dstStatePath, 'utf8'))
  : { state: {}, version: 23 }
const srcSkills = (srcState.state && srcState.state.skills) || []
const existing = dstState.state.skills || []
const byId = new Map(existing.map((skill) => [skill.id, skill]))
let added = 0
for (const skill of srcSkills) {
  if (!byId.has(skill.id)) {
    byId.set(skill.id, skill)
    added += 1
  }
}
dstState.state.skills = [...byId.values()]
fs.writeFileSync(dstStatePath, JSON.stringify(dstState))
console.log(`skills merged: +${added} (total ${dstState.state.skills.length})`)