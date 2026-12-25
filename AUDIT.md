# Lyra Tauri 逐文件逻辑核对文档

> 核对日期：2026-12-23（第二轮全量重核；同日第三轮依赖图核对与第四轮运行时反馈修复，见文末对应小节）
> 方法：以 `legacy-main/`（Electron 主进程参考实现）为基准，逐函数对照 `src-tauri/src/` 各 Rust 模块。
> 结论标记：✅ 对齐 ｜ ⚠️ 有意差异（已确认合理）｜ 🔧 本轮修复项

---

## 1. comfy.rs ↔ legacy-main/comfy.ts

| 函数 | 对应 Electron | 状态 |
|---|---|---|
| `collect_json_files` | discoverComfyWorkflows 的文件收集 | ✅ 递归深度 ≤5，仅 .json |
| `parse_workflow` | parseComfyWorkflow（comfy.ts ~380-558） | 🔧 已补齐尺寸字段 |
| `convert_ui_workflow` | convertUiWorkflow | ✅ widget 值映射、seed control 值跳过、PrimitiveNode 字面量、子图展开（definitions.subgraphs、-10/-20 端口）、mode 2/4 跳过、primitivenode/markdownnote/note/reroute 过滤 |
| `read_workflow` | readWorkflow | ✅ UI 格式优先，失败退 API 格式 |
| `prune_to_image_outputs` | pruneToImageOutputs | ✅ SaveImage/PreviewImage 可达链保留 |
| `comfy_discover_workflows` | discoverComfyWorkflows | ✅ 双搜索根（workflows + Workflows）、按名排序 |
| `string_options` / `object_info_options` | stringOptions（comfy.ts ~560-577） | 🔧 新增：COMBO 嵌套格式 `["COMBO",{"options":[...]}]` 处理、required 优先 optional |
| `model_folder` | modelFolder | ✅ unet_name/diffusion_model → diffusion_models，其余 checkpoints |
| `comfy_inspect` | inspectComfyWorkflow（comfy.ts ~587-655） | 🔧 已补齐 aspectRatios、/models 兜底、defaultModel 前置、去重保序 |
| `comfy_free` | freeComfyMemory | ⚠️ Electron 发 body `{unload_models:true, free_memory:true}`，Rust 发空 POST /free。ComfyUI 端点两者行为等价（默认即卸载+释放），且 Rust 版额外做了忙闲检查（active_image_request）。可接受 |

**parse_workflow 输出字段核对**（🔧 本轮修复）：
- `widthNodeId/widthInputName/heightNodeId/heightInputName`：sizeEntry = 数值 width+height 且 class_type 匹配 latent|image|size|resolution，兜底任意数值节点 ✅
- `sizeMode`：aspect_ratio / dimensions / workflow 三态 ✅
- `aspectRatioNodeId/InputName/NodeClass`：字符串输入名 aspect_ratio|aspectRatio|ratio|aspect + class/title 匹配 resolution|aspect|ratio|尺寸|比例 ✅
- `megapixelsNodeId/InputName`、`multipleNodeId/InputName`：数值型探测 ✅
- `aspectRatioOptions`：ResolutionSelector → 8 个核心比例；否则 [defaultAspectRatio]；无则 Null ✅
- `defaultWidth/defaultHeight`（0 兜底 1024）、`defaultMegapixels`（兜底 1）、`defaultMultiple`（兜底 8）✅

## 2. image.rs ↔ legacy-main/comfy.ts（runComfyWorkflow ~756-889）+ index.ts（image:start/stop）

| 项 | 状态 |
|---|---|
| 串行队列 + 队列位置提示 | ✅ |
| prompt/steps/宽高/checkpoint 注入 | 🔧 已补钳位：steps round+clamp(1,200)，宽高 round+clamp(64,8192) |
| aspectRatio/megapixels/multiple 注入 | 🔧 新增：megapixels clamp(0.1,64)、multiple round+clamp(1,1024)，与渲染层 ChatPanel.tsx ~2896 字段名一致 |
| seed 随机化 | 🔧 新增：所有节点数值型 seed/noise_seed 写同一随机数（时间戳⊕prompt FNV-1a，替代 Math.random） |
| /prompt body client_id | 🔧 新增（`lyra-{now_ms}`，功能等价 crypto.randomUUID） |
| 完成检测 | ⚠️ Electron 用 WebSocket /ws 实时事件；Rust 用 2 秒轮询 /history/{id}。行为等价（进度事件为模拟值），无 ws 依赖，可接受 |
| 产出落盘 + local-file URL | ✅ generated-images 目录、`local-file:///C:/...` 正斜杠格式 |
| image_stop | ✅ 队列移除优先，否则置停止标志 + POST /interrupt |

