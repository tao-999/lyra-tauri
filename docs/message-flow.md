# Lyra 发消息完整工作流（Electron 原版权威参照）

> 权威源：`C:\Users\ADMIN\.gemini\antigravity\scratch\Lyra`
> 参照文件：`src/main/agent.ts`（4797 行）、`src/main/models.ts`（3062 行）、`src/shared/thinking.ts`（220 行）
> 行号均为 `git show HEAD:<path>` 的行号。

---

## 一、Agent 模式（agent.start → runAgent）

### 1.1 入口与账本键

```
agent_start(payload)
  ├─ agentLedgerKey = `agent:${request.session.conversationId}`     [agent.ts:3556-3558]
  ├─ pinnedPrefix = takeConversationPrefix(agentLedgerKey)           [agent.ts:3559]
  │    └─ 命中 → systemContent = pinnedPrefix.systemContent（冻结复用）
  │    └─ 未命中 → systemContent = `${systemPrompt}\n${skillInstructions}` [agent.ts:3611]
  ├─ localResourceIndex = buildLocalResourceIndex(                   [agent.ts:3550-3554]
  │      request.workspaceRoot, runtimeHistoryArchive, historyEnabled)
  └─ runAgent(request, signal, send, requestApproval, ...)           [agent.ts:1688]
```

### 1.2 历史检索门控（关键！）

```
historySearchEnabled = request.historyEnabled !== false
                    && request.continuousContext === false            [agent.ts:1718-1719]
runtimeHistoryArchive = historySearchEnabled ? [...request.historyArchive] : []  [agent.ts:1720-1722]
historyEnabled = historySearchEnabled                                  [agent.ts:1723]
```

**连续上下文开启时 `historySearchEnabled = false`：**
- `runtimeHistoryArchive = []`（空）→ grep 历史返回空
- `buildLocalResourceIndex` 的 `historyEnabled=false` → 索引里 `@history/` 区段写「用户已关闭会话历史读取」 [agent.ts:351-356]
- grep 工具 schema 不注册 `include_history` / `max_history_results` 参数 [agent.ts:2667-2680]
- grep execute 的 `conversationHistory` 字段写 `'未启用会话历史检索'` [agent.ts:2769-2776]

### 1.3 System Prompt 构建

```
systemPrompt = [                                                   [agent.ts:3560-3586]
  request.instructions,
  '你是运行在个人电脑中的 Lyra...',
  '只处理最后一个 <current_task>...',
  request.continuousContext !== false                                [agent.ts:3564-3566]
    ? '最近若干轮对话与工具记录已随上下文连续携带在 <current_task> 之前，
       请直接依据上下文引用，无需 grep 会话历史。'
    : '',
  `当前工作区：${request.workspaceRoot}`,
  '系统当前时间以最后一条用户消息末尾的 <host_runtime_context> 块为准...',
  '本地资料索引（CWD 项目文件路径清单）随每次请求的最后一条消息单独给出...',
  '工具调用必须使用工具列表中的真实函数名...',
  `当前权限模式：${permissionMode}。${modelToolScopeInstruction}`,
  compose(rootAccess ? '文件工具可用绝对路径...' : '全部文件与命令工具只能在当前 CWD 内运行。',
          deleteNeedsApproval ? '删除...需要用户确认。' : '当前权限下所有操作直接执行...'),
  '用户未表达写入意图时不得修改文件...',
  '任务完成后直接给出简洁结果并结束...'
].filter(Boolean).join('\n')

systemContent = pinnedPrefix?.systemContent ?? `${systemPrompt}\n${skillInstructions}`.trim()
```

**注意：分钟级时间戳与 CWD 资料索引不得写入 system 消息**（破坏前缀缓存），
一律由尾部消息提供。 [agent.ts:3568-3571]

### 1.4 currentTaskMessage（尾部）

```
currentTaskMessage = {                                              [agent.ts:3612-3622]
  role: 'user',
  content: `<current_task>\n${request.objective}\n</current_task>`
         + attachmentText + attachmentFiles
         + (restrictedWebInstruction ? `\n\n${restrictedWebInstruction}` : '')
         + `\n\n${hostRuntimeContext(currentTime)}`,
  images: attachmentImages
}
```

`hostRuntimeContext` = `<host_runtime_context source="host_os_clock" authoritative="true">` 块 [agent.ts:626-631]

### 1.5 账本续用（连续上下文核心）

