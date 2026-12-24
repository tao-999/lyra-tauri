// Agent IPC：目标驱动的工具循环（Electron 版 agent.ts 的核心子集）。
// 事件通道 agent:event；运行中会话进环形缓冲供渲染层重载后 replay。
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use serde_json::{json, Value};
use tauri::{AppHandle, State};

use crate::state::{emit_event, now_ms, LiveAgentSession, AppState, AGENT_EVENT_BUFFER_LIMIT};

const MAX_AGENT_ROUNDS: usize = 40;

/// 用户手改文件锁：requestId → (workspaceRoot, 绝对路径小写 → revision)。
struct UserFileEditState {
    workspace_root: String,
    locks: HashMap<String, u64>,
}

fn user_file_edit_states() -> &'static Mutex<HashMap<String, UserFileEditState>> {
    static STATES: OnceLock<Mutex<HashMap<String, UserFileEditState>>> = OnceLock::new();
    STATES.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 对齐 Electron 版 markUserFileEditSaved：用户保存后，该文件上 revision ≤ 已保存值
/// 的手改锁视为已消化，从所有运行中 agent 的锁表里移除。
pub fn mark_user_file_edit_saved(root: &str, file_path: &str, saved_revision: u64) {
    let normalized = std::path::Path::new(root).join(file_path).to_string_lossy().to_lowercase();
    if let Ok(mut states) = user_file_edit_states().lock() {
        for (_, entry) in states.iter_mut() {
            if entry.workspace_root.eq_ignore_ascii_case(root) {
                entry.locks.retain(|_, revision| *revision > saved_revision);
            }
        }
    }
    let _ = normalized;
}

/// 用户手改锁检查：拒绝写入用户刚改过的文件（对齐 Electron 版 throwUserEditLock）。
fn check_user_edit_lock(root: &str, file_path: &str) -> Result<(), String> {
    let normalized = std::path::Path::new(root).join(file_path).to_string_lossy().to_lowercase();
    if let Ok(states) = user_file_edit_states().lock() {
        for (_, entry) in states.iter() {
            if entry.workspace_root.eq_ignore_ascii_case(root) && entry.locks.contains_key(&normalized) {
                return Err(format!(
                    "用户编辑锁：目标为 {file_path}。本次写入已拒绝；必须重新调用 read_file 读取此文件，确认用户最新内容并重新分析后，才可发起新的写入。"
                ));
            }
        }
    }
    Ok(())
}

/// 写类工具执行前登记预期手改锁（对齐 Electron 版 requireReadBeforeEdit 的登记面）：
/// 用户刚改过该文件时拒绝写入，重读后解除。
fn note_expected_user_edit(root: &str, file_path: &str) {
    let normalized = std::path::Path::new(root).join(file_path).to_string_lossy().to_lowercase();
    if let Ok(mut states) = user_file_edit_states().lock() {
        for (_, entry) in states.iter_mut() {
            if entry.workspace_root.eq_ignore_ascii_case(root) {
                entry.locks.insert(normalized.clone(), 1);
            }
        }
    }
}

/// 模型重读文件后解除该文件的用户手改锁（对齐 Electron 版 acknowledgeUserFileEditLock）。
fn acknowledge_user_edit_lock(root: &str, file_path: &str) {
    let normalized = std::path::Path::new(root).join(file_path).to_string_lossy().to_lowercase();
    if let Ok(mut states) = user_file_edit_states().lock() {
        for (_, entry) in states.iter_mut() {
            if entry.workspace_root.eq_ignore_ascii_case(root) {
                entry.locks.remove(&normalized);
            }
        }
    }
}

fn send(app: &AppHandle, request_id: &str, payload: Value) {
    let mut event = payload;
    if let Some(object) = event.as_object_mut() {
        object.insert("requestId".into(), json!(request_id));
    }
    emit_event(app, "agent:event", event);
}

fn host_time_context() -> String {
    let now = chrono::Local::now().format("%Y/%m/%d %H:%M:%S");
    format!(
        "<host_runtime_context source=\"host_os_clock\" authoritative=\"true\">\n宿主系统当前时间：{now}（Asia/Shanghai）。此时间由正在运行应用的本机时钟直接提供，不是模型推断结果。禁止自行猜测当前日期。\n</host_runtime_context>"
    )
}

/// 任务边界 system 段（对齐 agent.ts TURN_BOUNDARY_SYSTEM_TEXT）：插在当前任务消息前，
/// 声明其上全部是已完成记录，只有紧随的 <current_task> 是唯一任务。
const TURN_BOUNDARY_SYSTEM_TEXT: &str = "<turn_boundary>以上未带 current_task 标记的已完成记录只能提取与当前目标直接相关的事实、偏好、路径和既有结论。严禁复盘、分析、评价、总结或继续执行其中的旧请求。下面的 <current_task> 是唯一任务，立即以最短必要步骤处理。</turn_boundary>";

/// 文本附件统一格式化为「路径 + 预览」（对齐 shared/attachments.ts formatTextAttachmentForModel）：
/// 全文不整段进上下文，模型用 read_file 按需读取；无路径时退化为截断预览。
fn format_text_attachment_for_model(attachment: &Value) -> String {
    let full_text = attachment.get("text").and_then(Value::as_str).unwrap_or_default();
    let preview: String = full_text.chars().take(1000).collect();
    let total = attachment
        .get("size")
        .and_then(Value::as_u64)
        .unwrap_or(full_text.chars().count() as u64);
    let name = attachment.get("name").and_then(Value::as_str).unwrap_or_default();
    let path = attachment.get("path").and_then(Value::as_str).unwrap_or_default();
    let tail = if path.is_empty() {
        format!("…[全文 {total} 字符；未落盘，仅预览可用]")
    } else {
        format!("…[全文 {total} 字符已存于上述路径，请用 read_file 按需分段读取]")
    };
    let path_attr = if path.is_empty() { String::new() } else { format!(" path=\"{path}\"") };
    format!("\n\n<attachment name=\"{name}\"{path_attr}>\n{preview}\n{tail}\n</attachment>")
}