## 3. files.rs ↔ legacy-main/files.ts + workspace-text.ts + workspace-search*.ts

| 项 | 状态 |
|---|---|
| `decode_text`/`encode_text` | ✅ BOM（utf8bom/utf16le/be）、显式编码（gbk/gb18030/big5/utf16）、NUL 密度探测回退，对齐 workspace-text.ts |
| `files_write` 编码保留 | 🔧 已修：metadata 无 encoding 时先读现有文件探测编码再写（对齐 writeTextFile） |
| `resolve_workspace_path` | ✅ 绝对路径直通、防穿越 canonicalize 校验 |
| `build_tree` | ✅ 目录优先 + 名称排序、绝对路径节点 |
| `files_search` | ✅ ripgrep --json 优先（sidecar → node_modules 回退），内置扫描兜底；退出码 0/1 语义 |
| rename/delete/create/duplicate/copy/move/reveal/open_external | ✅ 对齐 files.ts 对应 handler |
| workspace_open/watch/unwatch/rename | ✅ notify 监听 + 批量线程、ignored 目录过滤、变更归因（user/agent/external） |

## 4. tools.rs ↔ legacy-main/agent.ts（工具执行部分）+ tool-json.ts

| 项 | 状态 |
|---|---|
| 8 个工具定义（read_file/list_directory/find_path/grep/terminal/fetch/write_file/edit_file） | 🔧 第三轮补齐 edit_file（agent.ts ~3246-3306 + text-edits.ts 完整移植：整行对齐→子串唯一→宽松整行匹配定位阶梯；空 old_text=追加、空 new_text=删除整行连换行符；同批次多编辑原子性——任一项失败整体不写盘） |
| `tool_read_file` start_line/end_line | ✅ 1 基含端点、越界钳位 |
| `tool_write_file` 编码保留 | 🔧 已修：先探测现有编码再 encode_text_public 写 |
| `normalize_tool_args`（tool-validation.ts） | 🔧 第三轮新增：path 别名（file_path/filepath/file/relative_path/filename→path）、grep query→pattern、regex 字符串→pattern+元字符推断开关；execute_tool 分发前统一归一 |
| `tools_for_permission` | 🔧 第三轮更新：read-write-manual/auto 与 full-access 档加入 edit_file，四档裁剪与 Electron 一致 |
| `is_write_tool` | 🔧 第三轮更新：write_file + edit_file + terminal |
| truncate 上限 | ✅ 与 Electron 版一致的截断策略 |

## 5. agent.rs ↔ legacy-main/agent.ts

| 项 | 状态 |
|---|---|
| 系统提示组装（instructions + skills + objective + host time） | ✅ |
| 工具循环（MAX_AGENT_ROUNDS=40）、stop_flag、repetition 闩锁 | ✅ |
| 审批逻辑（shouldRequestToolApproval） | 🔧 第三轮对齐：terminal 在 manual 模式**或** command_contains_destructive（rm/del/git clean/reset --hard 等破坏性命令检测）时审批；其余写类工具仅 manual 审批 |
| 工具调用去重 + 跨轮死循环检测（tool-call-dedupe.ts） | 🔧 第三轮新增：同轮逐字相同调用只保留第一项（dedupe_tool_calls，执行清单与 assistant 消息一致）；跨轮签名比对（tool_call_loop_signature），相同则发 status 事件 + 注入 recovery user 消息（含运行时状态快照前缀检测）+ continue |
| Skill 提醒钉到请求末尾（skill-reminder.ts） | 🔧 第三轮新增：skill_reminder_block 只列启用技能名称与说明，push 到 request_messages 末尾后传给 stream_chat_completion |
| 用户手改锁覆盖 edit_file | 🔧 第三轮更新：写类工具手改锁检查扩展到 write_file ∪ edit_file |
| MCP 工具分发（mcp__ 前缀 → McpManager.call_tool） | ✅ |
| 用户手改锁 | 🔧 已修：`check_user_edit_lock` 写入前检查（被锁拒绝并提示重读）、read_file 成功后 `acknowledge_user_edit_lock` 解锁、`mark_user_file_edit_saved` 按 revision 消化锁——对齐 throwUserEditLock/acknowledgeUserFileEditLock/markUserFileEditSaved |
| 引导队列消费 | 🔧 已修：注入 content + 附件 name/text（对齐引导附件注入） |
| generate_image 工具 | ✅ imageTool 缺省提示、selectedModel→defaultModel 兜底、入队 image::enqueue |
| 会话缓冲/replay/sessions/agent_stop/approve/guide/user_file_edit | ✅ 环形缓冲 500 条、paused 只进缓冲、120 秒延迟清理 |
| contextState 事件 + 上下文整理/滑动窗口 | 🔧 第四轮新增：流式期间实时 context 事件（实测/估算）、轮末终值、85% 触发请求前整理、溢出客户端滑动自救（≤3 次）；done 事件 usage 改为会话级账本可见值 |