```
if (agentLedgerKey && request.continuousContext === false)
  dropConversationLedger(agentLedgerKey)                            [agent.ts:3625]

continuedAgentLedger = agentLedgerKey && request.continuousContext !== false
  ? takeConversationLedger(agentLedgerKey)                          [agent.ts:3626-3629]
  : undefined

messages = continuedAgentLedger ?? [                                [agent.ts:3630-3646]
  { role: 'system', content: systemContent },
  ...request.contextMessages（包装 completed_history 标签）,
  { role: 'system', content: TURN_BOUNDARY_SYSTEM_TEXT },
  currentTaskMessage
]

if (continuedAgentLedger) {                                         [agent.ts:3647-3660]
  continuedAgentLedger[0] = { role: 'system', content: systemContent }  // 就地刷新首部
  stripStaleTurnBoundaries(continuedAgentLedger)                    // 清旧 boundary
  closeDanglingToolTurn(continuedAgentLedger)                       // 补悬空 tool 收尾
  continuedAgentLedger.push({ role: 'system', content: TURN_BOUNDARY_SYSTEM_TEXT })
  continuedAgentLedger.push(currentTaskMessage)                     // 尾部追加本轮任务
}

if (agentLedgerKey) registerConversationLedger(agentLedgerKey, messages)  [agent.ts:3661]
```

**前缀缓存原理：** 命中账本时旧消息文本逐字节不变，只刷新首部 system + 尾部追加，
后端逐位比较的自动前缀缓存持续命中。 [agent.ts:3623-3624]

### 1.6 前缀冻结

```
if (agentLedgerKey) pinConversationPrefix(agentLedgerKey, {         [agent.ts:3874-3879]
  systemContent,
  tools: buildModelToolDefinitions()
})
```

**本轮前缀立即冻结：** 下一轮只要配置指纹不变，system 与工具 schema 都直接复用这份文本。 [agent.ts:3872-3873]

### 1.7 主循环（while !signal.aborted）

```
while (!signal.aborted) {                                           [agent.ts:3880]
  // 1. 消费引导队列                                                [agent.ts:3882-3895]
  appendQueuedGuidance()
  backgroundCommandOutputs → push <background_command_output>

  // 2. 请求副本（不写回账本）                                      [agent.ts:3900-3907]
  requestMessages = messages.slice()
  if (invalidToolCorrection) requestMessages.push(correction)
  requestMessages.push({ role: 'user', content: localResourceIndex })
  pinSkillReminder(requestMessages, skillReminder)

  // 3. 模型调用                                                    [agent.ts:3908-3960]
  completion = await completeWithTools(
    request.model, requestMessages, modelToolDefinitions, signal,
    forceToolNext ? 'required' : 'auto',
    onReasoning → send({ type: 'reasoning', title: '思考', content }),
    onChunk → send({ type: 'chunk', content }),
    { onUsageProgress, shouldInterruptGeneration, stopStrings, ... }
  )

  // 4. 工具执行                                                    [agent.ts:4564-4792]
  for (callIndex...) {
    send({ type: 'tool', phase: 'start', ... })
    runToolExecution(call) → { result, toolSucceeded, preview }
    messages.push({ role: 'tool', content: toolResultForModel(...), tool_call_id })
    send({ type: 'tool', phase: 'result', ... })
  }

  // 5. 轮末                                                        [agent.ts:4793]
  await compactBeforeNextModelRequest()
}
```

### 1.8 completeWithTools → streamCompleteWithTools

```
completeWithTools(model, messages, tools, signal, toolChoice,
                  onReasoning, onContent, options)                  [models.ts:2867]
  └─ streamCompleteWithTools(...)                                   [models.ts:2214]
       ├─ preparedMessages = normalizeSystemMessageOrder(messages)
       ├─ compatible = compatibleToolRequest(model, preparedMessages, tools, toolChoice)
       ├─ openAiThinkingOptions(model)                              [models.ts:1230-1275]
       │    └─ declaredReasoningRequestOptions(model, enableThinking)  [thinking.ts:130-167]
       │         └─ Basalt 声明了档位 → { reasoning_effort: effort }
       ├─ fetch POST /chat/completions                              [models.ts:2638-2657]
       │    body: { model, messages, tools, tool_choice, stream: true,
       │            stream_options: { include_usage: true },
       │            ...samplingBodyParams, ...openAiThinkingOptions, ...stopStrings }
       └─ SSE 解析                                                   [models.ts:2679-2784]
            ├─ delta.reasoning_content || delta.reasoning || delta.thinking
            │    → normalizedReasoning.push → emitReasoning → onReasoning
            ├─ delta.content → normalizedContent.push → onContent
            └─ delta.tool_calls → pendingToolCalls 聚合
```

