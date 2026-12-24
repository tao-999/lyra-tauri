// Chat IPC：OpenAI 兼容流式对话 + 工具循环（read_file/grep/terminal/fetch/write_file/generate_image）。
// 事件通道 chat:event，类型 chunk/reasoning/status/tool/context/done/error。
use std::sync::atomic::Ordering;

use serde_json::{json, Value};
use tauri::{AppHandle, State};

use crate::state::{emit_event, AppState};

const TURN_BOUNDARY: &str = "<turn_boundary>此前带 completed 标记的内容全部是已完成记录，只可提取与本轮直接相关的偏好、事实和既有结论。严禁复盘、分析、评价、总结或继续执行旧请求，也禁止为了展示过程延长思考。紧随此边界后的用户消息是唯一任务，只进行最短必要推理并直接回答。</turn_boundary>";

const MAX_TOOL_ROUNDS: usize = 8;

fn send(app: &AppHandle, request_id: &str, payload: Value) {
    let mut event = payload;
    if let Some(object) = event.as_object_mut() {
        object.insert("requestId".into(), json!(request_id));
    }
    emit_event(app, "chat:event", event);
}

/// 组装初始消息数组：system 指令 + Skill、历史包装、turn boundary、附件注入。
fn build_messages(request: &Value) -> Vec<Value> {
    let mut messages: Vec<Value> = Vec::new();
    let instructions = request.get("instructions").and_then(Value::as_str).unwrap_or("").trim();
    let skills = request
        .get("skills")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let skill_instructions: Vec<String> = skills
        .iter()
        .filter(|skill| skill.get("enabled").and_then(Value::as_bool).unwrap_or(true))
        .map(|skill| {
            format!(
                "Skill：{}\n{}\n{}",
                skill.get("name").and_then(Value::as_str).unwrap_or_default(),
                skill.get("description").and_then(Value::as_str).unwrap_or_default(),
                skill.get("instructions").and_then(Value::as_str).unwrap_or_default()
            )
        })
        .collect();
    let mut instruction_parts: Vec<String> = Vec::new();
    if !instructions.is_empty() {
        instruction_parts.push(instructions.to_string());
    }
    if !skill_instructions.is_empty() {
        instruction_parts.push(skill_instructions.join("\n\n"));
    }
    if !instruction_parts.is_empty() {
        messages.push(json!({ "role": "system", "content": instruction_parts.join("\n\n") }));
    }

    // 历史包装：除最新一条 user 外全部加 completed 标记。
    let request_messages = request
        .get("messages")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let latest_user_index = request_messages
        .iter()
        .rposition(|message| message.get("role").and_then(Value::as_str) == Some("user"))
        .unwrap_or(usize::MAX);
    for (index, message) in request_messages.iter().enumerate() {
        let role = message.get("role").and_then(Value::as_str).unwrap_or("user");
        if index == latest_user_index || role == "system" {
            messages.push(crate::llm::context_message_to_llm(message));
            continue;
        }
        let content = message.get("content").and_then(Value::as_str).unwrap_or_default();
        let wrapped = if role == "user" {
            format!("<completed_history_input index=\"{}\" status=\"completed\">\n{content}\n</completed_history_input>", index + 1)
        } else {
            format!("<completed_history_result index=\"{}\" status=\"completed\">\n{content}\n</completed_history_result>", index + 1)
        };
        let mut converted = crate::llm::context_message_to_llm(message);
        if let Some(object) = converted.as_object_mut() {
            object.insert("content".into(), json!(wrapped));
        }
        messages.push(converted);
    }

    // turn boundary：最新 user 前插 system，其后一条包 current_task。
    let latest_user_index = messages
        .iter()
        .rposition(|message| message.get("role").and_then(Value::as_str) == Some("user"));
    if let Some(index) = latest_user_index {
        messages.insert(index, json!({ "role": "system", "content": TURN_BOUNDARY }));
        if let Some(object) = messages[index + 1].as_object_mut() {
            let content = object
                .get("content")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            object.insert(
                "content".into(),
                json!(format!("<current_task>\n{content}\n</current_task>")),
            );
        }
    }

    // 附件注入最新 user。
    let attachments = request.get("attachments").and_then(Value::as_array).cloned().unwrap_or_default();
    if !attachments.is_empty() {
        if let Some(index) = messages.iter().rposition(|message| message.get("role").and_then(Value::as_str) == Some("user")) {
            let mut extra = String::new();
            for attachment in &attachments {
                if attachment.get("kind").and_then(Value::as_str) == Some("text") {
                    if let Some(text) = attachment.get("text").and_then(Value::as_str) {
                        let name = attachment.get("name").and_then(Value::as_str).unwrap_or_default();
                        extra.push_str(&format!("\n\n<attachment name=\"{name}\">\n{text}\n</attachment>"));
                    }
                } else if attachment.get("kind").and_then(Value::as_str) == Some("file") {
                    let name = attachment.get("name").and_then(Value::as_str).unwrap_or_default();
                    extra.push_str(&format!("\n\n附件：{name}"));
                }
            }
            if !extra.is_empty() {
                if let Some(object) = messages[index].as_object_mut() {
                    let content = object.get("content").and_then(Value::as_str).unwrap_or_default().to_string();
                    object.insert("content".into(), json!(format!("{content}{extra}")));
                }
            }
        }
    }
    messages
}