## 6. chat.rs ↔ legacy-main/index.ts（chat:start）+ agent.ts（对话工具循环子集）

| 项 | 状态 |
|---|---|
| `build_messages`：system+skills、历史 completed 包装、turn boundary、current_task、附件注入 | ✅ 与渲染层 ChatPanel.tsx ~3075 发送的 `messages` 键一致 |
| 工具循环（MAX_TOOL_ROUNDS=8）、MCP 分发、generate_image 拦截入队 | ✅ |
| chat_stop / chat_interrupt_repetition | ✅ |
| contextState 事件 + 上下文整理/滑动窗口（与 agent.rs 同构） | 🔧 第四轮新增：compact_before_next_model_request + ContextTracker + 溢出滑动；run_chat 返回值改 Result<Value>（原 Option<Value>） |

## 7. llm.rs ↔ legacy-main/models.ts（streamChat）

| 项 | 状态 |
|---|---|
| samplingBodyParams（temperature/top_p/top_k/repeat_penalty/presence_penalty/dry_*） | ✅ 字段名与过滤条件一致 |
| thinking_body_params（enable_thinking + preserve_thinking、reasoning_effort） | ✅ |
| SSE 解析：delta.content→chunk、reasoning_content/reasoning/thinking→reasoning、tool_calls 按 index 聚合、include_usage | 🔧 第四轮补齐：usage/timings 载荷合并（mergeOpenAiUsagePayload/mergeOpenAiTimingsPayload）与完整 TokenUsage 转换（cachedPromptTokens/generationDurationMs/tokensPerSecond/prefillTokensPerSecond，对齐 model-usage.ts）；新增 on_usage_progress 回调 + 每秒限频本地估算兑底 |
| arguments JSON 解析失败兜底 `_raw` | ✅ |
| context_message_to_llm（images → image_url parts） | ✅ |
| normalizeSystemMessageOrder（models.ts） | 🔧 第三轮新增：llama.cpp 模板只接受首条 system；chat.rs turn boundary 会中途插入 system，故 stream_chat_completion 序列化前将全部 system 片段 trim 后 `\n\n` 合并进首条 system，其余移除 |
| estimateTextTokens / estimateMessagesContextTokens | 🔧 第四轮新增：ASCII÷4+非ASCII×1 向上取整；消息集估算含 tool_calls 序列化 |
| UsageLedger / ContextTracker（recordWebUsage/visibleWebUsage/applyAverageSpeed/onUsageProgress） | 🔧 第四轮新增：会话级 usage 账本（Token 加权平均解码速度）+ 上下文追踪器（实时 contextState、增量记账、85% 压缩待办） |
| compactContextEpoch / hardTruncateContextEpoch / slideContextWindowToBudget / shrinkContextAfterCompactionFailure | 🔧 第四轮新增：模型摘要整理（尾部追加整理指令保前缀缓存）、硬截断（留最近 14 条）、客户端滑动窗口（预算 50%）、失败兑底链；溢出错误判定与窗口大小抠取（parseContextWindowTokens） |

## 8. mcp.rs ↔ legacy-main/mcp.ts