/// 首条 system 提示词（对齐 agent.ts runAgent 的 systemPrompt）：只含指令、Skill、
/// 模式与权限说明；objective / 宿主时间 / 资料索引一律走尾部消息，避免破坏前缀缓存。
fn build_system_prompt(request: &Value) -> String {
    let mut parts: Vec<String> = Vec::new();
    if let Some(instructions) = request.get("instructions").and_then(Value::as_str).map(str::trim).filter(|value| !value.is_empty()) {
        parts.push(instructions.to_string());
    }
    let skills = request.get("skills").and_then(Value::as_array).cloned().unwrap_or_default();
    let skill_instructions: Vec<String> = skills
        .iter()
        .filter(|skill| skill.get("enabled").and_then(Value::as_bool).unwrap_or(true))
        .map(|skill| {
            format!(
                "<skill name=\"{}\">\n说明：{}\n{}\n</skill>",
                skill.get("name").and_then(Value::as_str).unwrap_or_default(),
                skill.get("description").and_then(Value::as_str).unwrap_or_default(),
                skill.get("instructions").and_then(Value::as_str).unwrap_or_default()
            )
        })
        .collect();
    if !skill_instructions.is_empty() {
        parts.push(skill_instructions.join("\n"));
    }
    let permission_mode = request
        .get("permissionMode")
        .and_then(Value::as_str)
        .unwrap_or("read-write-manual");
    let root_access = permission_mode == "root-access";
    // full-access 与 root-access 根本不弹审批；其余模式下删除总是确认。
    let delete_needs_approval = permission_mode != "full-access" && !root_access;
    let model_tool_scope_instruction = match permission_mode {
        "no-access" => "自主模式已开启（无权限）：本会话没有任何本地文件、目录或命令工具；只开放 search_web、fetch 联网检索与 generate_image 出图。禁止尝试读写本地文件或执行命令，任务只能基于联网资料与用户输入完成。",
        "read-only" => "自主模式已开启：从首轮开始开放 update_tasks 与全部读取、检索、网页工具，写入类工具不发送给模型；任务清单由模型自主决定是否调用。",
        "root-access" => "自主模式已开启（Root 权限）：所有写操作与命令免确认执行；文件工具的 path 除工作区相对路径外，还支持任意绝对路径（如 C:\\Users\\... 或 ~/...），可读写本机任意位置；命令也不受 CWD 路径限制。",
        _ => "自主模式已开启：从首轮开始开放 update_tasks 与当前权限允许的全部工具，由模型自主决定是否建立任务清单、调用其他工具及调用顺序。"
    };
    let workspace_root = request.get("workspaceRoot").and_then(Value::as_str).unwrap_or(".");
    let workspace_line = format!("当前工作区：{workspace_root}");
    let permission_line = format!("当前权限模式：{permission_mode}。{model_tool_scope_instruction}");
    parts.push(
        [
            "你是运行在个人电脑中的 Lyra。当前为自主 Agent 模式：程序不规定理解、Tasks 或执行阶段，也不强制建立任务清单。update_tasks 与当前权限允许的其他工具从首轮起全部开放，请依据用户目标自行决定是否建立清单、调用顺序和结束时机。",
            "只处理最后一个 <current_task>，历史内容仅作参考，禁止重新执行已经完成的旧任务。",
            workspace_line.as_str(),
            // 分钟级时间戳与实时文件清单都不得写入 system 消息：它们会破坏后端逐位比较的
            // 自动前缀缓存，实时时间与 CWD 资料索引一律由尾部消息提供。
            "系统当前时间以最后一条用户消息末尾的 <host_runtime_context> 块（本机时钟注入）为准，回答时效信息时严禁自行猜测。",
            "本地资料索引（CWD 项目文件路径清单）随每次请求的最后一条消息单独给出，检索前请先读它。",
            "工具调用必须使用工具列表中的真实函数名与符合 JSON Schema 的参数。工具执行结果属于当前任务上下文，请结合结果自主继续或结束。",
            permission_line.as_str(),
            if root_access {
                "文件工具可用绝对路径读写本机任意位置，命令也不受 CWD 限制。删除文件、删除目录及包含删除逻辑的命令始终需要用户确认。"
            } else if delete_needs_approval {
                "全部文件与命令工具只能在当前 CWD 内运行。删除文件、删除目录及包含删除逻辑的命令始终需要用户确认。"
            } else {
                "全部文件与命令工具只能在当前 CWD 内运行。当前权限下所有操作直接执行，不会弹出确认。"
            },
            "用户未表达写入意图时不得修改文件。文件工具路径使用工作区相对路径。",
            "任务完成后直接给出简洁结果并结束，禁止等待下一个任务。"
        ]
        .join("\n")
    );
    parts.join("\n\n")
}

// ── 会话历史归档与本地资料索引（对齐 agent.ts readLocalSourceContent /
// buildLocalResourceIndex / grepConversationHistoryArchive）──────────────────

/// 去掉宿主注入的附件/选区/引用标记，只留正文（对齐 stripHistoryTags）。
fn strip_history_tags(value: &str) -> String {
    let mut output = value.to_string();
    for tag in [
        "message_attachments",
        "selected_code",
        "current_file",
        "file_reference",
        "file",
    ] {
        let pattern = regex::Regex::new(&format!(r"(?is)<{tag}\b[^>]*>[\s\S]*?</{tag}\s*>" )).unwrap();
        output = pattern.replace_all(&output, "").to_string();
    }
    output.trim().to_string()
}

/// 历史检索分词（对齐 historySearchTerms）：小写切词、去停用词，
/// 4 字以上纯中文词再拆相邻双字对；上限 24 个。
fn history_search_terms(query: &str) -> Vec<String> {
    let lowered = query.to_lowercase();
    let mut terms: Vec<String> = Vec::new();
    for raw in lowered.split(|ch: char| !ch.is_alphanumeric() && ch != '_' ) {
        let term = raw.trim();
        if term.chars().count() < 2 {
            continue;
        }
        const STOPWORDS: [&str; 22] = [
            "帮我", "请你", "查询", "查找", "搜索", "历史", "记录", "上文", "之前", "刚才",
            "这个", "这些", "继续", "根据", "需要", "内容", "消息", "资料", "一下", "什么",
            "怎么", "如何",
        ];
        if STOPWORDS.contains(&term) {
            continue;
        }
        let chars: Vec<char> = term.chars().collect();
        if chars.len() >= 4 && chars.iter().all(|ch| matches!(ch, '\u{3400}'..='\u{9fff}')) {
            for index in 0..chars.len() - 1 {
                terms.push(chars[index..index + 2].iter().collect());
            }
        }
        terms.push(term.to_string());
    }
    let mut unique: Vec<String> = Vec::new();
    for term in terms {
        if !unique.contains(&term) {
            unique.push(term);
        }
        if unique.len() >= 24 {
            break;
        }
    }
    unique
}

fn history_source_path(index: usize, role: &str) -> String {
    format!("@history/{:04}-{role}.txt", index + 1)
}

/// @history/ 虚拟路径 → 归档下标（对齐 historySourceIndex）。
fn history_source_index(source_path: &str) -> Option<usize> {
    let rest = source_path.strip_prefix("@history/")?;
    let (digits, role) = rest.split_once('-')?;
    if !matches!(role, "user.txt" | "assistant.txt") || digits.is_empty() || !digits.chars().all(|ch| ch.is_ascii_digit()) {
        return None;
    }
    digits.parse::<usize>().ok()?.checked_sub(1)
}

/// 本地资料读取（对齐 readLocalSourceContent）：@history/ 走归档，
/// @papers/<id>.txt 走论文缓存，其余读工作区文件。
pub fn read_local_source_content(workspace_root: &str, archive: &[Value], source_path: &str) -> Result<String, String> {
    if let Some(index) = history_source_index(source_path) {
        let message = archive.get(index).ok_or_else(|| format!("会话历史路径不存在：{source_path}"))?;
        let content = message.get("content").and_then(Value::as_str).unwrap_or_default();
        return Ok(strip_history_tags(content));
    }
    if let Some(rest) = source_path.strip_prefix("@papers/") {
        let cache_id = rest.strip_suffix(".txt").unwrap_or(rest);
        return crate::paper_cache::read_paper_cache_text(cache_id);
    }
    std::fs::read_to_string(std::path::Path::new(workspace_root).join(source_path))
        .map_err(|error| format!("{source_path}：{error}"))
}

/// 本地资料索引（对齐 buildLocalResourceIndex）：CWD 文件清单 + 历史虚拟路径，
/// 作为最高优先级资料源注入首轮 user 消息。
fn build_local_resource_index(workspace_root: &str, archive: &[Value]) -> String {
    let mut paths: Vec<String> = Vec::new();
    fn walk(root: &std::path::Path, base: &std::path::Path, paths: &mut Vec<String>) {
        if paths.len() >= 320 {
            return;
        }
        let Ok(entries) = std::fs::read_dir(root) else { return };
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if matches!(name.as_str(), "node_modules" | ".git" | "dist" | "out" | "release" | ".cache" | "target" | "__pycache__") {
                continue;
            }
            let relative = entry.path().strip_prefix(base).unwrap_or(entry.path().as_path()).to_string_lossy().replace('\\', "/");
            paths.push(relative);
            if paths.len() >= 320 {
                return;
            }
            if entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false) {
                walk(&entry.path(), base, paths);
            }
        }
    }
    let root_path = std::path::Path::new(workspace_root);
    walk(root_path, root_path, &mut paths);

    let history_paths: Vec<String> = archive
        .iter()
        .rev()
        .take(80)
        .enumerate()
        .map(|(offset, message)| {
            let archive_index = archive.len().saturating_sub(80.min(archive.len())) + offset;
            history_source_path(archive_index, message.get("role").and_then(Value::as_str).unwrap_or("user"))
        })
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect();

    let mut lines: Vec<String> = vec![
        "<local_resource_index priority=\"highest\" search=\"grep\" read=\"read_file\">".to_string(),
        format!("CWD：{workspace_root}"),
        "本地资料优先级：最高。必须先 grep 全局检索本地资料；只有本地零命中或读取后证据仍不足，才考虑 search_web。".to_string(),
        "默认检索范围：省略 grep.include_pattern 时覆盖 CWD 全部项目文件、会话历史虚拟文件与 60 分钟论文缓存。除非用户明确限定单个文件，禁止先把 grep.include_pattern 收窄到当前文件。".to_string(),
        "排序与读取规则：grep.order=desc 用于优先定位文件靠后的最新剧情，grep.order=asc 用于优先定位文件靠前的久远剧情，默认 asc。每个命中只带前后各 1 行窗口；确认相关后，把命中的 path 与 around_line 交给 read_file 继续读取。".to_string(),
        format!("项目文件路径（{}{}）：", paths.len(), if paths.len() >= 320 { "+" } else { "" }),
    ];
    if paths.is_empty() {
        lines.push("[当前 CWD 暂无可列出文件]".to_string());
    } else {
        lines.extend(paths);
    }
    lines.push(format!("会话历史虚拟路径（{}）：", history_paths.len()));
    if history_paths.is_empty() {
        lines.push("[当前会话历史资料库为空]".to_string());
    } else {
        lines.extend(history_paths);
    }
    lines.push("论文缓存虚拟路径：@papers/<grep 返回的 cacheId>.txt".to_string());
    lines.push("</local_resource_index>".to_string());
    lines.join("\n")
}