**SSE 路由链（Electron 版冗余保护）：**
```
delta.reasoning_content → normalizedReasoning → reasoningTagFilter → appendReasoning → visibleReasoning → onReasoning
delta.content → normalizedContent → channelRouter → thinkRouter → appendContent → visibleContent → onContent
```
`createThinkRouter` / `createReasoningTagFilter` / `createChannelRouter` 处理
非 Basalt 服务端把  标记塞进 content 的情况。 [models.ts:2394-2407]

---

## 二、Chat 模式（chat.start → runWebChat）

### 2.1 入口

```
runWebChat(model, messages, onChunk, signal, onEvent,
           workspaceRoot, historyArchive, allowWebSearch, allowHistory,
           takeManualGenerationInterrupt, skillReminder, conversationId,
           continuousContext = true, imageTool)                     [agent.ts:1074-1089]
```

### 2.2 工作消息构建

```
runtimeMessages = messages（最新 user 消息尾部拼 hostRuntimeContext + restrictedWebInstruction）
                                                                          [agent.ts:1113-1122]
historyTools = allowHistory && !continuousContext ? [grep 工具] : []    [agent.ts:1123-1148]
chatTools = [...historyTools, ...webTools, generateImageToolDefinition]  [agent.ts:1187]

workingMessages = [
  { role: 'system', content: '你处于普通 Chat 模式...' },
  ...runtimeMessages
]                                                                         [agent.ts:1188-1195]
```

### 2.3 账本续用

```
chatLedgerKey = conversationId ? `chat:${conversationId}` : ''          [agent.ts:1197]
if (chatLedgerKey && !continuousContext) dropConversationLedger(chatLedgerKey)
continuedChatLedger = chatLedgerKey && continuousContext
  ? takeConversationLedger(chatLedgerKey) : undefined                   [agent.ts:1199-1200]

if (continuedChatLedger) {                                              [agent.ts:1201-1219]
  // 提取新 head systems + new boundary + currentTask
  continuedChatLedger.splice(0, staleHead, ...newHeadSystems)
  stripStaleTurnBoundaries(continuedChatLedger)
  closeDanglingToolTurn(continuedChatLedger)
  if (newBoundary) continuedChatLedger.push(newBoundary)
  continuedChatLedger.push(currentTask)
  workingMessages = continuedChatLedger
}
if (chatLedgerKey && continuousContext)
  registerConversationLedger(chatLedgerKey, workingMessages)            [agent.ts:1220]
```

### 2.4 主循环

```
while (!signal.aborted) {                                              [agent.ts:1324]
  requestMessages = workingMessages.slice()
  pinSkillReminder(requestMessages, skillReminder)                     [agent.ts:1331-1332]

  completion = await completeWithTools(
    model, requestMessages, chatTools, signal,
    forceTool ? 'required' : 'auto',
    onReasoning → onEvent({ type: 'reasoning', ... }),
    onChunk → onChunk(content),
    { onUsageProgress, shouldInterruptGeneration }
  )                                                                    [agent.ts:1335-1378]

  // 溢出滑动窗口 / repetition / manual_interrupt 恢复                 [agent.ts:1379-1522]
  // 空输出纠正（invalidRetries >= 3 报错）                            [agent.ts:1523-1537]
  workingMessages.push(completion.rawMessage)                          [agent.ts:1539]
  stripOldReasoning(workingMessages)                                   [agent.ts:1541]

  if (!completion.toolCalls.length) {
    // refusedAvailableWeb 纠正 / fetch nudge / 最终回答               [agent.ts:1543-1579]
    return visibleWebUsage()
  }

  const call = completion.toolCalls[0]                                 [agent.ts:1582]
  // grep / search_web / generate_image / fetch_webpage                [agent.ts:1600-1654]
  workingMessages.push({ role: 'tool', content, tool_call_id })        [agent.ts:1668-1672]
  await compactBeforeNextModelRequest()                                [agent.ts:1680]
}
```

**Chat 模式只执行 `toolCalls[0]`**（单调用），Agent 模式执行全部 toolCalls。

---

## 三、思考参数（openAiThinkingOptions）

```
openAiThinkingOptions(model)                                          [models.ts:1230-1275]
  ├─ enableThinking = resolveThinkingEnabled(model)
  ├─ isHyReasoningModel → hyThinkingOptions
  ├─ dashscope → { enable_thinking, reasoning_effort }
  ├─ declaredReasoningRequestOptions(model, enableThinking)           [thinking.ts:130-167]
  │    └─ usesServerDeclaredThinking（reasoningOptions 声明了档位 && 非 LM Studio）
  │         └─ enabled: { reasoning_effort: effort }  ← Basalt 走这条
  │         └─ disabled: 'off' 档 或 { chat_template_kwargs: { enable_thinking: false } }
  ├─ isLmStudioEndpoint && isQwenModel → qwenLmStudioThinkingOptions
  └─ isQwenModel → { reasoning_effort: effort }
```