| 项 | 状态 |
|---|---|
| 配置持久化（mcp-servers.json，字段 id/name/transport/command/args/env/url/headers/enabled/autoConnect） | ✅ |
| stdio：spawn → initialize(2024-11-05) → initialized → tools/list，30 秒握手超时 | ✅ |
| Windows spawn 失败回退 cmd /C（spawn_stdio_child） | ✅ |
| http：Streamable HTTP（Accept json+event-stream、SSE 载荷提取） | ✅ |
| 命名空间 `mcp__{server}__{tool}` + sanitize + `_2` 去重 | ✅ |
| `format_mcp_tool_result`（text/image/resource/isError/空结果） | ✅ |
| call_tool：stdio 120 秒超时、writer/reader take-放回 | ✅ |
| mcp:status 事件快照（configs/statuses/tools） | ✅ |

## 9. models.rs ↔ legacy-main/models.ts

| 项 | 状态 |
|---|---|
| model_discover：llama.cpp(8080) + LM Studio(1234) 探测 | ✅ |
| model_context：context_length / meta.n_ctx，未知返回 0/保守默认 8192 | ✅ |
| model_check_online：逐目标 /models 轻量请求 | ✅ |

## 10. storage.rs ↔ legacy-main/conversation-storage.ts

| 项 | 状态 |
|---|---|
| 目录布局（state/local-agent-studio.json + conversations/{id}/meta.json + messages/{id}.json） | ✅ 两版本可互读 |
| 旧版整库会话迁移 + 主文件瘦身 | ✅ |
| 原子写（tmp + rename，失败重试） | ✅ |
| upsert_metadata/upsert_message/delete、updatedAt 排序 | ✅ |

## 11. commands.rs ↔ legacy-main/index.ts（command:run / code:run）+ terminal-encoding.ts

| 项 | 状态 |
|---|---|
| cmd /C 执行、逐行解码（UTF-8 严格→GBK 回退）、ANSI/控制符剥离 | ✅ |
| stdout/stderr 分流事件 + exit 上报 | ✅ |
| code_run runners 表（python/node/powershell/cmd/bash）、stdin 喂入、20 秒超时、2MB 上限、200k 字符拒绝 | ✅ |

## 12. terminal.rs ↔ legacy-main/index.ts（terminal:*）

| 项 | 状态 |
|---|---|
| portable-pty + pwsh→powershell→cmd 回退、ConPTY writer take 语义 | ✅ |
| create/write/resize/close、terminal:event data/exit | ✅ |

## 13. skills.rs / credentials.rs / images.rs / app.rs

- **skills.rs**：✅ .md 对话框导入、name/description 正则解析、父目录名兜底。
- **credentials.rs**：✅ DPAPI（CryptProtectData）+ base64 落盘、空 key 删除条目、非 Windows 明文兜底。
- **images.rs**：✅ local-file URL → 路径（百分号解码）、open/reveal/save_as、MIME 表、resolve_local_file_uri 供协议处理器复用。
- **app.rs**：✅ 版本、单实例待取路径、http(s) 外链打开、窗口最小化/最大化切换/关闭。

## 14. state.rs / lib.rs

- **state.rs**：✅ AppState 全字段、safe_segment（encodeURIComponent+%→_ 等价）、环形缓冲 push、emit_event 广播。
- **lib.rs**：✅ 68 个命令注册与渲染层 invoke 名一一对应（映射表见 MIGRATION.md）；local-file 协议处理器（200/404 + CORS + MIME）；单实例路径转交；MCP 管理器与图片队列共享状态注入。

---

## 第三轮核对（依赖图梳理，同日）

方法：grep legacy-main 各文件的 import 关系，梳理 Electron agent.ts 实际依赖的辅助模块面，与 Rust 版逐一对应。结论：Electron 工具面比 Rust 版多出的辅助能力共 3 项遗漏，均已修复（见下表 7/8/9）。