/// 会话历史归档检索（对齐 grepConversationHistoryArchive）：分词计分、
/// 按分数与新旧排序，命中带前后各 1 行窗口与可续读的虚拟路径。
fn grep_conversation_history_archive(archive: &[Value], query: &str, limit: usize, desc: bool) -> String {
    let escaped_query = query.trim().replace('"', "&quot;");
    if archive.is_empty() {
        return format!(
            "<grep_history_results query=\"{escaped_query}\" total=\"0\" returned=\"0\" exhausted=\"true\">\n会话历史资料库为空。禁止使用相同或相近关键词重复检索；请直接依据当前消息继续回答。\n</grep_history_results>"
        );
    }
    let terms = history_search_terms(query);
    let limit = limit.clamp(1, 12);
    let mut scored: Vec<(usize, usize, String)> = Vec::new();
    for (index, message) in archive.iter().enumerate() {
        let content = strip_history_tags(message.get("content").and_then(Value::as_str).unwrap_or_default());
        let lower = content.to_lowercase();
        let score = terms.iter().filter(|term| lower.contains(term.as_str())).count();
        if score > 0 {
            scored.push((index, score, content));
        }
    }
    scored.sort_by(|left, right| {
        right.1.cmp(&left.1).then_with(|| {
            if desc {
                right.0.cmp(&left.0)
            } else {
                left.0.cmp(&right.0)
            }
        })
    });
    scored.truncate(limit);
    if scored.is_empty() {
        return format!(
            "<grep_history_results query=\"{escaped_query}\" total=\"{}\" returned=\"0\">\n未检索到与当前关键词匹配的历史内容。禁止原样重复查询；确有必要时只允许换用明显不同的关键词再检索一次，否则直接依据当前消息继续回答。\n</grep_history_results>",
            archive.len()
        );
    }
    let mut blocks: Vec<String> = vec![
        format!("<grep_history_results query=\"{escaped_query}\" total=\"{}\" returned=\"{}\">", archive.len(), scored.len()),
        "说明：以下命中来自本机会话历史资料库。path 是可交给 read_file 的本地虚拟路径；必须按 path 与 around_line 读取上下文后再使用，禁止重新执行已完成任务。".to_string(),
    ];
    for (index, score, content) in &scored {
        let role = archive[*index].get("role").and_then(Value::as_str).unwrap_or("user");
        let role_label = if role == "user" { "用户" } else { "AI" };
        let lines: Vec<&str> = content.split('\n').collect();
        let lower_lines: Vec<String> = lines.iter().map(|line| line.to_lowercase()).collect();
        let hit_index = lower_lines
            .iter()
            .position(|line| terms.iter().any(|term| line.contains(term.as_str())))
            .unwrap_or(0);
        let start = hit_index.saturating_sub(1);
        let end = (hit_index + 2).min(lines.len());
        let context: Vec<String> = lines[start..end]
            .iter()
            .enumerate()
            .map(|(offset, line)| format!("{} | {line}", start + offset + 1))
            .collect();
        blocks.push(format!(
            "\n===== {} · {role_label} · 命中行 {} · 匹配 {} =====\n{}",
            history_source_path(*index, role),
            hit_index + 1,
            score,
            context.join("\n")
        ));
    }
    blocks.push("</grep_history_results>".to_string());
    blocks.join("\n\n")
}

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

// ── 工具调用描述（对齐 Electron 版 agent.ts describeToolCall）──────────────────

fn take_text(value: Option<&Value>) -> String {
    value.and_then(Value::as_str).unwrap_or_default().trim().to_string()
}

/// 按字符数截断（对齐 JS slice 的 UTF-16 语义近似）。
fn take_chars(value: &str, count: usize) -> String {
    value.chars().take(count).collect()
}

/// 工具调用的展示标题与详情（对齐 describeToolCall）：渲染层操作块直接消费。
fn describe_tool_call(name: &str, args: &Value, history_enabled: bool) -> (String, String) {
    let path_value = args
        .get("path")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .or_else(|| args.get("source").and_then(Value::as_str).map(str::trim).filter(|value| !value.is_empty()))
        .unwrap_or_default()
        .to_string();
    let pattern = args
        .get("pattern")
        .and_then(Value::as_str)
        .or_else(|| args.get("query").and_then(Value::as_str))
        .unwrap_or_default()
        .trim()
        .to_string();
    match name {
        "list_directory" | "list_files" => (
            format!("list_directory · {}", if path_value.is_empty() { "工作区根目录" } else { path_value.as_str() }),
            format!("正在列出 {} 的文件结构", if path_value.is_empty() { "工作区根目录" } else { path_value.as_str() }),
        ),
        "find_path" => {
            let glob = take_text(args.get("glob"));
            (
                format!("find_path · {}", if glob.is_empty() { "未指定模式" } else { glob.as_str() }),
                format!("正在按 {} 查找工作区文件路径", if glob.is_empty() { "未指定模式" } else { glob.as_str() }),
            )
        }
        "read_file" => {
            let range = if args.get("around_line").is_some() {
                format!(" 第 {} 行附近的上下文", args.get("around_line").and_then(Value::as_i64).unwrap_or_default())
            } else if args.get("start_line").is_some() {
                let end = args.get("end_line").and_then(Value::as_i64).map(|value| value.to_string()).unwrap_or_else(|| "末尾".into());
                format!(" 第 {}-{} 行", args.get("start_line").and_then(Value::as_i64).unwrap_or_default(), end)
            } else {
                String::new()
            };
            (
                format!("read_file · {}", if path_value.is_empty() { "未指定文件" } else { path_value.as_str() }),
                format!("正在读取 {path_value}{range}"),
            )
        }
        "read_image" => (
            format!("read_image · {}", if path_value.is_empty() { "未指定图片" } else { path_value.as_str() }),
            format!("正在读取图片 {} 并交给当前视觉模型识别", if path_value.is_empty() { "未指定图片" } else { path_value.as_str() }),
        ),
        "grep" => {
            let order_desc = args.get("order").and_then(Value::as_str) == Some("desc");
            let scope = if !path_value.is_empty() {
                path_value.clone()
            } else if history_enabled {
                "CWD + 会话历史".to_string()
            } else {
                "CWD 项目文件".to_string()
            };
            (
                format!(
                    "grep · {scope} · {} · {}",
                    if order_desc { "倒序" } else { "顺序" },
                    if pattern.is_empty() { "未指定关键词" } else { pattern.as_str() }
                ),
                format!(
                    "正在{}{}中的“{pattern}”",
                    if order_desc { "从后向前" } else { "从前向后" },
                    if path_value.is_empty() {
                        if history_enabled { "检索当前 CWD 全部文件与本地会话历史" } else { "检索当前 CWD 全部文件" }
                    } else {
                        path_value.as_str()
                    }
                ),
            )
        }
        "search_web" => (
            format!("search_web · {}", if pattern.is_empty() { "未指定关键词" } else { pattern.as_str() }),
            format!("正在搜索“{pattern}”"),
        ),
        "fetch" | "fetch_webpage" => {
            let url = take_text(args.get("url"));
            (
                format!("fetch · {}", if url.is_empty() { "未指定地址" } else { url.as_str() }),
                format!("正在读取网页 {} 的正文", if url.is_empty() { "未指定地址" } else { url.as_str() }),
            )
        }
        "write_file" | "create_file" => (
            format!("write_file · {}", if path_value.is_empty() { "未指定文件" } else { path_value.as_str() }),
            String::new(),
        ),
        "edit_file" | "multi_edit" => {
            let edits_count = args.get("edits").and_then(Value::as_array).map(|items| items.len());
            (
                format!(
                    "edit_file · {} × {} 处",
                    if path_value.is_empty() { "未指定文件" } else { path_value.as_str() },
                    edits_count.map(|count| count.to_string()).unwrap_or_else(|| "?".into())
                ),
                format!(
                    "正在按原文片段对 {} 做{}替换（执行后以实际行号为准）",
                    if path_value.is_empty() { "未指定文件" } else { path_value.as_str() },
                    if edits_count.unwrap_or(0) > 1 { "多处" } else { "一处" }
                ),
            )
        }
        "create_directory" => (
            format!("create_directory · {}", if path_value.is_empty() { "未指定目录" } else { path_value.as_str() }),
            String::new(),
        ),
        "delete_path" => (
            format!("delete_path · {}", if path_value.is_empty() { "未指定路径" } else { path_value.as_str() }),
            String::new(),
        ),
        "move_path" | "copy_path" => {
            let source = args
                .get("source_path")
                .and_then(Value::as_str)
                .or_else(|| args.get("source").and_then(Value::as_str))
                .unwrap_or_default()
                .trim()
                .to_string();
            let target = args
                .get("destination_path")
                .and_then(Value::as_str)
                .or_else(|| args.get("target").and_then(Value::as_str))
                .unwrap_or_default()
                .trim()
                .to_string();
            (
                format!(
                    "{name} · {} → {}",
                    if source.is_empty() { "未指定来源" } else { source.as_str() },
                    if target.is_empty() { "未指定目标" } else { target.as_str() }
                ),
                String::new(),
            )
        }
        "file_info" => (
            format!("file_info · {}", if path_value.is_empty() { "未指定文件" } else { path_value.as_str() }),
            format!("正在检查 {path_value}"),
        ),
        "normalize_chinese_quotes" => (
            format!("normalize_chinese_quotes · {}", if path_value.is_empty() { "未指定文件" } else { path_value.as_str() }),
            format!("正在把 {path_value} 中的英文单双引号确定性转换为中文引号"),
        ),
        "terminal" | "run_command" => {
            let command = take_text(args.get("command"));
            let short = take_chars(&command, 90);
            (
                format!("terminal · {}", if command.is_empty() { "未指定命令" } else { short.as_str() }),
                take_chars(&command, 500),
            )
        }
        "generate_image" => {
            let prompts = args.get("prompts").and_then(Value::as_array).cloned().unwrap_or_default();
            (
                format!("generate_image · {} 张", if prompts.is_empty() { "?".to_string() } else { prompts.len().to_string() }),
                take_chars(&prompts.iter().filter_map(|item| item.as_str()).collect::<Vec<_>>().join("\n"), 500),
            )
        }
        "update_tasks" => {
            let tasks_count = args.get("tasks").and_then(Value::as_array).map(|items| items.len()).unwrap_or(0);
            (
                format!("update_tasks · {tasks_count} 项"),
                format!("正在同步 {tasks_count} 项任务的状态"),
            )
        }
        "diagnostics" => (
            format!("diagnostics · {}", if path_value.is_empty() { "项目级" } else { path_value.as_str() }),
            format!("正在检查 {} 的 TypeScript/JavaScript 诊断", if path_value.is_empty() { "整个项目" } else { path_value.as_str() }),
        ),
        other => {
            // MCP 工具：mcp__服务__工具 → 服务 · 工具。
            let title = other
                .strip_prefix("mcp__")
                .map(|rest| rest.split("__").collect::<Vec<_>>().join(" · "))
                .unwrap_or_else(|| format!("执行 {other}"));
            (
                title,
                serde_json::to_string(args).unwrap_or_default().chars().take(500).collect(),
            )
        }
    }
}

