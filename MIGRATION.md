# Lyra Tauri 迁移说明（Electron → Tauri）

本文档记录 `lyra-tauri/` 从 Electron + React 主进程架构迁移到 Tauri 2（Rust 后端）的完整映射、差异与已知差距。

- Electron 参考代码：`lyra-tauri/legacy-main/`（原 `src/main/` 的逐字副本，仅作对照，不参与构建）。
- 渲染层：`lyra-tauri/src/renderer/` 与原工程**零改动**复制；所有桥接差异收敛在 `lyra-tauri/src/preload/index.ts`。
- Rust 后端：`lyra-tauri/src-tauri/src/`，19 个模块，`cargo check` 0 error。

## 架构映射

| Electron | Tauri |
| --- | --- |
| `src/main/index.ts`（ipcMain.handle ×71） | `src-tauri/src/*.rs` 的 `#[tauri::command]` 函数 |
| `ipcRenderer.invoke(channel, ...args)` | `invoke(command, { camelCase 参数 })`（@tauri-apps/api/core） |
| `ipcRenderer.on(channel, cb)` | `listen(channel, cb)`（@tauri-apps/api/event） |
| `event.sender` 窗口定位 | `app.emit_to("main", channel, payload)` |
| `dialog.showOpenDialog` | tauri-plugin-dialog（回调式 API，Rust 侧用 oneshot 包装成 async） |
| `shell.openPath / showItemInFolder / openExternal` | tauri-plugin-opener + `std::process::Command`（explorer） |
| `safeStorage`（DPAPI） | windows crate `CryptProtectData/CryptUnprotectData`（credentials.rs） |
| `protocol.registerFileProtocol('local-file')` | `register_uri_scheme_protocol("local-file", ...)`（lib.rs，读磁盘返回字节） |
| 单实例 `app.requestSingleInstanceLock` + second-instance | tauri-plugin-single-instance（路径转交 → `app:openPaths` 事件） |
| `-webkit-app-region: drag` 标题栏 | preload 的 startDragging shim（mousedown → `getCurrentWindow().startDragging()`） |
| `node-pty` | portable-pty 0.8（ConPTY；writer take 一次后自持于 TerminalHandle） |
| `chokidar` 工作区监听 | notify 6 crate（files.rs workspace_watch） |

## IPC → Tauri command 全表

命令名规则：Electron 冒号风格 → Tauri 下划线风格；preload 负责映射，渲染层无感知。事件通道**保持冒号风格不变**。

| Electron IPC | Tauri command | Rust 模块 |
| --- | --- | --- |
| `mcp:list` / `mcp:save` / `mcp:delete` / `mcp:connect` / `mcp:disconnect` / `mcp:restart` / `mcp:call` | `mcp_list` / `mcp_save` / `mcp_delete` / `mcp_connect` / `mcp_disconnect` / `mcp_restart` / `mcp_call` | mcp.rs |
| `window:minimize` / `window:toggleMaximize` / `window:close` | `window_minimize` / `window_toggle_maximize` / `window_close` | app.rs |
| `app:openExternal` / `app:getVersion` / `app:takeOpenPaths` | `app_open_external` / `app_get_version` / `app_take_open_paths` | app.rs |
| `credentials:getModelApiKey` / `credentials:setModelApiKey` | `credentials_get_model_api_key` / `credentials_set_model_api_key` | credentials.rs |
| `workspace:open` / `workspace:tree` / `workspace:rename` / `workspace:watch` / `workspace:unwatch` | `workspace_open` / `workspace_tree` / `workspace_rename` / `workspace_watch` / `workspace_unwatch` | files.rs |
| `files:read` / `files:readDetailed` / `files:write` / `files:search` / `files:rename` / `files:delete` / `files:create` / `files:duplicate` / `files:copyToDirectory` / `files:moveToDirectory` / `files:reveal` / `files:openExternal` | `files_read` / `files_read_detailed` / `files_write` / `files_search` / `files_rename` / `files_delete` / `files_create` / `files_duplicate` / `files_copy_to_directory` / `files_move_to_directory` / `files_reveal` / `files_open_external` | files.rs |
| `persistence:get` / `persistence:set` / `persistence:remove` / `persistence:flush` | `persistence_get` / `persistence_set` / `persistence_remove` / `persistence_flush` | storage.rs |
| `conversations:upsertMetadata` / `conversations:upsertMessage` / `conversations:delete` | `conversations_upsert_metadata` / `conversations_upsert_message` / `conversations_delete` | storage.rs |
| `app:openConversationCache` | `app_open_conversation_cache` | storage.rs |
| `model:discover` / `model:context` / `model:checkOnline` | `model_discover` / `model_context` / `model_check_online` | models.rs |
| `skills:import` | `skills_import` | skills.rs |
| `images:open` / `images:reveal` / `images:saveAs` | `images_open` / `images_reveal` / `images_save_as` | images.rs |
| `comfy:discoverWorkflows` / `comfy:inspect` / `comfy:free` | `comfy_discover_workflows` / `comfy_inspect` / `comfy_free` | comfy.rs |
| `image:start` / `image:stop` | `image_start` / `image_stop` | image.rs |
| `chat:start` / `chat:stop` / `chat:interrupt-repetition` | `chat_start` / `chat_stop` / `chat_interrupt_repetition` | chat.rs |
| `agent:start` / `agent:guide` / `agent:userFileEdit` / `agent:stop` / `agent:sessions` / `agent:replay` / `agent:interrupt-repetition` / `agent:approve` | `agent_start` / `agent_guide` / `agent_user_file_edit` / `agent_stop` / `agent_sessions` / `agent_replay` / `agent_interrupt_repetition` / `agent_approve` | agent.rs |
| `command:run` / `command:stop` | `command_run` / `command_stop` | commands.rs |
| `code:run` | `code_run` | commands.rs |
| `terminal:create` / `terminal:write` / `terminal:resize` / `terminal:close` | `terminal_create` / `terminal_write` / `terminal_resize` / `terminal_close` | terminal.rs |