/// generate_image 工具定义（imageTool 配置存在时注册）。
fn generate_image_tool_definition() -> Value {
    json!({
        "type": "function",
        "function": {
            "name": "generate_image",
            "description": "调用本地 ComfyUI 工作流生成图片。prompt 必须是完整英文画面描述。",
            "parameters": {
                "type": "object",
                "properties": {
                    "prompt": { "type": "string" },
                    "steps": { "type": "integer" },
                    "width": { "type": "integer" },
                    "height": { "type": "integer" }
                },
                "required": ["prompt"]
            }
        }
    })
}

#[tauri::command]
pub async fn chat_start(app: AppHandle, state: State<'_, AppState>, request: Value) -> Result<bool, String> {
    let request_id = request
        .get("requestId")
        .and_then(Value::as_str)
        .ok_or("缺少 requestId")?
        .to_string();
    let stop_flag = state.stop_flag(&request_id);
    stop_flag.store(false, Ordering::SeqCst);

    let app_handle = app.clone();
    // State 是 Arc<T> 的透明包装：转成 'static 生命周期后在后台任务里解引用。
    let state_static: tauri::State<'static, AppState> = unsafe { std::mem::transmute(state) };
    let stop_flag_for_task = stop_flag.clone();
    tauri::async_runtime::spawn(async move {
        let result = run_chat(&app_handle, state_static.inner(), &request, stop_flag_for_task).await;
        match result {
            Ok(usage) => send(&app_handle, &request_id, json!({ "type": "done", "usage": usage })),
            Err(error) => {
                if stop_flag.load(Ordering::SeqCst) {
                    send(&app_handle, &request_id, json!({ "type": "done", "content": "已停止" }));
                } else {
                    send(&app_handle, &request_id, json!({ "type": "error", "content": error }));
                }
            }
        }
        state_static.inner().clear_stop_flag(&request_id);
    });
    Ok(true)
}