/// 审批：发 approval 事件并等待渲染层 agent_approve。
async fn request_approval(
    app: &AppHandle,
    state: &AppState,
    request_id: &str,
    tool_name: &str,
    args: &Value,
) -> Result<bool, String> {
    let approval_id = uuid::Uuid::new_v4().to_string();
    let (sender, receiver) = tokio::sync::oneshot::channel::<bool>();
    state
        .approval_senders
        .lock()
        .unwrap()
        .insert(approval_id.clone(), sender);
    send(app, request_id, json!({
        "type": "approval",
        "approval": {
            "approvalId": approval_id,
            "title": format!("审批：{tool_name}"),
            "description": match tool_name {
                "terminal" => args.get("command").and_then(Value::as_str).unwrap_or_default(),
                _ => args.get("path").and_then(Value::as_str).unwrap_or_default()
            },
            "toolName": tool_name,
            "toolArgs": args,
            "risk": if tool_name == "terminal" { "command" } else { "write" }
        }
    }));
    let approved = receiver.await.unwrap_or(false);
    state.approval_senders.lock().unwrap().remove(&approval_id);
    Ok(approved)
}

#[tauri::command]
pub async fn agent_start(app: AppHandle, state: State<'_, AppState>, request: Value) -> Result<bool, String> {
    let request_id = request
        .get("requestId")
        .and_then(Value::as_str)
        .ok_or("缺少 requestId")?
        .to_string();
    let stop_flag = state.stop_flag(&request_id);
    stop_flag.store(false, Ordering::SeqCst);

    // 引导队列。
    state.guidance_queues.lock().unwrap().insert(
        request_id.clone(),
        Arc::new(Mutex::new(Vec::new())),
    );

    // 用户手改锁状态。
    let workspace_root = request
        .get("workspaceRoot")
        .and_then(Value::as_str)
        .unwrap_or(".")
        .to_string();
    user_file_edit_states().lock().unwrap().insert(
        request_id.clone(),
        UserFileEditState { workspace_root, locks: HashMap::new() },
    );

    // 渲染层重载后接回运行中会话：登记环形缓冲。
    if let Some(session) = request.get("session").filter(|value| value.is_object()) {
        state.live_sessions.lock().unwrap().insert(
            request_id.clone(),
            LiveAgentSession {
                request_id: request_id.clone(),
                conversation_id: session.get("conversationId").and_then(Value::as_str).unwrap_or_default().to_string(),
                assistant_message_id: session.get("assistantMessageId").and_then(Value::as_str).unwrap_or_default().to_string(),
                model_label: session.get("modelLabel").and_then(Value::as_str).unwrap_or_default().to_string(),
                provider: session.get("provider").and_then(Value::as_str).unwrap_or_default().to_string(),
                buffer: std::collections::VecDeque::new(),
                paused: false,
                finished_at: None,
            },
        );
    }

    let app_handle = app.clone();
    let state_static: tauri::State<'static, AppState> = unsafe { std::mem::transmute(state) };
    // 延迟清理任务单独持有一份 State（Arc 克隆）。
    let cleanup_state = state_static.clone();
    let cleanup_request_id = request_id.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_secs(120)).await;
        cleanup_state.inner().live_sessions.lock().unwrap().remove(&cleanup_request_id);
    });
    let stop_flag_for_task = stop_flag.clone();
    tauri::async_runtime::spawn(async move {
        let result = run_agent(&app_handle, state_static.inner(), &request, stop_flag_for_task).await;
        match result {
            Ok(usage) => emit_agent_event(&app_handle, state_static.inner(), &request_id, json!({ "type": "done", "usage": usage })),
            Err(error) => {
                let payload = if stop_flag.load(Ordering::SeqCst) {
                    json!({ "type": "done", "title": "任务已停止", "content": error })
                } else {
                    json!({ "type": "error", "title": "任务失败", "content": error })
                };
                emit_agent_event(&app_handle, state_static.inner(), &request_id, payload);
            }
        }
        let inner = state_static.inner();
        inner.clear_stop_flag(&request_id);
        inner.guidance_queues.lock().unwrap().remove(&request_id);
        user_file_edit_states().lock().unwrap().remove(&request_id);
        unregister_file_change_listener(
            request.get("workspaceRoot").and_then(Value::as_str).unwrap_or("."),
            &request_id,
        );
        // 缓冲保留期由上面的延迟清理任务负责。
    });
    Ok(true)
}