---

## 四、账本 / 前缀缓存函数

```
takeConversationLedger(ledgerKey)        → 取走（delete）             [agent.ts:784-790]
takeConversationPrefix(ledgerKey)        → 取走（delete）             [agent.ts:792-797]
pinConversationPrefix(ledgerKey, value)  → 存入                       [agent.ts:799-805]
registerConversationLedger(key, msgs)    → clone 存入                 [agent.ts:807-814]
dropConversationLedger(ledgerKey)        → 删除                       [agent.ts:816-822]
stripStaleTurnBoundaries(messages)       → 清旧 boundary              [agent.ts:828-834]
closeDanglingToolTurn(messages)          → 补悬空 tool 收尾           [agent.ts:836-843]
```

---

## 五、Tauri 版逐流程核对表

| # | 流程 | Electron | Tauri | 状态 |
|---|------|----------|-------|------|
| 1 | ledger_key | `agent:${convId}` [3556] | `agent:${conv}` [agent.rs:1134] | ✅ |
| 2 | continuousContext 门控 ledger | [3625-3629] | [agent.rs:1135-1143] | ✅ |
| 3 | 账本续用（刷新 system + strip + close + push） | [3647-3660] | [agent.rs:1144-1154] | ✅ |
| 4 | registerConversationLedger | [3661] | [agent.rs:1156] + 循环内回写 [1242-1244] | ✅ |
| 5 | takeConversationPrefix / pinConversationPrefix | [3559, 3874] | [agent.rs:1260-1278] | ✅（key 不带 agent: 前缀，自洽） |
| 6 | system prompt「无需 grep 会话历史」行 | [3564-3566] | agent.rs:265-271 + 283 | ✅ 已修 |
| 7 | historySearchEnabled 门控（continuousContext === false） | [1718-1722] | agent.rs:1200-1212 | ✅ 已修 |
| 8 | buildLocalResourceIndex historyEnabled 参数 | [351-356] | agent.rs:399 + 444-449 + 457-465 | ✅ 已修 |
| 9 | grep 工具 include_history 参数门控 | [2667-2680] | agent.rs:1657 history_search_enabled 门控 | ✅ 已修 |
| 10 | grep execute conversationHistory 字段 | [2769-2776] | agent.rs:1657 + chat.rs:801 门控 | ✅ 已修 |
| 11 | hostRuntimeContext 尾部 | [3620] | [agent.rs:1114] | ✅ |
| 12 | currentTaskMessage 构建 | [3612-3622] | [agent.rs:1112-1118] | ✅ |
| 13 | requestMessages 尾部（localResourceIndex + skillReminder） | [3900-3907] | [agent.rs:1248-1256] | ✅ |
| 14 | 停止路径保存 reasoning_content | [—] | agent.rs:1353-1360 | ✅（已修） |
| 15 | chat 模式 ledger | [1197-1220] | [chat.rs:378-413] | ✅ |
| 16 | chat 模式 history grep 门控 | [1124] | [chat.rs:426] | ✅ |
| 17 | SSE reasoning_content 解析 | [models.ts:2726] | [llm.rs:1506] | ✅ |
| 18 | reasoning 事件 → thinking block | [agent.ts:3921-3928] | [agent.rs:1307-1309] | ✅ |
| 19 | thinking 参数（reasoning_effort） | [thinking.ts:130-167] | [llm.rs:934+] | ✅ |
| 20 | stripOldReasoning | [1541] | agent.rs:1454 有意移除 | ✅（设计差异） |

---

## 六、差异修复方案

### 差异 #6：system prompt 缺「无需 grep 会话历史」行

**修复：** `build_system_prompt` 加 `continuous_context` 参数，
`continuous_context != false` 时插入：
```
最近若干轮对话与工具记录已随上下文连续携带在 <current_task> 之前，请直接依据上下文引用，无需 grep 会话历史。
```

### 差异 #7-8-9-10：连续上下文开启时历史检索链路未禁用

**修复：** `run_agent` 开头加：
```rust
let history_search_enabled = request.get("historyEnabled").and_then(Value::as_bool).unwrap_or(true)
    && !continuous_context;
let history_archive: Vec<Value> = if history_search_enabled { contextMessages } else { vec![] };
```
`build_local_resource_index` 加 `history_enabled: bool` 参数，
`false` 时 @history/ 区段写「用户已关闭会话历史读取」。
grep 执行处（agent.rs:1627）加 `history_search_enabled` 门控。