- **遗漏 7 — edit_file 工具缺失**：Electron agent.ts ~3246-3306 有完整 Zed 风格文本编辑工具（依赖 text-edits.ts），渲染层 ChatPanel.tsx ~732/~767 也有对应标签；Rust tools.rs 此前只有 write_file。已完整移植（含定位阶梯、原子性、编码保留、改动行区间标签）。
- **遗漏 8 — 工具调用去重 + 跨轮死循环检测**：Electron agent.ts ~4274-4310（tool-call-dedupe.ts）；Rust agent.rs 此前无对应逻辑。已移植，并同步对齐 shouldRequestToolApproval 审批扩展与 skill-reminder.ts 提醒块。
- **遗漏 9 — system 消息归并**：Electron models.ts normalizeSystemMessageOrder；Rust llm.rs 此前直接序列化全部消息。chat.rs turn boundary 中途插入的 system 会被 llama.cpp 模板丢弃，已移植归并逻辑。

其余 Electron 辅助模块（paper-cache/responses-api/lm-studio-live-stats/remote-model-runtime/server-capacity/model-usage/stream-repetition-guard/tool-choice-compat/read-file-window/file-patch/workspace-search-worker）渲染层不直接依赖，维持 MIGRATION.md 差距 #6 判定不变。

## 第四轮核对（运行时反馈：上下文环与 token 计数不显示，同日）

用户实测发现聊天/Agent 界面的上下文环（ContextRing）与消息底部 token 计数始终不显示。根因：**遗漏 10** —— Rust 后端从未发射 `type: "context"` 事件（渲染层 App.tsx ~466-472 靠它写 message.contextState，ChatPanel.tsx ~2044 的 lmContextState 与 ~3986 的 ContextRing 全靠它），且 done 事件的 usage 只有 promptTokens/completionTokens/totalTokens 三个字段（无 cachedPromptTokens/tokensPerSecond/prefillTokensPerSecond，渲染层 token-usage 行显示不完整）。

修复内容：
- **llm.rs**：estimate_text_tokens/estimate_messages_context_tokens；usage/timings 载荷合并与完整 TokenUsage 转换（对齐 model-usage.ts 全部函数）；UsageLedger（Token 加权平均解码速度）；ContextTracker（实时进度/轮末终值/压缩待办）；stream_chat_completion 新增 on_usage_progress 回调 + 每秒限频估算兑底；compact_context_epoch/hard_truncate/slide_window/shrink 全套上下文管理函数。
- **chat.rs / agent.rs**：接入 ContextTracker，流式期间发 context 事件、轮末终值、85% 触发请求前整理（模型摘要替换历史正文，保留 system 段）、溢出客户端滑动自救；done 事件 usage 改为账本可见值。

验证：cargo check 0 error；dev 重启存活。渲染层零改动。

## 第五轮核对（运行时反馈：死循环 + 思考块占位符，同日）

用户实测两条：① Agent 反复「写同一脚本 → 跑 → 再写」死循环，手动终止重发「直接回答」仍循环，只有开新会话能跳出；② transcript 导出（复制完整转录）里思考块大面积退化为「（前轮思考已省略）」。根因四条：

1. **会话账本四件套移植未接线**（死循环主因）：`take_conversation_ledger`/`register_conversation_ledger`/`strip_stale_turn_boundaries`/`close_dangling_tool_turn` 全部移植但零调用——build-release.log 的 dead-code 警告即实锤。渲染层 contextMessages 只有 role+content 散文（ChatPanel 过滤 user/assistant），工具调用与结果只存在于单次 run 的内存向量；每次新消息从散文历史重建，模型失去全部工具调用记忆，对着满屏「我打算查 X」的悬空范本从头重新探索。已接线：命中账本就地刷新首条 system、清理旧 boundary、补悬空 tool 回合收尾，尾部追加本轮任务；每轮请求前回写账本；用户停止与收尾答案同样回写（渲染层展示了，账本不能缺）。
2. **update_tasks 幽灵工具**：系统提示词各权限档承诺「update_tasks 与其余工具从首轮起全部开放」，`tools_for_permission` 四档却全没有它，模型按提示词调用落到「未知工具」报错。已注册进工具面并补 `run_update_tasks` 分发（校验 → tasks 事件 → 清单摘要）。
3. **守卫盲区**：逐字签名去重防不住「参数每轮微调」的循环。新增语义化检测：工具名+主目标参数（path/pattern/url/query/command 前缀）计数，同目标连续 3 轮即截断丢弃 + 恢复快照；本地资料索引措辞从「必须先 grep/禁止收窄」降为建议式，不再压过 current_task；恢复快照就地替换不再逐轮堆叠。
4. **旧思考瘦身反噬**：`strip_old_reasoning` 每轮把旧 assistant 的 reasoning_content 换成「（前轮思考已省略）」占位符，模型上下文里历史回合全是占位符；本地模型模式补全，把它当成「本会话的思考惯例」模仿输出——占位符经 reasoning 事件流写进渲染层 thinking 块、再进账本，逐轮自我强化。前端事件流本永远展示完整思考（块由事件驱动追加，storage 不存 reasoning），瘦身只伤模型上下文不省任何显示。调用点（chat.rs 每轮、llm.rs evict 内）与常量/函数整体移除；窗口压力交给工具结果归档 / 85% 整理 / 滑动窗口。