事件通道（渲染层订阅面不变）：`chat:event`、`agent:event`、`image:event`、`terminal:event`、`command:event`、`mcp:status`、`workspace:changed`、`app:openPaths`。

流式缓冲语义保留：preload 的 `bufferedEvents` 与 Electron 版逐字等价（48ms 窗口合并同 requestId 的 chunk/reasoning/tool_progress；tool_progress 需同 toolName + streamKind 才可合并）。

## 数据目录差异

| | Electron | Tauri |
| --- | --- | --- |
| userData | `%APPDATA%/lyra`（Electron app name） | `app.path().app_data_dir()`（tauri.conf.json identifier 决定，通常 `%APPDATA%/com.<identifier>`） |
| 持久化状态 | `userData/state/*.json` | `<app_data_dir>/state/*.json`（同构） |
| 会话分片 | `userData/state/conversations/` | `<app_data_dir>/state/conversations/`（同构） |
| 生成图片 | `userData/generated-images/` | `<app_data_dir>/generated-images/` |
| MCP 配置 | `userData/mcp-servers.json` | `<app_data_dir>/mcp-servers.json` |

**注意**：两版数据目录不同，旧数据不会自动迁移；如需带历史升级，需手工拷贝 `state/`、`generated-images/`、`mcp-servers.json` 到新目录。凭据存储（DPAPI）格式与 Electron safeStorage 不互通，API Key 需重新录入一次。

## 已知差距清单（相对 Electron 版）

1. **MCP 工具面简化**：stdio/http 两种传输的 JSON-RPC 握手、tools/list、tools/call 均已接通，且 MCP 工具定义会注入 chat/agent 的工具面（`mcp__{server}__{tool}` 命名空间，调用走 `McpManager::call_tool`）。与 Electron 版的差异：MCP 工具在 manual 审批模式下不走写类审批（按非写处理）；工具清单在会话启动时快照，运行中新连接的服务不会热更新到当前会话。
2. **persistence.flush 异步化**：Electron 版是 `sendSync`（同步落盘）；Tauri 无同步 IPC，preload 改为即发即忘 `invoke('persistence_flush')`。渲染层不消费返回值，行为等价但极端情况下（进程秒退）可能丢最后一次写入。
3. **pathForFile 依赖 File.path**：WebView2 的 `File` 对象不暴露磁盘路径；preload 回退 `(file as any).path ?? ''`。拖拽文件取绝对路径的场景在 Tauri 版不可用（Electron 版同样有此限制，行为一致）。
4. **web-tools 网页搜索未迁移**：legacy-main/web-tools.ts（网页抓取/搜索工具）尚未移植到 Rust tools.rs；chat/agent 的 webSearch 相关字段暂被忽略。
5. **workspace-search worker 简化**：Electron 版有独立搜索 worker（workspace-search-worker.ts）；Tauri 版 files_search 在主进程内同步实现，超大工作区下无 worker 隔离。
6. **lm-studio-live-stats / server-capacity / responses-api 等辅助模块未移植**：models.rs 只覆盖 discover/context/checkOnline 三个渲染层实际调用的命令；其余 legacy-main 模块为 Electron 内部逻辑，渲染层不直接依赖。
7. **terminal 编码**：Electron 版有 terminal-encoding.ts（GBK/UTF-8 探测）；Tauri 版 terminal.rs 输出按 UTF-8 lossy 解码推给 xterm，中文 GBK 输出可能乱码。（command_run/code_run 已实现逐行 UTF-8→GB18030 回退解码 + ANSI 剥离，见 commands.rs；xterm 需保留原始 ANSI 序列故 terminal.rs 不做剥离。）