---

## 七、前缀缓存 = 0 的根因

服务端缓存命中 0 的原因不是前缀不一致（#1-#5 都对），
而是 **差异 #7-8 让 `@history/` 区段和 grep 历史结果每轮都变**：
- `localResourceIndex` 钉在请求副本尾部（不进账本），本身不破坏前缀。
- 但 `@history/` 虚拟文件出现在索引里 → 模型去读 → 工具结果进账本 → 账本增长。
- 账本增长本身不破坏前缀（尾部追加）。
- **真正破坏前缀的是 `evict_context_before_request`**：老工具结果换占位符，
  改的是账本中部 → 前缀分叉 → 缓存全 miss。

Electron 版同样有 eviction，但连续上下文开启时 `runtimeHistoryArchive = []`，
模型不 grep 历史 → 工具结果少 → eviction 触发少 → 前缀稳定。

**修好差异 #6-7-8 后，前缀缓存命中率自然恢复。**


### 差异 #11：probe_streaks 原地打转误判分段读取 ✅ 已修

**现象**：read_file 分段读同一文件（1-165 → 166-451 → 452-575），行段不同但被判定「同一目标原地打转」，第 3 次调用被截断丢弃。

**根因**：`tool_call_probe_key` 只取第一个路径字段（path/pattern/...）作为 target，不含 start_line/end_line。三次调用的 probe_key 完全相同 → streak 计数到 3 → 误判。

**Electron 原版**：只有逐字签名检测（`toolCallLoopSignature`），没有 probe_streaks。Tauri 版的 probe_streaks 是额外发明，但 target 粒度太粗。

**修复**：probe_key 改为全部参数的序列化（截断 300 字符）。分段读不同行段 → key 不同 → 不误判。真正同参数重复仍由逐字签名检测拦住。

### 差异 #12：新会话 current_task 消息丢失 ✅ 已修（根因级）

**现象**：新会话发「这是什么意思」+ 附件，模型回答「上下文里只有任务说明，还没有具体的任务内容」——答非所问。

**根因**：Electron 版 `continuedAgentLedger ?? [system, ...history, TURN_BOUNDARY, currentTask]`——fallback 数组含 TURN_BOUNDARY + currentTask。Tauri 版的 push 只写在 `if let Some(ledger)` 分支里，新会话（无 ledger）走 else 路径时什么都不 push → objective + 附件根本到不了模型。

**trace 日志实锤**：`[messages] count=1`（只有 system），`[round 0] request_messages=2`（system + resource_index），last_user 是 local_resource_index 而非 current_task。

**修复**：加 else 分支 push TURN_BOUNDARY + current_task_message。


### 差异 #13：read_file 行预算 60K 太小，575 行文件分 3 次读 ✅ 已修

**现象**：read_file 读 575 行文件，每次只返回 ~165 行（60KB 预算），模型被迫分 3 次续读（1-165、166-451、452-575）。界面上看起来像「反复 read 同一文件」。

**根因**：`MAX_TOOL_OUTPUT = 60 * 1024`（60KB），而 Electron 版的 `toolResultCharBudget(contextLength)` = max(6000, 300000 × 0.6) = 180K。Electron 一次能返回 ~480 行，Tauri 只能 ~165 行。

**不是 loop bug**：三次读取的区间是 1-165、166-451、452-575——不重叠，是预算截断 + 模型遵循续读提示的正常行为。但界面上显示模型请求的参数（166-575、452-575），看起来像重叠。

**修复**：`MAX_TOOL_OUTPUT` 从 60KB 改为 180KB，对齐 Electron 的 toolResultCharBudget 量级。

### #14 grep content 模式硬编码 200 条分页 ✅

**症状**：高频词 grep（正文.txt「幽若」500+ 命中）每页只回 200 条 + more=true，
模型被迫 offset 续取，甚至忘带 offset 用相同参数重发 → 撞重复调用签名 →「重复工具调用 · 截断重发」。

**Electron 铁证**（agent.ts 2721-2733 + workspace-search.ts:196）：
`searchWorkspaceDetailed(..., limit=MAX_SAFE_INTEGER, offset, summaryFileLimit=200, ...)`
——limit 不限量，全部命中参与排序；200 只是 perFileTop 摘要文件数。
真正进入上下文的数量由 toolResultBudget（180K 字符）决定，超预算才裁页留 paging。

**修复**（tools.rs tool_grep content 模式）：
删掉 `take(200)`，改为按 MAX_TOOL_OUTPUT-400 字符预算贪心装行，
预算内全量返回；装不完才 more=true + offset 续取提示。