/// 发事件：进会话缓冲（paused 时只进缓冲）再广播。
fn emit_agent_event(app: &AppHandle, state: &AppState, request_id: &str, payload: Value) {
    let mut event = payload;
    if let Some(object) = event.as_object_mut() {
        object.insert("requestId".into(), json!(request_id));
    }
    // 先读 paused 再释放锁，避免 push_agent_event 重入同一把 Mutex。
    let (exists, paused) = {
        let sessions = state.live_sessions.lock().unwrap();
        match sessions.get(request_id) {
            Some(session) => (true, session.paused),
            None => (false, false),
        }
    };
    if exists {
        state.push_agent_event(request_id, event.clone());
    }
    if !paused {
        emit_event(app, "agent:event", event);
    }
}

/// 请求前上下文整理（对齐 compactBeforeNextModelRequest）：发 compacting 状态 →
/// 模型摘要替换历史正文（保留全部 system 段）→ 失败时滑动/硬截断兑底。
async fn compact_before_next_model_request(
    app: &AppHandle,
    state: &AppState,
    request_id: &str,
    messages: &mut Vec<Value>,
    model: &Value,
    tracker: &mut crate::llm::ContextTracker,
    stop_flag: Arc<AtomicBool>,
) {
    if !tracker.compaction_pending || tracker.latest_context_state().is_none() {
        return;
    }
    tracker.compaction_pending = false;
    let mut compacting_state = tracker.latest_context_state().cloned().unwrap_or_default();
    if let Some(object) = compacting_state.as_object_mut() {
        object.insert("compacting".into(), json!(true));
        object.insert("updatedAt".into(), json!(now_ms()));
    }
    emit_agent_event(app, state, request_id, json!({ "type": "context", "usage": tracker.visible_usage(), "contextState": compacting_state }));
    emit_agent_event(app, state, request_id, json!({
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
            emit_agent_event(app, state, request_id, json!({
                "type": "status",
                "title": "上下文整理完成，继续思考",
                "content": "旧上下文段已归档，后续模型请求只携带新的状态摘要。"
            }));
        }
        Err(error) => {
            let (slid, truncated) = crate::llm::shrink_context_after_compaction_failure(messages, model, &error);
            emit_agent_event(app, state, request_id, json!({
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
    emit_agent_event(app, state, request_id, json!({
        "type": "context",
        "usage": tracker.visible_usage(),
        "contextState": {
            "usedTokens": crate::llm::estimate_messages_context_tokens(messages),
            "limitTokens": limit_tokens,
            "estimated": true,
            "compacting": false,
            "updatedAt": now_ms()
        }
    }));
}

/// 写类工具执行后的实时补丁事件（对齐 agent.ts applyTextPreview 的 file_change）：
/// tools.rs 不持有 AppHandle，由这里按工作区根目录找到当前运行中的请求后广播。
fn file_change_listeners() -> &'static Mutex<Vec<(String, String, AppHandle)>> {
    static LISTENERS: OnceLock<Mutex<Vec<(String, String, AppHandle)>>> = OnceLock::new();
    LISTENERS.get_or_init(|| Mutex::new(Vec::new()))
}

pub fn emit_file_change(root: &str, change: &Value) {
    let patch = crate::tools::create_live_file_patch(change);
    // 先收集匹配项再释放锁，避免 emit_event 重入同一把 Mutex。
    let targets: Vec<(String, AppHandle)> = {
        let Ok(listeners) = file_change_listeners().lock() else { return };
        listeners
            .iter()
            .filter(|(root_key, _, _)| root_key.eq_ignore_ascii_case(root))
            .map(|(_, request_id, app)| (request_id.clone(), app.clone()))
            .collect()
    };
    for (request_id, app) in targets {
        emit_event(
            &app,
            "agent:event",
            json!({ "requestId": request_id, "type": "file_change", "filePatches": [patch] }),
        );
    }
}

async fn run_agent(
    app: &AppHandle,
    state: &AppState,
    request: &Value,
    stop_flag: Arc<AtomicBool>,
) -> Result<Value, String> {
    let request_id = request.get("requestId").and_then(Value::as_str).unwrap_or_default().to_string();
    let model = request.get("model").cloned().unwrap_or(json!({}));
    let workspace_root = request
        .get("workspaceRoot")
        .and_then(Value::as_str)
        .unwrap_or(".")
        .to_string();
    let permission_mode = request
        .get("permissionMode")
        .and_then(Value::as_str)
        .unwrap_or("read-write-auto")
        .to_string();
    // 消息数组（对齐 agent.ts runAgent）：system + completed 包装历史 + turn boundary
    // + <current_task> 尾部任务消息。objective 必须作为最后一条 user 消息出现，
    // 否则模型看到的对话结尾仍是上一轮旧请求，会回答历史问题。
    let objective = request.get("objective").and_then(Value::as_str).unwrap_or_default();
    let mut messages: Vec<Value> = vec![json!({ "role": "system", "content": build_system_prompt(request) })];
    for (index, message) in request
        .get("contextMessages")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
        .iter()
        .enumerate()
    {
        // 历史包装：除最新一条 user 外全部加 completed 标记（对齐 chat.rs build_messages）。
        let role = message.get("role").and_then(Value::as_str).unwrap_or("user");
        if role == "system" {
            messages.push(crate::llm::context_message_to_llm(message));
            continue;
        }
        let content = message.get("content").and_then(Value::as_str).unwrap_or_default();
        let wrapped = if role == "user" {
            format!("<completed_history_input index=\"{}\" status=\"completed\">\n{content}\n</completed_history_input>", message.get("historyIndex").and_then(Value::as_u64).unwrap_or(index as u64 + 1))
        } else {
            format!("<completed_history_result index=\"{}\" status=\"completed\">\n{content}\n</completed_history_result>", message.get("historyIndex").and_then(Value::as_u64).unwrap_or(index as u64 + 1))
        };
        let mut converted = crate::llm::context_message_to_llm(message);
        if let Some(object) = converted.as_object_mut() {
            object.insert("content".into(), json!(wrapped));
        }
        messages.push(converted);
    }

    // 本轮任务消息：附件 + 域名限定 + 宿主时间全部拼在 <current_task> 尾部（对齐 currentTaskMessage）。
    let attachments = request.get("attachments").and_then(Value::as_array).cloned().unwrap_or_default();
    let attachment_text: String = attachments
        .iter()
        .filter(|attachment| {
            attachment.get("kind").and_then(Value::as_str) == Some("text")
                && (attachment.get("text").and_then(Value::as_str).map(|value| !value.is_empty()).unwrap_or(false)
                    || attachment.get("path").and_then(Value::as_str).map(|value| !value.is_empty()).unwrap_or(false))
        })
        .map(format_text_attachment_for_model)
        .collect();
    let attachment_files: String = attachments
        .iter()
        .filter(|attachment| attachment.get("kind").and_then(Value::as_str) == Some("file"))
        .map(|attachment| format!("\n\n附件：{}", attachment.get("name").and_then(Value::as_str).unwrap_or_default()))
        .collect();
    let attachment_images: Vec<Value> = attachments
        .iter()
        .filter(|attachment| {
            attachment.get("kind").and_then(Value::as_str) == Some("image")
                && attachment.get("data").and_then(Value::as_str).map(|value| !value.is_empty()).unwrap_or(false)
        })
        .filter_map(|attachment| attachment.get("data").cloned())
        .collect();
    // 域名限定只写在本轮任务尾部：它随本轮 objective 变化，不能进冻结前缀。
    let allowed_hosts: Vec<String> = crate::web_tools::requested_web_hosts(objective);
    let restricted_web_instruction = if allowed_hosts.is_empty() {
        "用户未指定网页来源时，才执行多网站交叉核验。".to_string()
    } else {
        format!(
            "用户已指定网页来源，只允许搜索、读取和引用 {}，禁止访问其他网站，也禁止为了凑来源跨站核验。",
            allowed_hosts.join("、")
        )
    };
    let mut current_task_content = format!("<current_task>\n{objective}\n</current_task>{attachment_text}{attachment_files}");
    current_task_content.push_str(&format!("\n\n{restricted_web_instruction}"));
    current_task_content.push_str(&format!("\n\n{}", host_time_context()));
    let mut current_task_message = json!({ "role": "user", "content": current_task_content });
    if !attachment_images.is_empty() {
        current_task_message["images"] = json!(attachment_images);
    }
    messages.push(json!({ "role": "system", "content": TURN_BOUNDARY_SYSTEM_TEXT }));
    messages.push(current_task_message);

    // 工具面按权限模式裁剪；generate_image 始终注册（配置缺省时调用返回提示）。
    let mut tool_names: Vec<String> = crate::tools::tools_for_permission(&permission_mode)
        .iter()
        .map(|name| name.to_string())
        .collect();
    tool_names.push("generate_image".to_string());
    let mut tools: Vec<Value> = crate::tools::tool_definitions(&tool_names)
        .as_array()
        .cloned()
        .unwrap_or_default();
    tools.push(generate_image_tool_definition());
    // MCP 工具：已连接服务的定义追加进工具面（先 clone Arc，锁不跨 await）。
    let mcp_manager = state.mcp.lock().unwrap().clone();
    if let Some(manager) = &mcp_manager {
        tools.extend(manager.tool_definitions());
    }
    let mut tools_value = Value::Array(tools);

    // file_change 实时补丁：登记本请求的工作区根目录，写类工具执行后由 tools.rs 回调广播。
    if let Ok(mut listeners) = crate::agent::file_change_listeners().lock() {
        listeners.retain(|(root_key, _, _)| !root_key.eq_ignore_ascii_case(&workspace_root));
        listeners.push((workspace_root.clone(), request_id.clone(), app.clone()));
    }

    // 会话历史归档（渲染层传入的 contextMessages）与本地资料索引：
    // 索引不进账本，只钉在每轮请求副本尾部（对齐 requestMessages.push(localResourceIndex)）。
    let history_archive: Vec<Value> = request
        .get("contextMessages")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let local_resource_index = if history_archive.is_empty() {
        None
    } else {
        Some(build_local_resource_index(&workspace_root, &history_archive))
    };

    // 工具结果预算（对齐 toolResultCharBudget）：按模型窗口折算，未知窗口取保守值。
    let tool_result_budget = crate::tools::tool_result_char_budget(crate::llm::model_limit_tokens(&model));

    // Electron 版没有「Agent 已启动」状态块（渲染层会把 status 事件转成 operation 块），
    // 这里不发射，保持 UI 交互一致。

    let mut tracker = crate::llm::ContextTracker::new();
    // 上下文窗口溢出的客户端自救次数（对齐 contextWindowSlides）；成功一轮后归零。
    let mut context_window_slides = 0usize;
    // 跨轮工具调用死循环检测的上一轮签名（对齐 Electron 版 lastToolCallSignature）。
    let mut last_tool_call_signature: Option<String> = None;
    for _round in 0..MAX_AGENT_ROUNDS {
        if stop_flag.load(Ordering::SeqCst) {
            return Ok(tracker.visible_usage());
        }
        tracker.reset_round();

        // 轮次间消费引导队列：注入 <user_guidance> 后重新请求。
        let guidance = drain_guidance(&state, &request_id);
        if !guidance.is_empty() {
            inject_guidance_messages(&mut messages, &guidance);
        }

        // 请求前上下文瘦身：缩窗切换（同会话上次窗口更大）或估算超 70% 时，
        // 把老轮次工具结果换成归档占位符——问答正文、任务快照、最新思考全保留。
        let conversation_key = request.get("conversationId").and_then(Value::as_str).unwrap_or_default().to_string();
        let evicted = crate::llm::evict_context_before_request(&mut messages, &model, &conversation_key);
        if evicted > 0 {
            emit_agent_event(app, state, &request_id, json!({
                "type": "status",
                "title": "上下文瘦身 · 老工具结果已归档",
                "content": format!("最近轮次之外的 {evicted} 条工具结果已替换为归档占位符（带工具名与参数指路，需要时可重新调用获取）；用户消息、AI 正文与任务快照全部保留。")
            }));
        }

        // 请求前整理：上一轮超过 85% 窗口时先压缩再发请求。
        if tracker.compaction_pending {
            compact_before_next_model_request(app, state, &request_id, &mut messages, &model, &mut tracker, stop_flag.clone()).await;
        }

        // 请求副本尾部（对齐 agent.ts requestMessages）：本地资料索引 + Skill 提醒
        // 只钉在本轮请求副本，不写回账本，否则首条 system 一变整段会话前缀全部重算。
        let mut request_messages = messages.clone();
        if let Some(index_text) = &local_resource_index {
            request_messages.push(json!({ "role": "user", "content": index_text }));
        }
        if let Some(reminder) = crate::tools::skill_reminder_block(
            request.get("skills").unwrap_or(&json!([])),
        ) {
            request_messages.push(json!({ "role": "user", "content": reminder }));
        }

        // 会话提示词前缀缓存（对齐 takeConversationPrefix/pinConversationPrefix）：
        // 同会话首轮生成一次后永久复用，服务端前缀缓存逐字节持续命中。
        let ledger_key = conversation_key.as_str();
        if !ledger_key.is_empty() {
            if let Some(prefix) = crate::llm::take_conversation_prefix(ledger_key) {
                let system_content = prefix.get("systemContent").and_then(Value::as_str).unwrap_or_default();
                let pinned_tools = prefix.get("tools").cloned().unwrap_or(json!([]));
                if let Some(object) = request_messages.first_mut().and_then(|message| message.as_object_mut()) {
                    object.insert("content".into(), json!(system_content));
                }
                tools_value = pinned_tools;
            } else {
                crate::llm::pin_conversation_prefix(
                    ledger_key,
                    json!({
                        "systemContent": request_messages.first().and_then(|message| message.get("content")).and_then(Value::as_str).unwrap_or_default(),
                        "tools": tools_value
                    }),
                );
            }
        }

        let request_id_clone = request_id.clone();
        let app_clone = app.clone();
        let state_clone: &AppState = state;
        // 每个回调单独克隆捕获物：两个闭包共享同一变量会触发 move。
        let chunk_app = app_clone.clone();
        let chunk_id = request_id_clone.clone();
        let repetition_id = chunk_id.clone();
        let reasoning_app = app_clone.clone();
        let reasoning_id = request_id_clone.clone();
        // 流式期间实时进度：实测/估算 usage → contextState 事件（对齐 onUsageProgress）。
        let mut on_usage_progress = |usage: Value| {
            if let Some(context_state) = tracker.on_usage_progress(usage) {
                let context_state = tracker.with_limit(context_state, &model);
                emit_agent_event(app, state_clone, &request_id, json!({ "type": "context", "usage": tracker.visible_usage(), "contextState": context_state }));
            }
        };
        let stream_result = match crate::llm::stream_chat_completion(
            &model,
            &request_messages,
            Some(&tools_value),
            false,
            None,
            stop_flag.clone(),
            &mut move |content| {
                emit_agent_event(&chunk_app, state_clone, &chunk_id, json!({ "type": "chunk", "content": content }));
            },
            &mut move |content| {
                emit_agent_event(&reasoning_app, state_clone, &reasoning_id, json!({ "type": "reasoning", "content": content }));
            },
            &mut on_usage_progress,
            // 流内重复检测命中（对齐 StreamRepetitionGuard）：置闩锁并上报状态。
            &mut move |channel: &'static str| {
                state_clone.repetition_flag(&repetition_id).store(true, Ordering::SeqCst);
                emit_agent_event(app, state_clone, &repetition_id, json!({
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
                            emit_agent_event(app, state, &request_id, json!({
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
        if let Some(context_state) = tracker.finish_round(&model, stream_result.usage.as_ref()) {
            emit_agent_event(app, state, &request_id, json!({ "type": "context", "usage": tracker.visible_usage(), "contextState": context_state }));
        }
        if stop_flag.load(Ordering::SeqCst) {
            return Ok(tracker.visible_usage());
        }

        // 同一轮内逐字相同的工具调用只保留第一项（对齐 dedupeToolCalls）。
        let tool_calls = crate::tools::dedupe_tool_calls(stream_result.tool_calls.clone());
        if tool_calls.is_empty() {
            // 最终回答前再消费一次引导队列：用户在收尾生成期间发的补充消息
            // 不能静默丢弃——注入后原地重发一轮，让模型带着补充继续。
            let guidance = drain_guidance(&state, &request_id);
            if !guidance.is_empty() {
                inject_guidance_messages(&mut messages, &guidance);
                emit_agent_event(app, state, &request_id, json!({
                    "type": "status",
                    "title": "收到运行中引导 · 继续处理",
                    "content": "补充消息在收尾生成期间送达，已注入上下文并原地重发一轮。"
                }));
                continue;
            }
            return Ok(tracker.visible_usage());
        }

        // 跨轮死循环：连续两轮产生逐字相同的一组调用时，截断丢弃本轮调用且不执行，
        // 以运行时快照警告模型并在当前会话原地重发（对齐 agent.ts ~4274-4310）。
        let signature = crate::tools::tool_call_loop_signature(&tool_calls);
        if !signature.is_empty() && last_tool_call_signature.as_deref() == Some(signature.as_str()) {
            let repeated_names: Vec<String> = tool_calls
                .iter()
                .filter_map(|call| call.get("name").and_then(Value::as_str))
                .map(str::to_string)
                .collect();
            emit_agent_event(app, state, &request_id, json!({
                "type": "status",
                "title": "重复工具调用 · 截断重发",
                "content": format!("本轮工具调用（{}）与上一轮逐字相同，已截断丢弃、未执行；将在当前会话中原地重发，并警告模型改变策略。", repeated_names.join("、"))
            }));
            let recovery = format!(
                "运行时状态快照：上一轮与本轮完全相同的工具调用已被程序截断丢弃，未执行。\n重复调用：{}（参数逐字相同）。\n警告：禁止原样重复同一组工具调用；请改变检索词、范围或参数，或基于已有结果直接给出结论。",
                repeated_names.join("、")
            );
            let is_same_recovery = messages
                .last()
                .and_then(|message| message.get("role"))
                .and_then(Value::as_str)
                == Some("user")
                && messages
                    .last()
                    .and_then(|message| message.get("content"))
                    .and_then(Value::as_str)
                    .map(|content| content.starts_with("运行时状态快照：上一轮与本轮完全相同的工具调用已被程序截断丢弃"))
                    .unwrap_or(false);
            if is_same_recovery {
                if let Some(object) = messages.last_mut().and_then(|message| message.as_object_mut()) {
                    object.insert("content".into(), json!(recovery));
                }
            } else {
                messages.push(json!({ "role": "user", "content": recovery }));
            }
            last_tool_call_signature = Some(signature);
            continue;
        }
        last_tool_call_signature = Some(signature);

        let mut assistant_message = json!({
            "role": "assistant",
            "content": if stream_result.content.is_empty() { Value::Null } else { json!(stream_result.content) },
            "tool_calls": tool_calls.iter().map(|call| json!({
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

        // 用户可配置的最小读取行数：read_file 区间不足时以中点为锚自动扩展（对齐 agent.ts readMinimumLines）。
        let minimum_read_lines = request
            .get("readMinimumLines")
            .and_then(Value::as_u64)
            .unwrap_or(0) as usize;
        // 用户可配置的 grep 上下文行数：每条命中上下各返回这么多行，缺省 1（对齐 agent.ts grepContextLines）。
        let grep_context_lines = request
            .get("grepContextLines")
            .and_then(Value::as_u64)
            .unwrap_or(1) as usize;
        // 执行去重后的调用清单：与上方 assistant 消息的 tool_calls 保持一致。
        for call in &tool_calls {
            let name = call.get("name").and_then(Value::as_str).unwrap_or_default().to_string();
            let args = call.get("arguments").cloned().unwrap_or(json!({}));
            let call_id = call.get("id").and_then(Value::as_str).unwrap_or_default().to_string();
            // 展示标题/详情对齐 Electron 版 describeToolCall：操作块显示
            // 「read_file · path」而不是干巴巴的「调用工具 read_file」。
            let (description_title, description_detail) = describe_tool_call(&name, &args, !history_archive.is_empty());
            emit_agent_event(app, state, &request_id, json!({
                "type": "tool",
                "phase": "start",
                "title": description_title,
                "content": description_detail,
                "toolName": name,
                "toolArgs": args,
                "toolCallId": call_id
            }));

            // manual 模式下写类工具先审批；auto 模式下破坏性命令也要审批
            // （对齐 shouldRequestToolApproval：risk=command → manual 或含删除操作）。
            let mut approved = true;
            let needs_approval = if permission_mode == "full-access" || permission_mode == "root-access" {
                false
            } else if name == "terminal" {
                permission_mode == "read-write-manual"
                    || crate::tools::command_contains_destructive(
                        args.get("command").and_then(Value::as_str).unwrap_or_default(),
                    )
            } else {
                permission_mode == "read-write-manual" && crate::tools::is_write_tool(&name)
            };
            if needs_approval {
                approved = request_approval(app, state, &request_id, &name, &args).await?;
            }

            let output = if !approved {
                Err("用户拒绝了本次操作".to_string())
            } else if name == "generate_image" {
                run_generate_image(app, state, request, &workspace_root, &args).await
            } else if name.starts_with("mcp__") {
                // MCP 工具分发：走 McpManager.call_tool。
                match &mcp_manager {
                    Some(manager) => manager.call_tool(&name, args.clone()).await,
                    None => Err(format!("MCP 管理器未初始化：{name}")),
                }
            } else if matches!(name.as_str(), "write_file" | "edit_file" | "create_file" | "replace_lines" | "insert_lines" | "multi_edit") {
                // 用户手改锁：写入前检查，被锁文件拒绝并提示重读。
                match args.get("path").and_then(Value::as_str) {
                    Some(path) => match check_user_edit_lock(&workspace_root, path) {
                        Ok(()) => crate::tools::execute_tool_with_sources(&workspace_root, &name, &args, minimum_read_lines, grep_context_lines, &allowed_hosts, &history_archive).await,
                        Err(error) => Err(error),
                    },
                    None => crate::tools::execute_tool_with_sources(&workspace_root, &name, &args, minimum_read_lines, grep_context_lines, &allowed_hosts, &history_archive).await,
                }
            } else if name == "read_file" {
                // 重读成功后解除该文件的手改锁（对齐 acknowledgeUserFileEditLock）。
                let output = crate::tools::execute_tool_with_sources(&workspace_root, &name, &args, minimum_read_lines, grep_context_lines, &allowed_hosts, &history_archive).await;
                if output.is_ok() {
                    if let Some(path) = args.get("path").and_then(Value::as_str) {
                        acknowledge_user_edit_lock(&workspace_root, path);
                    }
                }
                output
            } else {
                // 其余工具（terminal/search_web/fetch/grep/…）：执行前登记预期手改锁，
                // 用户刚改过的文件由 check_user_edit_lock 在下次写入时拦截。
                if let Some(path) = args.get("path").and_then(Value::as_str).map(str::trim).filter(|value| !value.is_empty()) {
                    note_expected_user_edit(&workspace_root, path);
                }
                crate::tools::execute_tool_with_sources(&workspace_root, &name, &args, minimum_read_lines, grep_context_lines, &allowed_hosts, &history_archive).await
            };

            let (ok, content) = match output {
                Ok(text) => (true, text),
                Err(error) => (false, format!("工具执行失败：{error}")),
            };
            // 写类工具的行级增量统计（对齐 summarizeDiffStats）：before 快照来自
            // 执行时存入 args 的 __before/__beforeExists。
            let diff_stats = if ok && crate::tools::is_write_tool(&name) {
                crate::tools::write_diff_stats(&workspace_root, &args)
            } else {
                None
            };
            // 结果事件对齐 Electron 版：标题沿用开始时的描述 + 成功/失败后缀，
            // content 为工具结果全文（toolResultPreview 在 Electron 版即恒等函数）。
            let mut tool_event = json!({
                "type": "tool",
                "phase": "result",
                "ok": ok,
                "title": format!("{description_title} · {}", if ok { "成功" } else { "失败" }),
                "toolName": name,
                "content": content,
                "toolCallId": call_id
            });
            if let (Some(stats), true) = (&diff_stats, ok) {
                tool_event["diffStats"] = stats.clone();
            }
            emit_agent_event(app, state, &request_id, tool_event);
            // grep 无 include_pattern 时并入会话历史归档检索（对齐 agent.ts ~1600）。
            let mut model_content = content.clone();
            if ok && name == "grep" && args.get("include_pattern").and_then(Value::as_str).map(str::trim).unwrap_or("").is_empty() {
                let pattern = args.get("pattern").and_then(Value::as_str).unwrap_or_default();
                let history_results = grep_conversation_history_archive(
                    &history_archive,
                    pattern,
                    6,
                    args.get("order").and_then(Value::as_str) != Some("asc"),
                );
                model_content = format!("{content}\n\n{history_results}");
            }
            // 工具结果按模型预算裁剪（对齐 toolResultForModel）：UI 事件仍展示全量预览。
            let model_content = crate::tools::tool_result_for_model(&name, &model_content, tool_result_budget);
            messages.push(json!({
                "role": "tool",
                "tool_call_id": call_id,
                "content": model_content
            }));

            if stop_flag.load(Ordering::SeqCst) {
                return Ok(tracker.visible_usage());
            }
        }
        if state.take_repetition(&request_id) {
            return Ok(tracker.visible_usage());
        }
    }
    unregister_file_change_listener(&workspace_root, &request_id);
    Ok(tracker.visible_usage())
}

/// 取出并清空某请求的引导队列。
fn drain_guidance(state: &AppState, request_id: &str) -> Vec<Value> {
    state
        .guidance_queues
        .lock()
        .unwrap()
        .get(request_id)
        .map(|queue| queue.lock().unwrap().drain(..).collect())
        .unwrap_or_default()
}

/// 把引导队列拼成 <user_guidance> 文本注入消息账本：末条是 user 就追加进正文，
/// 否则新起一条 user 消息（对齐 Electron 版引导注入）。
fn inject_guidance_messages(messages: &mut Vec<Value>, guidance: &[Value]) {
    let mut text = String::new();
    for item in guidance {
        let content = item.get("content").and_then(Value::as_str).unwrap_or_default();
        text.push_str(&format!("\n\n<user_guidance>\n{content}\n</user_guidance>"));
        // 引导附件名/文本一并进上下文（对齐 Electron 版引导附件注入）。
        if let Some(attachments) = item.get("attachments").and_then(Value::as_array) {
            for attachment in attachments {
                let name = attachment.get("name").and_then(Value::as_str).unwrap_or_default();
                let text_content = attachment.get("text").and_then(Value::as_str).unwrap_or_default();
                if !name.is_empty() || !text_content.is_empty() {
                    text.push_str(&format!("\n附件：{name}\n{text_content}"));
                }
            }
        }
    }
    if let Some(last) = messages.last_mut() {
        if last.get("role").and_then(Value::as_str) == Some("user") {
            if let Some(object) = last.as_object_mut() {
                let content = object.get("content").and_then(Value::as_str).unwrap_or_default().to_string();
                object.insert("content".into(), json!(format!("{content}{text}")));
            }
        } else {
            messages.push(json!({ "role": "user", "content": text.trim_start() }));
        }
    }
}

/// run_agent 正常退出时注销 file_change 监听（异常路径由 agent_start 的收尾任务兑底）。
fn unregister_file_change_listener(root: &str, request_id: &str) {
    if let Ok(mut listeners) = file_change_listeners().lock() {
        listeners.retain(|(root_key, id, _)| !(root_key.eq_ignore_ascii_case(root) && id == request_id));
    }
}

/// generate_image 工具执行：入队图片请求。
async fn run_generate_image(
    app: &AppHandle,
    state: &AppState,
    request: &Value,
    workspace_root: &str,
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
    let checkpoint = workflow
        .get("selectedModel")
        .or_else(|| workflow.get("defaultModel"))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let image_request = json!({
        "requestId": format!("{}-img", now_ms()),
        "model": request.get("model").cloned().unwrap_or(json!({})),
        "baseUrl": base_url,
        "workflow": workflow,
        "prompt": prompt,
        "contextMessages": request.get("contextMessages").cloned().unwrap_or(json!([])),
        "workspaceRoot": workspace_root,
        "steps": args.get("steps").and_then(Value::as_u64).unwrap_or_else(|| workflow.get("defaultSteps").and_then(Value::as_u64).unwrap_or(20)),
        "width": args.get("width").and_then(Value::as_u64).or(workflow.get("defaultWidth").and_then(Value::as_u64)).unwrap_or(1024),
        "height": args.get("height").and_then(Value::as_u64).or(workflow.get("defaultHeight").and_then(Value::as_u64)).unwrap_or(1024),
        "checkpoint": checkpoint
    });
    let request_id = image_request.get("requestId").and_then(Value::as_str).unwrap_or_default().to_string();
    crate::image::enqueue(app.clone(), state, image_request).await?;
    Ok(format!("图片任务已入队（{request_id}），产出将出现在图片会话中。"))
}

#[tauri::command]
pub fn agent_guide(state: State<AppState>, app: AppHandle, request: Value) -> Result<bool, String> {
    let request_id = request.get("requestId").and_then(Value::as_str).ok_or("缺少 requestId")?.to_string();
    let content = request.get("content").and_then(Value::as_str).unwrap_or("").trim().to_string();
    if content.is_empty() {
        return Ok(false);
    }
    let Some(queue) = state.guidance_queues.lock().unwrap().get(&request_id).cloned() else {
        return Ok(false);
    };
    let display_content = request.get("displayContent").and_then(Value::as_str).unwrap_or_default();
    let mut attachments = request.get("attachments").and_then(Value::as_array).cloned().unwrap_or_default();
    attachments.truncate(12);
    {
        let mut queue = queue.lock().unwrap();
        queue.push(json!({
            "content": content.chars().take(48000).collect::<String>(),
            "displayContent": display_content.chars().take(4000).collect::<String>(),
            "attachments": attachments
        }));
        if queue.len() > 20 {
            queue.remove(0);
        }
    }
    send(&app, &request_id, json!({
        "type": "guidance",
        "title": "收到运行中引导",
        "content": display_content
    }));
    Ok(true)
}

#[tauri::command]
pub fn agent_user_file_edit(
    state: State<AppState>,
    root: String,
    file_path: String,
    revision: u64,
    start_line: i64,
    end_line: i64,
) -> Result<(), String> {
    let _ = (&state, start_line, end_line);
    if revision < 1 {
        return Ok(());
    }
    let normalized = {
        let candidate = std::path::Path::new(&root).join(&file_path);
        candidate.to_string_lossy().to_lowercase()
    };
    if let Ok(mut states) = user_file_edit_states().lock() {
        for (_, entry) in states.iter_mut() {
            if entry.workspace_root.eq_ignore_ascii_case(&root) {
                entry.locks.insert(normalized.clone(), revision);
            }
        }
    }
    Ok(())
}

#[tauri::command]
pub fn agent_stop(state: State<AppState>, request_id: String) -> Result<bool, String> {
    let flag = state.stop_flag(&request_id);
    flag.store(true, Ordering::SeqCst);
    Ok(true)
}

#[tauri::command]
pub fn agent_interrupt_repetition(state: State<AppState>, request_id: String) -> Result<bool, String> {
    let flag = state.repetition_flag(&request_id);
    flag.store(true, Ordering::SeqCst);
    Ok(true)
}

#[tauri::command]
pub fn agent_approve(state: State<AppState>, request_id: String, approval_id: String, approved: bool) -> Result<bool, String> {
    let _ = &request_id;
    if let Some(sender) = state.approval_senders.lock().unwrap().remove(&approval_id) {
        let _ = sender.send(approved);
        return Ok(true);
    }
    Ok(false)
}

#[tauri::command]
pub fn agent_sessions(state: State<AppState>) -> Result<Vec<Value>, String> {
    let now = now_ms();
    let mut sessions = state.live_sessions.lock().unwrap();
    // 清理终态超过 100 秒的会话。
    sessions.retain(|_, session| {
        session
            .finished_at
            .map(|finished| now.saturating_sub(finished) <= 100_000)
            .unwrap_or(true)
    });
    Ok(sessions
        .values()
        .map(|session: &LiveAgentSession| {
            json!({
                "requestId": session.request_id,
                "conversationId": session.conversation_id,
                "assistantMessageId": session.assistant_message_id,
                "modelLabel": session.model_label,
                "provider": session.provider
            })
        })
        .collect())
}

#[tauri::command]
pub fn agent_replay(app: AppHandle, state: State<AppState>, request_id: String) -> Result<bool, String> {
    let mut sessions = state.live_sessions.lock().unwrap();
    let Some(session) = sessions.get_mut(&request_id) else {
        return Ok(false);
    };
    session.paused = true;
    let events: Vec<Value> = session.buffer.iter().cloned().collect();
    session.paused = false;
    let finished = session.finished_at.is_some();
    drop(sessions);
    for event in events {
        emit_event(&app, "agent:event", event);
    }
    if finished {
        state.live_sessions.lock().unwrap().remove(&request_id);
    }
    Ok(true)
}

/// 供 image.rs 复用：环形缓冲上限。
pub const _BUFFER_LIMIT: usize = AGENT_EVENT_BUFFER_LIMIT;