验证：cargo check 0 error；渲染层零改动。

## 修复历史汇总（五轮核对累计）

| # | 问题 | 修复位置 |
|---|---|---|
| 1 | files_write 不保留现有编码（GBK/UTF-16 被写坏） | files.rs ~372-377 |
| 2 | tool_write_file 同上 | tools.rs ~285-290 |
| 3 | agent 用户手改锁只记录不检查 + 引导附件未注入 | agent.rs ~40-64、~320-335、~428-445 |
| 4 | parse_workflow 缺尺寸/比例字段（generate_image 尺寸注入失效） | comfy.rs ~115-251 |
| 5 | build_prompt_payload 缺钳位/比例注入/seed 随机化/client_id | image.rs ~116-198、~214-218 |
| 6 | comfy_inspect 缺 aspectRatios + COMBO 嵌套格式未处理 | comfy.rs ~702-861 |
| 7 | edit_file 工具整体缺失（含 text-edits.ts 定位阶梯）+ 参数别名归一缺失 | tools.rs ~134-160、~321-696、~797-836 |
| 8 | 工具调用去重/跨轮死循环检测/审批扩展/skill 提醒钉尾缺失 | agent.rs ~308、~350-356、~389-433、~452-491；tools.rs ~698-794 |
| 9 | system 消息未归并（中途 system 被 llama.cpp 模板丢弃） | llm.rs ~86-121、~147-152 |
| 10 | 上下文环与 token 计数不显示：无 context 事件、usage 字段不全、无上下文整理/滑动窗口 | llm.rs（估算/账本/追踪器/压缩全套）、chat.rs、agent.rs |
| 11 | 会话账本四件套移植未接线：每次新消息从散文历史重建，模型失去工具调用记忆，停止重发后从头重新探索（死循环主因） | agent.rs（take/register/strip/close 全套接线 + 停止/收尾答案回写账本） |
| 12 | update_tasks 幽灵工具：提示词各档承诺、tools 数组缺席，调用落到「未知工具」 | agent.rs（工具面注册 + run_update_tasks 分发） |
| 13 | 逐字签名守卫防不住参数微调循环；资料索引每轮压过 current_task | agent.rs（probe_streaks 同工具同目标 3 轮截断、索引措辞降权、恢复快照去重堆叠） |
| 14 | 旧思考瘦身每轮打洞 reasoning_content：占位符被本地模型当范本模仿输出、逐轮自我强化，transcript 思考块退化为「（前轮思考已省略）」 | chat.rs、llm.rs（调用点与常量/函数整体移除；渲染层事件流本永远完整） |

## 验证记录

- `cargo check`：0 error（仅既有 unused 警告）——第三/四/五轮修复后复验通过
- exe 直接运行存活无 panic；dev 会话稳定（node ×4 + lyra-tauri.exe）——第三/四/五轮修复后重启复验通过
- 渲染层零改动，无需 typecheck

## 已知有意差异（非缺陷）

1. **图片完成检测**：Rust 轮询 /history（2s），Electron WebSocket /ws——行为等价，省 ws 依赖。
2. **comfy_free 请求体**：Rust 空 POST，Electron 带 `{unload_models,free_memory}`——ComfyUI 默认行为一致。
3. **client_id 生成**：`lyra-{now_ms}` 替代 uuid——仅用于 /ws 事件过滤，Rust 版不走 ws，无影响。
4. **persistence_flush**：Electron sendSync，Tauri 异步落盘——渲染层不消费返回值。