/// 请求前上下文整理（对齐 compactBeforeNextModelRequest）：发 compacting 状态 →
/// 模型摘要替换历史正文（保留全部 system 段）→ 失败时滑动/硬截断兑底。
async fn compact_before_next_model_request(
    app: &AppHandle,
    request_id: &str,
    messages: &mut Vec<Value>,
    model: &Value,
    tracker: &mut crate::llm::ContextTracker,
    stop_flag: std::sync::Arc<std::sync::atomic::AtomicBool>,
) {
    if !tracker.compaction_pending || tracker.latest_context_state().is_none() {
        return;
    }
    tracker.compaction_pending = false;
    let mut compacting_state = tracker.latest_context_state().cloned().unwrap_or_default();
    if let Some(object) = compacting_state.as_object_mut() {
        object.insert("compacting".into(), json!(true));
        object.insert("updatedAt".into(), json!(crate::state::now_ms()));
    }
    send(app, request_id, json!({ "type": "context", "usage": tracker.visible_usage(), "contextState": compacting_state }));
    send(app, request_id, json!({
        "type": "status",
        "title": "正在整理上下文",
        "content": "当前任务仍需继续，正在把旧上下文段收束为新的任务状态摘要。"
    }));
    match crate::llm::compact_context_epoch(model, messages, stop_flag).await {
        Ok((summary, usage, _archive)) => {
            tracker.record_usage(&usage);
            // 摘要只替换历史正文，保留全部 system 段（含 turn boundary），确保前缀缓存不分叉。
            let retained_systems: Vec<Value> = messages
                .iter()
                .skip(1)
                .filter(|message| message.get("role").and_then(Value::as_str) == Some("system"))
                .cloned()
                .collect();
            let mut replacement = retained_systems;
            replacement.push(json!({
                "role": "user",
                "content": format!(
                    "<compacted_context_epoch source=\"runtime\" target_ratio=\"{}\">\n{summary}\n</compacted_context_epoch>\n请从摘要记录的未完成位置继续当前任务。",
                    crate::llm::CONTEXT_COMPACTION_TARGET_RATIO
                )
            }));
            messages.splice(1..messages.len(), replacement);
            send(app, request_id, json!({
                "type": "status",
                "title": "上下文整理完成，继续思考",
                "content": "旧上下文段已归档，后续模型请求只携带新的状态摘要。"
            }));
        }
        Err(error) => {
            let (slid, truncated) = crate::llm::shrink_context_after_compaction_failure(messages, model, &error);
            send(app, request_id, json!({
                "type": "status",
                "title": if slid > 0 {
                    "整理请求同样溢出，已客户端滑动窗口"
                } else if truncated > 0 {
                    "模型整理失败，已执行程序级截断"
                } else {
                    "上下文整理失败，保留当前状态"
                },
                "content": if slid > 0 {
                    format!("{error}\n已丢弃并归档最早的 {slid} 条消息，保留最近内容后继续，避免继续溢出窗口。")
                } else if truncated > 0 {
                    format!("{error}\n已丢弃并归档 {truncated} 条较早消息，后续请求只携带保留内容，避免继续溢出窗口。")
                } else {
                    error
                }
            }));
        }
    }
    // finally：按压缩后的真实消息集刷新估算状态。
    let limit_tokens = tracker
        .latest_context_state()
        .and_then(|state| state.get("limitTokens"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    send(app, request_id, json!({
        "type": "context",
        "usage": tracker.visible_usage(),
        "contextState": {
            "usedTokens": crate::llm::estimate_messages_context_tokens(messages),
            "limitTokens": limit_tokens,
            "estimated": true,
            "compacting": false,
            "updatedAt": crate::state::now_ms()
        }
    }));
}

async fn run_chat(
    app: &AppHandle,
    state: &AppState,
    request: &Value,
    stop_flag: std::sync::Arc<std::sync::atomic::AtomicBool>,
) -> Result<Value, String> {
    let request_id = request.get("requestId").and_then(Value::as_str).unwrap_or_default().to_string();
    let model = request.get("model").cloned().unwrap_or(json!({}));
    let workspace_root = request
        .get("workspaceRoot")
        .and_then(Value::as_str)
        .unwrap_or(".")
        .to_string();
    let image_tool = request.get("imageTool").filter(|value| value.is_object()).cloned();

    let mut messages = build_messages(request);

    // 工具面：核心子集 + generate_image（配置存在时）。
    let mut tool_names: Vec<String> = crate::tools::tools_for_permission("read-write-auto")
        .iter()
        .map(|name| name.to_string())
        .collect();
    if image_tool.is_some() {
        tool_names.push("generate_image".to_string());
    }
    let mut tools: Vec<Value> = crate::tools::tool_definitions(&tool_names)
        .as_array()
        .cloned()
        .unwrap_or_default();
    if image_tool.is_some() {
        tools.push(generate_image_tool_definition());
    }
    // MCP 工具：已连接服务的定义追加进工具面（先 clone Arc，锁不跨 await）。
    let mcp_manager = state.mcp.lock().unwrap().clone();
    if let Some(manager) = &mcp_manager {
        tools.extend(manager.tool_definitions());
    }
    let tools_value = if tools.is_empty() { None } else { Some(Value::Array(tools)) };

    // 工具结果预算（对齐 toolResultCharBudget）：按模型窗口折算，未知窗口取保守值。
    let tool_result_budget = crate::tools::tool_result_char_budget(crate::llm::model_limit_tokens(&model));

    let mut tracker = crate::llm::ContextTracker::new();
    // 上下文窗口溢出的客户端自救次数（对齐 contextWindowSlides）；成功一轮后归零。
    let mut context_window_slides = 0usize;
    for _round in 0..MAX_TOOL_ROUNDS {
        if stop_flag.load(Ordering::SeqCst) {
            return Ok(tracker.visible_usage());
        }
        tracker.reset_round();

        // 请求前上下文瘦身：缩窗切换（同会话上次窗口更大）或估算超 70% 时，
        // 把老轮次工具结果换成归档占位符——问答正文与任务快照全保留。
        let conversation_key = request.get("conversationId").and_then(Value::as_str).unwrap_or_default().to_string();
        let evicted = crate::llm::evict_context_before_request(&mut messages, &model, &conversation_key);
        if evicted > 0 {
            send(app, &request_id, json!({
                "type": "status",
                "title": "上下文瘦身 · 老工具结果已归档",
                "content": format!("最近轮次之外的 {evicted} 条工具结果已替换为归档占位符（带工具名与参数指路，需要时可重新调用获取）；用户消息与 AI 正文全部保留。")
            }));
        }

        // 请求前整理：上一轮超过 85% 窗口时先压缩再发请求。
        if tracker.compaction_pending {
            compact_before_next_model_request(app, &request_id, &mut messages, &model, &mut tracker, stop_flag.clone()).await;
        }

        let request_id_clone = request_id.clone();
        let app_clone = app.clone();
        // 每个回调单独克隆捕获物：两个闭包共享同一变量会触发 move。
        let chunk_app = app_clone.clone();
        let chunk_id = request_id_clone.clone();
        let reasoning_app = app_clone.clone();
        let reasoning_id = request_id_clone.clone();
        let usage_app = app_clone;
        let usage_id = request_id_clone;
        let repetition_app = usage_app.clone();
        let repetition_id = usage_id.clone();
        // 流式期间实时进度：实测/估算 usage → contextState 事件（对齐 onUsageProgress）。
        let mut on_usage_progress = |usage: Value| {
            if let Some(state) = tracker.on_usage_progress(usage) {
                let state = tracker.with_limit(state, &model);
                send(&usage_app, &usage_id, json!({ "type": "context", "usage": tracker.visible_usage(), "contextState": state }));
            }
        };
        let stream_result = match crate::llm::stream_chat_completion(
            &model,
            &messages,
            tools_value.as_ref(),
            false,
            None,
            stop_flag.clone(),
            &mut move |content| {
                send(&chunk_app, &chunk_id, json!({ "type": "chunk", "content": content }));
            },
            &mut move |content| {
                send(&reasoning_app, &reasoning_id, json!({ "type": "reasoning", "content": content }));
            },
            &mut on_usage_progress,
            // 流内重复检测命中（对齐 StreamRepetitionGuard）：置闩锁并上报状态。
            &mut move |channel: &'static str| {
                state.repetition_flag(&repetition_id).store(true, Ordering::SeqCst);
                send(&repetition_app, &repetition_id, json!({
                    "type": "status",
                    "title": "检测到重复输出 · 已自动打断",
                    "content": format!("流式{channel}通道在最近窗口内出现高比例 n-gram 循环，运行时已自动打断本次生成。")
                }));
            },
        )
        .await
        {
            Ok(result) => result,
            Err(error) => {
                // 窗口溢出：服务端连整理请求都放不下，客户端自己滑动窗口后原地重发。
                if crate::llm::is_context_window_overflow_error(&error) && context_window_slides < 3 {
                    let limit_tokens = crate::llm::model_limit_tokens(&model)
                        .max(crate::llm::parse_context_window_tokens(&error));
                    if limit_tokens > 0 {
                        let slid = crate::llm::slide_context_window_to_budget(&mut messages, (limit_tokens as f64 * 0.5) as u64);
                        if slid > 0 {
                            context_window_slides += 1;
                            send(app, &request_id, json!({
                                "type": "status",
                                "title": format!("上下文超出窗口，已客户端滑动 {context_window_slides}/3"),
                                "content": format!(
                                    "模型服务报告本次请求放不下（{}）。运行时已丢弃最早的 {slid} 条消息并全文归档，保留最近内容后原地重发。",
                                    error.chars().take(600).collect::<String>()
                                )
                            }));
                            continue;
                        }
                    }
                }
                return Err(error);
            }
        };
        context_window_slides = 0;
        // 轮末终值：入账 + contextState 事件（对齐 completion.contextTokens 后的 onEvent）。
        if let Some(state) = tracker.finish_round(&model, stream_result.usage.as_ref()) {
            send(app, &request_id, json!({ "type": "context", "usage": tracker.visible_usage(), "contextState": state }));
        }
        if stop_flag.load(Ordering::SeqCst) {
            return Ok(tracker.visible_usage());
        }

        // 无工具调用：本轮即最终回答。
        if stream_result.tool_calls.is_empty() {
            return Ok(tracker.visible_usage());
        }

        // 把 assistant 的工具调用消息压回上下文，逐个执行工具。
        let mut assistant_message = json!({
            "role": "assistant",
            "content": if stream_result.content.is_empty() { Value::Null } else { json!(stream_result.content) },
            "tool_calls": stream_result.tool_calls.iter().map(|call| json!({
                "id": call.get("id").and_then(Value::as_str).unwrap_or_default(),
                "type": "function",
                "function": {
                    "name": call.get("name").and_then(Value::as_str).unwrap_or_default(),
                    "arguments": call.get("arguments").cloned().unwrap_or(json!({}))
                }
            })).collect::<Vec<_>>()
        });
        if !stream_result.reasoning.is_empty() {
            assistant_message["reasoning_content"] = json!(stream_result.reasoning);
        }
        messages.push(assistant_message);

        // 旧思考瘦身（对齐 stripOldReasoning）：只保留最新一条思考全文，账本持续瘦身。
        crate::llm::strip_old_reasoning(&mut messages);

        for call in &stream_result.tool_calls {
            let name = call.get("name").and_then(Value::as_str).unwrap_or_default().to_string();
            let args = call.get("arguments").cloned().unwrap_or(json!({}));
            let call_id = call.get("id").and_then(Value::as_str).unwrap_or_default().to_string();
            send(app, &request_id, json!({
                "type": "tool",
                "title": format!("调用工具 {name}"),
                "toolName": name,
                "toolArgs": args
            }));

            let output = if name == "generate_image" {
                handle_generate_image(app, state, request, &args).await
            } else if name.starts_with("mcp__") {
                // MCP 工具分发：走 McpManager.call_tool。
                match &mcp_manager {
                    Some(manager) => manager.call_tool(&name, args.clone()).await,
                    None => Err(format!("MCP 管理器未初始化：{name}")),
                }
            } else {
                crate::tools::execute_tool(&workspace_root, &name, &args).await
            };
            // 工具结果按模型预算裁剪（对齐 toolResultForModel）。
            let model_content = match output {
                Ok(text) => crate::tools::tool_result_for_model(&name, &text, tool_result_budget),
                Err(error) => format!("工具执行失败：{error}"),
            };
            messages.push(json!({
                "role": "tool",
                "tool_call_id": call_id,
                "content": model_content
            }));
        }
        // 重复打断：消费闩锁后直接终止，不再进入下一轮。
        if state.take_repetition(&request_id) {
            return Ok(tracker.visible_usage());
        }
    }
    Ok(tracker.visible_usage())
}

/// generate_image 工具执行：入队图片请求；未配置工作流时返回配置提示。
async fn handle_generate_image(
    app: &AppHandle,
    state: &AppState,
    request: &Value,
    args: &Value,
) -> Result<String, String> {
    let Some(image_tool) = request.get("imageTool").filter(|value| value.is_object()) else {
        return Ok("generate_image 未配置：请在图片设置中选择 ComfyUI 工作流。".to_string());
    };
    let Some(workflow) = image_tool.get("workflow").filter(|value| value.is_object()) else {
        return Ok("generate_image 未配置：当前没有选中的 ComfyUI 工作流，请先在图片设置中选择。".to_string());
    };
    let prompt = args.get("prompt").and_then(Value::as_str).ok_or("缺少 prompt")?;
    let base_url = image_tool.get("comfyBaseUrl").and_then(Value::as_str).unwrap_or_default();
    let model = request.get("model").cloned().unwrap_or(json!({}));
    let checkpoint = workflow
        .get("selectedModel")
        .or_else(|| workflow.get("defaultModel"))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let image_request = json!({
        "requestId": format!("{}-img", state_now()),
        "model": model,
        "baseUrl": base_url,
        "workflow": workflow,
        "prompt": prompt,
        "contextMessages": request.get("messages").cloned().unwrap_or(json!([])),
        "workspaceRoot": request.get("workspaceRoot").cloned().unwrap_or(json!("")),
        "steps": args.get("steps").and_then(Value::as_u64).unwrap_or_else(|| workflow.get("defaultSteps").and_then(Value::as_u64).unwrap_or(20)),
        "width": args.get("width").and_then(Value::as_u64).or(workflow.get("defaultWidth").and_then(Value::as_u64)).unwrap_or(1024),
        "height": args.get("height").and_then(Value::as_u64).or(workflow.get("defaultHeight").and_then(Value::as_u64)).unwrap_or(1024),
        "checkpoint": checkpoint
    });
    let request_id = image_request.get("requestId").and_then(Value::as_str).unwrap_or_default().to_string();
    crate::image::enqueue(app.clone(), state, image_request).await?;
    Ok(format!("图片任务已入队（{request_id}），产出将出现在图片会话中。"))
}

fn state_now() -> u128 {
    crate::state::now_ms()
}

#[tauri::command]
pub fn chat_stop(state: State<AppState>, request_id: String) -> Result<bool, String> {
    let flag = state.stop_flag(&request_id);
    flag.store(true, Ordering::SeqCst);
    Ok(true)
}

#[tauri::command]
pub fn chat_interrupt_repetition(state: State<AppState>, request_id: String) -> Result<bool, String> {
    let flag = state.repetition_flag(&request_id);
    flag.store(true, Ordering::SeqCst);
    Ok(true)
}