## 已补齐的逻辑（原桩实现，现已对齐 Electron 版）

- **workspace watch/unwatch**（files.rs）：notify 递归监听 + 250ms 防抖批处理；变更分类 content/structure；source 归因 user/agent/external/mixed（写入前登记预期变更，3 秒窗口内命中则归因）；`workspace:changed` 事件 payload 与渲染层 App.tsx 消费面对齐。
- **code_run**（commands.rs）：完整 runners 表（python/node/powershell/cmd/bash），代码经 stdin 喂入；200000 字符上限、2MB 输出上限、20 秒超时；返回 `{stdout, stderr, exitCode, timedOut}`。
- **command_run**（commands.rs）：stdout/stderr 逐行读原始字节再解码（UTF-8 严格→GB18030 回退），ANSI 转义与控制符剥离后发 `command:event`；exit 事件含退出码。
- **MCP stdio/http 连接**（mcp.rs）：stdio 子进程 JSON-RPC 握手（initialize → notifications/initialized → tools/list，30 秒超时）+ 写端/读端自持复用；http Streamable HTTP（Accept: application/json, text/event-stream，SSE 载荷解析）；`mcp_call` 两种传输均可用（120 秒超时），结果格式化对齐 Electron formatMcpToolResult。
- **files_write 用户编辑标记**（files.rs + agent.rs）：写入前登记预期变更；source=user 且 revision>=1 时清理该文件低于已保存版本的锁记录（mark_user_file_edit_saved）。
- **edit_file 工具**（tools.rs，第三轮核对补齐）：完整移植 Electron text-edits.ts 定位阶梯（整行对齐→子串唯一→宽松整行匹配）；空 old_text=追加、空 new_text=删除整行连换行符；同批次多编辑原子性（任一项失败整体不写盘）；编码保留与改动行区间标签对齐 formatEditRanges。同步新增 normalize_tool_args 参数别名归一（tool-validation.ts）。
- **工具调用去重 + 跨轮死循环检测**（agent.rs，第三轮核对补齐）：同轮逐字相同调用只保留第一项（tool-call-dedupe.ts）；跨轮签名相同时发 status 事件并注入 recovery 提示消息。同步对齐 shouldRequestToolApproval（terminal 破坏性命令检测扩展审批）与 skill-reminder.ts（启用技能提醒块钉到请求末尾）。
- **system 消息归并**（llm.rs，第三轮核对补齐）：对齐 models.ts normalizeSystemMessageOrder——全部 system 片段合并进首条 system，避免 chat.rs turn boundary 中途插入的 system 被 llama.cpp 模板丢弃。
- **上下文环与 token 计数全链路**（llm.rs + chat.rs + agent.rs，第四轮运行时反馈补齐）：Rust 后端此前从不发 `type: "context"` 事件，渲染层 ContextRing 与消息底部 token 计数因此永远不显示。现已移植：estimateTextTokens/estimateMessagesContextTokens 估算、usage/timings 载荷合并与完整 TokenUsage 转换（cachedPromptTokens/generationDurationMs/tokensPerSecond/prefillTokensPerSecond，对齐 model-usage.ts）、会话级 UsageLedger（Token 加权平均解码速度）、流式期间 on_usage_progress 实时 contextState 事件 + 每秒限频估算兑底、85% 触发请求前上下文整理（模型摘要替换历史正文保留 system 段）、溢出客户端滑动窗口自救（≤3 次）与硬截断兑底；done 事件 usage 改为账本可见值。

## 构建与运行

```bash
cd lyra-tauri
npm install
npm run typecheck        # 渲染层 + preload 类型检查
cargo check              # 在 src-tauri/ 下；0 error 即通过
npm run tauri dev        # 开发模式（需 cargo 在 PATH：%USERPROFILE%\.cargo\bin）
npm run tauri build      # NSIS 安装包
```

Rust 工具链：stable 1.100.1。若 `cargo` 不在 PATH，用全路径 `%USERPROFILE%\.cargo\bin\cargo.exe`。